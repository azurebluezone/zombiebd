#!/usr/bin/env node
"use strict";

/**
 * tests/smart-route-check.js
 *
 * Proves the Smart Route rules against a real isolated gateway and SQLite:
 *
 *   UI:      a Routing page lists the DB catalog with free-text, provider and
 *            free-only filters; clicking a model toggles it in the group.
 *   Group:   a saved group has a numeric id and a virtual model name
 *            (auto for the default group, auto:<id> otherwise).
 *   Route:   a request for "auto" tries the selected models in click order and
 *            falls back to the next model/provider on 429 or failure.
 *   Agent:   an agent whose configured model is not in the live catalog is
 *            served through the default auto group.
 *   Auth:    GET /api/admin/routing is 401 without the admin credential.
 *
 * Also covers the tool-call contract (non-stream and SSE), a provider that
 * answers in a foreign dialect, agent streaming through the default group, and
 * the all-rate-limited failure shape (502, RateLimited, no choices).
 *
 * Prints a SMART_ROUTE_*_OK marker per requirement and SMART_ROUTE_OK only
 * when every check passes.
 */

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join("/tmp/opencode", "smart-route-" + process.pid);
const ADMIN_TOKEN = "smart-route-token";
const FAIL_ID = "stub_fail";
const OK_ID = "stub_ok";
const FAIL2_ID = "stub_fail2";
const TOOL_ID = "stub_tool";
const GEMINI_ID = "stub_gemini";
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
      {
        host: "127.0.0.1",
        port,
        path: requestPath,
        method: method || "GET",
        headers: requestHeaders,
        timeout: timeoutMs || 20000,
      },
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

// Parse an SSE body into JSON frames; [DONE] is represented as { done: true }.
function parseSse(text) {
  const frames = [];
  for (const line of String(text || "").split("\n")) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    if (payload === "[DONE]") {
      frames.push({ done: true });
      continue;
    }
    try {
      frames.push(JSON.parse(payload));
    } catch (_) {
      frames.push({ raw: payload });
    }
  }
  return frames;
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

// Minimal OpenAI-compatible provider: /models for admin validation and
// /chat/completions for routing. `mode` lets the test flip a provider from
// healthy to rate-limited without touching its socket.
function startProviderStub(modelId, mode) {
  const state = { model: modelId, mode: mode || "ok", hits: 0 };
  const sockets = new Set();
  const writeSse = (res, obj) => res.write("data: " + JSON.stringify(obj) + "\n\n");
  const server = http.createServer((req, res) => {
    const url = (req.url || "").split("?")[0];
    if (url.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: state.model, object: "model" }] }));
      return;
    }
    if (!url.endsWith("/chat/completions")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    state.hits++;
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch (_) {
        body = {};
      }
      const stream = body.stream === true;
      const created = Math.floor(Date.now() / 1000);
      const id = "chatcmpl-stub-" + state.model;
      if (state.mode === "rate_limit") {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "rate limited", type: "rate_limit_error" } }));
        return;
      }
      if (state.mode === "gemini") {
        if (!stream) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            model: state.model,
            candidates: [{
              content: { parts: [{ functionCall: { name: "get_time", args: { tz: "UTC" } } }] },
              finishReason: "STOP",
            }],
            usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
          }));
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        writeSse(res, { candidates: [{ content: { parts: [{ text: "" }] } }] });
        writeSse(res, { candidates: [{
          content: { parts: [{ functionCall: { name: "get_time", args: { tz: "UTC" } } }] },
          finishReason: "STOP",
        }] });
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (state.mode === "tool") {
        if (!stream) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            id: id,
            object: "chat.completion",
            created: created,
            model: state.model,
            choices: [{
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{
                  id: "call_tool_1",
                  type: "function",
                  function: { name: "get_time", arguments: '{"tz":"UTC"}' },
                }],
              },
              finish_reason: "tool_calls",
            }],
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
          }));
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const frame = (delta, finish) => ({
          id: id, object: "chat.completion.chunk", created: created, model: state.model,
          choices: [{ index: 0, delta: delta, finish_reason: finish }],
        });
        writeSse(res, frame({ role: "assistant" }, null));
        writeSse(res, frame({ tool_calls: [{ index: 0, id: "call_tool_1", type: "function", function: { name: "get_time", arguments: "" } }] }, null));
        writeSse(res, frame({ tool_calls: [{ index: 0, function: { arguments: '{"tz":' } }] }, null));
        writeSse(res, frame({ tool_calls: [{ index: 0, function: { arguments: '"UTC"}' } }] }, null));
        writeSse(res, frame({}, "tool_calls"));
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const frame = (delta, finish) => ({
          id: id, object: "chat.completion.chunk", created: created, model: state.model,
          choices: [{ index: 0, delta: delta, finish_reason: finish }],
        });
        writeSse(res, frame({ role: "assistant" }, null));
        writeSse(res, frame({ content: state.model + "-ok" }, null));
        writeSse(res, frame({}, "stop"));
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: id,
        object: "chat.completion",
        created: created,
        model: state.model,
        choices: [{
          index: 0,
          message: { role: "assistant", content: state.model + "-ok" },
          finish_reason: "stop",
        }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }));
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const close = () =>
    new Promise((done) => {
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch (_) {
          /* already closed */
        }
      }
      sockets.clear();
      try {
        server.closeAllConnections();
      } catch (_) {
        /* older node */
      }
      server.close(() => done());
      setTimeout(done, 500).unref();
    });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ port: server.address().port, state, close });
    });
  });
}

