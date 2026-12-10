#!/usr/bin/env node
"use strict";

/**
 * tests/mcp-client-live-check.js — prove the connection lifecycle on the LIVE
 * gateway, with the real SQLite file and the real admin API.
 *
 * Not a fixture gateway: it talks to http://127.0.0.1:5050 by default
 * (override with ZC_LIVE_BASE) and to data/models.db (override DB_SQLITE_PATH).
 *
 * A throwaway editor client ("Windsurf Live Verify") is used, so the
 * operator's own session is never disturbed:
 *
 *   1. initialize                       -> row stored, visible in /api/mcp-clients
 *   2. DELETE /mcp                      -> row status closed, active count drops
 *   3. initialize again                 -> new session id, status active, count up
 *   4. /api/admin/mcp-connections       -> db_clients served to the admin panel
 *
 * Run: node tests/mcp-client-live-check.js
 * Exit 0 + LIVE_CONNECT_DISCONNECT_OK only when every step is observed.
 */

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const BASE = (process.env.ZC_LIVE_BASE || "http://127.0.0.1:5050").replace(/\/$/, "");
const DB_PATH =
  process.env.DB_SQLITE_PATH && path.isAbsolute(process.env.DB_SQLITE_PATH)
    ? process.env.DB_SQLITE_PATH
    : path.join(ROOT, "data", "models.db");
const CLIENT_NAME = "Windsurf Live Verify";
const USER_AGENT = "Windsurf/1.9 (zc-live-verify)";
const CLIENT_ID = "windsurf";

let failures = 0;
let rpcId = 0;

function assert(marker, condition, detail) {
  if (condition) {
    console.log(marker);
    return;
  }
  failures += 1;
  console.log("FAIL " + marker + (detail ? " :: " + String(detail).slice(0, 900) : ""));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function oneLine(value) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").slice(0, 900);
}

function adminToken() {
  if (process.env.ADMIN_TOKEN) return process.env.ADMIN_TOKEN;
  try {
    const env = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
    const match = /^ADMIN_TOKEN=(.*)$/m.exec(env);
    if (match && match[1].trim()) return match[1].trim().replace(/^["']|["']$/g, "");
  } catch (_) {
    /* missing .env */
  }
  return "";
}

async function until(fn, timeoutMs, intervalMs) {
  const deadline = Date.now() + (timeoutMs || 8000);
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await delay(intervalMs || 200);
  }
  return null;
}

async function rpc(method, params, headers, id) {
  const res = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: Object.assign(
      {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
      },
      headers || {},
    ),
    body: JSON.stringify({ jsonrpc: "2.0", id: id || ++rpcId, method, params: params || {} }),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (_) {
    data = null;
  }
  return { status: res.status, sessionId: res.headers.get("mcp-session-id") || "", data, text };
}

function initialize() {
  return rpc(
    "initialize",
    { protocolVersion: "2025-11-25", clientInfo: { name: CLIENT_NAME, version: "1.0.0" }, roots: [] },
    { "user-agent": USER_AGENT, "x-mcp-client-dir": ROOT },
  );
}

async function liveClients() {
  const res = await fetch(BASE + "/api/mcp-clients", { signal: AbortSignal.timeout(8000) });
  if (res.status !== 200) throw new Error("mcp-clients status " + res.status);
  return res.json();
}

function dbRow(sessionId) {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    if (sessionId) {
      return db
        .prepare("SELECT * FROM mcp_clients WHERE client_id = ? AND session_id = ? ORDER BY last_seen DESC LIMIT 1")
        .get(CLIENT_ID, sessionId);
    }
    return db
      .prepare("SELECT * FROM mcp_clients WHERE client_id = ? ORDER BY last_seen DESC LIMIT 1")
      .get(CLIENT_ID);
  } finally {
    db.close();
  }
}

async function dbRowRetry(sessionId, predicate, timeoutMs) {
  return until(
    () => {
      try {
        const row = dbRow(sessionId);
        return row && predicate(row) ? row : null;
      } catch (_) {
        return null;
      }
    },
    timeoutMs,
    150,
  );
}

function findRow(payload, sessionId) {
  const rows = (payload && payload.db_clients) || [];
  return rows.find(
    (row) =>
      row.client_id === CLIENT_ID && (!sessionId || String(row.session_id) === String(sessionId)),
  );
}

function activeCount(payload) {
  if (payload && payload.identity_summary && typeof payload.identity_summary.active === "number") {
    return payload.identity_summary.active;
  }
  return null;
}

