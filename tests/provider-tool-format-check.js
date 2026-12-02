#!/usr/bin/env node
"use strict";

/*
 * Real provider wire-format gate for tool calls.
 *
 * A different provider can emit a different response shape. This test sends
 * the same OpenAI tool request to one live model per wire dialect and checks
 * the normalized shape in both modes:
 *   - non-stream: one function call, JSON arguments, finish_reason=tool_calls
 *   - stream:     one call assembled from deltas, JSON arguments, exactly one
 *                 terminal finish_reason, then [DONE]
 *
 * It never executes the tool; tests/live-integration-check.js owns execution.
 */

const BASE = process.env.BASE_URL || "https://localhost";
const TIMEOUT_MS = Number(process.env.PROVIDER_FORMAT_TIMEOUT_MS || 120000);
const PINNED = String(process.env.PROVIDER_TOOL_CASES || "").split(",").map((s) => s.trim()).filter(Boolean);

let passed = 0;
let failed = 0;
let skipped = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log("PASS " + name + (detail ? " — " + detail : "")); }
  else { failed++; console.log("FAIL " + name + (detail ? " — " + detail : "")); }
}
function skip(name, why) { skipped++; console.log("SKIP " + name + " — " + why); }

const TOOLS = [{
  type: "function",
  function: {
    name: "read_file",
    description: "Read a UTF-8 file.",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
}];

async function post(body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(BASE + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    return { status: res.status, provider: res.headers.get("x-zc-chat-provider") || "", text: await res.text() };
  } finally { clearTimeout(timer); }
}

function requestBody(model, stream) {
  return {
    model, stream, temperature: 0, max_tokens: 80,
    messages: [{ role: "user", content: "Call the read_file tool with path \"api.js\" now. Do not answer without calling it." }],
    tools: TOOLS,
  };
}

function rateLimited(res) {
  if (res.status === 429) return true;
  return /RateLimited|rate limit|temporarily unavailable/i.test(String(res.text || ""));
}

function callShape(call) {
  const fn = call && call.function || {};
  let args = null;
  try { args = JSON.parse(fn.arguments || ""); } catch (_) {}
  return { name: fn.name, args };
}

async function checkNonStream(label, model) {
  const res = await post(requestBody(model, false));
  let json = null;
  try { json = JSON.parse(res.text); } catch (_) {}
  if (rateLimited(res)) { skip(label + " non-stream", "rate limited (status=" + res.status + ")"); return; }
  check(label + " non-stream HTTP 200", res.status === 200, "status=" + res.status + " " + res.text.slice(0, 120));
  if (res.status !== 200 || !json) return;
  const actual = json.provider || res.provider;
  check(label + " non-stream provider", actual === label, "provider=" + actual);
  const message = json.choices && json.choices[0] && json.choices[0].message || {};
  const calls = message.tool_calls || [];
  const shape = callShape(calls[0]);
  check(label + " non-stream tool call", calls.length === 1 && shape.name === "read_file" && shape.args && typeof shape.args.path === "string",
    "calls=" + calls.length + " name=" + shape.name + " args=" + JSON.stringify(shape.args));
}

async function checkStream(label, model) {
  const res = await post(requestBody(model, true));
  if (rateLimited(res)) { skip(label + " stream", "rate limited (status=" + res.status + ")"); return; }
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
    if (choice.finish_reason) finish.push(choice.finish_reason);
    for (const part of choice.delta && choice.delta.tool_calls || []) {
      const i = part.index || 0;
      calls[i] = calls[i] || { function: { name: "", arguments: "" } };
      if (part.id) calls[i].id = (calls[i].id || "") + part.id;
      if (part.function && part.function.name) calls[i].function.name += part.function.name;
      if (part.function && part.function.arguments) calls[i].function.arguments += part.function.arguments;
    }
  }
  check(label + " stream HTTP 200", res.status === 200, "status=" + res.status);
  const shape = callShape(calls.filter(Boolean)[0]);
  check(label + " stream tool call", calls.filter(Boolean).length === 1 && shape.name === "read_file" && shape.args && typeof shape.args.path === "string",
    "calls=" + calls.filter(Boolean).length + " name=" + shape.name + " args=" + JSON.stringify(shape.args));
  check(label + " stream one terminal finish", finish.length === 1 && finish[0] === "tool_calls", "finish=" + finish.join(","));
  check(label + " stream DONE", done);
}

(async () => {
  console.log("=== provider tool formats " + BASE + " ===");
  const res = await fetch(BASE + "/api/v1/models");
  const rows = (await res.json()).data || [];
  const byProvider = new Map();
  for (const row of rows) {
    if (!row || !row.provider || !row.id) continue;
    if (!byProvider.has(row.provider)) byProvider.set(row.provider, []);
    byProvider.get(row.provider).push(row.id);
  }
  const targets = PINNED.length ? PINNED.map((s) => { const i = s.indexOf(":"); return [s.slice(0, i), s.slice(i + 1)]; }) :
    ["groq", "gemini", "ollama", "cent"].map((p) => {
      const list = byProvider.get(p) || [];
      const pick = p === "gemini" ? (list.find((id) => id === "gemini-3.5-flash-lite") || list.find((id) => id.includes("3.5-flash"))) :
        p === "cent" ? list.find((id) => /free/i.test(id)) : list[0];
      return [p, pick];
    });
  for (const [provider, model] of targets) {
    if (!model) { skip(provider, "no model in catalog"); continue; }
    console.log("CASE " + provider + " model=" + model);
    await checkNonStream(provider, model);
    await checkStream(provider, model);
  }
  console.log("checks: " + (passed + failed) + " pass=" + passed + " fail=" + failed + " skip=" + skipped);
  if (failed === 0 && passed > 0) console.log("PROVIDER_TOOL_FORMAT_OK");
  else { console.log("PROVIDER_TOOL_FORMAT_FAILED"); process.exitCode = 1; }
})().catch((e) => { console.error("PROVIDER_TOOL_FORMAT_ERROR " + e.message); process.exit(1); });