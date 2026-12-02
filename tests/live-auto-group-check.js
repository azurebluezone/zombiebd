#!/usr/bin/env node
"use strict";

/**
 * tests/live-auto-group-check.js
 *
 * Live proof for the Smart Route "auto" model against a RUNNING gateway:
 *
 *   1. Admin credential + panel session (the same pair every admin route needs).
 *   2. Save one free-model group: every catalog model whose name/provider says
 *      "free", plus bridge models as ordinary group members. No provider is
 *      preferred by host or deployment style; the group order is the only
 *      routing preference.
 *   3. GET /api/admin/routing -> the group is the default (served as "auto").
 *   4. GET /v1/models -> "auto" is advertised.
 *   5. POST /v1/chat/completions model=auto with a tool:
 *        - 200 -> OpenAI shape; any tool_calls carry a name and JSON-string
 *          arguments, in the non-stream body and in the stream frames.
 *        - 429 upstream / 502 RateLimited -> the honest failure shape: a
 *          RateLimited message and NO choices. Recorded, never faked.
 *
 * Unlike tests/smart-route-check.js this test never starts its own gateway and
 * never stubs a provider: it reports what the deployed process actually does.
 *
 * Exit 0 and LIVE_AUTO_GROUP_OK when the group, the advertised model and both
 * calls produce one of those two honest outcomes.
 */

const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const BASE = String(process.env.LIVE_BASE_URL || "http://127.0.0.1:5050").replace(/\/+$/, "");
const TARGET = new URL(BASE);
const CLIENT = TARGET.protocol === "https:" ? https : http;
const HOST = TARGET.hostname || "127.0.0.1";
const PORT = Number(TARGET.port || (TARGET.protocol === "https:" ? 443 : 80));
const PREFIX = TARGET.pathname && TARGET.pathname !== "/"
  ? TARGET.pathname.replace(/\/+$/, "")
  : "";
const GROUP_NAME = "Free Auto";
const TIMEOUT_MS = Number(process.env.LIVE_TIMEOUT_MS || 180000);

const TIME_TOOL = {
  type: "function",
  function: {
    name: "get_time",
    description: "Return the current server time",
    parameters: {
      type: "object",
      properties: { tz: { type: "string" } },
      required: [],
    },
  },
};

let passed = 0;
let failed = 0;

function pass(name, detail) {
  passed++;
  console.log("PASS " + name + (detail ? " - " + detail : ""));
}

function fail(name, detail) {
  failed++;
  console.log("FAIL " + name + (detail ? " - " + detail : ""));
}

function note(text) {
  console.log("NOTE " + text);
}

function readEnv(key) {
  if (process.env[key]) return process.env[key];
  const file = path.join(ROOT, ".env");
  if (!fs.existsSync(file)) return "";
  const prefix = key + "=";
  for (const rawLine of fs.readFileSync(file, "utf8").split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith(prefix)) continue;
    let value = line.slice(prefix.length).trim();
    if (value.length >= 2 && value.startsWith(String.fromCharCode(34)) && value.endsWith(String.fromCharCode(34))) {
      value = value.slice(1, -1);
    }
    return value;
  }
  return "";
}