function staticChecks() {
  const html = fs.readFileSync(path.join(ROOT, "public", "admin.html"), "utf8");
  const api = fs.readFileSync(path.join(ROOT, "api.js"), "utf8");
  const module = fs.readFileSync(path.join(ROOT, "lib", "smart-route.js"), "utf8");

  expect("ROUTING_PAGE_FILTERS_OK", () => {
    assert.ok(html.includes('id="page-routing"'), "routing page missing");
    assert.ok(html.includes('id="routingSearch"'), "free-text search missing");
    assert.ok(html.includes('id="routingProviderFilter"'), "provider filter missing");
    assert.ok(html.includes('value="__free__"'), "free-only filter missing");
    assert.ok(html.includes("routingToggleModel"), "click-to-add handler missing");
    assert.ok(html.includes("/api/admin/routing"), "routing API not called by the panel");
  });

  expect("GROUP_REGISTRY_OK", () => {
    assert.ok(module.includes("CREATE TABLE IF NOT EXISTS model_groups"), "model_groups table missing");
    assert.ok(module.includes('"auto:" + group.id'), "auto:<id> virtual name missing");
    assert.ok(module.includes("function getGroup"), "getGroup missing");
    assert.ok(api.includes("smartRoute.handle("), "routing route not mounted");
    assert.ok(api.includes("function buildSmartRouteAttempts"), "attempt builder missing");
    assert.ok(api.includes("SMART_ROUTE_FALLBACK"), "fallback path not implemented");
  });

  expect("AGENT_AUTO_FALLBACK_OK", () => {
    assert.ok(api.includes("AGENT_MODEL_AUTO_GROUP"), "agent auto-group fallback missing");
    assert.ok(api.includes("smartRoute.hasDefault(MODELS_DB)"), "default-group check missing");
    assert.ok(api.includes("smartRoute.isSmartRouteModel(model)"), "virtual model not detected");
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

  const failStub = await startProviderStub("alpha", "rate_limit");
  const okStub = await startProviderStub("beta", "ok");
  const fail2Stub = await startProviderStub("epsilon", "rate_limit");
  const toolStub = await startProviderStub("gamma", "tool");
  const geminiStub = await startProviderStub("delta", "gemini");
  const failBase = "http://127.0.0.1:" + failStub.port + "/v1";
  const okBase = "http://127.0.0.1:" + okStub.port + "/v1";
  const fail2Base = "http://127.0.0.1:" + fail2Stub.port + "/v1";
  const toolBase = "http://127.0.0.1:" + toolStub.port + "/v1";
  const geminiBase = "http://127.0.0.1:" + geminiStub.port + "/v1";

  const emptyMcpConfig = path.join(TMP, "servers.json");
  fs.writeFileSync(emptyMcpConfig, JSON.stringify({ servers: [] }));
  const clientsFile = path.join(TMP, "mcp-clients.json");
  fs.writeFileSync(clientsFile, JSON.stringify({ servers: [] }));

  const env = Object.assign({}, process.env);
  for (const key of Object.keys(env)) {
    if (/^(OPENCODE|GROQ|GEMINI|OLLAMA|OLLAMA_CLOUD|BRIDGE|CUSTOM_PROVIDER)_/.test(key)) {
      delete env[key];
    }
  }
  Object.assign(env, {
    PORT: String(await freePort()),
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
    GROQ_BASE: "http://127.0.0.1:9",
    GEMINI_BASE: "http://127.0.0.1:9",
    OLLAMA_BASE: "http://127.0.0.1:9",
    OLLAMA_CLOUD_BASE: "http://127.0.0.1:9",
    BRIDGE_ENABLED: "0",
    NORMALIZER_AUTORUN: "0",
    EXTERNAL_MCP_CONFIG: emptyMcpConfig,
    EXTERNAL_MCP_URLS: "",
    MCP_CLIENTS_FILE: clientsFile,
    PUSHER_ENABLED: "false",
  });
  const port = Number(env.PORT);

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
    const healthy = await waitHealth(port, 90000);
    if (!healthy) {
      fail("isolated gateway healthy", "no /health\n" + output.slice(-1500));
      return;
    }
    pass("isolated gateway healthy", "port " + port);

    const page = await httpText(port, "/admin/zombie", "GET", null, 10000);
    assert.strictEqual(page.status, 200, "panel status=" + page.status);
    const cookie = String(page.headers["set-cookie"] || "").split(";")[0];
    assert.ok(cookie.startsWith("zc_panel="), "panel cookie missing");
    auth.cookie = cookie;

    const json = (requestPath, method, body, headers) =>
      httpJson(port, requestPath, method, body, 60000, headers || auth);

    await expectAsync("ROUTING_ROUTE_REQUIRES_AUTH", async () => {
      const res = await json("/api/admin/routing", "GET", null, {});
      assert.strictEqual(res.status, 401, "unauthenticated status=" + res.status);
    });

    await expectAsync("PROVIDERS_SAVED", async () => {
      const providers = [
        [FAIL_ID, "Fail Stub", failBase, "alpha"],
        [OK_ID, "Ok Stub", okBase, "beta"],
        [FAIL2_ID, "Fail Stub 2", fail2Base, "epsilon"],
        [TOOL_ID, "Tool Stub", toolBase, "gamma"],
        [GEMINI_ID, "Gemini Stub", geminiBase, "delta"],
      ];
      for (let i = 0; i < providers.length; i++) {
        const [id, name, base, model] = providers[i];
        const saved = await json("/api/admin/providers", "POST", {
          action: "save",
          id,
          name,
          type: "openai",
          baseUrl: base,
          apiKey: "stub-key",
          models: model,
          enabled: true,
          priority: i + 1,
        });
        assert.strictEqual(saved.status, 200, id + " save status=" + saved.status + " " + saved.text.slice(0, 200));
        assert.ok(saved.json && saved.json.ok, id + " save not ok: " + saved.text.slice(0, 200));
      }
    });

    let groupId = null;

    await expectAsync("GROUP_SAVED_WITH_VIRTUAL_MODEL", async () => {
      const res = await json("/api/admin/routing", "POST", {
        action: "save",
        name: "Audit Auto",
        models: [
          { provider: FAIL_ID, model: "alpha" },
          { provider: OK_ID, model: "beta" },
        ],
      });
      assert.strictEqual(res.status, 200, "save status=" + res.status + " " + res.text.slice(0, 200));
      const group = res.json && res.json.group;
      assert.ok(group && group.id > 0, "group id=" + JSON.stringify(group));
      assert.strictEqual(group.virtualModel, "auto", "virtualModel=" + group.virtualModel);
      assert.deepStrictEqual(
        (group.models || []).map((m) => m.provider + "::" + m.model),
        [FAIL_ID + "::alpha", OK_ID + "::beta"],
        "selection order lost",
      );
      groupId = group.id;

      const list = await json("/api/admin/routing", "GET");
      assert.strictEqual(list.status, 200, "list status=" + list.status);
      assert.strictEqual(list.json.defaultGroupId, groupId, "default group id mismatch");
      assert.ok(
        (list.json.groups || []).some((g) => g.id === groupId),
        "saved group missing from list",
      );
    });

    await expectAsync("V1_MODELS_LISTS_AUTO", async () => {
      const res = await json("/v1/models", "GET");
      assert.strictEqual(res.status, 200, "status=" + res.status);
      const ids = ((res.json && res.json.data) || []).map((m) => m.id);
      assert.ok(ids.includes("auto"), "auto missing from /v1/models: " + ids.slice(0, 10).join(","));
    });

    await expectAsync("fallback tries the first model then the next", async () => {
      failStub.state.mode = "rate_limit";
      const before = failStub.state.hits;
      const res = await json(
        "/v1/chat/completions",
        "POST",
        {
          model: "auto",
          messages: [{ role: "user", content: "hello" }],
          stream: false,
        },
        undefined,
      );
      assert.strictEqual(res.status, 200, "status=" + res.status + " " + res.text.slice(0, 300));
      assert.ok(failStub.state.hits > before, "first selected model was not tried");
      assert.strictEqual(res.json.provider, OK_ID, "served by " + res.json.provider);
      assert.strictEqual(res.json.actual_model, "beta", "actual_model=" + res.json.actual_model);
      assert.ok(
        String(res.json.choices?.[0]?.message?.content || "").trim().length > 0,
        "empty completion content",
      );
      console.log("SMART_ROUTE_FALLBACK_OK");
    });

    await expectAsync("agent with a missing model uses the default group", async () => {
      const agentId = "audit_fallback_agent";
      const created = await json("/api/admin/agents", "POST", {
        id: agentId,
        name: "Audit Fallback",
        role: "general",
        model: "model-that-does-not-exist",
        expertise: "audit",
        persona: "You are an audit probe.",
        enabled: true,
        priority: 90,
      });
      assert.strictEqual(created.status, 200, "agent save status=" + created.status + " " + created.text.slice(0, 200));

      const res = await json(
        "/v1/chat/completions",
        "POST",
        {
          model: "agent/" + agentId,
          messages: [{ role: "user", content: "hello" }],
          stream: false,
        },
        undefined,
      );
      assert.strictEqual(res.status, 200, "agent status=" + res.status + " " + res.text.slice(0, 300));
      assert.strictEqual(
        res.headers["x-zc-chat-provider"],
        OK_ID,
        "agent served by " + res.headers["x-zc-chat-provider"],
      );
      assert.ok(
        String(res.json.choices?.[0]?.message?.content || "").trim().length > 0,
        "empty agent completion content",
      );
      console.log("SMART_ROUTE_AGENT_OK");
    });

    let toolGroupId = null;

    await expectAsync("auto tool call (non-stream) across a rate-limited group", async () => {
      const saved = await json("/api/admin/routing", "POST", {
        action: "save",
        name: "Tool Auto",
        models: [
          { provider: FAIL2_ID, model: "epsilon" },
          { provider: TOOL_ID, model: "gamma" },
        ],
      });
      assert.strictEqual(saved.status, 200, "save status=" + saved.status);
      toolGroupId = saved.json.group.id;
      const madeDefault = await json("/api/admin/routing", "POST", {
        action: "default",
        id: toolGroupId,
      });
      assert.strictEqual(madeDefault.status, 200, "default status=" + madeDefault.status);

      const res = await json(
        "/v1/chat/completions",
        "POST",
        {
          model: "auto",
          messages: [{ role: "user", content: "Call get_time for UTC." }],
          tools: [TIME_TOOL],
          temperature: 0,
          stream: false,
        },
        undefined,
      );
      assert.strictEqual(res.status, 200, "status=" + res.status + " " + res.text.slice(0, 300));
      assert.strictEqual(res.headers["x-zc-chat-provider"], TOOL_ID, "served by " + res.headers["x-zc-chat-provider"]);
      const choice = res.json && res.json.choices && res.json.choices[0];
      const message = (choice && choice.message) || {};
      assert.ok(
        Array.isArray(message.tool_calls) && message.tool_calls.length === 1,
        "tool_calls=" + JSON.stringify(message),
      );
      assert.strictEqual(message.tool_calls[0].function.name, "get_time", "tool name");
      assert.deepStrictEqual(
        JSON.parse(message.tool_calls[0].function.arguments),
        { tz: "UTC" },
        "tool arguments",
      );
      assert.strictEqual(choice.finish_reason, "tool_calls", "finish_reason=" + choice.finish_reason);
      console.log("SMART_ROUTE_TOOL_NONSTREAM_OK");
    });

    await expectAsync("auto tool call (stream) across a rate-limited group", async () => {
      const res = await httpText(
        port,
        "/v1/chat/completions",
        "POST",
        {
          model: "auto",
          messages: [{ role: "user", content: "Call get_time for UTC." }],
          tools: [TIME_TOOL],
          temperature: 0,
          stream: true,
        },
        90000,
        undefined,
      );
      assert.strictEqual(res.status, 200, "status=" + res.status + " " + res.text.slice(0, 300));
      const frames = parseSse(res.text);
      assert.ok(frames.some((f) => f.done === true), "missing [DONE]");
      const toolFrame = frames.find(
        (f) =>
          f.choices &&
          f.choices[0] &&
          f.choices[0].delta &&
          Array.isArray(f.choices[0].delta.tool_calls) &&
          f.choices[0].delta.tool_calls.length,
      );
      assert.ok(toolFrame, "no tool_calls frame: " + res.text.slice(0, 500));
      const call = toolFrame.choices[0].delta.tool_calls[0];
      assert.strictEqual(call.function.name, "get_time", "tool name");
      assert.deepStrictEqual(JSON.parse(call.function.arguments), { tz: "UTC" }, "tool arguments");
      assert.ok(
        frames.some(
          (f) => f.choices && f.choices[0] && f.choices[0].finish_reason === "tool_calls",
        ),
        "no tool_calls finish_reason",
      );
      console.log("SMART_ROUTE_TOOL_STREAM_OK");
    });

    await expectAsync("auto follows a foreign (Gemini) response dialect", async () => {
      const saved = await json("/api/admin/routing", "POST", {
        action: "save",
        name: "Gemini Shape",
        models: [{ provider: GEMINI_ID, model: "delta" }],
      });
      assert.strictEqual(saved.status, 200, "save status=" + saved.status);
      const virtual = saved.json.group.virtualModel;
      assert.ok(String(virtual).startsWith("auto:"), "virtualModel=" + virtual);

      const res = await json(
        "/v1/chat/completions",
        "POST",
        {
          model: virtual,
          messages: [{ role: "user", content: "Call get_time for UTC." }],
          tools: [TIME_TOOL],
          temperature: 0,
          stream: false,
        },
        undefined,
      );
      assert.strictEqual(res.status, 200, "status=" + res.status + " " + res.text.slice(0, 300));
      assert.strictEqual(res.headers["x-zc-chat-provider"], GEMINI_ID, "served by " + res.headers["x-zc-chat-provider"]);
      const message = (res.json.choices && res.json.choices[0] && res.json.choices[0].message) || {};
      assert.ok(
        Array.isArray(message.tool_calls) && message.tool_calls.length === 1,
        "tool_calls=" + JSON.stringify(message),
      );
      assert.strictEqual(message.tool_calls[0].function.name, "get_time", "tool name");
      assert.deepStrictEqual(
        JSON.parse(message.tool_calls[0].function.arguments),
        { tz: "UTC" },
        "tool arguments",
      );
      console.log("SMART_ROUTE_FOREIGN_DIALECT_OK");
    });

    await expectAsync("agent with a missing model streams through the default group", async () => {
      const saved = await json("/api/admin/routing", "POST", {
        action: "save",
        name: "Stream Auto",
        models: [
          { provider: FAIL2_ID, model: "epsilon" },
          { provider: OK_ID, model: "beta" },
        ],
      });
      assert.strictEqual(saved.status, 200, "save status=" + saved.status);
      const madeDefault = await json("/api/admin/routing", "POST", {
        action: "default",
        id: saved.json.group.id,
      });
      assert.strictEqual(madeDefault.status, 200, "default status=" + madeDefault.status);

      const agentId = "audit_stream_agent";
      const created = await json("/api/admin/agents", "POST", {
        id: agentId,
        name: "Audit Stream",
        role: "general",
        model: "model-that-does-not-exist",
        expertise: "audit",
        persona: "You are an audit probe.",
        enabled: true,
        priority: 90,
      });
      assert.strictEqual(created.status, 200, "agent save status=" + created.status);

      const res = await httpText(
        port,
        "/v1/chat/completions",
        "POST",
        {
          model: "agent/" + agentId,
          messages: [{ role: "user", content: "hello" }],
          stream: true,
        },
        90000,
        undefined,
      );
      assert.strictEqual(res.status, 200, "agent stream status=" + res.status);
      const frames = parseSse(res.text);
      const text = frames
        .map((f) => (f.choices && f.choices[0] && f.choices[0].delta && f.choices[0].delta.content) || "")
        .join("");
      assert.ok(text.includes("beta-ok"), "streamed content=" + JSON.stringify(text.slice(0, 200)));
      assert.ok(frames.some((f) => f.done === true), "missing [DONE]");
      console.log("SMART_ROUTE_AGENT_STREAM_OK");
    });

    await expectAsync("all-rate-limited auto returns 502 with no choices", async () => {
      const saved = await json("/api/admin/routing", "POST", {
        action: "save",
        name: "All Limited",
        models: [
          { provider: FAIL_ID, model: "alpha" },
          { provider: FAIL2_ID, model: "epsilon" },
        ],
      });
      assert.strictEqual(saved.status, 200, "save status=" + saved.status);
      const virtual = saved.json.group.virtualModel;
      assert.ok(String(virtual).startsWith("auto:"), "virtualModel=" + virtual);

      const nonStream = await json(
        "/v1/chat/completions",
        "POST",
        {
          model: virtual,
          messages: [{ role: "user", content: "hello" }],
          tools: [TIME_TOOL],
          stream: false,
        },
        undefined,
      );
      assert.strictEqual(nonStream.status, 502, "non-stream status=" + nonStream.status);
      assert.strictEqual(nonStream.json.choices, undefined, "failure carried choices");
      assert.ok(nonStream.json.error, "missing error object");
      assert.ok(
        /RateLimited|rate limit/i.test(String(nonStream.json.error.message || "")),
        "error message=" + String(nonStream.json.error.message || ""),
      );
      const ledger = await json("/api/admin/rate-limits", "GET");
      const buckets = (ledger.json && ledger.json.limits) || {};
      const active = Object.values(buckets).find((entry) =>
        (entry.models || []).some(
          (m) => m.provider === FAIL_ID && m.model === "alpha",
        ),
      );
      const limited = active
        ? (active.models || []).filter(
            (m) =>
              (m.provider === FAIL_ID && m.model === "alpha") ||
              (m.provider === FAIL2_ID && m.model === "epsilon"),
          )
        : [];
      assert.strictEqual(ledger.status, 200, "ledger status=" + ledger.status);
      assert.strictEqual(
        limited.length,
        2,
        "rate ledger entries=" + JSON.stringify(active && active.models),
      );
      console.log("SMART_ROUTE_RATE_LEDGER_OK");
      assert.ok(
        Array.isArray(nonStream.json.error.tried_providers),
        "tried_providers=" + JSON.stringify(nonStream.json.error.tried_providers),
      );
      // A model that is already inside its 429 cooldown is skipped, not
      // hammered again; in that case the honest state is "nothing tried"
      // plus the rate_limited code.
      if (nonStream.json.error.tried_providers.length === 0) {
        assert.strictEqual(
          nonStream.json.error.code,
          "rate_limited",
          "empty tried_providers without rate_limited code",
        );
      }

      const stream = await json(
        "/v1/chat/completions",
        "POST",
        {
          model: virtual,
          messages: [{ role: "user", content: "hello" }],
          tools: [TIME_TOOL],
          stream: true,
        },
        undefined,
      );
      assert.strictEqual(stream.status, 502, "stream status=" + stream.status);
      assert.strictEqual(stream.json.choices, undefined, "stream failure carried choices");
      assert.ok(
        /RateLimited|rate limit/i.test(String(stream.json.error.message || "")),
        "stream error message=" + String(stream.json.error.message || ""),
      );

      await json("/api/admin/routing", "POST", {
        action: "delete",
        id: saved.json.group.id,
      });
      console.log("SMART_ROUTE_ALL_LIMITED_OK");
    });

    const restored = await json("/api/admin/routing", "POST", {
      action: "default",
      id: groupId,
    });
    if (restored.status !== 200) {
      fail("restore default group", "status=" + restored.status);
    }

    await expectAsync("GROUP_DELETE_AND_DEFAULT_PROMOTION", async () => {
      const second = await json("/api/admin/routing", "POST", {
        action: "save",
        name: "Second Group",
        models: [{ provider: OK_ID, model: "beta" }],
      });
      assert.strictEqual(second.status, 200, "second save status=" + second.status);
      const secondId = second.json.group.id;
      assert.strictEqual(second.json.group.virtualModel, "auto:" + secondId, "second virtual=" + second.json.group.virtualModel);

      const del = await json("/api/admin/routing", "POST", { action: "delete", id: secondId });
      assert.strictEqual(del.status, 200, "delete status=" + del.status);
      assert.strictEqual(del.json.defaultGroupId, groupId, "default not preserved after delete");
    });
  } finally {
    try {
      child.kill("SIGTERM");
    } catch (_) {
      /* already gone */
    }
    for (const stub of [failStub, okStub, fail2Stub, toolStub, geminiStub]) {
      try {
        stub.close();
      } catch (_) {
        /* already gone */
      }
    }
  }
}

(async () => {
  console.log("=== static gate ===");
  staticChecks();
  console.log("=== live gate ===");
  await liveCheck();
  console.log("");
  console.log("passed=" + passed + " failed=" + failed);
  if (failed === 0) console.log("SMART_ROUTE_OK");
  process.exit(failed === 0 ? 0 : 1);
})().catch((error) => {
  console.error("FATAL", error && error.stack ? error.stack : error);
  process.exit(1);
});
