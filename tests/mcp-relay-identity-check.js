#!/usr/bin/env node
"use strict";

/**
 * tests/mcp-relay-identity-check.js — the adapter must not impersonate itself.
 *
 * Two real bugs this gate locks down:
 *   1. main-sync sent the literal placeholder "client_id" as X-Agent-Id, so the
 *      gateway stored agent="client_id" for its own relay.
 *   2. main-sync always declared clientInfo.name="Mission Barisal Sync", so the
 *      gateway recorded every forwarded editor as the relay, and the relay
 *      itself was stored in the editor column.
 *
 * Phase A proves the pure rules. Phase B boots the real gateway on a random
 * port with a throwaway data dir, then loads the real adapter module and lets
 * it handshake. The assertions read the gateway's own clients.json, so this is
 * the same data the MCP page shows.
 *
 * Run: node tests/mcp-relay-identity-check.js
 * Exit 0 + MCP_RELAY_IDENTITY_OK only when every assertion passes.
 */

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join("/tmp/opencode", "zc-relay-identity-" + process.pid);
const DATA = path.join(TMP, "data");
const ADMIN_TOKEN = "e2e-admin-" + crypto.randomBytes(8).toString("hex");
const CLIENTS_FILE = path.join(DATA, "clients.json");

let failures = 0;

function check(marker, condition, detail) {
  if (condition) {
    console.log(marker + "=OK");
    return;
  }
  failures += 1;
  console.log("FAIL " + marker + (detail ? " :: " + String(detail).slice(0, 800) : ""));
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

function oneLine(value) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").slice(0, 600);
}

function readClients() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CLIENTS_FILE, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

async function waitForRow(predicate, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const row = readClients().find(predicate);
    if (row) return row;
    await delay(250);
  }
  return null;
}

async function waitForHealth(base, proc, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (proc.exitCode !== null) return false;
    try {
      const res = await fetch(base + "/health", { signal: AbortSignal.timeout(1500) });
      if (res.status === 200) return true;
    } catch (_) {
      /* not up yet */
    }
    await delay(300);
  }
  return false;
}

