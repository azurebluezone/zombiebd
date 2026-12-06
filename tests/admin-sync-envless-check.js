#!/usr/bin/env node
"use strict";

/**
 * tests/admin-sync-envless-check.js
 *
 * Proves the two admin-panel gaps the operator reported:
 *
 *   Sync with NO provider environment variables must store every model the
 *   admin provider reports, and a later sync (provider disabled or
 *   unreachable) must never delete rows SQLite already holds. A model's
 *   on/off flag must survive a sync.
 *
 *   The remaining pages (agents, models, providers) must report every click
 *   through the styled toast, share one header-control height on desktop and
 *   mobile, and admin.html must stay design-only (no provider/proxy fetch).
 *
 * Prints ADMIN_SYNC_ENVLESS_OK only when every check passes.
 */

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join("/tmp/opencode", "admin-envless-" + process.pid);
const ADMIN_TOKEN = "admin-envless-token";
const PROVIDER_ID = "custom_77";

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

// Provider stub: /v1/models answers with state.models unless state.mode is
// "fail", which must NOT be allowed to delete previously stored rows.
function startProviderStub(models) {
  const state = { models: models.slice(), mode: "ok" };
  const server = http.createServer((req, res) => {
    if (req.url && req.url.split("?")[0].endsWith("/models")) {
      if (state.mode === "fail") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "stub unavailable" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: state.models.map((id) => ({ id })) }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end("{}");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ port: server.address().port, state, close: () => server.close() });
    });
  });
}

function readModels(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 4000");
    return db
      .prepare("SELECT name, enabled FROM models WHERE provider = ? ORDER BY name")
      .all(PROVIDER_ID);
  } finally {
    db.close();
  }
}

function readProviderRow(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 4000");
    return db
      .prepare("SELECT models, enabled, source FROM providers WHERE id = ?")
      .get(PROVIDER_ID);
  } finally {
    db.close();
  }
}

