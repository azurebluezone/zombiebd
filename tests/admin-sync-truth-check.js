#!/usr/bin/env node
"use strict";

/**
 * tests/admin-sync-truth-check.js
 *
 * Proves the operator's sync rules against a real isolated gateway and a real
 * SQLite file:
 *
 *   Truth:  a full sync stores the model list each provider's /models endpoint
 *           reports. Existing rows keep their display name and enabled flag,
 *           new models are added, models the provider no longer reports are
 *           pruned. An unreachable provider keeps its rows and makes the sync
 *           report failure instead of "success".
 *   Env:    provider env vars configure connectors only; they never write
 *           model rows.
 *   Reads:  GET /api/admin/models serves the DB catalog plus per-model call
 *           counts from request_log.
 *   UI:     the models table prints one name, shows provider/type/calls and a
 *           colour switch; the providers table hides endpoint/env behind icons
 *           and shows state by colour only.
 *
 * Prints ADMIN_SYNC_TRUTH_OK only when every check passes.
 */

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join("/tmp/opencode", "admin-sync-truth-" + process.pid);
const ADMIN_TOKEN = "admin-sync-truth-token";
const LIVE_ID = "custom_1";
const DEAD_ID = "custom_dead";

let passed = 0;
let failed = 0;

function pass(name, detail) {
  passed++;
  console.log("PASS " + name + (detail ? " — " + detail : ""));
}

function fail(name, detail) {
  failed++;
  console.log("FAIL " + name + (detail ? " — " + detail : ""));
}

async function expectAsync(name, fn) {
  try {
    await fn();
    pass(name);
  } catch (error) {
    fail(name, error && error.message ? error.message : String(error));
  }
}

function expect(name, fn) {
  try {
    fn();
    pass(name);
  } catch (error) {
    fail(name, error && error.message ? error.message : String(error));
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "localhost", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function httpText(port, requestPath, method, body, timeoutMs, headers) {
  return new Promise((resolve) => {
    const payload = body == null ? null : JSON.stringify(body);
    const requestHeaders = Object.assign({}, headers || {});
    if (payload) {
      requestHeaders["Content-Type"] = "application/json";
      requestHeaders["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: requestPath,
        method: method || "GET",
        headers: requestHeaders,
        timeout: timeoutMs || 20000,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, text }));
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (err) => resolve({ status: 0, headers: {}, text: err.message }));
    if (payload) req.write(payload);
    req.end();
  });
}

async function httpJson(port, requestPath, method, body, timeoutMs, headers) {
  const res = await httpText(port, requestPath, method, body, timeoutMs, headers);
  let json = null;
  try {
    json = JSON.parse(res.text);
  } catch (_) {
    json = null;
  }
  return Object.assign({ json }, res);
}

async function waitHealth(port, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const res = await httpText(port, "/health", "GET", null, 3000);
    if (res.status === 200) return true;
    await sleep(250);
  }
  return false;
}

function startProviderStub(models) {
  const state = { models: models.slice(), mode: "ok" };
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.url && req.url.split("?")[0].endsWith("/models")) {
      if (state.mode === "fail") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "stub offline" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: state.models.map((id) => ({ id })) }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end("{}");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const close = () =>
    new Promise((done) => {
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch (_) {
          /* already closed */
        }
      }
      sockets.clear();
      try {
        server.closeAllConnections();
      } catch (_) {
        /* older node */
      }
      server.close(() => done());
      // A keep-alive client must never hang the test teardown.
      setTimeout(done, 500).unref();
    });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ port: server.address().port, state, close });
    });
  });
}

function withDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 4000");
    return fn(db);
  } finally {
    db.close();
  }
}

function modelsFor(dbPath, provider) {
  return withDb(dbPath, (db) =>
    db
      .prepare("SELECT name, api_model, provider_name, type, enabled FROM models WHERE provider = ? ORDER BY name")
      .all(provider),
  );
}

function modelNamed(dbPath, name) {
  return withDb(dbPath, (db) =>
    db.prepare("SELECT provider, name, enabled FROM models WHERE name = ?").get(name),
  );
}

