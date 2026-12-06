#!/usr/bin/env node
"use strict";

/*
 * Stale MCP client prune acceptance check.
 *
 * Contract gc-mxc9etia. Proves on a booted gateway:
 *   seed  — a temp DATA_DIR holds one stale row (last_seen 20h ago) and one
 *           fresh row.
 *   api   — GET /api/clients returns only the fresh row.
 *   init  — an MCP initialize triggers saveClient()/writeClients(); the rebuilt
 *           mcpClients map must not contain the stale row.
 *   file  — after the debounced flush, clients.json no longer holds the stale
 *           row and still holds the fresh one.
 *
 * Run: node tests/mcp-stale-client-prune-check.js
 */

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist", "api.js");
const TMP = path.join("/tmp/opencode", "zc-stale-client-" + process.pid);
const CLIENTS = path.join(TMP, "clients.json");
const STALE_MS = 12 * 60 * 60 * 1000;

let server = null;
let base = "";
let failures = 0;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function check(marker, condition, detail) {
  if (condition) {
    console.log(marker);
    return true;
  }
  failures += 1;
  console.log("FAIL " + marker + (detail ? " :: " + detail : ""));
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
  const now = Date.now();
  const stale = new Date(now - 20 * 60 * 60 * 1000).toISOString();
  const fresh = new Date(now).toISOString();
  fs.mkdirSync(TMP, { recursive: true });
  fs.writeFileSync(CLIENTS, JSON.stringify([
    {
      name: "stale-probe",
      version: "1.0.0",
      protocolVersion: "2025-06-18",
      connected_at: stale,
      last_seen: stale,
      status: "active",
      working_dir: ROOT,
      session_id: "zc-451f967e6e78148e70eee35c",
      request_id: "1",
      tools_used: 0,
      anonymous: false,
    },
    {
      name: "fresh",
      version: "1.0.0",
      protocolVersion: "2025-06-18",
      connected_at: fresh,
      last_seen: fresh,
      status: "active",
      working_dir: ROOT,
      session_id: "zc-000000000000000000000001",
      request_id: "1",
      tools_used: 0,
      anonymous: false,
    },
  ], null, 2));
}

async function boot() {
  if (!fs.existsSync(DIST)) {
    throw new Error("dist/api.js missing; run node start.js --rebuild first");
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
    MCP_CLIENT_STALE_MS: String(STALE_MS),
    SESSION_TTL: "3600000",
    NODE_ENV: "development",
    ADMIN_ALLOW_UNAUTHENTICATED: "false",
    GRPC_PORT: "0",
    BRIDGE_ENABLED: "false",
    OLLAMA_ENABLED: "false",
    DB_BOOTSTRAP: "1",
  });
  server = spawn(process.execPath, [DIST], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  server.stdout.on("data", (chunk) => { out += chunk.toString(); });
  server.stderr.on("data", (chunk) => { out += chunk.toString(); });
  const started = Date.now();
  while (Date.now() - started < 30000) {
    if (server.exitCode !== null) {
      throw new Error("server exited early: " + out.slice(-2000));
    }
    try {
      const res = await fetch(base + "/health", { signal: AbortSignal.timeout(1500) });
      if (res.status === 200) return;
    } catch (_) {
      /* not ready yet */
    }
    await delay(250);
  }
  throw new Error("server did not become healthy: " + out.slice(-2000));
}

function stop() {
  if (!server) return;
  try { server.kill("SIGTERM"); } catch (_) { /* already gone */ }
  server = null;
}

async function getJson(pathname) {
  const res = await fetch(base + pathname, { signal: AbortSignal.timeout(10000) });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { data = null; }
  return { status: res.status, data, text };
}

async function initialize() {
  const res = await fetch(base + "/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        clientInfo: { name: "prune-test", version: "1.0.0" },
        roots: [{ uri: "file://" + ROOT }],
      },
    }),
    signal: AbortSignal.timeout(20000),
  });
  await res.text();
  return res.status;
}

(async () => {
  try {
    seedClients();
    await boot();

    const list = await getJson("/api/clients");
    const apiNames = ((list.data && list.data.clients) || []).map((c) => c.name);

    const initStatus = await initialize();
    const mcp = await getJson("/api/mcp-clients");
    const connected = ((mcp.data && mcp.data.connected_clients) || []).map((c) => c.name);

    await delay(1800);
    const onDisk = JSON.parse(fs.readFileSync(CLIENTS, "utf8"));
    const diskNames = onDisk.map((c) => c.name);

    const logFile = path.join(TMP, new Date().toISOString().slice(0, 10) + ".log");
    const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";

    check("STALE_ROW_GONE",
      !apiNames.includes("stale-probe") && !diskNames.includes("stale-probe"),
      JSON.stringify({ apiNames, diskNames }));
    check("FRESH_ROW_KEPT",
      apiNames.includes("fresh") && diskNames.includes("fresh"),
      JSON.stringify({ apiNames, diskNames }));
    check("NOT_PROMOTED_OK",
      initStatus === 200 && !connected.includes("stale-probe"),
      JSON.stringify({ initStatus, connected }));
    check("PRUNE_LOGGED_OK",
      /CLIENTS_PRUNED/.test(logText),
      logText.slice(-300));
  } catch (e) {
    failures += 1;
    console.log("FAIL EXCEPTION :: " + (e && e.message ? e.message : String(e)));
  } finally {
    stop();
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  }
  if (failures > 0) {
    console.log("STALE_CLIENT_PRUNE_FAIL");
    process.exit(1);
  }
  console.log("STALE_CLIENT_PRUNE_OK");
})();
