"use strict";

/**
 * tests/projects-live-20261207.js — live proof for the projects layer.
 *
 * Steps against the running gateway:
 *   1. mint a panel cookie (GET /admin/zombie)
 *   2. create a project with the admin credential + cookie
 *   3. MCP initialize with X-MCP-Client-Dir = that project; the negotiated
 *      working_dir must be the project path
 *   4. tools/call get_working_dir in that session returns the same path
 *   5. reconnect with the same client name; the new transport gets a new id,
 *      a stale DELETE for the old id must not kill it, and session_log links
 *      the new row to the old one (replaces + workspace_id)
 *   6. /health carries the named ledger and a fresh uptime
 *   7. DELETE the project row (files stay)
 *
 * Run: node tests/projects-live-20261207.js
 * Prints PROJECTS_LIVE_OK ... fresh=yes only when every step passes.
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
          payload
            ? { "content-length": Buffer.byteLength(payload) }
            : {},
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

function initBody(name, id, projectPath) {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      clientInfo: { name, version: "1.0.0" },
    },
  };
}

function toolCallBody(name, args, id) {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  };
}

(async () => {
  const token = process.env.ADMIN_TOKEN || readEnvValue("ADMIN_TOKEN");
  assert.ok(token, "ADMIN_TOKEN is available (env or .env)");

  const adminHeaders = { "x-admin-token": token };

  // 0. server is up
  const health0 = await request("GET", "/health", null, adminHeaders);
  assert.strictEqual(health0.status, 200, "GET /health");
  assert.ok(health0.json && health0.json.healthy === true, "health.healthy");
  const uptime = Number(health0.json.uptime) || 0;

  // 1. panel cookie
  const panel = await request("GET", "/admin/zombie", null, adminHeaders);
  assert.strictEqual(panel.status, 200, "GET /admin/zombie");
  const setCookie = String(panel.headers["set-cookie"] || "");
  assert.ok(setCookie.includes("zc_panel="), "panel session cookie minted");
  const cookie = setCookie.split(";")[0];
  const panelHeaders = Object.assign({ cookie }, adminHeaders);

  // 2. create a project
  const projectName = "zc-live-" + Date.now();
  const created = await request(
    "POST",
    "/api/projects",
    { name: projectName, user_id: 0, description: "live projects test" },
    panelHeaders,
  );
  assert.strictEqual(created.status, 201, "POST /api/projects -> 201: " + created.text.slice(0, 200));
  const project = created.json && created.json.project;
  assert.ok(project && project.id, "project row returned");
  assert.ok(
    project.path.startsWith(path.join(ROOT, "workspaces") + path.sep),
    "project path lives under workspaces/",
  );
  assert.ok(fs.statSync(project.path).isDirectory(), "project directory exists");

  // 2b. list sees the row (PROJECT_LISTED) and the owner scoping is applied
  const listed = await request("GET", "/api/projects", null, panelHeaders);
  assert.strictEqual(listed.status, 200, "GET /api/projects");
  assert.ok(
    (listed.json.projects || []).some((p) => p.id === project.id),
    "created project is listed",
  );

  // 2c. browser binding: /v1/chat/completions with X-Project-Id binds the
  // chat session to the project path before the model is resolved, so an
  // unknown model still proves the workspace switch (and logs PROJECT_BOUND).
  const probeSession = "probe-" + Date.now();
  const boundChat = await request(
    "POST",
    "/v1/chat/completions",
    { model: "__project_probe__", messages: [{ role: "user", content: "x" }] },
    Object.assign({}, panelHeaders, {
      "x-project-id": project.id,
      "x-session-id": probeSession,
    }),
  );
  assert.strictEqual(boundChat.status, 400, "unknown model still resolves the project first");

  // 3. MCP initialize bound to the project
  const mcpHeaders = {
    authorization: "Bearer " + token,
    "x-mcp-client-dir": project.path,
  };
  const initA = await request("POST", "/mcp", initBody("zc-projects-live", 1), mcpHeaders);
  assert.strictEqual(initA.status, 200, "initialize A status: " + initA.text.slice(0, 200));
  const sidA = String(initA.headers["mcp-session-id"] || "");
  assert.ok(sidA, "initialize A returns Mcp-Session-Id");
  const workingA =
    initA.json && initA.json.result && initA.json.result.serverInfo
      ? initA.json.result.serverInfo.working_dir
      : "";
  assert.strictEqual(workingA, project.path, "initialize working_dir = project path");

  // 4. tool call inside the bound session
  const callA = await request(
    "POST",
    "/mcp",
    toolCallBody("get_working_dir", { session_id: sidA }, 2),
    Object.assign({ "mcp-session-id": sidA, "mcp-protocol-version": "2025-11-25" }, mcpHeaders),
  );
  assert.strictEqual(callA.status, 200, "tools/call A status");
  const textA =
    callA.json && callA.json.result && callA.json.result.content
      ? callA.json.result.content[0].text
      : "";
  assert.strictEqual(textA, project.path, "get_working_dir returns the project path");

  // The chat-bound probe session must resolve to the same project workspace.
  const callProbe = await request(
    "POST",
    "/mcp",
    toolCallBody("get_working_dir", { session_id: probeSession }, 9),
    Object.assign({ "mcp-session-id": sidA, "mcp-protocol-version": "2025-11-25" }, mcpHeaders),
  );
  const textProbe =
    callProbe.json && callProbe.json.result && callProbe.json.result.content
      ? callProbe.json.result.content[0].text
      : "";
  assert.strictEqual(textProbe, project.path, "X-Project-Id chat session resolves to the project");

  // 5. reconnect with the same client name
  const initB = await request("POST", "/mcp", initBody("zc-projects-live", 3), mcpHeaders);
  assert.strictEqual(initB.status, 200, "initialize B status");
  const sidB = String(initB.headers["mcp-session-id"] || "");
  assert.ok(sidB && sidB !== sidA, "reconnect gets a new transport id");

  const staleDelete = await request(
    "DELETE",
    "/mcp",
    null,
    Object.assign({ "mcp-session-id": sidA }, mcpHeaders),
  );
  assert.ok(
    [200, 202, 204, 404].includes(staleDelete.status),
    "stale DELETE answered safely: " + staleDelete.status,
  );
  // 404 means the stale id was already gone; either way the live check below
  // proves the new transport survived the stale DELETE.

  const callB = await request(
    "POST",
    "/mcp",
    toolCallBody("get_working_dir", { session_id: sidB }, 4),
    Object.assign({ "mcp-session-id": sidB, "mcp-protocol-version": "2025-11-25" }, mcpHeaders),
  );
  assert.strictEqual(callB.status, 200, "new transport still alive after stale DELETE");
  const textB =
    callB.json && callB.json.result && callB.json.result.content
      ? callB.json.result.content[0].text
      : "";
  assert.strictEqual(textB, project.path, "new transport keeps the project workspace");

  // session_log chain
  const dbPath =
    process.env.DB_SQLITE_PATH && fs.existsSync(process.env.DB_SQLITE_PATH)
      ? process.env.DB_SQLITE_PATH
      : path.join(ROOT, "data", "models.db");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rowB = db.prepare("SELECT * FROM session_log WHERE id = ?").get(sidB);
  db.close();
  assert.ok(rowB, "session_log has the reconnected row");
  assert.strictEqual(rowB.replaces, sidA, "reconnected row points at the old id");
  assert.ok(rowB.workspace_id, "reconnected row carries a workspace_id");

  // 6. /health ledger
  const health1 = await request("GET", "/health", null, adminHeaders);
  assert.strictEqual(health1.status, 200, "GET /health after bind");
  const health = health1.json || {};
  assert.ok(health.ledger, "/health has the named ledger");
  assert.ok(
    Number(health.ledger.durable_sessions) >= 2,
    "ledger.durable_sessions counts session_log rows",
  );
  assert.ok(
    Number(health.ledger.live_transports) >= 1,
    "ledger.live_transports counts the open transport",
  );
  assert.strictEqual(health.ledger.durable_source, "sqlite:session_log", "ledger source");
  const fresh = Number(health.uptime) < 900 ? "yes" : "no";
  assert.strictEqual(fresh, "yes", "server was restarted for this verification");

  // 7. delete the project row
  const removed = await request(
    "DELETE",
    "/api/projects/" + encodeURIComponent(project.id),
    null,
    panelHeaders,
  );
  assert.strictEqual(removed.status, 200, "DELETE /api/projects/:id");
  assert.strictEqual(removed.json.ok, true, "delete acknowledged");
  assert.ok(fs.existsSync(project.path), "project files stay after the row is deleted");
  // The test owns this fixture: remove it after proving the keep-files rule.
  fs.rmSync(project.path, { recursive: true, force: true });

  console.log(
    "PROJECTS_LIVE_OK project=" +
      project.id +
      " session=" +
      sidB +
      " fresh=" +
      fresh +
      " durable=" +
      health.ledger.durable_sessions,
  );
})().catch((err) => {
  console.error(
    "PROJECTS_LIVE_FAIL " + (err && err.message ? err.message : String(err)),
  );
  process.exit(1);
});
