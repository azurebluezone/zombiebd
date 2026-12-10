#!/usr/bin/env node
"use strict";

/*
 * Identity restore + MCP session termination acceptance check.
 *
 * Contract gc-mxc8hmli. Proves:
 *   identity — identity.json exists at the project root, parses, carries the
 *              mandated fields and has no write bits.
 *   build    — dist/identity.json exists after the build and matches the root
 *              file, so the dist gateway cannot fall back again.
 *   endpoint — a temp-DB gateway booted from dist answers GET /identity with
 *              the identity.json values (Mission Barisal / Sahon Srabon /
 *              Dhaka, Bangladesh), not the Development User fallback.
 *   delete   — POST /mcp initialize returns an Mcp-Session-Id, DELETE /mcp
 *              with that id returns 204, and the client disappears from the
 *              MCP client list.
 *   guard    — DELETE /mcp with a missing/malformed id is 400 and an unknown
 *              well-formed id is 404.
 *
 * Run: node tests/identity-mcp-session-check.js [--only=identity|build|endpoint|delete|guard|all]
 */

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist", "api.js");
const IDENTITY = path.join(ROOT, "identity.json");
const DIST_IDENTITY = path.join(ROOT, "dist", "identity.json");
const ONLY = (process.argv.find((arg) => arg.startsWith("--only=")) || "--only=all").slice(7);
const RUN = Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
const TMP = path.join("/tmp/opencode", "zc-identity-e2e-" + process.pid + "-" + RUN);
const DB_PATH = path.join(TMP, "models.db");
const ADMIN_TOKEN = "e2e-admin-" + crypto.randomBytes(8).toString("hex");

const EXPECTED = {
  name: "Mission Barisal",
  product: "ZombieCoder",
  owner: "Sahon Srabon",
  organization: "Developer Zone",
  location: "Dhaka, Bangladesh",
  anchor: "আমি ZombieCoder, যেখানে কোড ও কথা বলে। আমার নির্মাতা ও মালিক Sahon Srabon, Developer Zone।",
};

let BASE = "";
let failures = 0;
let server = null;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assert(marker, condition, detail) {
  if (condition) {
    console.log(marker);
    return true;
  }
  failures += 1;
  console.log("FAIL " + marker + (detail ? " :: " + detail : ""));
  return false;
}

function readIdentity(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")).system_identity || null;
  } catch (_) {
    return null;
  }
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

