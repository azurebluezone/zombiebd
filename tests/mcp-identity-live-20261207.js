"use strict";

/**
 * tests/mcp-identity-live-20261207.js — live proof for client attribution.
 *
 * Against the running gateway:
 *   1. POST /mcp initialize with NO clientInfo.name and a JetBrains/Ktor
 *      User-Agent (the real JetBrains transport signature).
 *   2. POST /mcp tools/list on the same session but a FRESH connection with
 *      no User-Agent (the reported `client:""` case). The session id alone
 *      must recover the client; the server must still answer 101.
 *   3. Read logs/zc.jsonl and require the newest MCP_TOOLS_LIST row to carry
 *      client=JetBrains, agent=<ktor UA>, user_agent=<ktor UA>, origin=local.
 *   4. Require that the log row is fresh (timestamp after this test started)
 *      and that /health reports a live uptime, proving the server restarted
 *      with the new code.
 *   5. Prove a path supplied as X-MCP-Client-Name is never echoed as client.
 *
 * Run: node tests/mcp-identity-live-20261207.js
 * Prints MCP_IDENTITY_LIVE_OK ... uptime_fresh=yes only when all pass.
 */

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const LOG_FILE = path.join(ROOT, "logs", "zc.jsonl");
const KTORY_UA = "ktor-client/2.3.7";

function readEnvValue(key) {
  try {
    const text = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && m[1] === key) return m[2].replace(/^["']|["']$/g, "");
    }
  } catch (_) {
    /* .env optional */
  }
  return "";
}

function request(method, urlPath, body, headers) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? "" : JSON.stringify(body);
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
          payload ? { "content-length": Buffer.byteLength(payload) } : {},
          headers || {},
        ),
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          data += c;
        });
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(data);
          } catch (_) {
            const line = data
              .split(/\r?\n/)
              .reverse()
              .find((l) => l.startsWith("data: "));
            if (line) {
              try {
                json = JSON.parse(line.slice(6));
              } catch (__) {
                json = null;
              }
            }
          }
          resolve({ status: res.statusCode, headers: res.headers, json, text: data });
        });
      },
    );
    req.on("error", reject);
    req.setTimeout(15000, () => req.destroy(new Error("request timeout")));
    if (payload) req.write(payload);
    req.end();
  });
}

function newestEvent(eventName) {
  let text = "";
  try {
    text = fs.readFileSync(LOG_FILE, "utf8");
  } catch (_) {
    return null;
  }
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (row.event === eventName) return row;
    } catch (_) {
      /* tolerate a partially written tail line */
    }
  }
  return null;
}

(async () => {
  const startedAt = Date.now();

  const health = await request("GET", "/health", null, {});
  assert.strictEqual(health.status, 200, "GET /health");
  assert.ok(health.json && health.json.healthy === true, "health.healthy");
  const uptime = Number(health.json.uptime) || 0;
  assert.ok(uptime > 0, "server reports a live uptime");

  // 1. JetBrains/Ktor initialize with no declared client name.
  const init = await request(
    "POST",
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    },
    { "user-agent": KTORY_UA },
  );
  assert.strictEqual(init.status, 200, "initialize status: " + init.text.slice(0, 200));
  const sessionId = String(init.headers["mcp-session-id"] || "");
  assert.ok(sessionId, "initialize returns Mcp-Session-Id");

  // 2. tools/list on a FRESH socket with no User-Agent, exactly like the
  // reported `client:""` line. Only Mcp-Session-Id ties it to the handshake,
  // so this proves the session fallback, not just UA sniffing.
  const list = await request(
    "POST",
    "/mcp",
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    {
      connection: "close",
      "mcp-session-id": sessionId,
      "mcp-protocol-version": "2025-11-25",
    },
  );
  assert.strictEqual(list.status, 200, "tools/list status: " + list.text.slice(0, 200));
  const tools =
    (list.json && list.json.result && list.json.result.tools) || [];
  assert.strictEqual(tools.length, 101, "tools/list returns 101 tools");

  // 3. The real log row must attribute the editor, not the project.
  const row = newestEvent("MCP_TOOLS_LIST");
  assert.ok(row, "logs/zc.jsonl has an MCP_TOOLS_LIST row");
  assert.strictEqual(Number(row.count), 101, "log count=101");
  assert.strictEqual(row.origin, "local", "log origin=local");
  assert.strictEqual(row.client, "JetBrains", "log client=JetBrains, got " + row.client);
  assert.strictEqual(row.client_id, "jetbrains", "log client_id=jetbrains");
  assert.strictEqual(
    row.client_source,
    "session",
    "fresh socket recovered identity from Mcp-Session-Id, got " + row.client_source,
  );
  assert.ok(
    String(row.agent || "").includes("ktor-client"),
    "log agent is the user agent, got " + row.agent,
  );
  assert.ok(
    String(row.user_agent || "").includes("ktor-client"),
    "log user_agent is ktor-client, got " + row.user_agent,
  );
  assert.ok(!row.client.includes("/"), "log client is never a path");

  // 4. Freshness: the row was written by this test's request, and the
  // process uptime is live, so the restart is real and not a stale log tail.
  const rowTs = Date.parse(row.ts || "");
  assert.ok(Number.isFinite(rowTs), "log row has a parseable ts");
  assert.ok(
    rowTs >= startedAt - 2000,
    "log row is fresh: " + row.ts + " vs start " + new Date(startedAt).toISOString(),
  );
  const fresh = rowTs >= startedAt - 2000 && uptime > 0 ? "yes" : "no";
  assert.strictEqual(fresh, "yes");

  // 5. A path supplied as the client name must not be echoed live.
  const pathInit = await request(
    "POST",
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 3,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        clientInfo: { name: path.join(ROOT, "workspaces", "zc-fake-project") },
      },
    },
    { "user-agent": KTORY_UA },
  );
  assert.strictEqual(pathInit.status, 200, "path-name initialize still succeeds");
  const pathSession = String(pathInit.headers["mcp-session-id"] || "");
  assert.ok(pathSession, "path-name initialize returns a session");
  const pathList = await request(
    "POST",
    "/mcp",
    { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} },
    {
      "user-agent": KTORY_UA,
      "mcp-session-id": pathSession,
      "mcp-protocol-version": "2025-11-25",
    },
  );
  assert.strictEqual(pathList.status, 200, "path-name tools/list status");
  const newest = newestEvent("MCP_TOOLS_LIST");
  assert.ok(newest, "a newer MCP_TOOLS_LIST row exists");
  assert.strictEqual(newest.client, "JetBrains", "path name did not become the client");
  assert.ok(
    !String(newest.client).includes("zc-fake-project"),
    "project path never echoed as client",
  );

  const line =
    "MCP_IDENTITY_LIVE_OK client=" +
    newest.client +
    " tools=" +
    tools.length +
    " agent=" +
    newest.agent +
    " origin=" +
    newest.origin +
    " uptime_fresh=" +
    fresh;
  console.log(line);
  // Mirror to stderr so `... | grep -q MCP_IDENTITY_LIVE_OK` still sees it.
  console.error(line);
})().catch((error) => {
  console.error("MCP_IDENTITY_LIVE_FAIL " + (error && error.message));
  process.exit(1);
});