function staticChecks() {
  const html = fs.readFileSync(path.join(ROOT, "public", "admin.html"), "utf8");
  const api = fs.readFileSync(path.join(ROOT, "api.js"), "utf8");
  const routes = fs.readFileSync(path.join(ROOT, "lib", "admin-routes.js"), "utf8");

  expect("MODEL_TABLE_ONE_NAME_OK", () => {
    assert.ok(html.includes("<th>Model</th>"), "Model column missing");
    assert.ok(!html.includes(">API Model<"), "duplicate API Model column still present");
    assert.ok(html.includes("model-switch"), "colour switch missing");
    assert.ok(html.includes("aria-label=\"Toggle "), "switch has no accessible label");
    assert.ok(!html.includes("tag tag-green\">On</span>"), "On/Off word tag still rendered");
    assert.ok(html.includes("<th>Calls</th>"), "per-model call column missing");
  });

  expect("MODEL_TABLE_DB_SOURCE_OK", () => {
    assert.ok(html.includes("/api/admin/models?range=7d"), "models page is not DB-backed with metrics");
    assert.ok(!/async function loadModels\(\)[\s\S]{0,300}\/api\/normalize-list/.test(html), "loadModels still reads the env-merged list");
    assert.ok(html.includes("escHtml("), "remote model names are not escaped");
  });

  expect("PROVIDER_ICON_REVEAL_OK", () => {
    assert.ok(html.includes("bi bi-link-45deg"), "endpoint link icon missing");
    assert.ok(html.includes("bi bi-key"), "environment/key icon missing");
    assert.ok(html.includes("revealProviderField"), "icon reveal handler missing");
    assert.ok(!html.includes("last_error).slice(0, 40)"), "failure text still printed inline");
    assert.ok(html.includes("status-dot"), "colour-only state dot missing");
  });

  expect("SYNC_WRITE_IS_SCOPED_OK", () => {
    assert.ok(api.includes("function syncModelsToDb(options)"), "syncModelsToDb is not scoped");
    assert.ok(api.includes("const only = Array.isArray(options && options.only)"), "only-list guard missing");
    assert.ok(api.includes("syncModelsToDb({ only: liveIds })"), "full sync does not scope writes to live providers");
  });

  expect("ENV_NEVER_WRITES_MODELS_OK", () => {
    const match = api.match(/function syncEnvModelsToDb\(\)[\s\S]*?\n\}/);
    assert.ok(match, "syncEnvModelsToDb not found");
    assert.ok(!match[0].includes("syncModelsToDb"), "env sync still writes model rows");
  });

  expect("FULL_SYNC_HONEST_FAILURE_OK", () => {
    assert.ok(
      /const success = failed\.length === 0 && fetchedOk > 0;/.test(api),
      "full sync still hardcodes success",
    );
    assert.ok(/success,\s*\n\s*mode: "full"/.test(api), "response does not carry the computed success flag");
  });

  expect("ADMIN_MODELS_GET_ROUTE_OK", () => {
    assert.ok(
      routes.includes('if (url === "/api/admin/models" && (method === "GET" || method === "POST"))'),
      "GET /api/admin/models route missing",
    );
    assert.ok(routes.includes("l.model = m.name OR l.model = m.api_model"), "metrics join missing");
    assert.ok(routes.includes("FROM request_log"), "request_log metrics not read");
  });
}