async function boot() {
  if (!fs.existsSync(DIST)) {
    throw new Error("dist/api.js missing; run node start.js --build-only first");
  }
  fs.mkdirSync(TMP, { recursive: true });
  const port = await freePort();
  BASE = "http://127.0.0.1:" + port;
  const env = Object.assign({}, process.env, {
    PORT: String(port),
    DB_SQLITE_PATH: DB_PATH,
    DATA_DIR: TMP,
    LOG_DIR: TMP,
    CACHE_DIR: path.join(TMP, "cache"),
    LOCK_DIR: path.join(TMP, "locks"),
    ADMIN_TOKEN,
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
  let log = "";
  server.stdout.on("data", (chunk) => { log += chunk.toString(); });
  server.stderr.on("data", (chunk) => { log += chunk.toString(); });
  const started = Date.now();
  while (Date.now() - started < 30000) {
    if (server.exitCode !== null) {
      throw new Error("server exited early: " + log.slice(-2000));
    }
    try {
      const res = await fetch(BASE + "/health", { signal: AbortSignal.timeout(1500) });
      if (res.status === 200) return;
    } catch (_) {
      /* not ready yet */
    }
    await delay(250);
  }
  throw new Error("server did not become healthy: " + log.slice(-2000));
}

function stop() {
  if (!server) return;
  try { server.kill("SIGTERM"); } catch (_) { /* already gone */ }
  server = null;
}

async function req(pathname, opts) {
  const options = opts || {};
  const headers = Object.assign({}, options.headers || {});
  let body;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const res = await fetch(BASE + pathname, {
    method: options.method || "GET",
    headers,
    body,
    signal: AbortSignal.timeout(options.timeout || 20000),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { data = null; }
  return { status: res.status, data, text, headers: res.headers };
}

async function initializeMcp() {
  return req("/mcp", {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        clientInfo: { name: "opencode", version: "3.2.1" },
        roots: [{ uri: "file://" + ROOT }],
      },
    },
  });
}

async function clientList() {
  const res = await req("/api/mcp-clients");
  const clients = res.data && Array.isArray(res.data.connected_clients)
    ? res.data.connected_clients
    : [];
  return {
    status: res.status,
    active: res.data && Number(res.data.active_connections),
    clients,
  };
}

// ─── identity ───────────────────────────────────────────────
function identityGroup() {
  const doc = readIdentity(IDENTITY);
  const b = (doc && doc.branding) || {};
  const c = (doc && doc.contact) || {};
  let mode = 0;
  try { mode = fs.statSync(IDENTITY).mode; } catch (_) { mode = 0; }
  const fieldsOk = !!doc &&
    doc.name === EXPECTED.name &&
    doc.product === EXPECTED.product &&
    String(doc.version || "").length > 0 &&
    b.owner === EXPECTED.owner &&
    b.organization === EXPECTED.organization &&
    String(b.address || "").length > 5 &&
    b.location === EXPECTED.location &&
    String(c.email || "").includes("@") &&
    String(c.website || "").startsWith("http") &&
    String(doc.license || "").length > 0 &&
    doc.identity_anchor === EXPECTED.anchor &&
    String(doc.sovereignty_notice || "").length > 20;
  assert("IDENTITY_FILE_OK", fieldsOk && (mode & 0o222) === 0,
    JSON.stringify({
      exists: !!doc,
      fieldsOk,
      mode: (mode & 0o777).toString(8),
      name: doc && doc.name,
      owner: b.owner,
    }));
}

// ─── build ──────────────────────────────────────────────────
function buildGroup() {
  const rootDoc = readIdentity(IDENTITY);
  const distDoc = readIdentity(DIST_IDENTITY);
  const same = !!rootDoc && !!distDoc &&
    JSON.stringify(rootDoc) === JSON.stringify(distDoc);
  assert("IDENTITY_DIST_OK", same,
    JSON.stringify({ dist: !!distDoc, same, distFile: DIST_IDENTITY }));
}

// ─── endpoint ───────────────────────────────────────────────
async function endpointGroup() {
  const res = await req("/identity");
  const id = res.data && res.data.system_identity;
  const ok = res.status === 200 && !!id &&
    id.name === EXPECTED.name &&
    id.product === EXPECTED.product &&
    id.branding && id.branding.owner === EXPECTED.owner &&
    id.branding.organization === EXPECTED.organization &&
    id.branding.location === EXPECTED.location &&
    id.identity_anchor === EXPECTED.anchor &&
    id.source === "identity.json" &&
    id.branding.owner !== "Development User" &&
    id.branding.address !== "Local Development";
  assert("IDENTITY_ENDPOINT_OK", ok, JSON.stringify({
    status: res.status,
    name: id && id.name,
    owner: id && id.branding && id.branding.owner,
    address: id && id.branding && id.branding.address,
    location: id && id.branding && id.branding.location,
    source: id && id.source,
  }));
}

// ─── delete ─────────────────────────────────────────────────
async function deleteGroup() {
  const init = await initializeMcp();
  const sessionId = String(init.headers.get("mcp-session-id") || "");
  const before = await clientList();
  const listedBefore = before.clients.some((c) => c.session_id === sessionId);
  const del = await req("/mcp", {
    method: "DELETE",
    headers: { "mcp-session-id": sessionId },
  });
  const after = await clientList();
  const listedAfter = after.clients.some((c) => c.session_id === sessionId);
  const health = await req("/health");
  assert("MCP_DELETE_OK",
    init.status === 200 &&
    !!sessionId &&
    listedBefore &&
    del.status === 204 &&
    !listedAfter &&
    health.status === 200,
    JSON.stringify({
      init: init.status,
      session: sessionId.slice(0, 16),
      listedBefore,
      del: del.status,
      listedAfter,
      health: health.status,
      activeBefore: before.active,
      activeAfter: after.active,
    }));
}

// ─── guard ──────────────────────────────────────────────────
async function guardGroup() {
  const missing = await req("/mcp", { method: "DELETE" });
  const malformed = await req("/mcp", {
    method: "DELETE",
    headers: { "mcp-session-id": "bad id!" },
  });
  const unknown = await req("/mcp", {
    method: "DELETE",
    headers: { "mcp-session-id": "zc-" + "0".repeat(24) },
  });
  assert("MCP_DELETE_GUARD_OK",
    missing.status === 400 && malformed.status === 400 && unknown.status === 404,
    JSON.stringify({ missing: missing.status, malformed: malformed.status, unknown: unknown.status }));
}

async function main() {
  const groups = ONLY === "all"
    ? ["identity", "build", "endpoint", "delete", "guard"]
    : [ONLY];

  if (groups.includes("identity")) identityGroup();
  if (groups.includes("build")) buildGroup();
  const needsBoot = groups.some((name) => name === "endpoint" || name === "delete" || name === "guard");
  if (needsBoot) {
    await boot();
    try {
      if (groups.includes("endpoint")) await endpointGroup();
      if (groups.includes("delete")) await deleteGroup();
      if (groups.includes("guard")) await guardGroup();
    } finally {
      stop();
    }
  }

  if (failures > 0) {
    console.log("IDENTITY_MCP_SESSION_FAILED failures=" + failures);
    process.exit(1);
  }
  if (ONLY === "all") {
    console.log("IDENTITY_MCP_SESSION_OK");
  } else {
    console.log("IDENTITY_MCP_SESSION_SLICE_OK " + ONLY);
  }
}

main().catch((error) => {
  stop();
  console.log("FAIL " + error.message);
  console.log("IDENTITY_MCP_SESSION_FAILED");
  process.exit(1);
});