(async () => {
  if (!fs.existsSync(DB_PATH)) {
    console.log("FAIL DB_PRESENT :: " + DB_PATH + " missing");
    process.exit(1);
  }

  const health = await fetch(BASE + "/health", { signal: AbortSignal.timeout(5000) })
    .then((res) => res.status)
    .catch(() => 0);
  assert("LIVE_GATEWAY_HEALTHY", health === 200, "status=" + health + " base=" + BASE);
  if (health !== 200) {
    console.log("LIVE_CONNECT_DISCONNECT_FAIL");
    process.exit(1);
  }

  const baseline = activeCount(await liveClients());

  // 1. A real initialize must be stored and served.
  const first = await initialize();
  assert(
    "LIVE_CONNECT_ACCEPTED",
    first.status === 200 && Boolean(first.sessionId),
    oneLine(first.text),
  );
  if (!first.sessionId) {
    console.log("LIVE_CONNECT_DISCONNECT_FAIL");
    process.exit(1);
  }

  const storedPayload = await until(async () => {
    const payload = await liveClients();
    const row = findRow(payload, first.sessionId);
    return row && row.status === "active" ? payload : null;
  }, 8000);
  const storedRow = storedPayload ? findRow(storedPayload, first.sessionId) : null;
  assert(
    "LIVE_CONNECT_STORED",
    Boolean(storedRow) &&
      storedRow.editor === "windsurf" &&
      storedRow.identity_confidence === "user_agent" &&
      storedRow.workspace_dir === ROOT,
    storedRow ? JSON.stringify(storedRow) : "row not served by /api/mcp-clients",
  );

  const storedDb = await dbRowRetry(first.sessionId, (row) => row.status === "active", 5000);
  assert(
    "LIVE_CONNECT_PERSISTED",
    Boolean(storedDb) && storedDb.editor === "windsurf",
    storedDb ? JSON.stringify(storedDb) : "no SQLite row for the session",
  );

  // 2. DELETE must really close it.
  const del = await fetch(BASE + "/mcp", {
    method: "DELETE",
    headers: { "mcp-session-id": first.sessionId, "user-agent": USER_AGENT },
    signal: AbortSignal.timeout(10000),
  });
  assert("LIVE_CLOSE_ACCEPTED", del.status === 204, "status=" + del.status);

  const closedPayload = await until(async () => {
    const payload = await liveClients();
    const row = findRow(payload, first.sessionId);
    return row && row.status === "closed" ? payload : null;
  }, 8000);
  const closedRow = closedPayload ? findRow(closedPayload, first.sessionId) : null;
  const closedDb = await dbRowRetry(first.sessionId, (row) => row.status === "closed", 5000);
  assert(
    "LIVE_CLOSE_PERSISTED",
    Boolean(closedRow) && Boolean(closedDb) && activeCount(closedPayload) === (baseline === null ? null : baseline),
    "api=" +
      (closedRow ? closedRow.status : "missing") +
      " db=" +
      (closedDb ? closedDb.status : "missing") +
      " active=" +
      activeCount(closedPayload) +
      " baseline=" +
      baseline,
  );

  // 3. Reconnect must open it again with a new session.
  const second = await initialize();
  assert(
    "LIVE_RECONNECT_ACCEPTED",
    second.status === 200 && Boolean(second.sessionId) && second.sessionId !== first.sessionId,
    oneLine(second.text),
  );

  const reopenedPayload = await until(async () => {
    const payload = await liveClients();
    const row = findRow(payload, second.sessionId);
    return row && row.status === "active" ? payload : null;
  }, 8000);
  const reopenedRow = reopenedPayload ? findRow(reopenedPayload, second.sessionId) : null;
  const reopenedDb = await dbRowRetry(second.sessionId, (row) => row.status === "active", 5000);
  const reopenedActive = activeCount(reopenedPayload);
  assert(
    "LIVE_RECONNECT_ACTIVE",
    Boolean(reopenedRow) &&
      Boolean(reopenedDb) &&
      (baseline === null || reopenedActive === baseline + 1),
    "api=" +
      (reopenedRow ? reopenedRow.status : "missing") +
      " db=" +
      (reopenedDb ? reopenedDb.status : "missing") +
      " active=" +
      reopenedActive +
      " baseline=" +
      baseline,
  );

  // 4. The admin panel API must expose the stored rows.
  const token = adminToken();
  let adminPayload = null;
  try {
    const panel = await fetch(BASE + "/admin/zombie", { signal: AbortSignal.timeout(10000) });
    let cookies = typeof panel.headers.getSetCookie === "function" ? panel.headers.getSetCookie() : [];
    if (!cookies.length && panel.headers.get("set-cookie")) cookies = [panel.headers.get("set-cookie")];
    const cookie = cookies
      .map((raw) => {
        const m = /(?:^|;\s*)zc_panel=([^;]+)/.exec(String(raw));
        return m ? "zc_panel=" + m[1] : "";
      })
      .filter(Boolean)[0];
    const res = await fetch(BASE + "/api/admin/mcp-connections", {
      headers: Object.assign({ "x-admin-token": token }, cookie ? { Cookie: cookie } : {}),
      signal: AbortSignal.timeout(10000),
    });
    const body = await res.text();
    try {
      adminPayload = JSON.parse(body);
    } catch (_) {
      adminPayload = null;
    }
    assert(
      "LIVE_ADMIN_DB_VIEW",
      res.status === 200 &&
        adminPayload &&
        Array.isArray(adminPayload.db_clients) &&
        adminPayload.db_clients.some(
          (row) => row.client_id === CLIENT_ID && row.session_id === second.sessionId,
        ),
      res.status + " " + oneLine(body),
    );
  } catch (err) {
    assert("LIVE_ADMIN_DB_VIEW", false, err.message);
  }

  // 5. Clean up the throwaway session; the stored row stays as closed history.
  await fetch(BASE + "/mcp", {
    method: "DELETE",
    headers: { "mcp-session-id": second.sessionId, "user-agent": USER_AGENT },
    signal: AbortSignal.timeout(10000),
  }).catch(() => null);
  const finalDb = await dbRowRetry(second.sessionId, (row) => row.status === "closed", 5000);
  assert("LIVE_CLEANUP_CLOSED", Boolean(finalDb), finalDb ? JSON.stringify(finalDb) : "not closed");

  if (failures > 0) {
    console.log("LIVE_CONNECT_DISCONNECT_FAIL failures=" + failures);
    process.exit(1);
  }
  console.log("LIVE_CONNECT_DISCONNECT_OK");
})().catch((err) => {
  console.log("LIVE_CONNECT_DISCONNECT_FAIL " + oneLine(err && err.message));
  process.exit(1);
});
