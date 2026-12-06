#!/usr/bin/env node
"use strict";

/*
 * Agent routing acceptance test.
 *
 * Agents are data, not code branches. The database row names a model; that
 * model must exist in the live catalogue or be a real Smart Route group.
 * The test then sends one real streaming request with tools. The gateway may
 * return the calls to this client (OpenAI protocol) or execute them in its own
 * agent loop; both are valid product paths. Either way the nonce can only be
 * learned from the vault file, so a pass proves a real tool result reached the
 * answer.
 *
 * It deliberately does not hardcode a provider per agent. Provider choice is
 * an operational fact, not a product contract; the contract is that the
 * operator-selected model resolves and answers.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const BASE = process.env.BASE_URL || "http://localhost:5050";
const TMP = process.env.TEST_DIR || path.join("/tmp/opencode", "agent-routing-" + process.pid);
const ACCESS_CODE = "ZOMBIE-" + crypto.randomBytes(4).toString("hex").toUpperCase();
const TOOLCHECK_AGENT = process.env.AGENT_TEST_ID || "code-guru";
const ROUND_TIMEOUT_MS = 75000;
const MAX_ROUNDS = 5;
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 8000;

const TOOLS = [
  {
    type: "function",
    function: {
      name: "list_directory",
      description: "List file and folder names in a directory.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Absolute directory path." } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a UTF-8 text file.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Absolute file path." } },
        required: ["path"],
      },
    },
  },
];

let passed = 0;
let failed = 0;
function pass(name, detail) { passed++; console.log("PASS " + name + (detail ? " — " + detail : "")); }
function fail(name, detail) { failed++; console.log("FAIL " + name + (detail ? " — " + detail : "")); }

async function getJson(pathname, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 15000);
  try {
    const r = await fetch(BASE + pathname, { signal: ctrl.signal });
    let json = null;
    try { json = await r.json(); } catch (_) {}
    return { status: r.status, json };
  } catch (e) {
    return { status: 0, error: e.message };
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function readLiveAgents() {
  const dbPath = process.env.DB_SQLITE_PATH && !path.isAbsolute(process.env.DB_SQLITE_PATH)
    ? path.resolve(ROOT, process.env.DB_SQLITE_PATH)
    : (process.env.DB_SQLITE_PATH || path.join(ROOT, "data", "models.db"));
  if (!fs.existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT id, model, enabled FROM agents ORDER BY id").all();
  } finally {
    db.close();
  }
}

async function streamChat(body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ROUND_TIMEOUT_MS);
  const out = { content: "", calls: [], finish: null, swap: null, status: 0, error: "" };
  try {
    const r = await fetch(BASE + "/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent-Id": body.model },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    out.status = r.status;
    if (!r.ok) {
      out.error = (await r.text()).slice(0, 300);
      return out;
    }
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        let j;
        try { j = JSON.parse(payload); } catch (_) { continue; }
        if (j.error) { out.error = JSON.stringify(j.error).slice(0, 300); continue; }
        if (j.swap_notice) out.swap = j.swap_notice;
        const choice = j.choices && j.choices[0];
        if (!choice) continue;
        const delta = choice.delta || {};
        if (typeof delta.content === "string" && delta.content) out.content += delta.content;
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const i = typeof tc.index === "number" ? tc.index : out.calls.length;
            const slot = out.calls[i] || (out.calls[i] = { id: "", type: "function", function: { name: "", arguments: "" } });
            if (tc.id) slot.id = tc.id;
            if (tc.type) slot.type = tc.type;
            if (tc.function) {
              if (tc.function.name) slot.function.name += tc.function.name;
              if (typeof tc.function.arguments === "string") slot.function.arguments += tc.function.arguments;
            }
          }
        }
        if (choice.finish_reason) out.finish = choice.finish_reason;
      }
    }
    out.calls = out.calls.filter(Boolean);
    return out;
  } catch (e) {
    out.error = e.message;
    return out;
  } finally {
    clearTimeout(timer);
  }
}

function resolveInside(requested) {
  const root = path.resolve(TMP);
  const resolved = path.resolve(root, requested || ".");
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error("path escapes the test directory: " + requested);
  }
  return resolved;
}

function executeTool(name, args) {
  try {
    const target = resolveInside(args.path || ".");
    if (name === "list_directory") {
      if (!fs.statSync(target).isDirectory()) return { ok: false, result: "not a directory: " + target };
      return { ok: true, result: JSON.stringify(fs.readdirSync(target)) };
    }
    if (name === "read_file") {
      return { ok: true, result: fs.readFileSync(target, "utf8").slice(0, 4000) };
    }
    return { ok: false, result: "unknown tool: " + name };
  } catch (e) {
    return { ok: false, result: e.message };
  }
}

async function attemptAgent(agentId, attempt) {
  const user = {
    role: "user",
    content:
      "This is a tool-call acceptance test. The test directory is " + TMP + ". " +
      "1) Call list_directory with path \"" + TMP + "\". " +
      "2) Call read_file with path \"" + TMP + "/vault.txt\". " +
      "Do not answer from memory. After the tool results arrive, reply with the exact access code from vault.txt." +
      (attempt > 1 ? " Your previous reply failed because it did not call a tool. Call the provided tools now." : ""),
  };
  const messages = [user];
  let toolCalls = 0;
  let readCode = false;
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const res = await streamChat({
      model: agentId,
      stream: true,
      temperature: 0,
      max_tokens: 300,
      tools: TOOLS,
      messages,
      session_id: "agent-routing-" + process.pid + "-" + agentId + "-a" + attempt + "-r" + round,
    });
    if (res.status !== 200) return { ok: false, retryable: true, reason: "HTTP " + res.status + " " + res.error };
    if (res.swap) return { ok: false, retryable: true, reason: "provider swap: " + JSON.stringify(res.swap) };
    if (res.error) return { ok: false, retryable: true, reason: "stream error: " + res.error };
    if (!res.calls.length) {
      const answered = String(res.content).includes(ACCESS_CODE);
      // A nonce is generated per run and exists only in vault.txt. If the
      // answer contains it, some real tool path read the file: either this
      // client did it on a previous round, or the gateway's agent loop did.
      if (answered) return { ok: true, rounds: round, toolCalls, serverTools: !readCode };
      return { ok: false, retryable: true, reason: "no tool call and no vault nonce (finish=" + res.finish + ")" };
    }
    for (const tc of res.calls) {
      if (!tc.id || !tc.function || !tc.function.name || typeof tc.function.arguments !== "string") {
        return { ok: false, retryable: true, reason: "malformed tool call" };
      }
    }
    messages.push({
      role: "assistant",
      content: res.content || null,
      tool_calls: res.calls.map((tc) => ({ type: "function", id: tc.id, function: { name: tc.function.name, arguments: tc.function.arguments } })),
    });
    for (const tc of res.calls) {
      let args = {};
      try { args = JSON.parse(tc.function.arguments || "{}"); } catch (_) {}
      const out = executeTool(tc.function.name, args);
      toolCalls++;
      if (tc.function.name === "read_file" && out.ok && String(out.result).includes(ACCESS_CODE)) readCode = true;
      messages.push({ role: "tool", tool_call_id: tc.id, content: String(out.result) });
    }
  }
  return { ok: false, retryable: true, reason: "no final answer after " + MAX_ROUNDS + " rounds", rounds: MAX_ROUNDS, toolCalls };
}

async function runAgent(agentId) {
  let last = { ok: false, retryable: true, reason: "not attempted" };
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) await sleep(RETRY_DELAY_MS * (attempt - 1));
    last = await attemptAgent(agentId, attempt);
    if (last.ok) return last;
    if (!last.retryable) return last;
  }
  return last;
}

async function main() {
  fs.mkdirSync(TMP, { recursive: true });
  fs.writeFileSync(path.join(TMP, "vault.txt"), "ACCESS_CODE=" + ACCESS_CODE + "\n");
  fs.writeFileSync(path.join(TMP, "notes.txt"), "This directory exists only for the agent tool-call test.\n");

  const agentsRes = await getJson("/api/agents");
  if (agentsRes.status !== 200 || !agentsRes.json || !Array.isArray(agentsRes.json.agents)) {
    fail("live agents endpoint", "HTTP " + agentsRes.status);
  }
  const live = readLiveAgents();
  if (!live || live.length === 0) {
    fail("live agents table", "data/models.db has no agents rows");
  } else {
    const catalog = await getJson("/api/v1/models", 20000);
    const rows = (catalog.json && (catalog.json.data || catalog.json.models)) || [];
    const virtual = await getJson("/v1/models");
    const groups = (virtual.json && (virtual.json.data || virtual.json.models)) || [];
    const valid = new Set(rows.map((m) => m.id).concat(groups.map((m) => m.id)));
    if (catalog.status !== 200 || !Array.isArray(rows) || rows.length === 0) {
      fail("live model catalogue", "HTTP " + catalog.status);
    }
    for (const row of live) {
      if (row.enabled === 0 || row.enabled === false) continue;
      if (!String(row.model || "").trim()) {
        fail("mapping " + row.id, "enabled agent has no model");
      } else if (!valid.has(row.model)) {
        fail("mapping " + row.id, row.model + " is not in the live catalogue or a Smart Route group");
      } else {
        pass("mapping " + row.id, row.model);
      }
    }
  }

  const target = live && live.find((row) => row.id === TOOLCHECK_AGENT && row.enabled !== 0 && row.enabled !== false);
  if (!target) {
    fail("tool-call " + TOOLCHECK_AGENT, "agent missing or disabled");
  } else {
    const result = await runAgent(target.id);
    if (result.ok) pass("tool-call " + target.id, "tools=" + result.toolCalls + " rounds=" + result.rounds + (result.serverTools ? " execution=gateway" : " execution=client") + " code=ok");
    else fail("tool-call " + target.id, result.reason);
  }

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
  console.log("");
  if (failed === 0) {
    console.log("RESULT: AGENT ROUTING PASS agents=" + (live ? live.length : 0) + " toolcall=" + TOOLCHECK_AGENT + " passed=" + passed);
    process.exit(0);
  }
  console.log("RESULT: AGENT ROUTING FAIL passed=" + passed + " failed=" + failed);
  process.exit(1);
}

main().catch((e) => {
  console.log("FAIL unhandled — " + (e && e.stack ? e.stack : e));
  console.log("RESULT: AGENT ROUTING FAIL");
  process.exit(1);
});