async function liveCheck() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  const dataDir = path.join(TMP, "data");
  const logDir = path.join(TMP, "logs");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const dbPath = path.join(dataDir, "models.db");

  const liveStub = await startProviderStub(["alpha"]);
  const deadStub = await startProviderStub(["ghost"]);
  const liveBase = "http://127.0.0.1:" + liveStub.port + "/v1";
  const deadBase = "http://127.0.0.1:" + deadStub.port + "/v1";
  const deadPort = await freePort();
  const unreachableBase = "http://127.0.0.1:" + deadPort + "/v1";

  const emptyMcpConfig = path.join(TMP, "servers.json");
  fs.writeFileSync(emptyMcpConfig, JSON.stringify({ servers: [] }));
  const clientsFile = path.join(TMP, "mcp-clients.json");
  fs.writeFileSync(clientsFile, JSON.stringify({ servers: [] }));

  const env = Object.assign({}, process.env);
  for (const key of Object.keys(env)) {
    if (/^(OPENCODE|GROQ|GEMINI|OLLAMA|OLLAMA_CLOUD|BRIDGE|CUSTOM_PROVIDER)_/.test(key)) {
      delete env[key];
    }
  }
  Object.assign(env, {
    PORT: String(await freePort()),
    GRPC: "0",
    HTTPS_PORT: "0",
    UDS_PORT: "0",
    APP_ROOT: TMP,
    DATA_DIR: dataDir,
    LOG_DIR: logDir,
    DB_SQLITE_PATH: dbPath,
    DB_BOOTSTRAP: "1",
    UDS: path.join(TMP, "mcp.sock"),
    UDS_OPENAI: "0",
    ADMIN_TOKEN,
    ADMIN_ALLOW_UNAUTHENTICATED: "false",
    OPENCODE_ENABLED: "false",
    // Env lists a model for a provider that cannot be reached. It must show
    // up in memory (normalize-list) but never become a DB row.
    GROQ_MODELS: "envonly-ghost",
    GROQ_BASE: unreachableBase,
    GROQ_API_KEY: "env-key",
    GEMINI_BASE: "http://127.0.0.1:9",
    OLLAMA_BASE: unreachableBase,
    OLLAMA_CLOUD_BASE: unreachableBase,
    BRIDGE_ENABLED: "0",
    NORMALIZER_AUTORUN: "0",
    EXTERNAL_MCP_CONFIG: emptyMcpConfig,
    EXTERNAL_MCP_URLS: "",
    MCP_CLIENTS_FILE: clientsFile,
    PUSHER_ENABLED: "false",
  });
  const port = Number(env.PORT);

  const child = spawn(process.execPath, [path.join(ROOT, "api.js")], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk.toString()));
  child.stderr.on("data", (chunk) => (output += chunk.toString()));

  const auth = { "x-admin-token": ADMIN_TOKEN };

  try {
    const healthy = await waitHealth(port, 60000);
    if (!healthy) {
      fail("isolated gateway healthy", "no /health\n" + output.slice(-1500));
      return;
    }
    pass("isolated gateway healthy", "port " + port);

    const page = await httpText(port, "/admin/zombie", "GET", null, 10000);
    assert.strictEqual(page.status, 200, "panel status=" + page.status);
    const cookie = String(page.headers["set-cookie"] || "").split(";")[0];
    assert.ok(cookie.startsWith("zc_panel="), "panel cookie missing");
    auth.cookie = cookie;

    const json = (requestPath, method, body, headers) =>
      httpJson(port, requestPath, method, body, 60000, headers || auth);

    const fullSync = async () => {
      const res = await json("/api/normalize", "POST", { mode: "full" });
      assert.strictEqual(res.status, 200, "sync status=" + res.status + " " + res.text.slice(0, 200));
      assert.ok(res.json, "sync response is not JSON: " + res.text.slice(0, 200));
      return res.json;
    };

    await expectAsync("ENV_LIST_IS_NOT_A_CATALOG", async () => {
      assert.strictEqual(modelNamed(dbPath, "envonly-ghost"), undefined, "env model was written at boot");
      const envSync = await json("/api/normalize", "POST", { mode: "envSync" });
      assert.strictEqual(envSync.status, 200, "env sync status=" + envSync.status);
      const list = await json("/api/normalize-list", "GET");
      const inMemory = (list.json.models || []).some((m) => (m.model || m.name) === "envonly-ghost");
      assert.ok(inMemory, "env model missing from runtime config (positive control failed)");
      assert.strictEqual(modelNamed(dbPath, "envonly-ghost"), undefined, "env model reached SQLite");
    });

    await expectAsync("SYNC_STORES_LIVE_MODELS", async () => {
      const saved = await json("/api/admin/providers", "POST", {
        action: "save",
        id: LIVE_ID,
        name: "Stub One",
        type: "openai",
        baseUrl: liveBase,
        apiKey: "stub-key",
        models: "alpha",
        enabled: true,
        priority: 1,
      });
      assert.strictEqual(saved.status, 200, "save status=" + saved.status + " " + saved.text.slice(0, 200));
      assert.ok(saved.json && saved.json.ok, "save not ok: " + saved.text.slice(0, 200));

      // Upstream drops alpha and reports beta.
      liveStub.state.models = ["beta"];
      const result = await fullSync();
      const row = result.results && result.results[LIVE_ID];
      assert.ok(row && row.ok, "live provider result=" + JSON.stringify(row));
      assert.strictEqual(row.added, 1, "added=" + row.added);
      assert.strictEqual(row.removed, 1, "removed=" + row.removed);
      assert.deepStrictEqual(
        modelsFor(dbPath, LIVE_ID).map((r) => r.name),
        ["beta"],
        "stored rows=" + JSON.stringify(modelsFor(dbPath, LIVE_ID)),
      );
    });

    await expectAsync("SYNC_PRUNES_VANISHED_ROWS", async () => {
      withDb(dbPath, (db) => {
        db.prepare(
          "INSERT INTO models (provider, name, api_model, provider_name, type, priority, updated_at) VALUES (?,?,?,?,?,?,?)",
        ).run(LIVE_ID, "gamma", "gamma", "Stub One", "chat", 1, Date.now());
      });
      assert.ok(modelNamed(dbPath, "gamma"), "test seed gamma missing");
      const result = await fullSync();
      assert.ok(result.results[LIVE_ID] && result.results[LIVE_ID].ok, "live provider failed");
      assert.strictEqual(modelNamed(dbPath, "gamma"), undefined, "vanished model row was not pruned");
      assert.deepStrictEqual(modelsFor(dbPath, LIVE_ID).map((r) => r.name), ["beta"], "unexpected extra rows");
    });

    await expectAsync("SYNC_KEEPS_ENABLED_FLAGS", async () => {
      const off = await json("/api/admin/models", "POST", {
        provider: LIVE_ID,
        name: "beta",
        enabled: false,
      });
      assert.strictEqual(off.status, 200, "toggle status=" + off.status + " " + off.text.slice(0, 160));
      const result = await fullSync();
      assert.ok(result.results[LIVE_ID] && result.results[LIVE_ID].ok, "live provider failed");
      const beta = modelsFor(dbPath, LIVE_ID).find((r) => r.name === "beta");
      assert.ok(beta, "beta row disappeared on sync");
      assert.strictEqual(beta.enabled, 0, "enabled flag was replaced by sync");
      assert.strictEqual(beta.api_model, "beta", "api_model changed");
    });

    await expectAsync("ADMIN_MODELS_READS_DB_WITH_METRICS", async () => {
      withDb(dbPath, (db) => {
        db.prepare(
          "INSERT INTO request_log (ts, path, model, provider, status, ok, elapsed_ms) VALUES (?,?,?,?,?,?,?)",
        ).run(Date.now(), "/v1/chat/completions", "beta", LIVE_ID, 200, 1, 42);
      });
      const res = await json("/api/admin/models?range=all", "GET");
      assert.strictEqual(res.status, 200, "status=" + res.status + " " + res.text.slice(0, 200));
      const beta = (res.json.models || []).find((m) => m.provider === LIVE_ID && m.name === "beta");
      assert.ok(beta, "beta missing from DB-backed list: " + res.text.slice(0, 220));
      assert.strictEqual(Number(beta.requests), 1, "requests=" + beta.requests);
      assert.strictEqual(Number(beta.enabled), 0, "enabled=" + beta.enabled);
      assert.strictEqual(beta.provider_name, "Stub One", "provider_name=" + beta.provider_name);
      assert.strictEqual(beta.type, "chat", "type=" + beta.type);
      assert.ok(
        (res.json.providers || []).some((p) => p.id === LIVE_ID),
        "providers list missing " + LIVE_ID,
      );
      const unauth = await json("/api/admin/models?range=all", "GET", null, {});
      assert.strictEqual(unauth.status, 401, "unauthenticated model list status=" + unauth.status);
    });

    await expectAsync("UNREACHABLE_IS_FAILURE_NOT_EMPTY_SUCCESS", async () => {
      const saved = await json("/api/admin/providers", "POST", {
        action: "save",
        id: DEAD_ID,
        name: "Dead Stub",
        type: "openai",
        baseUrl: deadBase,
        apiKey: "dead-key",
        models: "ghost",
        enabled: true,
        priority: 2,
      });
      assert.strictEqual(saved.status, 200, "dead save status=" + saved.status + " " + saved.text.slice(0, 200));
      assert.ok(modelsFor(dbPath, DEAD_ID).some((r) => r.name === "ghost"), "ghost row not stored on save");

      // The provider stops answering /models: it is offline for sync purposes.
      deadStub.state.mode = "fail";
      const result = await fullSync();
      const dead = result.results && result.results[DEAD_ID];
      assert.ok(dead && dead.ok === false, "offline provider reported ok=" + JSON.stringify(dead));
      assert.strictEqual(result.success, false, "full sync claimed success with an unreachable provider");
      assert.ok(result.failed.includes(DEAD_ID), "failed list=" + JSON.stringify(result.failed));
      assert.ok(
        modelsFor(dbPath, DEAD_ID).some((r) => r.name === "ghost"),
        "offline sync deleted the stored rows",
      );
      // The reachable provider is unaffected by the failed one.
      assert.deepStrictEqual(modelsFor(dbPath, LIVE_ID).map((r) => r.name), ["beta"], "live rows damaged");
    });
  } finally {
    try {
      child.kill("SIGTERM");
    } catch (_) {
      /* already gone */
    }
    try {
      liveStub.close();
    } catch (_) {
      /* already gone */
    }
    try {
      deadStub.close();
    } catch (_) {
      /* already gone */
    }
  }
}

(async () => {
  console.log("=== static gate ===");
  staticChecks();
  console.log("=== live gate ===");
  await liveCheck();
  console.log("");
  console.log("passed=" + passed + " failed=" + failed);
  if (failed === 0) console.log("ADMIN_SYNC_TRUTH_OK");
  process.exit(failed === 0 ? 0 : 1);
})().catch((error) => {
  console.error("FATAL", error && error.stack ? error.stack : error);
  process.exit(1);
});
