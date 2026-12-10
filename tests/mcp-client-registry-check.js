#!/usr/bin/env node
"use strict";

/**
 * tests/mcp-client-registry-check.js — real end-to-end proof for mcp_clients.
 *
 * Boots the real gateway from source on a random port with a throwaway data
 * directory (no live dist, no live data/models.db touched), then proves:
 *
 *   1. a JetBrains initialize (ktor User-Agent) writes one durable row with
 *      editor=jetbrains, confidence=user_agent and the real workspace;
 *   2. a second /mcp call (tools/list) increments `requests` on that row;
 *   3. a relay initialize (clientInfo "Mission Barisal Sync") stores
 *      editor="" and confidence="relay" — it never guesses the editor;
 *   4. GET /api/mcp-clients exposes the same rows as db_clients.
 *
 * Run: node tests/mcp-client-registry-check.js
 * Exit 0 + CLIENT_REGISTRY_E2E_OK only when every assertion passes.
 */

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join("/tmp/opencode", "zc-client-registry-" + process.pid);
const ADMIN_TOKEN = "e2e-admin-" + crypto.randomBytes(8).toString("hex");

let failures = 0;

function assert(marker, condition, detail) {
  if (condition) {
    console.log(marker);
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
  return String(value == null ? "" : value).replace(/\s+/g, " ").slice(0, 900);
}

async function rpc(base, method, params, headers) {
  const res = await fetch(base + "/mcp", {
    method: "POST",
    headers: Object.assign(
      {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
      },
      headers || {},
    ),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpc.counter,
      method,
      params: params || {},
    }),
    signal: AbortSignal.timeout(30000),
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
rpc.counter = 0;

async function initialize(base, clientInfo, userAgent, clientDir) {
  return rpc(
    base,
    "initialize",
    { protocolVersion: "2025-11-25", clientInfo, roots: [] },
    {
      "user-agent": userAgent,
      "x-mcp-client-dir": clientDir,
    },
  );
}

async function toolsList(base, sessionId, userAgent, clientDir) {
  return rpc(
    base,
    "tools/list",
    {},
    {
      "mcp-session-id": sessionId,
      "user-agent": userAgent,
      "x-mcp-client-dir": clientDir,
    },
  );
}

(async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(path.join(TMP, "data"), { recursive: true });
  fs.mkdirSync(path.join(TMP, "logs"), { recursive: true });

  const port = await freePort();
  const base = "http://127.0.0.1:" + port;
  const dead = "http://127.0.0.1:9";
  const env = Object.assign({}, process.env, {
    PORT: String(port),
    GRPC: "0",
    GRPC_PORT: String(await freePort()),
    HTTPS_PORT: String(await freePort()),
    UDS_PORT: String(await freePort()),
    UDS: path.join(TMP, "mcp.sock"),
    UDS_OPENAI: "0",
    APP_ROOT: TMP,
    DATA_DIR: path.join(TMP, "data"),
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
    INSTANCE_ID: "zc-client-registry-" + Date.now(),
  });

  const proc = spawn(process.execPath, [path.join(ROOT, "api.js")], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  proc.stdout.on("data", (chunk) => (log += chunk.toString()));
  proc.stderr.on("data", (chunk) => (log += chunk.toString()));

  const clientDir = path.join(TMP, "jetbrains-workspace");
  fs.mkdirSync(clientDir, { recursive: true });

  let apiClients = null;
  try {
    const started = Date.now();
    let healthy = false;
    while (Date.now() - started < 60000) {
      if (proc.exitCode !== null) break;
      try {
        const res = await fetch(base + "/health", { signal: AbortSignal.timeout(1500) });
        if (res.status === 200) {
          healthy = true;
          break;
        }
      } catch (_) {
        /* not ready */
      }
      await delay(250);
    }
    assert("GATEWAY_HEALTHY", healthy, oneLine(log.slice(-2000)));
    if (!healthy) throw new Error("isolated gateway did not start");

    // 1. Real JetBrains shape: Ktor User-Agent + declared clientInfo.
    const jbInit = await initialize(
      base,
      { name: "JetBrains AI Assistant", version: "2025.2" },
      "ktor-client/3.4.0",
      clientDir,
    );
    assert(
      "JETBRAINS_HANDSHAKE_ACCEPTED",
      jbInit.status === 200 && Boolean(jbInit.sessionId),
      jbInit.text,
    );

    // 2. A second /mcp call on the same session must increment requests.
    const jbTools = await toolsList(base, jbInit.sessionId, "ktor-client/3.4.0", clientDir);
    assert("JETBRAINS_TOOLS_LIST_OK", jbTools.status === 200, jbTools.text);

    // 3. Relay shape: says it forwards for someone else, carries no editor.
    const relayInit = await initialize(
      base,
      { name: "Mission Barisal Sync", version: "3.2.1" },
      "Mission Barisal Sync/3.2.1 (main-sync)",
      clientDir,
    );
    assert(
      "RELAY_HANDSHAKE_ACCEPTED",
      relayInit.status === 200 && Boolean(relayInit.sessionId),
      relayInit.text,
    );

    // 4. The live API must expose the durable rows.
    try {
      const res = await fetch(base + "/api/mcp-clients", {
        headers: { "x-admin-token": ADMIN_TOKEN },
        signal: AbortSignal.timeout(10000),
      });
      const body = await res.text();
      try {
        apiClients = JSON.parse(body);
      } catch (_) {
        apiClients = null;
      }
      assert(
        "API_DB_CLIENTS_PRESENT",
        res.status === 200 &&
          apiClients &&
          Array.isArray(apiClients.db_clients) &&
          apiClients.db_clients.some((row) => row.client_id === "jetbrains"),
        res.status + " " + oneLine(body),
      );
    } catch (err) {
      assert("API_DB_CLIENTS_PRESENT", false, err.message);
    }

    const apiRow =
      apiClients && Array.isArray(apiClients.db_clients)
        ? apiClients.db_clients.find((row) => row.client_id === "jetbrains")
        : null;
    assert(
      "API_JETBRAINS_EDITOR",
      Boolean(apiRow) && apiRow.editor === "jetbrains" && apiRow.identity_confidence === "user_agent",
      apiRow ? JSON.stringify(apiRow) : "jetbrains row missing from db_clients",
    );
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

  // 5. Durable rows, read from the real SQLite file after shutdown.
  const dbPath = path.join(TMP, "models.db");
  let rows = [];
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    rows = db.prepare("SELECT * FROM mcp_clients ORDER BY last_seen DESC").all();
    db.close();
  } catch (err) {
    console.log("FAIL DB_READABLE :: " + err.message);
    failures += 1;
  }

  const jb = rows.find((row) => row.client_id === "jetbrains");
  assert("DB_JETBRAINS_ROW", Boolean(jb), "rows=" + JSON.stringify(rows));
  if (jb) {
    assert(
      "DB_JETBRAINS_EDITOR",
      jb.editor === "jetbrains" && jb.identity_confidence === "user_agent",
      JSON.stringify(jb),
    );
    assert(
      "DB_JETBRAINS_WORKSPACE",
      String(jb.workspace_dir).includes("jetbrains-workspace"),
      JSON.stringify(jb),
    );
    assert(
      "DB_JETBRAINS_COUNTERS",
      Number(jb.handshakes) === 1 && Number(jb.requests) >= 1,
      JSON.stringify(jb),
    );
    assert("DB_JETBRAINS_SESSION", Boolean(jb.session_id), JSON.stringify(jb));
  }

  const relay = rows.find((row) => row.client_id === "main-sync");
  assert("DB_RELAY_ROW", Boolean(relay), "rows=" + JSON.stringify(rows));
  if (relay) {
    assert(
      "DB_RELAY_NOT_GUESSED",
      relay.editor === "" && relay.identity_confidence === "relay",
      JSON.stringify(relay),
    );
    assert(
      "DB_RELAY_WORKSPACE",
      String(relay.workspace_dir).includes("jetbrains-workspace"),
      JSON.stringify(relay),
    );
  }

  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    /* best effort */
  }

  if (failures > 0) {
    console.log("CLIENT_REGISTRY_E2E_FAIL failures=" + failures);
    process.exit(1);
  }
  console.log("CLIENT_REGISTRY_E2E_OK");
})().catch((err) => {
  console.log("CLIENT_REGISTRY_E2E_FAIL " + oneLine(err && err.message));
  process.exit(1);
});
