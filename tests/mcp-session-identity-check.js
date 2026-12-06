#!/usr/bin/env node
"use strict";

/*
 * MCP session identity + ledger cleanup acceptance check.
 *
 * Contract gc-mxca87lz. Boots the real dist gateway on a random port with a
 * throwaway data directory, then proves over HTTP:
 *
 *   unique   — two initialize calls for the same editor + workspace return
 *              DIFFERENT Mcp-Session-Id values; a stale DELETE of the first id
 *              answers 404 and leaves the reconnected client live; active
 *              connections are counted per live client, not per initialize.
 *   registry — DELETE of the live id answers 204, the MCP_SESSION_TERMINATED
 *              log line carries "registry_closed":true, the matching
 *              sessions.json row turns closed, and a repeat DELETE is 404.
 *   cleanup  — a sessions.json row with status "closed" is not counted by
 *              cleanExpired (GET /status) and is dropped from the file, while
 *              an active row survives.
 *
 * Run: node tests/mcp-session-identity-check.js [--only=unique|registry|cleanup|all]
 */

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const http = require("node:http");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist", "api.js");
const ONLY = (process.argv.find((arg) => arg.startsWith("--only=")) || "--only=all").slice(7);
const RUN = Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
const TMP_ROOT = path.join("/tmp/opencode", "zc-mcp-session");
const ADMIN_TOKEN = "e2e-admin-" + crypto.randomBytes(8).toString("hex");
const mcpProtocol = require(path.join(ROOT, "modules", "mcp-protocol.js"));

let failures = 0;
let bootCount = 0;

function oneLine(value) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").slice(0, 500);
}

