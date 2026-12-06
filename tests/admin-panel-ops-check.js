#!/usr/bin/env node
"use strict";

/**
 * tests/admin-panel-ops-check.js
 *
 * Proves the admin panel work end to end against a real isolated gateway:
 *
 *   Static: admin.html loads DataTables, Bootstrap Icons, SweetAlert2 and
 *           Chart.js from a CDN, initialises DataTables, exposes model and
 *           provider search, and calls the new admin routes.
 *   Live:   provider save + sync persists a newly discovered model,
 *           provider and model on/off are persisted, /api/admin/metrics
 *           reports latency/ok/fail/401 and provider usage,
 *           /api/admin/mcp-servers tests a stub MCP (token required), saves
 *           it with an encrypted token, toggles it off/on, and
 *           /api/admin/db/* lists, views, exports, imports and backs up.
 *
 * Prints ADMIN_PANEL_OPS_OK only when every check passes.
 */

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const net = require("net");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join("/tmp/opencode", "admin-panel-" + process.pid);
const ADMIN_TOKEN = "admin-panel-token";
const MCP_TOKEN = "secret-token";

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
      { host: "127.0.0.1", port, path: requestPath, method: method || "GET", headers: requestHeaders, timeout: timeoutMs || 15000 },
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
  const state = { models: models.slice() };
  const server = http.createServer((req, res) => {
    if (req.url && req.url.split("?")[0].endsWith("/models")) {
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

function startMcpStub(requiredToken) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const auth = String(req.headers.authorization || "");
      if (requiredToken && auth !== "Bearer " + requiredToken) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "unauthorized" } }));
        return;
      }
      let message = {};
      try {
        message = JSON.parse(body || "{}");
      } catch (_) {
        message = {};
      }
      let result = {};
      if (message.method === "initialize") {
        result = {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "stub-mcp", version: "1.0" },
        };
      } else if (message.method === "tools/list") {
        result = {
          tools: [
            { name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
          ],
        };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id || 1, result }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ port: server.address().port, close: () => server.close() });
    });
  });
}