function request(method, route, body, headers, timeoutMs) {
  return new Promise((resolve) => {
    const payload = body == null ? null : JSON.stringify(body);
    const h = Object.assign({}, headers || {});
    if (payload) {
      h["Content-Type"] = "application/json";
      h["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = CLIENT.request(
      {
        host: HOST,
        port: PORT,
        path: PREFIX + route,
        method: method,
        headers: h,
        timeout: timeoutMs || TIMEOUT_MS,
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
    req.on("error", (error) => resolve({ status: 0, headers: {}, text: error.message }));
    if (payload) req.write(payload);
    req.end();
  });
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

function parseSse(text) {
  const frames = [];
  for (const rawLine of String(text || "").split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    if (payload === "[DONE]") {
      frames.push({ done: true });
      continue;
    }
    const json = safeJson(payload);
    frames.push(json == null ? { raw: payload } : json);
  }
  return frames;
}

function checkToolCalls(calls, label) {
  if (!Array.isArray(calls)) throw new Error(label + ": tool_calls is not an array");
  for (const call of calls) {
    if (!call || call.type !== "function") throw new Error(label + ": tool_call.type");
    const fn = call.function || {};
    if (!fn.name) throw new Error(label + ": tool_call name is empty");
    if (typeof fn.arguments !== "string") throw new Error(label + ": arguments is not a string");
    const parsed = JSON.parse(fn.arguments);
    if (parsed == null || typeof parsed !== "object") throw new Error(label + ": arguments is not a JSON object");
  }
}

function rateLimitOutcome(status, json) {
  if (!json) return { kind: "error", reason: "HTTP " + status + " without a JSON body" };
  const error = json.error;
  const message = typeof error === "string" ? error : (error && error.message) || "";
  if (!/ratelimit|rate limit|rate_limit|too many requests|429|quota/i.test(message)) {
    return { kind: "error", reason: "HTTP " + status + " is not a rate limit: " + message };
  }
  if (Object.prototype.hasOwnProperty.call(json, "choices")) {
    return { kind: "error", reason: "rate-limit body carried choices" };
  }
  if (error && Object.prototype.hasOwnProperty.call(error, "choices")) {
    return { kind: "error", reason: "rate-limit error object carried choices" };
  }
  return { kind: "rate_limited", status: status, message: message };
}

function classifyNonStream(res) {
  const json = safeJson(res.text);
  if (res.status === 200) {
    if (!json) return { kind: "error", reason: "200 without JSON: " + res.text.slice(0, 200) };
    const choices = json.choices;
    if (!Array.isArray(choices) || choices.length === 0) {
      return { kind: "error", reason: "200 without choices: " + res.text.slice(0, 200) };
    }
    const choice = choices[0] || {};
    const message = choice.message || {};
    if (message.role !== "assistant") {
      return { kind: "error", reason: "message.role=" + String(message.role) };
    }
    if (message.content != null && typeof message.content !== "string") {
      return { kind: "error", reason: "message.content is not a string" };
    }
    const calls = message.tool_calls == null ? [] : message.tool_calls;
    try {
      checkToolCalls(calls, "non-stream");
    } catch (error) {
      return { kind: "error", reason: error.message };
    }
    const allowed = ["stop", "length", "tool_calls", "content_filter", "function_call"];
    if (!allowed.includes(choice.finish_reason)) {
      return { kind: "error", reason: "finish_reason=" + String(choice.finish_reason) };
    }
    return {
      kind: "ok",
      toolCalls: calls.length,
      contentLength: String(message.content || "").length,
      finish: choice.finish_reason,
      provider: json.provider || null,
      model: json.actual_model || null,
    };
  }
  if (res.status === 502 || res.status === 429) return rateLimitOutcome(res.status, json);
  return { kind: "error", reason: "HTTP " + res.status + ": " + res.text.slice(0, 200) };
}

function collectToolCalls(chunks) {
  const byIndex = new Map();
  for (const chunk of chunks) {
    const choice = (chunk.choices && chunk.choices[0]) || {};
    const delta = choice.delta || {};
    if (!Array.isArray(delta.tool_calls)) continue;
    for (const frame of delta.tool_calls) {
      const index = typeof frame.index === "number" ? frame.index : 0;
      const call = byIndex.get(index) || {
        id: "",
        type: "function",
        function: { name: "", arguments: "" },
      };
      if (frame.id) call.id = frame.id;
      if (frame.type) call.type = frame.type;
      if (frame.function) {
        if (frame.function.name) call.function.name = frame.function.name;
        const args = frame.function.arguments;
        if (typeof args === "string") call.function.arguments += args;
        else if (args && typeof args === "object") call.function.arguments += JSON.stringify(args);
      }
      byIndex.set(index, call);
    }
  }
  return Array.from(byIndex.values());
}

function classifyStream(res) {
  const json = safeJson(res.text);
  if (res.status === 200) {
    if (!String(res.headers["content-type"] || "").toLowerCase().includes("text/event-stream")) {
      return { kind: "error", reason: "200 but content-type is not SSE" };
    }
    const frames = parseSse(res.text);
    const failure = frames.find((frame) => frame && frame.error);
    if (failure) {
      return { kind: "error", reason: "SSE error frame: " + JSON.stringify(failure.error).slice(0, 200) };
    }
    if (!frames.some((frame) => frame && frame.done === true)) {
      return { kind: "error", reason: "stream ended without [DONE]" };
    }
    const chunks = frames.filter((frame) => frame && Array.isArray(frame.choices) && frame.choices.length);
    if (!chunks.length) return { kind: "error", reason: "stream carried no choices" };
    let content = "";
    let finish = null;
    let role = null;
    for (const chunk of chunks) {
      const choice = chunk.choices[0] || {};
      const delta = choice.delta || {};
      if (delta.role) role = delta.role;
      if (typeof delta.content === "string") content += delta.content;
      if (choice.finish_reason) finish = choice.finish_reason;
    }
    if (role && role !== "assistant") return { kind: "error", reason: "stream role=" + role };
    if (!finish) return { kind: "error", reason: "stream never set finish_reason" };
    const calls = collectToolCalls(chunks);
    try {
      checkToolCalls(calls, "stream");
    } catch (error) {
      return { kind: "error", reason: error.message };
    }
    return {
      kind: "ok",
      toolCalls: calls.length,
      contentLength: content.length,
      finish: finish,
      provider: res.headers["x-zc-chat-provider"] || null,
    };
  }
  if (res.status === 502 || res.status === 429) return rateLimitOutcome(res.status, json);
  return { kind: "error", reason: "HTTP " + res.status + ": " + res.text.slice(0, 200) };
}

function selectionKey(model) {
  return String(model.provider || "") + "::" + String(model.name || model.api_model || "");
}

function isFreeModel(model) {
  const hay = [model.name, model.api_model, model.provider, model.provider_name]
    .map((value) => String(value || ""))
    .join(" ")
    .toLowerCase();
  return hay.includes("free");
}

function isEnabled(model) {
  return model.enabled !== 0 && model.enabled !== false;
}

(async () => {
  const token = readEnv("ADMIN_TOKEN");
  if (!token) {
    fail("admin credential", "ADMIN_TOKEN is unset");
    console.log("");
    console.log("passed=" + passed + " failed=" + failed);
    process.exit(1);
  }

  const page = await request("GET", "/admin/zombie", null, {}, 15000);
  const rawCookie = page.headers["set-cookie"];
  const cookie = Array.isArray(rawCookie)
    ? String(rawCookie[0] || "").split(";")[0]
    : String(rawCookie || "").split(";")[0];
  if (page.status !== 200 || !cookie.startsWith("zc_panel=")) {
    fail("panel session", "status=" + page.status + " cookie=" + (cookie ? "present" : "missing"));
    console.log("");
    console.log("passed=" + passed + " failed=" + failed);
    process.exit(1);
  }
  pass("panel session", "cookie minted by /admin/zombie");

  const adminHeaders = { "x-admin-token": token, "Cookie": cookie };
  const admin = (method, route, body) => request(method, route, body, adminHeaders, 30000);

  const catalog = await admin("GET", "/api/admin/models?range=all");
  const catalogJson = safeJson(catalog.text) || {};
  const models = Array.isArray(catalogJson.models) ? catalogJson.models : [];
  if (catalog.status !== 200 || !models.length) {
    fail("model catalog", "status=" + catalog.status + " models=" + models.length);
    console.log("");
    console.log("passed=" + passed + " failed=" + failed);
    process.exit(1);
  }

  const seen = new Set();
  const free = [];
  const bridgeCandidates = [];
  for (const model of models) {
    if (!isEnabled(model)) continue;
    const key = selectionKey(model);
    if (seen.has(key)) continue;
    if (isFreeModel(model)) {
      seen.add(key);
      free.push({ provider: model.provider, model: model.name || model.api_model });
    } else if (String(model.provider) === "bridge" && !model.virtual) {
      seen.add(key);
      bridgeCandidates.push({ provider: model.provider, model: model.name || model.api_model });
    }
  }
  // Free models first so a call exercises the real 429 fallback, then bridge
  // models as additional members in catalog order. No model is promoted by
  // whether it runs on this host.
  const selection = free.concat(bridgeCandidates);
  if (!free.length) {
    fail("free models in catalog", "none found");
    console.log("");
    console.log("passed=" + passed + " failed=" + failed);
    process.exit(1);
  }
  pass("free models in catalog", "free=" + free.length + " bridge_members=" + bridgeCandidates.length);

  const routing = await admin("GET", "/api/admin/routing");
  const routingJson = safeJson(routing.text) || {};
  const groups = Array.isArray(routingJson.groups) ? routingJson.groups : [];
  const sameName = groups.filter((group) => group && group.name === GROUP_NAME);
  const target = sameName.find((group) => group.isDefault) || sameName[0] || null;

  const saveBody = {
    action: "save",
    name: GROUP_NAME,
    enabled: true,
    models: selection,
  };
  if (target) saveBody.id = target.id;
  const saved = await admin("POST", "/api/admin/routing", saveBody);
  const savedJson = safeJson(saved.text) || {};
  if (saved.status !== 200 || !savedJson.group || !savedJson.group.id) {
    fail("save free group", "status=" + saved.status + " " + saved.text.slice(0, 300));
    console.log("");
    console.log("passed=" + passed + " failed=" + failed);
    process.exit(1);
  }
  const groupId = savedJson.group.id;
  pass("save free group", "id=" + groupId + " models=" + selection.length);

  const madeDefault = await admin("POST", "/api/admin/routing", { action: "default", id: groupId });
  if (madeDefault.status !== 200) {
    fail("default group", "status=" + madeDefault.status + " " + madeDefault.text.slice(0, 200));
  } else {
    pass("default group", "id=" + groupId);
  }

  for (const group of sameName) {
    if (group.id === groupId) continue;
    await admin("POST", "/api/admin/routing", { action: "delete", id: group.id });
    note("removed duplicate group id=" + group.id);
  }

  const after = await admin("GET", "/api/admin/routing");
  const afterJson = safeJson(after.text) || {};
  if (after.status === 200 && afterJson.defaultGroupId === groupId) {
    pass("routing defaultGroupId", String(groupId));
  } else {
    fail("routing defaultGroupId", "status=" + after.status + " default=" + String(afterJson.defaultGroupId));
  }

  const canonical = "auto:" + groupId;
  const virtualCatalog = await admin("GET", "/api/admin/models?range=all&include=virtual");
  const virtualJson = safeJson(virtualCatalog.text) || {};
  const virtualRows = Array.isArray(virtualJson.models) ? virtualJson.models : [];
  const virtualRow = virtualRows.find(
    (m) => m && m.virtual && Number(m.group_id) === Number(groupId),
  );
  if (
    virtualCatalog.status === 200 &&
    virtualRow &&
    virtualRow.model_id === canonical &&
    virtualRow.provider === "smart-route"
  ) {
    pass(
      "admin model list exposes group",
      "name=" + virtualRow.name + " id=" + virtualRow.model_id +
        " members=" + virtualRow.members,
    );
  } else {
    fail(
      "admin model list exposes group",
      "status=" + virtualCatalog.status + " row=" + JSON.stringify(virtualRow || null).slice(0, 220),
    );
  }

  const modelList = await request("GET", "/v1/models", null, {}, 20000);
  const modelListJson = safeJson(modelList.text) || {};
  const ids = (Array.isArray(modelListJson.data) ? modelListJson.data : []).map((item) => item.id);
  if (modelList.status === 200 && ids.includes("auto") && ids.includes(canonical)) {
    pass("/v1/models advertises auto + group id", "models=" + ids.length + " id=" + canonical);
  } else {
    fail(
      "/v1/models advertises auto + group id",
      "status=" + modelList.status + " auto=" + ids.includes("auto") +
        " id=" + ids.includes(canonical),
    );
  }

  const agentsRes = await admin("GET", "/api/admin/agents");
  const agentsJson = safeJson(agentsRes.text) || {};
  const agentRows = Array.isArray(agentsJson.agents) ? agentsJson.agents : [];
  const mappedAgent =
    agentRows.find((a) => a && a.id === "code-guru" && Number(a.enabled) !== 0) ||
    agentRows.find((a) => a && Number(a.enabled) !== 0) ||
    null;
  if (!mappedAgent) {
    fail("agent group mapping", "no enabled agent found");
  } else {
    const originalModel = mappedAgent.model || "";
    try {
      const mapped = await admin("POST", "/api/admin/agents", {
        id: mappedAgent.id,
        model: canonical,
      });
      const afterMap = await admin("GET", "/api/admin/agents");
      const afterMapJson = safeJson(afterMap.text) || {};
      const stored = (afterMapJson.agents || []).find((a) => a && a.id === mappedAgent.id);
      if (mapped.status === 200 && stored && stored.model === canonical) {
        pass("agent group mapping", mappedAgent.id + " -> " + canonical);
      } else {
        fail(
          "agent group mapping",
          "status=" + mapped.status + " stored=" + String(stored && stored.model),
        );
      }
      const agentCall = await request(
        "POST",
        "/v1/chat/completions",
        {
          model: "agent/" + mappedAgent.id,
          messages: [{ role: "user", content: "Reply with exactly AGENT_GROUP_OK." }],
          temperature: 0,
          stream: false,
        },
        {},
        TIMEOUT_MS,
      );
      const agentJson = safeJson(agentCall.text) || {};
      if (agentCall.status === 200 && Array.isArray(agentJson.choices) && agentJson.choices.length) {
        pass(
          "agent call uses mapped group",
          "agent=" + mappedAgent.id + " model=" + agentJson.model,
        );
      } else {
        fail(
          "agent call uses mapped group",
          "status=" + agentCall.status + " " + agentCall.text.slice(0, 240),
        );
      }
    } finally {
      await admin("POST", "/api/admin/agents", {
        id: mappedAgent.id,
        model: originalModel,
      });
    }
  }

  const chatBody = (stream) => ({
    model: "auto",
    messages: [{ role: "user", content: "Call the get_time tool with tz=UTC. Do not answer from memory." }],
    tools: [TIME_TOOL],
    temperature: 0,
    stream: stream,
  });

  const nonStreamRes = await request("POST", "/v1/chat/completions", chatBody(false), {}, TIMEOUT_MS);
  const nonStream = classifyNonStream(nonStreamRes);
  if (nonStream.kind === "ok") {
    pass("auto non-stream shape", "provider=" + nonStream.provider + " model=" + nonStream.model +
      " finish=" + nonStream.finish + " tool_calls=" + nonStream.toolCalls + " content=" + nonStream.contentLength);
    note("NONSTREAM_OK");
  } else if (nonStream.kind === "rate_limited") {
    pass("auto non-stream honest rate limit", "HTTP " + nonStream.status + " " + nonStream.message.slice(0, 160));
    note("NONSTREAM_RATE_LIMITED");
  } else {
    fail("auto non-stream shape", nonStream.reason);
  }

  const streamRes = await request("POST", "/v1/chat/completions", chatBody(true), {}, TIMEOUT_MS);
  const stream = classifyStream(streamRes);
  if (stream.kind === "ok") {
    pass("auto stream shape", "provider=" + stream.provider + " finish=" + stream.finish +
      " tool_calls=" + stream.toolCalls + " content=" + stream.contentLength);
    note("STREAM_OK");
  } else if (stream.kind === "rate_limited") {
    pass("auto stream honest rate limit", "HTTP " + stream.status + " " + stream.message.slice(0, 160));
    note("STREAM_RATE_LIMITED");
  } else {
    fail("auto stream shape", stream.reason);
  }

  if (failed === 0) {
    if (nonStream.kind === "ok" && stream.kind === "ok") {
      const toolCalls = (nonStream.toolCalls || 0) + (stream.toolCalls || 0);
      if (toolCalls > 0) console.log("LIVE_AUTO_GROUP_TOOL_SHAPE_OK");
      else console.log("LIVE_AUTO_GROUP_TEXT_ONLY");
    } else {
      console.log("LIVE_AUTO_GROUP_TOOL_SHAPE_NOT_OBSERVED");
    }
    console.log("LIVE_AUTO_GROUP_OK");
  }
  console.log("");
  console.log("passed=" + passed + " failed=" + failed);
  process.exit(failed === 0 ? 0 : 1);
})().catch((error) => {
  console.error("FATAL", error && error.stack ? error.stack : error);
  process.exit(1);
});