function assert(marker, condition, detail) {
  if (condition) {
    console.log(marker);
    return;
  }
  failures += 1;
  console.log("FAIL " + marker + (detail ? " :: " + detail : ""));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

// ─── Isolated real gateway ──────────────────────────────────────────────
async function withGateway(fn) {
  if (!fs.existsSync(DIST)) {
    throw new Error("dist/api.js missing; run node start.js --build-only");
  }
  const tmp = path.join(TMP_ROOT, RUN + "-" + (++bootCount));
  fs.mkdirSync(tmp, { recursive: true });
  const port = await freePort();
  const base = "http://127.0.0.1:" + port;
  const env = Object.assign({}, process.env, {
    PORT: String(port),
    DB_SQLITE_PATH: path.join(tmp, "models.db"),
    DATA_DIR: tmp,
    LOG_DIR: tmp,
    CACHE_DIR: path.join(tmp, "cache"),
    LOCK_DIR: path.join(tmp, "locks"),
    ADMIN_TOKEN,
    ADMIN_API_KEY: ADMIN_TOKEN,
    ADMIN_USER: "admin",
    SESSION_TTL: "3600000",
    NODE_ENV: "development",
    ADMIN_ALLOW_UNAUTHENTICATED: "false",
    GRPC_PORT: "0",
    BRIDGE_ENABLED: "false",
    OLLAMA_ENABLED: "false",
    DB_BOOTSTRAP: "1",
    MAX_SAVED_CLIENTS: "100",
    CLIENTS_FLUSH_MS: "50",
  });
  const proc = spawn(process.execPath, [DIST], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  proc.stdout.on("data", (chunk) => { log += chunk.toString(); });
  proc.stderr.on("data", (chunk) => { log += chunk.toString(); });
  const started = Date.now();
  let healthy = false;
  while (Date.now() - started < 40000) {
    if (proc.exitCode !== null) {
      throw new Error("gateway exited early: " + oneLine(log.slice(-2000)));
    }
    try {
      const res = await fetch(base + "/health", { signal: AbortSignal.timeout(1500) });
      if (res.status === 200) { healthy = true; break; }
    } catch (_) {
      /* not ready */
    }
    await delay(250);
  }
  if (!healthy) {
    try { proc.kill("SIGKILL"); } catch (_) { /* gone */ }
    throw new Error("gateway did not become healthy: " + oneLine(log.slice(-2000)));
  }
  const ctx = { base, tmp, cookie: "", adminToken: ADMIN_TOKEN, rpcId: 0 };
  try {
    await fn(ctx);
  } finally {
    try { proc.kill("SIGTERM"); } catch (_) { /* gone */ }
    await delay(150);
    try { proc.kill("SIGKILL"); } catch (_) { /* gone */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  }
}

// ─── HTTP helpers ───────────────────────────────────────────────────────
async function panelCookie(ctx) {
  if (ctx.cookie) return ctx.cookie;
  const res = await fetch(ctx.base + "/admin/zombie", { signal: AbortSignal.timeout(10000) });
  let cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  if (!cookies.length) {
    const single = res.headers.get("set-cookie");
    if (single) cookies = [single];
  }
  for (const raw of cookies) {
    const match = /(?:^|;\s*)zc_panel=([^;]+)/.exec(String(raw));
    if (match) {
      ctx.cookie = "zc_panel=" + match[1];
      return ctx.cookie;
    }
  }
  throw new Error("panel cookie missing (status " + res.status + ")");
}

async function mcpStatus(ctx) {
  const cookie = await panelCookie(ctx);
  const res = await fetch(ctx.base + "/api/admin/mcp-connections", {
    headers: { "x-admin-token": ctx.adminToken, Cookie: cookie },
    signal: AbortSignal.timeout(10000),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { data = null; }
  return { status: res.status, data, text };
}

async function initialize(ctx, version) {
  const clientDir = path.join(ctx.tmp, "client-workspace");
  fs.mkdirSync(clientDir, { recursive: true });
  ctx.rpcId += 1;
  const res = await fetch(ctx.base + "/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": version,
      "x-mcp-client-dir": clientDir,
      "x-mcp-client-name": "zc-e2e-client",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ctx.rpcId,
      method: "initialize",
      params: {
        protocolVersion: version,
        clientInfo: { name: "zc-e2e-client", version: "1.0.0" },
        roots: [],
      },
    }),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { data = null; }
  return {
    status: res.status,
    sessionId: res.headers.get("mcp-session-id") || "",
    data,
    text,
  };
}

async function terminate(ctx, sessionId) {
  const res = await fetch(ctx.base + "/mcp", {
    method: "DELETE",
    headers: { "Mcp-Session-Id": sessionId, Accept: "application/json" },
    signal: AbortSignal.timeout(10000),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { data = null; }
  return { status: res.status, data, text };
}

// ─── sessions.json helpers ──────────────────────────────────────────────
function sessionsFile(ctx) {
  return path.join(ctx.tmp, "sessions.json");
}

function readSessions(ctx) {
  try {
    const parsed = JSON.parse(fs.readFileSync(sessionsFile(ctx), "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function writeSessions(ctx, rows) {
  fs.writeFileSync(sessionsFile(ctx), JSON.stringify(rows, null, 2));
}

function sessionRow(ctx, id) {
  return readSessions(ctx).find((row) => row && row.id === id) || null;
}

function seedRow(id, status, extra) {
  return Object.assign({
    id,
    conversation_id: id,
    client_id: "zc-e2e-client",
    editor: "unknown",
    ip: "127.0.0.1",
    model: "",
    provider: "",
    messages: 1,
    status,
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 3600000).toISOString(),
    metadata: { session_source: "mcp" },
  }, extra || {});
}

// The gateway logs one JSON object per line under LOG_DIR.
function terminationLogSaysRegistryClosed(dir) {
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((name) => name.endsWith(".log"));
  } catch (_) {
    return false;
  }
  for (const name of files) {
    let text = "";
    try { text = fs.readFileSync(path.join(dir, name), "utf8"); } catch (_) { continue; }
    for (const line of text.split("\n")) {
      if (line.indexOf("MCP_SESSION_TERMINATED") !== -1 &&
          line.indexOf('"registry_closed":true') !== -1) {
        return true;
      }
    }
  }
  return false;
}

// ─── unique ─────────────────────────────────────────────────────────────
async function uniqueGroup() {
  await withGateway(async (ctx) => {
    const version = mcpProtocol.SUPPORTED_PROTOCOL_VERSIONS[0];
    const before = await mcpStatus(ctx);
    const first = await initialize(ctx, version);
    const second = await initialize(ctx, version);
    const afterSecond = await mcpStatus(ctx);
    const stale = await terminate(ctx, first.sessionId);
    const afterStale = await mcpStatus(ctx);
    const live = await terminate(ctx, second.sessionId);
    const afterLive = await mcpStatus(ctx);

    const clients = (afterStale.data && afterStale.data.clients) || [];
    const activeAfterSecond = afterSecond.data ? Number(afterSecond.data.activeConnections) : -1;
    const activeAfterStale = afterStale.data ? Number(afterStale.data.activeConnections) : -1;
    const activeAfterLive = afterLive.data ? Number(afterLive.data.activeConnections) : -1;
    const ok =
      Number(before.data && before.data.activeConnections) === 0 &&
      first.status === 200 &&
      second.status === 200 &&
      !!first.sessionId &&
      !!second.sessionId &&
      first.sessionId !== second.sessionId &&
      activeAfterSecond === 1 &&
      stale.status === 404 &&
      activeAfterStale === 1 &&
      clients.some((c) => c && c.session_id === second.sessionId) &&
      clients.every((c) => c && c.session_id !== first.sessionId) &&
      live.status === 204 &&
      activeAfterLive === 0;
    assert("MCP_SESSION_UNIQUE_OK", ok, JSON.stringify({
      first: first.status,
      second: second.status,
      id1: first.sessionId,
      id2: second.sessionId,
      distinct: !!first.sessionId && first.sessionId !== second.sessionId,
      afterSecond: activeAfterSecond,
      staleDelete: stale.status,
      afterStale: activeAfterStale,
      clientStillLive: clients.some((c) => c && c.session_id === second.sessionId),
      liveDelete: live.status,
      afterLive: activeAfterLive,
    }));
  });
}

// ─── registry ───────────────────────────────────────────────────────────
async function registryGroup() {
  await withGateway(async (ctx) => {
    const version = mcpProtocol.SUPPORTED_PROTOCOL_VERSIONS[0];
    const init = await initialize(ctx, version);
    const sid = init.sessionId;
    if (!sid) {
      assert("MCP_REGISTRY_CLOSE_OK", false, "initialize returned no Mcp-Session-Id");
      return;
    }
    // A client that uses one id for the transport and the chat session: seed
    // the registry row the gateway would keep for that id.
    writeSessions(ctx, [seedRow(sid, "active")]);
    const before = sessionRow(ctx, sid);

    const del = await terminate(ctx, sid);
    await delay(200);
    const closedRow = sessionRow(ctx, sid);
    const logged = terminationLogSaysRegistryClosed(ctx.tmp);
    const second = await terminate(ctx, sid);
    const goneRow = sessionRow(ctx, sid);

    const statusRes = await fetch(ctx.base + "/status", { signal: AbortSignal.timeout(10000) });
    const statusData = await statusRes.json();

    const ok =
      !!before &&
      del.status === 204 &&
      !!closedRow &&
      closedRow.status === "closed" &&
      !!closedRow.closed_at &&
      logged &&
      second.status === 404 &&
      !goneRow &&
      statusRes.status === 200 &&
      Number(statusData.stats && statusData.stats.sessions) === 0;
    assert("MCP_REGISTRY_CLOSE_OK", ok, JSON.stringify({
      init: init.status,
      sid,
      deleteStatus: del.status,
      closedStatus: closedRow && closedRow.status,
      closedAt: !!(closedRow && closedRow.closed_at),
      registryLog: logged,
      secondDelete: second.status,
      rowAfterCleanup: !!goneRow,
      sessionsActive: statusData.stats && statusData.stats.sessions,
    }));
  });
}

// ─── cleanup ────────────────────────────────────────────────────────────
async function cleanupGroup() {
  await withGateway(async (ctx) => {
    const version = mcpProtocol.SUPPORTED_PROTOCOL_VERSIONS[0];
    // Initialize once so archive output lands inside the temp workspace.
    await initialize(ctx, version);
    const liveId = "e2e-live-" + RUN;
    const deadId = "e2e-dead-" + RUN;
    writeSessions(ctx, [
      seedRow(liveId, "active", { messages: 2 }),
      seedRow(deadId, "closed", { messages: 5, closed_at: new Date().toISOString() }),
    ]);

    const res = await fetch(ctx.base + "/status", { signal: AbortSignal.timeout(10000) });
    const data = await res.json();
    const rows = readSessions(ctx);
    const ok =
      res.status === 200 &&
      Number(data.stats && data.stats.sessions) === 1 &&
      rows.some((row) => row && row.id === liveId) &&
      !rows.some((row) => row && row.id === deadId);
    assert("SESSIONS_ACTIVE_OK", ok, JSON.stringify({
      status: res.status,
      sessionsActive: data.stats && data.stats.sessions,
      ids: rows.map((row) => row && row.id),
    }));
  });
}

const SLICES = {
  unique: uniqueGroup,
  registry: registryGroup,
  cleanup: cleanupGroup,
};
const ORDER = ["unique", "registry", "cleanup"];

(async () => {
  const selected = ONLY === "all" ? ORDER : [ONLY];
  if (ONLY !== "all" && !SLICES[ONLY]) {
    console.log("FAIL UNKNOWN_SLICE :: " + ONLY);
    process.exit(1);
  }
  try {
    fs.mkdirSync(TMP_ROOT, { recursive: true });
  } catch (_) { /* best effort */ }
  for (const name of selected) {
    try {
      await SLICES[name]();
    } catch (error) {
      failures += 1;
      console.log("FAIL " + name.toUpperCase() + "_EXCEPTION :: " + oneLine(error && error.message));
    }
  }
  if (failures > 0) {
    console.log("MCP_SESSION_LEAK_FAILED failures=" + failures);
    process.exit(1);
  }
  console.log("MCP_SESSION_LEAK_FIXED");
})();