function staticChecks() {
  const html = fs.readFileSync(path.join(ROOT, "public", "admin.html"), "utf8");

  // ── Header control alignment (one height, wraps on mobile) ──
  expect("UI_HEADER_CONTROLS_OK", () => {
    assert.ok(html.includes("zc:header-controls"), "alignment marker missing");
    assert.ok(
      /\.card-header\s*\{[^}]*flex-wrap:\s*wrap/s.test(html),
      "card-header does not wrap",
    );
    assert.ok(
      /\.card-header input,\s*\.card-header select\s*\{[^}]*min-height:\s*34px/s.test(html),
      "header inputs/selects do not share the 34px control height",
    );
    assert.ok(
      /\.card-header \.refresh-btn,\s*\.card-header \.db-btn\s*\{[^}]*height:\s*34px/s.test(html),
      "header buttons do not share the 34px control height",
    );
    assert.ok(
      /@media \(max-width: 720px\)[\s\S]{0,400}\.card-header input,\s*\.card-header select\s*\{[^}]*max-width:\s*none/s.test(
        html,
      ),
      "mobile header inputs are not freed from the inline max-width",
    );
    assert.ok(
      /@media \(max-width: 720px\)[\s\S]{0,200}\.stats-grid\s*\{[^}]*repeat\(2,/s.test(html),
      "stat cards do not collapse to two columns on mobile",
    );
  });

  // ── Every click reports through the styled toast ──
  expect("UI_NO_RAW_ALERT", () => {
    const rawAlerts = html.split("alert(").length - 1;
    assert.strictEqual(rawAlerts, 0, "raw alert() calls remain: " + rawAlerts);
    const nativeConfirms = html.split("confirm(").length - 1;
    assert.ok(nativeConfirms <= 1, "native confirm() calls remain: " + nativeConfirms);
    assert.ok(html.split("toastOk(").length - 1 >= 10, "success toasts missing");
    assert.ok(html.split("toastErr(").length - 1 >= 10, "failure toasts missing");
    assert.ok(html.includes("Swal.fire"), "SweetAlert2 toast layer missing");
    assert.ok(html.includes("await confirmAction("), "styled confirm helper not used");
    // Named flows must give a success message, not a silent refresh.
    ["Agent created: ", "Model mapped: ", "Provider deleted: ", "Agent deleted: "].forEach((marker) => {
      assert.ok(html.includes(marker), "missing success message: " + marker);
    });
  });

  // ── Icons come from the CDN set, not unicode glyphs ──
  expect("UI_ICONS_OK", () => {
    assert.ok(html.includes("bi bi-arrow-repeat"), "Bootstrap icon on refresh/sync buttons missing");
    assert.ok(!html.includes("\u27F3"), "unreplaced sync glyph remains");
    assert.ok(html.includes("bi bi-plus-lg"), "Bootstrap icon on action buttons missing");
  });

  // ── admin.html is a design shell, not a proxy ──
  expect("ADMIN_PAGE_NO_PROXY", () => {
    assert.ok(
      !/fetch\(\s*(?:API\s*\+\s*)?['"`]https?:\/\//.test(html),
      "admin.html fetches an external URL",
    );
    assert.ok(!html.includes("XMLHttpRequest"), "admin.html uses XMLHttpRequest");
    assert.ok(!/new WebSocket\(/.test(html), "admin.html opens a websocket");
    assert.ok(!/<script[^>]+src=["'](?!https:\/\/cdn\.jsdelivr\.net)/i.test(html), "unknown external script");
    assert.ok(html.includes("fetch(API +"), "admin calls must stay same-origin");
  });

  // ── Backend prune scope ──
  const api = fs.readFileSync(path.join(ROOT, "api.js"), "utf8");
  expect("SYNC_PRUNE_SCOPED", () => {
    assert.ok(
      /DELETE FROM models WHERE provider IN \(\" \+ placeholders \+ \"\)/.test(api),
      "models prune is not scoped to refreshed providers",
    );
    assert.ok(
      !/DELETE FROM models WHERE updated_at < \?/.test(api),
      "global model wipe still present",
    );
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

  const stub = await startProviderStub(["m1", "m2", "m3"]);
  const deadPort = await freePort();
  const deadBase = "http://127.0.0.1:" + deadPort + "/v1";
  const stubBase = "http://127.0.0.1:" + stub.port + "/v1";

  const emptyMcpConfig = path.join(TMP, "servers.json");
  fs.writeFileSync(emptyMcpConfig, JSON.stringify({ servers: [] }));
  const clientsFile = path.join(TMP, "mcp-clients.json");
  fs.writeFileSync(clientsFile, JSON.stringify({ servers: [] }));

  // Emulate "no provider data in the environment": drop every provider var
  // inherited from this shell, then pin the built-ins to dead ports.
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
    GROQ_BASE: deadBase,
    GEMINI_BASE: "http://127.0.0.1:9",
    OLLAMA_BASE: deadBase,
    OLLAMA_CLOUD_BASE: deadBase,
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
    pass("isolated gateway healthy", "port " + port + ", no provider env");

    const page = await httpText(port, "/admin/zombie", "GET", null, 10000);
    assert.strictEqual(page.status, 200, "panel status=" + page.status);
    const cookie = String(page.headers["set-cookie"] || "").split(";")[0];
    assert.ok(cookie.startsWith("zc_panel="), "panel cookie missing");
    auth.cookie = cookie;
    pass("panel session cookie established");

    const json = (requestPath, method, body) => httpJson(port, requestPath, method, body, 60000, auth);

    await expectAsync("SYNC_ENVLESS_STORED", async () => {
      const saved = await json("/api/admin/providers", "POST", {
        action: "save",
        id: PROVIDER_ID,
        name: "Env-less stub",
        type: "openai",
        baseUrl: stubBase,
        apiKey: "stub-key",
        models: "",
        enabled: true,
        priority: 1,
      });
      assert.strictEqual(saved.status, 200, "save status=" + saved.status + " " + saved.text.slice(0, 200));
      assert.ok(saved.json && saved.json.ok, "save not ok: " + saved.text.slice(0, 200));

      const sync = await json("/api/normalize", "POST", { mode: "full" });
      assert.strictEqual(sync.status, 200, "sync status=" + sync.status + " " + sync.text.slice(0, 200));
      assert.ok(sync.json && sync.json.ok !== false, "sync failed: " + sync.text.slice(0, 240));

      const rows = readModels(dbPath);
      assert.deepStrictEqual(
        rows.map((r) => r.name),
        ["m1", "m2", "m3"],
        "stored models=" + JSON.stringify(rows),
      );
      const provider = readProviderRow(dbPath);
      assert.ok(provider, "provider row missing");
      assert.ok(String(provider.models).includes("m3"), "providers.models missing m3: " + provider.models);
      assert.strictEqual(provider.source, "db", "provider source=" + provider.source);
    });

    await expectAsync("SYNC_ROWS_PRESERVED", async () => {
      // 1) Admin disables the provider: sync skips it, stored rows must stay.
      const off = await json("/api/admin/providers", "POST", {
        action: "toggle",
        id: PROVIDER_ID,
        enabled: false,
      });
      assert.strictEqual(off.status, 200, "toggle off status=" + off.status);
      let sync = await json("/api/normalize", "POST", { mode: "full" });
      assert.strictEqual(sync.status, 200, "sync after disable status=" + sync.status);
      assert.strictEqual(readModels(dbPath).length, 3, "rows deleted when provider disabled");

      // 2) Provider re-enabled but unreachable: rows must still stay.
      const on = await json("/api/admin/providers", "POST", {
        action: "toggle",
        id: PROVIDER_ID,
        enabled: true,
      });
      assert.strictEqual(on.status, 200, "toggle on status=" + on.status);
      stub.state.mode = "fail";
      sync = await json("/api/normalize", "POST", { mode: "full" });
      assert.strictEqual(sync.status, 200, "sync while unreachable status=" + sync.status);
      const rows = readModels(dbPath);
      assert.strictEqual(rows.length, 3, "rows deleted when provider unreachable");
      assert.ok(rows.every((r) => typeof r.name === "string"), "row names damaged");
      stub.state.mode = "ok";
    });

    await expectAsync("ENABLED_FLAG_PRESERVED", async () => {
      const off = await json("/api/admin/models", "POST", {
        provider: PROVIDER_ID,
        name: "m2",
        enabled: false,
      });
      assert.strictEqual(off.status, 200, "model toggle status=" + off.status + " " + off.text.slice(0, 160));

      const sync = await json("/api/normalize", "POST", { mode: "full" });
      assert.strictEqual(sync.status, 200, "sync status=" + sync.status);
      const rows = readModels(dbPath);
      assert.strictEqual(rows.length, 3, "rows=" + rows.length);
      const m2 = rows.find((r) => r.name === "m2");
      assert.ok(m2, "m2 missing after sync");
      assert.strictEqual(m2.enabled, 0, "sync replaced the stored enabled flag");
      const m1 = rows.find((r) => r.name === "m1");
      assert.strictEqual(m1.enabled, 1, "unrelated model flag changed");
    });

    await expectAsync("SYNC_PROVIDER_LIST_OK", async () => {
      const list = await json("/api/admin/providers", "GET");
      assert.strictEqual(list.status, 200);
      const row = (list.json.providers || []).find((p) => p.id === PROVIDER_ID);
      assert.ok(row, "provider missing from list");
      assert.strictEqual(row.enabled, true, "provider enabled flag lost");
      assert.strictEqual((row.modelStates || []).length, 3, "modelStates=" + (row.modelStates || []).length);

      const models = await json("/api/normalize-list", "GET");
      const listed = (models.json.models || []).filter((m) => m.provider === PROVIDER_ID).map((m) => m.model || m.name);
      assert.ok(listed.includes("m3"), "m3 missing from the admin model list: " + JSON.stringify(listed));
    });
  } finally {
    try {
      child.kill("SIGTERM");
    } catch (_) {
      /* already gone */
    }
    stub.close();
  }
}

(async () => {
  console.log("=== static gate ===");
  staticChecks();
  console.log("=== live gate ===");
  await liveCheck();
  console.log("");
  console.log("passed=" + passed + " failed=" + failed);
  if (failed === 0) console.log("ADMIN_SYNC_ENVLESS_OK");
  process.exit(failed === 0 ? 0 : 1);
})().catch((error) => {
  console.error("FATAL", error && error.stack ? error.stack : error);
  process.exit(1);
});
