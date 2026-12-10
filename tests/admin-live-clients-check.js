#!/usr/bin/env node
"use strict";

/**
 * tests/admin-live-clients-check.js — the admin panel must report the clients
 * that are connected right now, not the size of the registry history.
 *
 * Booted gateway on a throwaway DATA_DIR (real dist/api.js, real admin auth):
 *   1. an anonymous admin call is rejected (401)
 *   2. a seeded registry row with no transport is stale, never live
 *   3. one real initialize makes exactly one row live
 *   4. a second initialize makes two; DELETE drops it back to one
 *   5. public/admin.html renders live/stale instead of a blanket "connected"
 *
 * Run: node tests/admin-live-clients-check.js
 * Exit 0 + ADMIN_LIVE_CLIENTS_OK only when every step is observed.
 */

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist", "api.js");
const TMP = path.join("/tmp/opencode", "zc-admin-live-" + process.pid);
const CLIENTS = path.join(TMP, "clients.json");
const TOKEN = "test-admin-token-" + process.pid;
const PROTOCOL = "2025-06-18";

let server = null;
let base = "";
let cookie = "";
let failures = 0;
let rpcId = 0;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function check(marker, condition, detail) {
  if (condition) {
    console.log(marker);
    return true;
  }
  failures += 1;
  console.log("FAIL " + marker + (detail ? " :: " + String(detail).slice(0, 900) : ""));
  return false;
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

function seedClients() {
  const stale = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  fs.mkdirSync(TMP, { recursive: true });
  fs.writeFileSync(CLIENTS, JSON.stringify([
    {
      name: "stale-probe",
      client_id: "stale-probe",
      agent: "node",
      user_agent: "node",
      version: "3.2.1",
      protocolVersion: PROTOCOL,
      connected_at: stale,
      last_seen: stale,
      status: "active",
      working_dir: ROOT,
      session_id: "zc-451f967e6e78148e70eee35c",
      request_id: "1",
      tools_used: 0,
      anonymous: false,
    },
  ], null, 2));
}

async function boot() {
  if (!fs.existsSync(DIST)) {
    throw new Error("dist/api.js missing; run node start.js --rebuild-restart first");
  }
  const port = await freePort();
  base = "http://127.0.0.1:" + port;
  const env = Object.assign({}, process.env, {
    PORT: String(port),
    DB_SQLITE_PATH: path.join(TMP, "models.db"),
    DATA_DIR: TMP,
    LOG_DIR: TMP,
    CACHE_DIR: path.join(TMP, "cache"),
    LOCK_DIR: path.join(TMP, "locks"),
    SESSION_TTL: "3600000",
    NODE_ENV: "development",
    SERVER_TYPE: "development",
    ADMIN_TOKEN: TOKEN,
    ADMIN_ALLOW_UNAUTHENTICATED: "false",
    GRPC_PORT: "0",
    BRIDGE_ENABLED: "false",
    OLLAMA_ENABLED: "false",
    DB_BOOTSTRAP: "1",
  });
  server = spawn(process.execPath, [DIST], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  server.stdout.on("data", (chunk) => { out += chunk.toString(); });
  server.stderr.on("data", (chunk) => { out += chunk.toString(); });
  const started = Date.now();
  while (Date.now() - started < 30000) {
    if (server.exitCode !== null) throw new Error("server exited early: " + out.slice(-2000));
    try {
      const res = await fetch(base + "/health", { signal: AbortSignal.timeout(1500) });
      if (res.status === 200) return;
    } catch (_) { /* not ready */ }
    await delay(250);
  }
  throw new Error("server did not become healthy: " + out.slice(-2000));
}

function stop() {
  if (!server) return;
  try { server.kill("SIGTERM"); } catch (_) { /* gone */ }
  server = null;
}

async function panelCookie() {
  const res = await fetch(base + "/admin/zombie", {
    headers: { Accept: "text/html" },
    signal: AbortSignal.timeout(15000),
  });
  await res.text();
  const raw = typeof res.headers.getSetCookie === "function"
    ? res.headers.getSetCookie()
    : [res.headers.get("set-cookie") || ""];
  const pairs = raw.filter(Boolean).map((value) => String(value).split(";")[0].trim());
  return { status: res.status, cookie: pairs.join("; ") };
}

async function admin(pathname) {
  const res = await fetch(base + pathname, {
    headers: { "x-admin-token": TOKEN, cookie },
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { data = null; }
  return { status: res.status, data, text };
}

async function initialize(name) {
  const res = await fetch(base + "/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL,
      "user-agent": name + "/1.0",
      "x-mcp-client-dir": ROOT,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpcId,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL,
        clientInfo: { name, version: "1.0.0" },
        roots: [{ uri: "file://" + ROOT }],
      },
    }),
    signal: AbortSignal.timeout(20000),
  });
  await res.text();
  return { status: res.status, sessionId: res.headers.get("mcp-session-id") || "" };
}

async function terminate(sessionId) {
  const res = await fetch(base + "/mcp", {
    method: "DELETE",
    headers: { "mcp-protocol-version": PROTOCOL, "mcp-session-id": sessionId },
    signal: AbortSignal.timeout(10000),
  });
  await res.text();
  return res.status;
}

function rowFor(payload, name) {
  return ((payload && payload.clients) || []).find((row) => row && row.name === name) || null;
}

