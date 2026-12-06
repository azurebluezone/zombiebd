#!/usr/bin/env node
"use strict";

/**
 * tests/admin-runtime-logs-check.js
 *
 * Proves the admin Runtime Logs feature against a real isolated gateway:
 *
 *   1. /api/admin/logs rejects a request without the admin credential and
 *      panel-session cookie.
 *   2. A request sent with X-Request-Id gets that id echoed and written to
 *      logs/zc.jsonl together with a REQUEST_DONE summary line.
 *   3. /api/admin/logs returns the request, and status=fail returns only
 *      failed entries.
 *   4. /api/admin/logs/trace returns every line carrying that request id.
 *   5. request_log rows with req_id are read back by the same endpoints.
 *   6. public/admin.html calls the real endpoint, exposes ok/fail filters,
 *      live polling and a trace panel, and no longer renders /api/config as
 *      logs.
 *
 * Prints ADMIN_RUNTIME_LOGS_OK only when every stage passes.
 */

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join("/tmp/opencode", "admin-runtime-logs-" + process.pid);
const ADMIN_TOKEN = "admin-runtime-logs-token";
const REQ_ID = "trace-e2e-1234";
const DB_REQ_ID = "trace-db-5678";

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

async function step(name, fn) {
  try {
    await fn();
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
        timeout: timeoutMs || 15000,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode || 0, headers: res.headers, text }),
        );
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

/**
 * Create the pre-req_id request_log schema, exactly like an older install.
 * The gateway must ALTER the column in at boot; an index created before the
 * column exists aborts the whole DDL batch with "no such column: req_id".
 */
function createLegacyRequestLog(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE request_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        path TEXT,
        session_id TEXT,
        editor TEXT,
        agent TEXT,
        model TEXT,
        provider TEXT,
        upstream_provider TEXT,
        status INTEGER,
        ok INTEGER DEFAULT 1,
        elapsed_ms INTEGER DEFAULT 0,
        swap_count INTEGER DEFAULT 0,
        domain TEXT,
        prompt_tokens INTEGER DEFAULT 0,
        completion_tokens INTEGER DEFAULT 0,
        total_tokens INTEGER DEFAULT 0
      );
    `);
    return true;
  } finally {
    try {
      db.close();
    } catch (_) {
      /* already closed */
    }
  }
}

/**
 * Insert one request_log row exactly as recordRequestLog writes it, so the
 * admin read path (req_id link, ok flag, status filter) is exercised with a
 * real SQLite row. The write path itself is covered by the gateway's own
 * REQUEST_DONE lines and the request logger's existing check.
 */
function seedRequestRow(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(
      `INSERT INTO request_log
         (ts, req_id, path, status, ok, elapsed_ms, agent, model, provider, total_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      Date.now(),
      DB_REQ_ID,
      "/v1/chat/completions",
      502,
      0,
      37,
      "mission",
      "stub-model",
      "stub",
      12,
    );
    return true;
  } finally {
    try {
      db.close();
    } catch (_) {
      /* already closed */
    }
  }
}