function staticChecks() {
  const html = fs.readFileSync(path.join(ROOT, "public", "admin.html"), "utf8");
  const api = fs.readFileSync(path.join(ROOT, "api.js"), "utf8");

  expect("admin.html loads DataTables from a CDN", () => {
    assert.ok(/https:\/\/cdn[^"']+datatables/.test(html), "datatables CDN url missing");
  });
  expect("admin.html loads Bootstrap Icons from a CDN", () => {
    assert.ok(/https:\/\/cdn[^"']+bootstrap-icons/.test(html), "bootstrap-icons CDN url missing");
  });
  expect("admin.html loads SweetAlert2 from a CDN", () => {
    assert.ok(/https:\/\/cdn[^"']+sweetalert2/.test(html), "sweetalert2 CDN url missing");
  });
  expect("admin.html loads Chart.js from a CDN", () => {
    assert.ok(/https:\/\/cdn[^"']+chart\.js/.test(html), "chart.js CDN url missing");
  });
  expect("DataTables instance is created for provider/model/mcp/db grids", () => {
    const inits = (html.match(/DataTable\(/g) || []).length;
    assert.ok(inits >= 4, "DataTable( init count=" + inits);
    ["#providerGrid", "#modelGrid", "#mcpServerTable", "#dbTableGrid"].forEach((id) => {
      assert.ok(html.includes(id), "missing grid " + id);
    });
  });
  expect("model and provider search inputs exist", () => {
    assert.ok(html.includes("id=\"modelSearch\""), "modelSearch missing");
    assert.ok(html.includes("id=\"providerSearch\""), "providerSearch missing");
    assert.ok(html.includes("id=\"providerTypeFilter\""), "providerTypeFilter missing");
  });
  expect("all MCP calls go through /api/admin/mcp-servers", () => {
    assert.ok(html.includes("/api/admin/mcp-servers"), "mcp route missing");
    assert.ok(html.includes("openAddMcpModal"), "Add MCP modal missing");
  });
  expect("database page calls the separate /api/admin/db module", () => {
    ["/api/admin/db/tables", "/api/admin/db/export", "/api/admin/db/import", "/api/admin/db/backup"].forEach((r) => {
      assert.ok(html.includes(r), "missing " + r);
    });
    assert.ok(fs.existsSync(path.join(ROOT, "lib", "admin-db-tools.js")), "lib/admin-db-tools.js missing");
  });
  expect("api.js mounts the MCP registry and DB admin modules", () => {
    assert.ok(api.includes('require("./lib/mcp-servers")'), "mcp module not mounted");
    assert.ok(api.includes('require("./lib/admin-db-tools")'), "db module not mounted");
    assert.ok(!api.includes("./lib/admin-mcp-servers"), "admin-named MCP module still mounted");
    ["api.js", "lib/admin-routes.js", "lib/mcp-servers.js", "lib/admin-db-tools.js"].forEach((file) => {
      const out = spawnSync(process.execPath, ["--check", path.join(ROOT, file)], { encoding: "utf8" });
      assert.strictEqual(out.status, 0, file + " syntax: " + (out.stderr || "").slice(0, 200));
    });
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

  const providerStub = await startProviderStub(["alpha", "beta"]);
  const mcpStub = await startMcpStub(MCP_TOKEN);
  const stubBase = "http://127.0.0.1:" + providerStub.port + "/v1";
  const mcpUrl = "http://127.0.0.1:" + mcpStub.port + "/mcp";
  const deadPort = await freePort();
  const deadBase = "http://127.0.0.1:" + deadPort + "/v1";

  const emptyMcpConfig = path.join(TMP, "servers.json");
  fs.writeFileSync(emptyMcpConfig, JSON.stringify({ servers: [] }));
  const clientsFile = path.join(TMP, "mcp-clients.json");
  fs.writeFileSync(clientsFile, JSON.stringify({ servers: [] }));

  const port = await freePort();
  const env = Object.assign({}, process.env, {
    PORT: String(port),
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
      fail("isolated gateway healthy", "no /health\n" + output.slice(-2000));
      return;
    }
    pass("isolated gateway healthy", "port " + port);

    const page = await httpText(port, "/admin/zombie", "GET", null, 10000);
    assert.strictEqual(page.status, 200, "panel page status=" + page.status);
    const setCookie = String(page.headers["set-cookie"] || "");
    assert.ok(setCookie.startsWith("zc_panel="), "panel cookie missing");
    auth.cookie = setCookie.split(";")[0];
    pass("panel session cookie established");
    expect("admin.html is served by the gateway", () => {
      assert.ok(page.text.includes("bootstrap-icons"), "served page is not public/admin.html");
    });

    const json = (requestPath, method, body, headers) =>
      httpJson(port, requestPath, method, body, 30000, headers || auth);

    // ── Providers: save + sync + toggles ──────────────────────
    await expectAsync("provider save stores a DB-managed provider", async () => {
      const res = await json("/api/admin/providers", "POST", {
        action: "save",
        id: "custom_91",
        name: "Stub Provider",
        type: "openai",
        baseUrl: stubBase,
        apiKey: "stub-key",
        models: "alpha,beta",
        enabled: true,
        priority: 1,
      });
      assert.strictEqual(res.status, 200, "status=" + res.status + " " + res.text.slice(0, 240));
      assert.ok(res.json && res.json.ok, "save not ok: " + res.text.slice(0, 200));
    });

    await expectAsync("sync stores the runtime provider's new model", async () => {
      providerStub.state.models.push("gamma");
      const res = await json("/api/admin/providers", "POST", { action: "sync", id: "custom_91" });
      assert.strictEqual(res.status, 200, "status=" + res.status + " " + res.text.slice(0, 240));
      const result = res.json.results.custom_91;
      assert.ok(result && result.ok, JSON.stringify(res.json).slice(0, 240));
      assert.ok(result.added.includes("gamma"), "gamma not reported as added");
      const db = new DatabaseSync(dbPath);
      try {
        db.exec("PRAGMA busy_timeout = 3000");
        const row = db.prepare("SELECT models FROM providers WHERE id = 'custom_91'").get();
        assert.ok(String(row.models).includes("gamma"), "providers.models missing gamma");
        const model = db
          .prepare("SELECT enabled FROM models WHERE provider = 'custom_91' AND name = 'gamma'")
          .get();
        assert.ok(model, "models row missing gamma");
      } finally {
        db.close();
      }
      pass("sync-runtime-complete", "added=" + result.added.join(","));
    });

    await expectAsync("model on/off persists and is visible", async () => {
      const off = await json("/api/admin/models", "POST", { provider: "custom_91", name: "gamma", enabled: false });
      assert.strictEqual(off.status, 200, "off status=" + off.status + " " + off.text.slice(0, 200));
      let list = await json("/api/admin/providers", "GET");
      let provider = (list.json.providers || []).find((p) => p.id === "custom_91");
      let state = (provider.modelStates || []).find((m) => m.name === "gamma");
      assert.strictEqual(state.enabled, false, "gamma still enabled");
      const on = await json("/api/admin/models", "POST", { provider: "custom_91", name: "gamma", enabled: true });
      assert.strictEqual(on.status, 200);
      list = await json("/api/admin/providers", "GET");
      provider = (list.json.providers || []).find((p) => p.id === "custom_91");
      state = (provider.modelStates || []).find((m) => m.name === "gamma");
      assert.strictEqual(state.enabled, true, "gamma did not re-enable");
    });

    await expectAsync("provider on/off persists", async () => {
      const off = await json("/api/admin/providers", "POST", { action: "toggle", id: "custom_91", enabled: false });
      assert.strictEqual(off.status, 200, "off status=" + off.status + " " + off.text.slice(0, 200));
      let list = await json("/api/admin/providers", "GET");
      let row = (list.json.providers || []).find((p) => p.id === "custom_91");
      assert.strictEqual(row.enabled, false, "provider still enabled");
      const on = await json("/api/admin/providers", "POST", { action: "toggle", id: "custom_91", enabled: true });
      assert.strictEqual(on.status, 200);
      list = await json("/api/admin/providers", "GET");
      row = (list.json.providers || []).find((p) => p.id === "custom_91");
      assert.strictEqual(row.enabled, true, "provider did not re-enable");
      pass("toggle-ok", "provider + model switches persisted");
    });

    // ── Metrics ───────────────────────────────────────────────
    await expectAsync("metrics reports latency, ok/fail/401 and provider usage", async () => {
      const db = new DatabaseSync(dbPath);
      try {
        db.exec("PRAGMA busy_timeout = 3000");
        const insert = db.prepare(
          "INSERT INTO request_log (ts, path, model, provider, status, ok, elapsed_ms, total_tokens) VALUES (?,?,?,?,?,?,?,?)",
        );
        const now = Date.now();
        insert.run(now - 3000, "/v1/chat/completions", "stub-model-a", "custom_91", 200, 1, 120, 10);
        insert.run(now - 2000, "/v1/chat/completions", "stub-model-a", "custom_91", 200, 1, 300, 20);
        insert.run(now - 1000, "/v1/chat/completions", "stub-model-b", "custom_91", 500, 0, 900, 0);
        insert.run(now - 500, "/v1/chat/completions", "stub-model-b", "custom_91", 401, 0, 40, 0);
      } finally {
        db.close();
      }
      const res = await json("/api/admin/metrics?range=24h", "GET");
      assert.strictEqual(res.status, 200, "status=" + res.status + " " + res.text.slice(0, 240));
      const totals = res.json.totals || {};
      assert.strictEqual(totals.requests, 4, "requests=" + totals.requests);
      assert.strictEqual(totals.ok, 2, "ok=" + totals.ok);
      assert.strictEqual(totals.failed, 1, "failed=" + totals.failed);
      assert.strictEqual(totals.unauthorized, 1, "unauthorized=" + totals.unauthorized);
      assert.ok(totals.avg_ms > 0, "avg_ms missing");
      const model = (res.json.models || []).find((m) => m.model === "stub-model-a");
      assert.ok(model, "stub-model-a missing");
      assert.strictEqual(model.requests, 2);
      assert.strictEqual(model.avg_ms, 210);
      const provider = (res.json.providers || []).find((p) => p.provider === "custom_91");
      assert.ok(provider, "provider usage missing");
      assert.strictEqual(provider.requests, 4);
      assert.ok(provider.share > 0, "share missing");
      pass("metrics-ok", "requests=4 avg=210ms share=" + provider.share + "%");
    });

    // ── MCP registry ──────────────────────────────────────────
    await expectAsync("MCP test rejects a missing token", async () => {
      const res = await json("/api/admin/mcp-servers", "POST", { action: "test", url: mcpUrl, token: "" });
      assert.strictEqual(res.status, 502, "expected 502, got " + res.status + " " + res.text.slice(0, 160));
      assert.strictEqual(res.json.ok, false);
    });

    await expectAsync("MCP test passes with the token and saves the server", async () => {
      const test = await json("/api/admin/mcp-servers", "POST", {
        action: "test",
        url: mcpUrl,
        token: MCP_TOKEN,
        transport: "http",
      });
      assert.strictEqual(test.status, 200, "test status=" + test.status + " " + test.text.slice(0, 200));
      assert.strictEqual(test.json.ok, true);
      assert.strictEqual(test.json.count, 1, "tool count=" + test.json.count);

      const save = await json("/api/admin/mcp-servers", "POST", {
        action: "save",
        name: "mcp-stub",
        url: mcpUrl,
        token: MCP_TOKEN,
        transport: "http",
      });
      assert.strictEqual(save.status, 200, "save status=" + save.status + " " + save.text.slice(0, 240));
      assert.ok(save.json.server && save.json.server.status === "connected", "server not connected");

      const list = await json("/api/admin/mcp-servers", "GET");
      assert.strictEqual(list.status, 200);
      const row = (list.json.servers || []).find((s) => s.name === "mcp-stub");
      assert.ok(row, "saved MCP missing from list");
      assert.strictEqual(row.token, "stored");
      assert.ok(!JSON.stringify(list.json).includes(MCP_TOKEN), "plaintext token leaked in list");

      const db = new DatabaseSync(dbPath);
      try {
        db.exec("PRAGMA busy_timeout = 3000");
        const setting = db
          .prepare("SELECT value FROM settings WHERE key = 'remote_mcp_servers'")
          .get();
        assert.ok(setting && setting.value, "remote MCP setting missing");
        assert.ok(!String(setting.value).includes(MCP_TOKEN), "token stored in plaintext");
      } finally {
        db.close();
      }
    });

    await expectAsync("MCP toggle off then on changes runtime status", async () => {
      const off = await json("/api/admin/mcp-servers", "POST", { action: "toggle", name: "mcp-stub", enabled: false });
      assert.strictEqual(off.status, 200, "off status=" + off.status + " " + off.text.slice(0, 200));
      let list = await json("/api/admin/mcp-servers", "GET");
      let row = (list.json.servers || []).find((s) => s.name === "mcp-stub");
      assert.strictEqual(row.enabled, false, "still enabled");
      assert.strictEqual(row.status, "disabled");

      const on = await json("/api/admin/mcp-servers", "POST", { action: "toggle", name: "mcp-stub", enabled: true });
      assert.strictEqual(on.status, 200, "on status=" + on.status + " " + on.text.slice(0, 200));
      list = await json("/api/admin/mcp-servers", "GET");
      row = (list.json.servers || []).find((s) => s.name === "mcp-stub");
      assert.strictEqual(row.enabled, true, "still disabled");
      assert.strictEqual(row.status, "connected", "status=" + row.status);
      pass("mcp-add-ok", "test → save → toggle with encrypted token");
    });

    // ── Database tools ────────────────────────────────────────
    await expectAsync("db module lists, views, exports, imports and backs up", async () => {
      const tables = await json("/api/admin/db/tables", "GET");
      assert.strictEqual(tables.status, 200, "tables status=" + tables.status);
      const names = (tables.json.tables || []).map((t) => t.name);
      assert.ok(names.includes("request_log"), "request_log missing");
      assert.ok(names.includes("providers"), "providers missing");

      const view = await json("/api/admin/db/table?name=request_log&limit=10&offset=0", "GET");
      assert.strictEqual(view.status, 200, "view status=" + view.status);
      assert.strictEqual(view.json.total, 4, "view total=" + view.json.total);
      assert.ok(Array.isArray(view.json.columns) && view.json.columns.length > 3, "columns missing");

      const exportRes = await httpText(port, "/api/admin/db/export?table=request_log", "GET", null, 15000, auth);
      assert.strictEqual(exportRes.status, 200, "export status=" + exportRes.status);
      const exported = JSON.parse(exportRes.text);
      assert.ok(exported.tables.request_log.rows.length >= 4, "exported rows missing");
      assert.ok(/attachment; filename="/.test(String(exportRes.headers["content-disposition"] || "")), "download header missing");

      const backup = await json("/api/admin/db/backup", "POST");
      assert.strictEqual(backup.status, 200, "backup status=" + backup.status + " " + backup.text.slice(0, 200));
      const backupFile = path.join(dataDir, "backups", backup.json.file);
      assert.ok(fs.existsSync(backupFile), "backup file missing");
      assert.ok(fs.statSync(backupFile).size > 0, "backup file empty");

      const imported = await json("/api/admin/db/import", "POST", {
        tables: { settings: [{ key: "admin_import_probe", value: "ok", updated_at: Date.now() }] },
      });
      assert.strictEqual(imported.status, 200, "import status=" + imported.status + " " + imported.text.slice(0, 200));
      assert.strictEqual(imported.json.inserted, 1, "inserted=" + imported.json.inserted);
      const probe = await json("/api/admin/db/table?name=settings&q=admin_import_probe", "GET");
      assert.strictEqual(probe.json.total, 1, "imported row not visible");
      pass("db-tools-ok", "tables, view, export, import, backup");
    });

    await expectAsync("db and mcp routes reject an unauthenticated caller", async () => {
      const noAuth = { "Content-Type": "application/json" };
      const dbRes = await json("/api/admin/db/tables", "GET", null, noAuth);
      assert.strictEqual(dbRes.status, 401, "db status=" + dbRes.status);
      const mcpRes = await json("/api/admin/mcp-servers", "GET", null, noAuth);
      assert.strictEqual(mcpRes.status, 401, "mcp status=" + mcpRes.status);
    });
  } finally {
    try {
      child.kill("SIGTERM");
    } catch (_) {
      /* already gone */
    }
    providerStub.close();
    mcpStub.close();
  }
}

(async () => {
  console.log("=== static gate ===");
  staticChecks();
  console.log("=== live gate ===");
  await liveCheck();
  console.log("");
  console.log("passed=" + passed + " failed=" + failed);
  if (failed === 0) console.log("ADMIN_PANEL_OPS_OK");
  process.exit(failed === 0 ? 0 : 1);
})().catch((error) => {
  console.error("FATAL", error && error.stack ? error.stack : error);
  process.exit(1);
});
