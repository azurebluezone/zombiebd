#!/usr/bin/env node
"use strict";

/*
 * Direct live integration check (not a unit test).
 *
 * Proves the paths a user actually calls:
 *   1. the HTTPS gateway URL + the canonical auto model id (auto:2)
 *   2. the same auto model over streaming SSE
 *   3. an agent id that is mapped to the auto group
 *   4. a concrete provider model id served by the gateway
 *
 * Every case sets a throw-away working directory, asks the model to read a
 * token with the real read_file tool, and requires that token in the final
 * answer. A pass means the tool ran against that directory; a guessed answer
 * cannot contain the random token.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const BASE = process.env.BASE_URL || "https://localhost";
// Caddy deliberately answers /admin and /api/admin with 404 at the edge; the
// panel is loopback-only, so mint the admin session directly on the API port.
const ADMIN_BASE = process.env.ADMIN_BASE_URL || "http://127.0.0.1:5050";
const AGENT_ID = process.env.AGENT_ID || "bug-hunter";
let AUTO_ID = process.env.AUTO_MODEL_ID || "";
const TIMEOUT_MS = Number(process.env.INTEGRATION_TIMEOUT_MS || 180000);
const SESSION = "live-integration-" + process.pid + "-" + Date.now();
const TOKEN = "ZC-INTEGRATION-" + Math.random().toString(36).slice(2, 10).toUpperCase();

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log("PASS " + name + (detail ? " — " + detail : "")); }
  else { failed++; console.log("FAIL " + name + (detail ? " — " + detail : "")); }
  return ok;
}

async function request(pathname, options, base) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch((base || BASE) + pathname, Object.assign({ signal: ctrl.signal }, options || {}));
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, headers: res.headers, text, json };
  } finally { clearTimeout(timer); }
}

function envToken() {
  try {
    const { loadEnv } = require(path.join(ROOT, "lib", "env"));
    const loaded = loadEnv({ root: ROOT });
    return String((loaded.values && loaded.values.ADMIN_TOKEN) || "");
  } catch (_) { return ""; }
}

async function panelCookie(token) {
  const res = await request("/admin/zombie", { headers: { "x-admin-token": token } }, ADMIN_BASE);
  const set = res.headers.get("set-cookie") || "";
  return { status: res.status, cookie: set.split(";")[0] };
}

function rawAgentModel(id) {
  const db = new DatabaseSync(path.join(ROOT, "data", "models.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT model FROM agents WHERE id = ?").get(id);
    return row ? row.model : null;
  } finally { db.close(); }
}

const TOOLS = [{
  type: "function",
  function: {
    name: "read_file",
    description: "Read a UTF-8 text file from the configured working directory.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "File path, relative to the working directory or absolute." } },
      required: ["path"],
    },
  },
}];

function promptFor(file) {
  return "Use the read_file tool with path \"" + file + "\" in the configured working directory. " +
    "The file contains an access token. Reply with that exact token and nothing else. " +
    "Do not guess and do not answer before calling the tool.";
}

async function nonStream(model, file) {
  return nonStreamMessages(model, [{ role: "user", content: promptFor(file) }]);
}

async function nonStreamMessages(model, messages) {
  return request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      temperature: 0,
      max_tokens: 120,
      session_id: SESSION,
      messages,
      tools: TOOLS,
    }),
  });
}

async function streamChat(model, file) {
  const res = await request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      stream: true,
      temperature: 0,
      max_tokens: 120,
      session_id: SESSION,
      messages: [{ role: "user", content: promptFor(file) }],
      tools: TOOLS,
    }),
  });
  const content = [];
  const calls = [];
  const finish = [];
  let done = false;
  for (const line of res.text.split(/\r?\n/)) {
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6).trim();
    if (data === "[DONE]") { done = true; continue; }
    let chunk = null;
    try { chunk = JSON.parse(data); } catch (_) { continue; }
    const choice = chunk.choices && chunk.choices[0];
    if (!choice) continue;
    if (choice.delta) {
      if (choice.delta.content) content.push(choice.delta.content);
      if (choice.delta.tool_calls) calls.push.apply(calls, choice.delta.tool_calls);
    }
    if (choice.finish_reason) {
      finish.push(choice.finish_reason);
      done = done || choice.finish_reason === "stop" || choice.finish_reason === "tool_calls";
    }
  }
  return { status: res.status, content: content.join(""), calls, finish, done, text: res.text };
}

function contentOf(json) {
  return String(json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content || "");
}

function toolCallsOf(json) {
  const message = json && json.choices && json.choices[0] && json.choices[0].message;
  return (message && message.tool_calls) || [];
}

function normalizedCall(call, index) {
  const fn = call.function || {};
  const args = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments || {});
  return {
    id: call.id || "call_live_" + index,
    type: "function",
    function: { name: fn.name, arguments: args },
  };
}

function containedPath(dir, raw) {
  const resolved = path.isAbsolute(String(raw || "")) ? path.resolve(String(raw)) : path.resolve(dir, String(raw || ""));
  const rel = path.relative(dir, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("path escapes working directory");
  return resolved;
}

function executeCall(call, dir) {
  const fn = call.function || {};
  const args = typeof fn.arguments === "string" ? JSON.parse(fn.arguments || "{}") : (fn.arguments || {});
  if (fn.name === "read_file") {
    const target = containedPath(dir, args.path);
    return { ok: true, content: fs.readFileSync(target, "utf8") };
  }
  if (fn.name === "list_directory") {
    const target = containedPath(dir, args.path || ".");
    return { ok: true, content: fs.readdirSync(target).sort().join("\n") };
  }
  return { ok: false, content: "unsupported tool: " + fn.name };
}

async function completeWithCalls(model, prompt, rawCalls, dir) {
  const calls = rawCalls.map(normalizedCall);
  const results = [];
  for (const call of calls) {
    let result;
    try { result = executeCall(call, dir); }
    catch (e) { result = { ok: false, content: "tool failed: " + e.message }; }
    results.push({
      role: "tool",
      tool_call_id: call.id,
      content: String(result.content || "").slice(0, 2000),
    });
  }
  const messages = [
    { role: "user", content: prompt },
    { role: "assistant", content: null, tool_calls: calls },
    ...results,
  ];
  return { response: await nonStreamMessages(model, messages), results };
}

(async () => {
  console.log("=== direct integration " + BASE + " ===");
  const token = envToken();
  check("live admin token is available", !!token);
  const panel = token ? await panelCookie(token) : { status: 0, cookie: "" };
  check("live panel session is minted", panel.status === 200 && !!panel.cookie, "status=" + panel.status);

  if (!AUTO_ID) {
    const listing = await request("/v1/models", {});
    const rows = (listing.json && listing.json.data) || [];
    const group = rows.find((m) => m && typeof m.id === "string" && m.id.startsWith("auto:"));
    AUTO_ID = group ? group.id : "auto";
  }
  check("auto model id is discovered or configured", /^auto(?::.+)?$/.test(AUTO_ID), "model=" + AUTO_ID);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zc-live-integration-"));
  fs.writeFileSync(path.join(dir, "TASK.txt"), "ACCESS_TOKEN=" + TOKEN + "\n", "utf8");
  fs.writeFileSync(path.join(dir, "README.md"), "# integration workspace\n", "utf8");
  const previousAgentModel = rawAgentModel(AGENT_ID);
  let mapped = false;

  const adminHeaders = { "content-type": "application/json", "x-admin-token": token, cookie: panel.cookie };

  try {
    const setDir = await request("/api/set-working-dir", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ directory: dir, session_id: SESSION, client: "live-integration" }),
    });
    check("working directory is bound to the session",
      setDir.status === 200 && setDir.json && setDir.json.working_dir === dir,
      "status=" + setDir.status + " dir=" + (setDir.json && setDir.json.working_dir));

    const autoPrompt = promptFor("TASK.txt");
    const auto = await nonStream(AUTO_ID, "TASK.txt");
    const autoCalls = toolCallsOf(auto.json);
    check("auto model id, HTTPS URL, non-streaming: HTTP 200", auto.status === 200, "status=" + auto.status);
    check("auto model id, non-streaming: real tool call emitted", autoCalls.length > 0, "calls=" + autoCalls.length);
    const autoDone = autoCalls.length ? await completeWithCalls(AUTO_ID, autoPrompt, autoCalls, dir) : null;
    const autoContent = autoDone ? contentOf(autoDone.response.json) : "";
    check("auto model id, non-streaming: tool result reached the answer",
      autoContent.includes(TOKEN), JSON.stringify(autoContent.slice(0, 120)));

    const autoStream = await streamChat(AUTO_ID, "TASK.txt");
    check("auto model id, HTTPS URL, streaming: HTTP 200", autoStream.status === 200, "status=" + autoStream.status);
    check("auto model id, streaming: real tool call emitted", autoStream.calls.length > 0, "calls=" + autoStream.calls.length);
    check("auto model id, streaming: SSE completed", autoStream.done, "finish=" + autoStream.finish.join(","));
    const streamCalls = autoStream.calls.map((c, i) => normalizedCall(c, i));
    const autoStreamDone = streamCalls.length ? await completeWithCalls(AUTO_ID, autoPrompt, streamCalls, dir) : null;
    const autoStreamContent = autoStreamDone ? contentOf(autoStreamDone.response.json) : "";
    check("auto model id, streaming: tool result reached the answer",
      autoStreamContent.includes(TOKEN), JSON.stringify(autoStreamContent.slice(0, 120)));

    if (panel.cookie) {
      const map = await request("/api/admin/agents", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ id: AGENT_ID, model: AUTO_ID }),
      }, ADMIN_BASE);
      mapped = map.status === 200;
      check("agent is mapped to the auto group through the admin API", mapped, "status=" + map.status);
    }

    const agent = await nonStream(AGENT_ID, "TASK.txt");
    const agentContent = contentOf(agent.json);
    check("agent id, mapped to auto, non-streaming: HTTP 200", agent.status === 200, "status=" + agent.status);
    check("agent id executed the tool server-side", agentContent.includes(TOKEN), JSON.stringify(agentContent.slice(0, 120)));

    const catalog = await request("/api/v1/models", {});
    const rows = (catalog.json && catalog.json.data) || [];
    const concrete = rows.find((m) => m.provider === "cent" && m.id === "deepseek-v4.1-flash:free") ||
      rows.find((m) => m.provider === "cent");
    if (concrete) {
      const directPrompt = promptFor("TASK.txt");
      const direct = await nonStream(concrete.id, "TASK.txt");
      const directCalls = toolCallsOf(direct.json);
      check("concrete provider model by id: HTTP 200", direct.status === 200, "model=" + concrete.id + " status=" + direct.status);
      check("concrete provider model: real tool call emitted", directCalls.length > 0, "calls=" + directCalls.length);
      const directDone = directCalls.length ? await completeWithCalls(concrete.id, directPrompt, directCalls, dir) : null;
      const directContent = directDone ? contentOf(directDone.response.json) : "";
      check("concrete provider model executed the tool", directContent.includes(TOKEN), JSON.stringify(directContent.slice(0, 120)));
    } else {
      check("concrete provider model is discoverable", false, "no cent model in /api/v1/models");
    }
  } finally {
    if (mapped && previousAgentModel != null) {
      await request("/api/admin/agents", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ id: AGENT_ID, model: previousAgentModel }),
      }, ADMIN_BASE);
    }
    await request("/api/set-working-dir", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ directory: ROOT, session_id: SESSION, client: "live-integration-restore" }),
    });
    if (passed > 0 && failed === 0) fs.rmSync(dir, { recursive: true, force: true });
    else console.log("workspace kept for inspection: " + dir);
  }

  console.log("checks: " + (passed + failed) + " pass=" + passed + " fail=" + failed);
  if (failed === 0) console.log("LIVE_INTEGRATION_OK");
  else { console.log("LIVE_INTEGRATION_FAILED"); process.exitCode = 1; }
})().catch((e) => { console.error("LIVE_INTEGRATION_ERROR " + e.message); process.exit(1); });