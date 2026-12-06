"use strict";

/**
 * tests/mcp-e2e-20261207.js — real end-to-end check against the running gateway.
 *
 * Proves, over the live HTTP listener:
 *   1. initialize negotiates protocol 2025-11-25 and returns Mcp-Session-Id.
 *   2. tools/list works on that session.
 *   3. GET /health reports healthy with the live/rows split.
 *   4. session_log has the session row with user_id and agent_id columns.
 *
 * Run: node tests/mcp-e2e-20261207.js
 * Prints MCP_E2E_OK only when every step passes.
 */

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");

function readEnvValue(key) {
  try {
    const text = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && m[1] === key) return m[2].replace(/^["']|["']$/g, "");
    }
  } catch (_) {
    /* .env is optional; defaults apply */
  }
  return "";
}

function request(port, method, urlPath, headers, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: urlPath,
        headers: Object.assign(
          {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          headers || {},
        ),
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(data);
          } catch (_) {
            /* non-JSON body stays null */
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: data,
            json,
          });
        });
      },
    );
    req.on("error", reject);
    req.setTimeout(10000, () => {
      req.destroy(new Error("request timeout"));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

(async () => {
  const port = Number(process.env.PORT || readEnvValue("PORT") || 5050);

  // 1. initialize — must negotiate the newest supported version.
  const init = await request(port, "POST", "/mcp", {}, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      clientInfo: { name: "zc-e2e", version: "1.0.0" },
      agent_id: "e2e-agent",
    },
  });
  assert.strictEqual(init.status, 200, "initialize HTTP status");
  assert.ok(init.json && init.json.result, "initialize result present");
  assert.strictEqual(
    init.headers["mcp-protocol-version"],
    "2025-11-25",
    "server must negotiate 2025-11-25",
  );
  const sessionId = init.headers["mcp-session-id"];
  assert.ok(sessionId, "Mcp-Session-Id header present");

  // 2. tools/list on the same session.
  const list = await request(
    port,
    "POST",
    "/mcp",
    {
      "mcp-protocol-version": "2025-11-25",
      "mcp-session-id": sessionId,
    },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
  );
  assert.strictEqual(list.status, 200, "tools/list HTTP status");
  const tools = list.json && list.json.result && list.json.result.tools;
  assert.ok(Array.isArray(tools) && tools.length > 0, "tools/list returns tools");

  // 3. /health exposes the thin-session split. sessions_rows counts the
  //    JSON transport ledger (sessions.json), which is 0 for an MCP-only
  //    client; the durable row lives in session_log and is checked below.
  const health = await request(port, "GET", "/health");
  assert.strictEqual(health.status, 200, "health HTTP status");
  assert.strictEqual(health.json && health.json.healthy, true, "health healthy");
  assert.ok(
    typeof health.json.sessions_rows === "number",
    "health reports sessions_rows",
  );
  assert.ok(
    typeof health.json.sessions_live === "number",
    "health reports sessions_live",
  );

  // 4. session_log row plus the per-user mapping columns.
  const dbPath = path.join(ROOT, "data", "models.db");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const cols = db
      .prepare("PRAGMA table_info(session_log)")
      .all()
      .map((c) => c.name);
    assert.ok(cols.includes("user_id"), "session_log.user_id column");
    assert.ok(cols.includes("agent_id"), "session_log.agent_id column");
    const row = db
      .prepare("SELECT * FROM session_log WHERE id = ?")
      .get(sessionId);
    assert.ok(row, "session_log row for the live session");
    assert.ok(
      Object.prototype.hasOwnProperty.call(row, "user_id"),
      "row carries user_id",
    );
    assert.ok(
      Object.prototype.hasOwnProperty.call(row, "agent_id"),
      "row carries agent_id",
    );
    assert.strictEqual(row.client_id, "zc-e2e", "client_id stored");
    assert.strictEqual(row.agent_id, "e2e-agent", "agent_id stored");
    assert.strictEqual(row.transport, "mcp", "transport stored");
    assert.ok(row.working_dir, "working_dir stored");
  } finally {
    db.close();
  }

  console.log(
    "MCP_E2E_OK protocol=2025-11-25 session=" +
      sessionId +
      " tools=" +
      tools.length,
  );
})().catch((err) => {
  console.error(
    "MCP_E2E_FAIL " + (err && err.message ? err.message : String(err)),
  );
  process.exit(1);
});