(async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  for (const dir of ["data", "logs", "cache", "locks", "admin"]) {
    fs.mkdirSync(path.join(TMP, dir), { recursive: true });
  }

  // ── Phase A: pure rules ────────────────────────────────────────────────
  const protocol = require(path.join(ROOT, "modules", "mcp-protocol.js"));
  const identityMod = require(path.join(ROOT, "lib", "mcp-identity.js"));

  const relayEditor = protocol.detectEditor(
    { name: "Mission Barisal Sync", version: "3.2.1" },
    { "user-agent": "Mission Barisal Sync/3.2.1 (main-sync)" },
  );
  check("OFFLINE_RELAY_NOT_EDITOR", relayEditor === null, JSON.stringify(relayEditor));

  const jetbrains = protocol.detectEditor({ name: "JetBrains", version: "2025.2" });
  check("OFFLINE_JETBRAINS_EDITOR", Boolean(jetbrains) && jetbrains.id === "jetbrains");

  const relay = identityMod.resolveIdentity({ clientInfo: { name: "Mission Barisal Sync" } });
  check("OFFLINE_RELAY_ID", relay.id === "main-sync", relay.id);
  check("OFFLINE_RELAY_EDITOR_EMPTY", relay.editor === "", JSON.stringify(relay.editor));

  const actor = identityMod.actorFields({
    headers: {
      "x-mcp-client-name": "Mission Barisal Sync",
      "x-agent-id": "main-sync",
      "user-agent": "Mission Barisal Sync/3.2.1 (main-sync)",
    },
  });
  check(
    "OFFLINE_AGENT_MAIN_SYNC",
    actor.agent === "main-sync" && actor.agent !== "client_id",
    actor.agent,
  );

  // ── Phase B: real gateway + real adapter module ────────────────────────
  const port = await freePort();
  const base = "http://127.0.0.1:" + port;
  const dead = "http://127.0.0.1:9";
  const childEnv = Object.assign({}, process.env, {
    PORT: String(port),
    GRPC: "0",
    GRPC_PORT: String(await freePort()),
    HTTPS_PORT: String(await freePort()),
    UDS_PORT: String(await freePort()),
    UDS: path.join(TMP, "mcp.sock"),
    UDS_OPENAI: "0",
    APP_ROOT: TMP,
    DATA_DIR: DATA,
    LOG_DIR: path.join(TMP, "logs"),
    CACHE_DIR: path.join(TMP, "cache"),
    LOCK_DIR: path.join(TMP, "locks"),
    ADMIN_DIR: path.join(TMP, "admin"),
    DB_SQLITE_PATH: path.join(TMP, "models.db"),
    DB_BOOTSTRAP: "1",
    ADMIN_TOKEN,
    ADMIN_API_KEY: ADMIN_TOKEN,
    ADMIN_ALLOW_UNAUTHENTICATED: "false",
    BRIDGE_ENABLED: "0",
    OLLAMA_ENABLED: "false",
    OPENCODE_ENABLED: "false",
    SESSION_TTL: "3600000",
    GROQ_BASE: dead + "/v1",
    GEMINI_BASE: dead,
    OLLAMA_BASE: dead,
    OLLAMA_CLOUD_BASE: dead,
    CUSTOM_PROVIDER_1_URL: dead + "/v1",
    CUSTOM_PROVIDER_2_URL: dead + "/v1",
    INSTANCE_ID: "zc-relay-identity-" + Date.now(),
  });
  delete childEnv.MAIN_SERVER_MCP;

  const proc = spawn(process.execPath, [path.join(ROOT, "api.js")], {
    cwd: ROOT,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  proc.stdout.on("data", (chunk) => (serverLog += chunk.toString()));
  proc.stderr.on("data", (chunk) => (serverLog += chunk.toString()));

  try {
    const healthy = await waitForHealth(base, proc, 60000);
    check("GATEWAY_HEALTH", healthy, oneLine(serverLog.slice(-400)));
    if (!healthy) throw new Error("gateway did not become healthy");

    // The real adapter module reads these at load time, so set them first.
    process.env.MAIN_SERVER_MCP = base + "/mcp";
    process.env.MCP_ADMIN_TOKEN = ADMIN_TOKEN;
    process.env.DATA_DIR = DATA;
    process.env.LOG_DIR = path.join(TMP, "logs");
    const mainSync = require(path.join(ROOT, "universal-adapter", "main-sync.js"));
    check("MAIN_SYNC_CLIENT_ID", mainSync.CLIENT_ID === "main-sync", mainSync.CLIENT_ID);

    // 1. The adapter's own sync handshake must be labelled as the relay.
    await mainSync.refresh(true);
    const relayRow = await waitForRow((row) => row.client_id === "main-sync", 20000);
    check("GATEWAY_RELAY_ROW", Boolean(relayRow), oneLine(fs.readFileSync(CLIENTS_FILE, "utf8")));
    if (relayRow) {
      console.log("GATEWAY_RELAY_AGENT=" + String(relayRow.agent));
      console.log("GATEWAY_RELAY_EDITOR=" + JSON.stringify(relayRow.editor));
      check("GATEWAY_RELAY_AGENT_OK", relayRow.agent === "main-sync", relayRow.agent);
      check("GATEWAY_RELAY_NO_PLACEHOLDER", relayRow.agent !== "client_id", relayRow.agent);
      check("GATEWAY_RELAY_EDITOR_EMPTY", relayRow.editor === "", relayRow.editor);
    }

    // 2. A forwarded editor must keep its own identity, not the relay's.
    const workspace = path.join(TMP, "jetbrains-workspace");
    fs.mkdirSync(workspace, { recursive: true });
    let callError = "";
    try {
      await mainSync.call(
        "get_working_dir",
        {},
        {
          client: "JetBrains",
          client_id: "jetbrains",
          client_source: "user-agent",
          agent: "jetbrains",
          user_agent: "ktor-client/3.4.0",
        },
        workspace,
      );
    } catch (err) {
      callError = err && err.message ? err.message : String(err);
    }
    const editorRow = await waitForRow((row) => row.client_id === "jetbrains", 20000);
    check(
      "GATEWAY_JETBRAINS_ROW",
      Boolean(editorRow),
      (callError ? "call=" + callError + " " : "") + oneLine(fs.readFileSync(CLIENTS_FILE, "utf8")),
    );
    if (editorRow) {
      console.log("GATEWAY_JETBRAINS_EDITOR=" + String(editorRow.editor));
      check("GATEWAY_JETBRAINS_EDITOR_OK", editorRow.editor === "jetbrains", editorRow.editor);
      check("GATEWAY_JETBRAINS_NAME_OK", editorRow.name === "JetBrains", editorRow.name);
      check(
        "GATEWAY_JETBRAINS_AGENT_OK",
        editorRow.agent !== "main-sync" && editorRow.agent !== "client_id",
        editorRow.agent,
      );
    }
  } finally {
    try {
      proc.kill("SIGTERM");
    } catch (_) {
      /* gone */
    }
    await delay(250);
    try {
      proc.kill("SIGKILL");
    } catch (_) {
      /* gone */
    }
  }

  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    /* best effort */
  }

  if (failures > 0) {
    console.log("MCP_RELAY_IDENTITY_FAIL failures=" + failures);
    process.exit(1);
  }
  console.log("MCP_RELAY_IDENTITY_OK");
})().catch((err) => {
  console.log("MCP_RELAY_IDENTITY_FAIL " + oneLine(err && err.message ? err.message : err));
  process.exit(1);
});
