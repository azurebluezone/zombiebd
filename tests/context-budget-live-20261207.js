"use strict";

/**
 * tests/context-budget-live-20261207.js — live proof for the heartbeat fix.
 *
 * 1. initialize a real MCP session (no roots) -> the server binds the session
 *    dir and increments the live connection count.
 * 2. GET /health -> sessions_active must be at least sessions_live, and the
 *    same number must be non-zero.
 * 3. tools/call get_working_dir with the session header -> the session's own
 *    working dir comes back.
 *
 * Run: node tests/context-budget-live-20261207.js
 * Prints CONTEXT_BUDGET_LIVE_OK only when every step passes.
 */

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");

function readEnvValue(key) {
  try {
    const text = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && m[1] === key) return m[2].replace(/^["']|["']$/g, "");
    }
  } catch (_) {
    /* .env is optional */
  }
  return "";
}

function request(method, urlPath, body, headers) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : "";
    const req = http.request(
      {
        host: "127.0.0.1",
        port: Number(process.env.PORT || readEnvValue("PORT") || 5050),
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
            /* non-JSON stays null */
          }
          resolve({ status: res.statusCode, headers: res.headers, json });
        });
      },
    );
    req.on("error", reject);
    req.setTimeout(15000, () => req.destroy(new Error("request timeout")));
    if (payload) req.write(payload);
    req.end();
  });
}

(async () => {
  const name = "zc-context-live-" + process.pid;
  const init = await request("POST", "/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      clientInfo: { name, version: "3.2.1" },
    },
  });
  assert.strictEqual(init.status, 200, "initialize HTTP status");
  const sessionId = String(init.headers["mcp-session-id"] || "");
  assert.ok(sessionId.startsWith("zc-"), "initialize returned a session id");

  const health = await request("GET", "/health");
  assert.strictEqual(health.status, 200, "/health HTTP status");
  const h = health.json || {};
  assert.ok(
    typeof h.sessions_active === "number",
    "/health is missing sessions_active",
  );
  assert.ok(h.sessions_active >= 1, "sessions_active stayed 0 with a live client");
  assert.ok(h.sessions_live >= 1, "sessions_live stayed 0 with a live client");
  assert.ok(
    h.sessions_active >= h.sessions_live,
    "sessions_active is lower than sessions_live",
  );

  const call = await request(
    "POST",
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_working_dir", arguments: {} },
    },
    { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-11-25" },
  );
  assert.strictEqual(call.status, 200, "tools/call HTTP status");
  const workingDir =
    call.json &&
    call.json.result &&
    (call.json.result.working_dir ||
      (call.json.result.content && call.json.result.content[0] &&
        call.json.result.content[0].text));
  assert.strictEqual(workingDir, ROOT, "session working dir is not the checkout root");

  console.log(
    "CONTEXT_BUDGET_LIVE_OK sessions_active=" +
      h.sessions_active +
      " sessions_live=" +
      h.sessions_live +
      " session=" +
      sessionId.slice(0, 20),
  );
})().catch((err) => {
  console.error(
    "CONTEXT_BUDGET_LIVE_FAIL " +
      (err && err.message ? err.message : String(err)),
  );
  process.exit(1);
});