(async () => {
  try {
    seedClients();
    await boot();

    // 1. The admin surface is still guarded.
    const anon = await fetch(base + "/api/admin/mcp-connections", { signal: AbortSignal.timeout(10000) });
    check("ADMIN_ANON_REJECTED", anon.status === 401, "status=" + anon.status);

    const panel = await panelCookie();
    cookie = panel.cookie;
    const first = await admin("/api/admin/mcp-connections");
    check(
      "ADMIN_PANEL_AUTH_OK",
      panel.status === 200 && first.status === 200 && Boolean(first.data),
      "panel=" + panel.status + " api=" + first.status + " body=" + first.text.slice(0, 200),
    );
    if (first.status !== 200 || !first.data) throw new Error("admin API not readable");

    // 2. Registry history is not a connection: nothing has handshook yet.
    const bootLive = (first.data.clients || []).filter((row) => row.live === true);
    check(
      "BOOT_NO_LIVE_TRANSPORT",
      first.data.live_connections === 0 &&
        bootLive.length === 0 &&
        (first.data.live_clients || []).length === 0,
      JSON.stringify({ live: first.data.live_connections, clients: first.data.clients }),
    );

    // 3. One real handshake, one live row; the seeded row stays stale.
    const clientA = "Windsurf Panel Verify";
    const a = await initialize(clientA);
    check("HANDSHAKE_A_ACCEPTED", a.status === 200 && Boolean(a.sessionId), "status=" + a.status);

    // The gateway canonicalises the profile name (Windsurf Panel Verify ->
    // Windsurf), so follow the live flag instead of the literal name sent.
    const afterA = await admin("/api/admin/mcp-connections");
    const liveA = (afterA.data.clients || []).filter((row) => row.live === true);
    const liveNameA = liveA.length === 1 ? liveA[0].name : "";
    const staleRow = rowFor(afterA.data, "stale-probe");
    check(
      "ONE_LIVE_ONE_STALE",
      afterA.data.live_connections === 1 &&
        afterA.data.activeConnections === 1 &&
        liveA.length === 1 &&
        liveNameA !== "stale-probe" &&
        Number.isFinite(liveA[0].last_seen_age_ms) &&
        Boolean(staleRow) && staleRow.live === false,
      JSON.stringify({
        live: afterA.data.live_connections,
        active: afterA.data.activeConnections,
        liveNames: liveA.map((row) => row.name),
        stale: staleRow && staleRow.live,
      }),
    );
    check(
      "LIVE_IDS_MATCH_COUNT",
      (afterA.data.live_session_ids || []).length === afterA.data.live_connections,
      JSON.stringify(afterA.data.live_session_ids),
    );

    // 4. A second client raises the live number; DELETE lowers it again.
    const clientB = "JetBrains Panel Verify";
    const b = await initialize(clientB);
    const afterB = await admin("/api/admin/mcp-connections");
    const liveB = (afterB.data.clients || []).filter((row) => row.live === true);
    check(
      "TWO_LIVE_TRANSPORTS",
      b.status === 200 &&
        afterB.data.live_connections === 2 &&
        afterB.data.activeConnections === 2 &&
        liveB.length === 2,
      JSON.stringify({
        live: afterB.data.live_connections,
        active: afterB.data.activeConnections,
        liveNames: liveB.map((row) => row.name),
      }),
    );

    const deleteStatus = await terminate(a.sessionId);
    await delay(400);
    const afterDelete = await admin("/api/admin/mcp-connections");
    const liveAfterDelete = (afterDelete.data.clients || []).filter((row) => row.live === true);
    check(
      "DELETE_DROPS_LIVE_COUNT",
      [200, 204].includes(deleteStatus) &&
        afterDelete.data.live_connections === 1 &&
        liveAfterDelete.length === 1 &&
        Boolean(liveNameA) && !liveAfterDelete.some((row) => row.name === liveNameA) &&
        rowFor(afterDelete.data, "stale-probe") && rowFor(afterDelete.data, "stale-probe").live === false,
      JSON.stringify({
        deleteStatus,
        live: afterDelete.data.live_connections,
        liveNames: liveAfterDelete.map((row) => row.name),
        closed: liveNameA,
      }),
    );

    // 5. The panel itself must consume the truthful fields.
    const html = fs.readFileSync(path.join(ROOT, "public", "admin.html"), "utf8");
    check(
      "PANEL_READS_LIVE_FIELDS",
      html.includes("data.live_connections") &&
        html.includes("data.live_clients") &&
        html.includes("data.live_session_ids"),
      "panel does not read live_connections/live_clients/live_session_ids",
    );
    check(
      "PANEL_MARKS_STALE",
      html.includes("stale &middot;") &&
        html.includes("const isLive") &&
        !html.includes('<td><span class="tag tag-green">connected</span></td>'),
      "every row is still labelled connected unconditionally",
    );
  } catch (error) {
    failures += 1;
    console.log("FAIL EXCEPTION :: " + (error && error.message ? error.message : String(error)));
  } finally {
    stop();
    await delay(200);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  }

  if (failures > 0) {
    console.log("ADMIN_LIVE_CLIENTS_FAILED " + failures);
    process.exit(1);
  }
  console.log("ADMIN_LIVE_CLIENTS_OK");
})();