async function main() {
  fs.rmSync(TMP, { recursive: true, force: true });
  const dataDir = path.join(TMP, "data");
  const logDir = path.join(TMP, "logs");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const dbPath = path.join(dataDir, "models.db");
  const port = await freePort();
  createLegacyRequestLog(dbPath);

  const env = Object.assign({}, process.env, {
    PORT: String(port),
    GRPC: "0",
    HTTPS_PORT: "0",
    UDS_PORT: "0",
    UDS_OPENAI: "0",
    APP_ROOT: TMP,
    DATA_DIR: dataDir,
    LOG_DIR: logDir,
    // zc-log resolves its own file; point it at the isolated directory so the
    // check never reads or writes the developer's real logs/zc.jsonl.
    ZC_LOG_DIR: logDir,
    DB_SQLITE_PATH: dbPath,
    DB_BOOTSTRAP: "1",
    UDS: path.join(TMP, "mcp.sock"),
    ADMIN_TOKEN,
    ADMIN_ALLOW_UNAUTHENTICATED: "false",
    OPENCODE_ENABLED: "false",
    BRIDGE_ENABLED: "0",
    NORMALIZER_AUTORUN: "0",
    PUSHER_ENABLED: "false",
    EXTERNAL_MCP_CONFIG: path.join(TMP, "servers.json"),
    EXTERNAL_MCP_URLS: "",
    MCP_CLIENTS_FILE: path.join(TMP, "mcp-clients.json"),
    GROQ_BASE: "http://127.0.0.1:9",
    GEMINI_BASE: "http://127.0.0.1:9",
    OLLAMA_BASE: "http://127.0.0.1:9",
    OLLAMA_CLOUD_BASE: "http://127.0.0.1:9",
  });
  fs.writeFileSync(env.EXTERNAL_MCP_CONFIG, JSON.stringify({ servers: [] }));
  fs.writeFileSync(env.MCP_CLIENTS_FILE, JSON.stringify({ servers: [] }));

  const child = spawn(process.execPath, [path.join(ROOT, "api.js")], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk.toString()));
  child.stderr.on("data", (chunk) => (output += chunk.toString()));

  const state = { auth: null };

  try {
    const healthy = await waitHealth(port, 60000);
    if (!healthy) {
      fail("isolated gateway healthy", "no /health\n" + output.slice(-2000));
      return;
    }
    pass("isolated gateway healthy", "port " + port);

    await step("legacy request_log migrated with req_id", async () => {
      const db = new DatabaseSync(dbPath);
      try {
        const columns = db.prepare("PRAGMA table_info(request_log)").all().map((c) => c.name);
        assert.ok(columns.includes("req_id"), "req_id column missing after boot");
      } finally {
        try {
          db.close();
        } catch (_) {
          /* already closed */
        }
      }
    });

    await step("panel session cookie established", async () => {
      const page = await httpText(port, "/admin/zombie", "GET", null, 10000);
      assert.strictEqual(page.status, 200, "panel page status=" + page.status);
      const setCookie = String(page.headers["set-cookie"] || "");
      assert.ok(setCookie.startsWith("zc_panel="), "panel cookie missing");
      state.auth = { "x-admin-token": ADMIN_TOKEN, cookie: setCookie.split(";")[0] };
      assert.ok(page.text.includes("bootstrap-icons"), "served page is not public/admin.html");
    });

    await step("admin logs API rejects an anonymous request", async () => {
      const res = await httpJson(port, "/api/admin/logs", "GET");
      assert.strictEqual(res.status, 401, "status=" + res.status);
    });

    await step("X-Request-Id is accepted and echoed", async () => {
      const res = await httpText(port, "/health", "GET", null, 10000, {
        "x-request-id": REQ_ID,
      });
      assert.strictEqual(res.status, 200, "health status=" + res.status);
      assert.strictEqual(
        String(res.headers["x-request-id"] || ""),
        REQ_ID,
        "echoed id=" + res.headers["x-request-id"],
      );
    });

    await step("req_id present in zc.jsonl with REQUEST_DONE", async () => {
      const zcFile = path.join(logDir, "zc.jsonl");
      assert.ok(fs.existsSync(zcFile), "zc.jsonl missing");
      const text = fs.readFileSync(zcFile, "utf8");
      assert.ok(
        text.includes('"req_id":"' + REQ_ID + '"'),
        "req_id missing from zc.jsonl",
      );
      assert.ok(text.includes("REQUEST_DONE"), "REQUEST_DONE summary missing");
    });

    await step("admin logs API returns the traced request", async () => {
      const res = await httpJson(port, "/api/admin/logs?limit=200", "GET", null, 15000, state.auth);
      assert.strictEqual(res.status, 200, "status=" + res.status + " " + res.text.slice(0, 200));
      assert.ok(res.json && res.json.ok, "logs not ok");
      const entry = (res.json.logs || []).find(
        (item) => item.req_id === REQ_ID && item.event === "REQUEST_DONE",
      );
      assert.ok(entry, "REQUEST_DONE for " + REQ_ID + " not returned");
      assert.strictEqual(Number(entry.status), 200, "entry status=" + entry.status);
      assert.strictEqual(entry.ok, true, "entry marked failed");
      assert.ok(res.json.stats && res.json.stats.logs >= 1, "stats.logs empty");
    });

    await step("status=fail returns only failed entries", async () => {
      const res = await httpJson(
        port,
        "/api/admin/logs?status=fail&limit=200",
        "GET",
        null,
        15000,
        state.auth,
      );
      assert.strictEqual(res.status, 200, "status=" + res.status);
      assert.ok(res.json && Array.isArray(res.json.logs), "logs array missing");
      assert.ok(
        res.json.logs.length >= 1,
        "no failed line: the anonymous 401 request was not logged",
      );
      for (const item of res.json.logs) {
        assert.strictEqual(item.ok, false, "non-failed line: " + JSON.stringify(item).slice(0, 160));
      }
      for (const item of res.json.requests || []) {
        assert.strictEqual(item.ok, false, "non-failed request row in status=fail");
      }
    });

    await step("trace matches request " + REQ_ID, async () => {
      const res = await httpJson(
        port,
        "/api/admin/logs/trace?req=" + encodeURIComponent(REQ_ID),
        "GET",
        null,
        15000,
        state.auth,
      );
      assert.strictEqual(res.status, 200, "status=" + res.status);
      assert.ok(res.json && res.json.ok, "trace not ok");
      assert.strictEqual(res.json.req_id, REQ_ID, "trace req_id mismatch");
      const lines = res.json.logs || [];
      assert.ok(lines.length >= 1, "trace returned no runtime lines");
      const healthLine = lines.find(
        (item) => item.req_id === REQ_ID && Number(item.status) === 200,
      );
      assert.ok(healthLine, "trace has no /health line with the request id");
      for (const item of lines) {
        assert.strictEqual(item.req_id, REQ_ID, "foreign line in trace");
      }
    });

    await step("trace requires a req id", async () => {
      const res = await httpJson(port, "/api/admin/logs/trace", "GET", null, 10000, state.auth);
      assert.strictEqual(res.status, 400, "status=" + res.status);
    });

    await step("request_log rows with req_id are read back", async () => {
      const seeded = seedRequestRow(dbPath);
      assert.strictEqual(seeded, true, "seed failed");
      const rack = await httpJson(
        port,
        "/api/admin/logs?status=fail&q=" + DB_REQ_ID + "&limit=50",
        "GET",
        null,
        15000,
        state.auth,
      );
      assert.strictEqual(rack.status, 200, "rack status=" + rack.status);
      assert.strictEqual(rack.json.requests.length, 1, "seeded row not returned");
      assert.strictEqual(rack.json.requests[0].req_id, DB_REQ_ID, "req_id mismatch");
      assert.strictEqual(rack.json.requests[0].ok, false, "seeded row should be failed");
      const trace = await httpJson(
        port,
        "/api/admin/logs/trace?req=" + DB_REQ_ID,
        "GET",
        null,
        15000,
        state.auth,
      );
      assert.strictEqual(trace.status, 200, "trace status=" + trace.status);
      assert.strictEqual(trace.json.requests.length, 1, "trace missed the seeded row");
    });

    await step("admin.html uses the real rack, filters, live mode and trace", async () => {
      const html = fs.readFileSync(path.join(ROOT, "public", "admin.html"), "utf8");
      assert.ok(html.includes("/api/admin/logs"), "panel does not call the admin logs API");
      assert.ok(html.includes('id="logStatus"'), "ok/fail filter missing");
      assert.ok(html.includes("logLive"), "live polling missing");
      assert.ok(html.includes("traceRequest"), "trace panel missing");
      assert.ok(
        !html.includes("Display runtime config as log entries"),
        "config-as-logs fallback still present",
      );
    });
  } finally {
    try {
      child.kill("SIGTERM");
    } catch (_) {
      /* already gone */
    }
    await sleep(200);
    try {
      fs.rmSync(TMP, { recursive: true, force: true });
    } catch (_) {
      /* temp cleanup is best-effort */
    }
  }

  if (failed > 0) {
    console.log("ADMIN_RUNTIME_LOGS_FAILED " + failed + " of " + (passed + failed));
    process.exitCode = 1;
    return;
  }
  console.log("ADMIN_RUNTIME_LOGS_OK " + passed + " checks");
}

main().catch((error) => {
  console.error("SCRIPT ERROR:", error && error.stack ? error.stack : error);
  process.exitCode = 2;
});
