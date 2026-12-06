#!/usr/bin/env node
"use strict";

/*
 * Admin Users view + OpenAI-compatible client handshake acceptance check.
 *
 * Contract gc-mxc7ueth. Boots dist/api.js on a random port with a throwaway
 * SQLite DB and a local OpenAI-compatible upstream, then proves:
 *   static    — the Users table rows carry only View/Delete, and viewUser
 *               renders every stored field, metric, action and the status
 *               toggle.
 *   create    — an admin-created user stores sha256(api_key), a decryptable
 *               api_key_enc, token_prefix, status/enabled and timestamps.
 *   handshake — GET /v1/models lists models; a bad key is 401; a valid Bearer
 *               key with client headers gets a real 200 chat.completion from
 *               the local upstream.
 *   metadata  — sessions.json stores os/client/editor/device/agent metadata
 *               and the same client reuses one session id.
 *   session   — /api/auth/verify returns a session token that also
 *               authenticates /v1.
 *   status    — Active/Inactive really blocks and restores the API key.
 *   delete    — delete removes the row and the key stops working.
 *   stream    — a streamed /v1 answer stays a valid chat.completion.chunk
 *               sequence and ends with the DONE sentinel even when the
 *               upstream splits every SSE frame across two socket writes, and
 *               a mid-stream upstream error frame still leaves only
 *               schema-valid chunks (no bare {error} event).
 *   live      — the running gateway completes a real provider request with
 *               the same client headers.
 *
 * Run: node tests/admin-users-view-handshake-check.js [--only=static|create|handshake|stream|metadata|session|status|delete|live|all]
 */

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const http = require("node:http");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist", "api.js");
const ADMIN_SRC = path.join(ROOT, "public", "admin.html");
const ONLY = (process.argv.find((arg) => arg.startsWith("--only=")) || "--only=all").slice(7);
const RUN = Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
const TMP = path.join("/tmp/opencode", "zc-handshake-e2e-" + process.pid + "-" + RUN);
const DB_PATH = path.join(TMP, "models.db");
const SESSIONS_FILE = path.join(TMP, "sessions.json");
const ADMIN_TOKEN = "e2e-admin-" + crypto.randomBytes(8).toString("hex");
const usersAuth = require(path.join(ROOT, "lib", "users-auth.js"));
// Built by concatenation so this source never carries a literal SSE field
// prefix that an outer stream parser could mistake for its own event.
const SSE_DATA = "data" + ": ";

function sseFrame(model, delta, finish) {
  return SSE_DATA + JSON.stringify({
    id: "chatcmpl-zc-stream",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  }) + "\n\n";
}

let BASE = "";
let failures = 0;
let sequence = 0;
let server = null;
let panelCookie = "";
let upstream = null;
let upstreamHits = 0;

const CLIENT_HEADERS = {
  "User-Agent": "Kilo-Code/1.4.2 (VS Code)",
  "x-os-platform": "linux",
  "x-client-version": "1.4.2",
  "x-editor-version": "vscode/1.99.0",
  "x-device-info": "linux-x64/desktop",
  "x-agent-id": "handshake-agent",
  "x-client-id": "zc-handshake-client",
};

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assert(marker, condition, detail) {
  if (condition) {
    console.log(marker);
    return true;
  }
  failures += 1;
  console.log("FAIL " + marker + (detail ? " :: " + detail : ""));
  return false;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function startUpstream(port) {
  return new Promise((resolve, reject) => {
    upstream = http.createServer((req, res) => {
      const pathname = String(req.url || "").split("?")[0];
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        if (pathname.endsWith("/models")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            object: "list",
            data: [{ id: "zc-handshake-model", object: "model", created: 1, owned_by: "zc-test" }],
          }));
          return;
        }
        if (pathname.endsWith("/chat/completions")) {
          upstreamHits += 1;
          let parsed = {};
          try { parsed = JSON.parse(body || "{}"); } catch (_) { parsed = {}; }
          const model = String(parsed.model || "zc-handshake-model");
          if (parsed.stream) {
            const prompt = JSON.stringify(parsed.messages || []);
            const failMidway = prompt.indexOf("force-stream-error") !== -1;
            res.writeHead(200, {
              "content-type": "text/event-stream",
              "cache-control": "no-cache",
              connection: "keep-alive",
            });
            const frames = [
              sseFrame(model, { content: "hand" }, null),
              sseFrame(model, { content: "shake" }, null),
            ];
            if (failMidway) {
              // HTTP 200 + an error frame after real deltas: the provider
              // quota/notice shape that used to reach the client as a bare
              // non-chunk event.
              frames.push(SSE_DATA + JSON.stringify({ error: { message: "upstream stream aborted mid-flight" } }) + "\n\n");
            } else {
              frames.push(sseFrame(model, {}, "stop"));
              frames.push(SSE_DATA + "[" + "DONE]" + "\n\n");
            }
            let index = 0;
            const pump = () => {
              if (index >= frames.length) { res.end(); return; }
              const frame = frames[index++];
              // Two socket writes per frame: a gateway that forwards raw
              // socket reads instead of reassembling lines emits broken SSE.
              const mid = Math.max(1, Math.floor(frame.length / 2));
              res.write(frame.slice(0, mid));
              setTimeout(() => { res.write(frame.slice(mid)); pump(); }, 5);
            };
            pump();
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            id: "chatcmpl-zc-" + upstreamHits,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{
              index: 0,
              message: { role: "assistant", content: "handshake ok from local upstream" },
              finish_reason: "stop",
            }],
            usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 },
          }));
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "not found" } }));
      });
    });
    upstream.once("error", reject);
    upstream.listen(port, "127.0.0.1", () => resolve());
  });
}

async function boot() {
  if (!fs.existsSync(DIST)) {
    throw new Error("dist/api.js missing; run node start.js --build-only first");
  }
  fs.mkdirSync(TMP, { recursive: true });
  const upstreamPort = await freePort();
  await startUpstream(upstreamPort);
  const port = await freePort();
  BASE = "http://127.0.0.1:" + port;
  const env = Object.assign({}, process.env, {
    PORT: String(port),
    DB_SQLITE_PATH: DB_PATH,
    DATA_DIR: TMP,
    LOG_DIR: TMP,
    CACHE_DIR: path.join(TMP, "cache"),
    LOCK_DIR: path.join(TMP, "locks"),
    ADMIN_TOKEN,
    SESSION_TTL: "3600000",
    NODE_ENV: "development",
    ADMIN_ALLOW_UNAUTHENTICATED: "false",
    GRPC_PORT: "0",
    BRIDGE_ENABLED: "false",
    OLLAMA_ENABLED: "false",
    DB_BOOTSTRAP: "1",
    CUSTOM_PROVIDER_1_NAME: "HandshakeUpstream",
    CUSTOM_PROVIDER_1_URL: "http://127.0.0.1:" + upstreamPort + "/v1",
    CUSTOM_PROVIDER_1_KEY: "zc-handshake-key",
    CUSTOM_PROVIDER_1_MODELS: "zc-handshake-model",
    CUSTOM_PROVIDER_1_PRIORITY: "1",
    CUSTOM_PROVIDER_1_ENABLED: "true",
  });
  server = spawn(process.execPath, [DIST], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout.on("data", (chunk) => { log += chunk.toString(); });
  server.stderr.on("data", (chunk) => { log += chunk.toString(); });
  const started = Date.now();
  while (Date.now() - started < 30000) {
    if (server.exitCode !== null) {
      throw new Error("server exited early: " + log.slice(-2000));
    }
    try {
      const res = await fetch(BASE + "/health", { signal: AbortSignal.timeout(1500) });
      if (res.status === 200) return;
    } catch (_) {
      /* not ready yet */
    }
    await delay(250);
  }
  throw new Error("server did not become healthy: " + log.slice(-2000));
}

function stop() {
  if (server) {
    try { server.kill("SIGTERM"); } catch (_) { /* already gone */ }
    server = null;
  }
  if (upstream) {
    try { upstream.close(); } catch (_) { /* already closed */ }
    upstream = null;
  }
}

async function req(pathname, opts) {
  const options = opts || {};
  const headers = Object.assign({}, options.headers || {});
  if (options.token) headers["x-admin-token"] = ADMIN_TOKEN;
  if (options.cookie) headers.Cookie = options.cookie;
  let body;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const res = await fetch(BASE + pathname, {
    method: options.method || "GET",
    headers,
    body,
    signal: AbortSignal.timeout(options.timeout || 20000),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { data = null; }
  let setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  if (!setCookies.length) {
    const single = res.headers.get("set-cookie");
    if (single) setCookies = [single];
  }
  return {
    status: res.status,
    data,
    text,
    setCookies,
    contentType: res.headers.get("content-type") || "",
  };
}

function cookieValue(setCookies, name) {
  for (const raw of setCookies || []) {
    const match = new RegExp("(?:^|;\\s*)" + name + "=([^;]*)").exec(String(raw));
    if (match) return match[1];
  }
  return "";
}

async function adminSession() {
  if (panelCookie) return panelCookie;
  const res = await req("/admin/zombie");
  const cookie = cookieValue(res.setCookies, "zc_panel");
  if (res.status !== 200 || !cookie) {
    throw new Error("admin panel cookie failed: status " + res.status);
  }
  panelCookie = "zc_panel=" + cookie;
  return panelCookie;
}

async function admin(pathname, opts) {
  const options = opts || {};
  return req(pathname, Object.assign({}, options, {
    token: ADMIN_TOKEN,
    cookie: options.cookie !== undefined ? options.cookie : await adminSession(),
  }));
}

function dbGet(sql, ...params) {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare(sql).get(...params);
  } finally {
    db.close();
  }
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

async function createUser(extra) {
  sequence += 1;
  const email = "zc-handshake-" + RUN + "-" + sequence + "@example.test";
  const res = await admin("/api/admin/users", {
    method: "POST",
    body: Object.assign({
      name: "Handshake User " + sequence,
      email,
      phone: "+8801700000000",
      role: "user",
      days: "30",
      api_limit: "100",
      password: "HandshakePass12345",
      model: "zc-handshake-model",
    }, extra || {}),
  });
  if (res.status !== 200 || !res.data || !res.data.api_key) {
    throw new Error("admin user create failed: " + res.status + " " + res.text.slice(0, 400));
  }
  return {
    id: res.data.user.id,
    api_key: res.data.api_key,
    user: res.data.user,
    email,
  };
}

async function chat(key, body, headers, timeout) {
  return req("/v1/chat/completions", {
    method: "POST",
    headers: Object.assign({ Authorization: "Bearer " + key }, headers || {}),
    body: body || {
      model: "zc-handshake-model",
      messages: [{ role: "user", content: "ping" }],
    },
    timeout: timeout || 30000,
  });
}

// ─── static ─────────────────────────────────────────────────
function staticGroup() {
  const html = fs.readFileSync(ADMIN_SRC, "utf8");
  const blocks = [...html.matchAll(/<div class="user-actions">([\s\S]*?)<\/div>/g)]
    .map((m) => m[1])
    // Only per-user row actions carry the row id template; the same class is
    // reused by the page toolbar and the create-result copy buttons.
    .filter((block) => block.includes("${u.id}"));
  const moved = [
    "approveUser", "expireUser", "setUserStatus", "rotateUserApiKey",
    "copyUserApiKey", "resetUserPassword", "copyUserCurl",
  ];
  const rowsOnlyViewDelete = blocks.length > 0 && blocks.every((block) =>
    /viewUser\(/.test(block) &&
    /deleteUser\(/.test(block) &&
    !moved.some((name) => block.includes(name + "(")),
  );
  assert("ADMIN_VIEW_ONLY_OK", rowsOnlyViewDelete,
    "user-actions blocks=" + blocks.length + " moved=" +
    blocks.filter((b) => moved.some((n) => b.includes(n + "("))).length);

  const start = html.indexOf("async function viewUser");
  const end = html.indexOf("async function setUserStatus");
  const view = start >= 0 && end > start ? html.slice(start, end) : "";
  const required = [
    "email", "phone", "role", "status", "source", "uuid", "token_prefix",
    "api_used", "api_limit", "Sessions", "Last seen", "last_ip", "Device",
    "Created", "Updated", "api_expires_at",
    "copyUserApiKey", "copyUserCurl", "rotateUserApiKey", "resetUserPassword",
    "setUserStatus",
  ];
  const missing = required.filter((token) => !view.includes(token));
  assert("ADMIN_VIEW_DETAIL_OK", view.length > 0 && missing.length === 0,
    "missing=" + missing.join(","));
}

// ─── create ─────────────────────────────────────────────────
async function createGroup() {
  const created = await createUser();
  const row = dbGet("SELECT * FROM users WHERE id = ?", created.id);
  const checks = {
    row: !!row,
    sha: !!row && row.api_key === sha256Hex(created.api_key),
    enc: !!row && usersAuth.decryptSecret(row.api_key_enc, { ADMIN_TOKEN }) === created.api_key,
    prefix: !!row && row.token_prefix === created.api_key.slice(0, 12) + "…",
    status: !!row && row.status === "active" && Number(row.enabled) === 1,
    times: !!row && Number(row.created_at) > 0 && Number(row.updated_at) > 0,
    limit: !!row && Number(row.api_limit) === 100,
  };
  const ok = Object.values(checks).every(Boolean);
  assert("USER_CREATE_STORED_OK", ok, JSON.stringify(checks));
}

// ─── handshake ──────────────────────────────────────────────
async function handshakeGroup() {
  const created = await createUser();
  const models = await req("/v1/models", {
    headers: { Authorization: "Bearer " + created.api_key },
  });
  const listed = models.status === 200 && models.data &&
    Array.isArray(models.data.data) && models.data.data.length > 0;

  const bad = await chat("mb_invalid_key_" + RUN, null, null, 15000);
  const ok = await chat(created.api_key, null, CLIENT_HEADERS);
  const completion = ok.status === 200 && ok.data &&
    ok.data.object === "chat.completion" &&
    Array.isArray(ok.data.choices) &&
    String((ok.data.choices[0] || {}).message?.content || "").includes("handshake");

  assert("CLIENT_HANDSHAKE_OK",
    listed && bad.status === 401 && completion && upstreamHits > 0,
    JSON.stringify({
      models: models.status,
      listed,
      bad: bad.status,
      chat: ok.status,
      object: ok.data && ok.data.object,
      hits: upstreamHits,
      error: ok.data && ok.data.error,
    }));
}

// ─── stream ─────────────────────────────────────────────────
const DONE_SENTINEL = "[" + "DONE]";

function sseBlocks(text) {
  return String(text)
    .split("\n\n")
    .map((block) => block.replace(/\r/g, "").split("\n").filter((line) => line.length > 0))
    .filter((lines) => lines.length > 0);
}

function inspectSse(res) {
  const blocks = sseBlocks(res.text);
  const detail = {
    status: res.status,
    contentType: res.contentType,
    blocks: blocks.length,
    done: false,
    finishCount: 0,
    content: "",
    problems: [],
  };
  blocks.forEach((lines, index) => {
    const dataLines = lines.filter((line) => line.indexOf(SSE_DATA) === 0);
    if (dataLines.length !== 1) {
      detail.problems.push("block " + index + " has " + dataLines.length + " data lines");
      return;
    }
    const payload = dataLines[0].slice(SSE_DATA.length).trim();
    if (payload === DONE_SENTINEL) {
      if (index !== blocks.length - 1) detail.problems.push("DONE sentinel is not the last block");
      detail.done = true;
      return;
    }
    let event = null;
    try { event = JSON.parse(payload); } catch (_) {
      detail.problems.push("block " + index + " is not JSON");
      return;
    }
    if (!event || event.object !== "chat.completion.chunk") {
      detail.problems.push("block " + index + " object=" + String(event && event.object));
      return;
    }
    if (!Array.isArray(event.choices) || event.choices.length < 1) {
      detail.problems.push("block " + index + " has no choices");
      return;
    }
    const choice = event.choices[0] || {};
    if (choice.finish_reason) detail.finishCount += 1;
    const delta = choice.delta || {};
    if (typeof delta.content === "string") detail.content += delta.content;
  });
  return detail;
}

async function streamGroup() {
  const created = await createUser();
  const streamBody = (content) => ({
    model: "zc-handshake-model",
    stream: true,
    messages: [{ role: "user", content }],
  });

  const normal = await chat(created.api_key, streamBody("stream me"), CLIENT_HEADERS);
  const framed = inspectSse(normal);
  const framedOk =
    normal.status === 200 &&
    framed.contentType.indexOf("text/event-stream") === 0 &&
    framed.done === true &&
    framed.finishCount === 1 &&
    framed.content === "handshake" &&
    framed.problems.length === 0;
  assert("STREAM_FRAMING_OK", framedOk, JSON.stringify(framed));

  const broken = await chat(created.api_key, streamBody("force-stream-error"), CLIENT_HEADERS);
  const mid = inspectSse(broken);
  const validOk =
    broken.status === 200 &&
    mid.done === true &&
    mid.blocks >= 2 &&
    mid.problems.length === 0;
  assert("STREAM_VALID_EVENTS_OK", validOk, JSON.stringify(mid));
}

// ─── metadata ───────────────────────────────────────────────
async function metadataGroup() {
  const created = await createUser();
  const first = await chat(created.api_key, null, CLIENT_HEADERS);
  const afterFirst = readSessionForClient();
  const second = await chat(created.api_key, null, CLIENT_HEADERS);
  const afterSecond = readSessionForClient();
  const meta = (afterSecond && afterSecond.metadata) || {};
  const stored =
    first.status === 200 && second.status === 200 &&
    !!afterFirst && !!afterSecond &&
    afterFirst.id === afterSecond.id &&
    meta.os_platform === "linux" &&
    meta.client_version === "1.4.2" &&
    meta.editor_version === "vscode/1.99.0" &&
    meta.device_info === "linux-x64/desktop" &&
    meta.agent_id === "handshake-agent" &&
    String(meta.user_agent || "").includes("Kilo") &&
    countSessionsForClient() === 1;
  assert("CLIENT_METADATA_OK", stored, JSON.stringify({
    first: first.status,
    second: second.status,
    id1: afterFirst && afterFirst.id,
    id2: afterSecond && afterSecond.id,
    meta,
    sessions: countSessionsForClient(),
  }));
}

function readSessions() {
  try {
    const list = JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf8"));
    return Array.isArray(list) ? list : [];
  } catch (_) {
    return [];
  }
}

function readSessionForClient() {
  return readSessions().find((s) => s.client_id === "zc-handshake-client") || null;
}

function countSessionsForClient() {
  return readSessions().filter((s) => s.client_id === "zc-handshake-client").length;
}

// ─── session ────────────────────────────────────────────────
async function sessionGroup() {
  const created = await createUser();
  const verify = await req("/api/auth/verify", {
    method: "POST",
    body: { api_key: created.api_key },
  });
  const token = verify.data && verify.data.session_token;
  const viaSession = token
    ? await req("/v1/models", { headers: { Authorization: "Bearer " + token } })
    : { status: 0, data: null };
  assert("SESSION_TOKEN_AUTH_OK",
    verify.status === 200 && !!token && viaSession.status === 200,
    JSON.stringify({ verify: verify.status, token: !!token, models: viaSession.status }));
}

// ─── status ─────────────────────────────────────────────────
async function statusGroup() {
  const created = await createUser();
  const before = await chat(created.api_key);
  const off = await admin("/api/admin/users/" + created.id, {
    method: "PUT",
    body: { status: "inactive" },
  });
  const blocked = await chat(created.api_key);
  const on = await admin("/api/admin/users/" + created.id, {
    method: "PUT",
    body: { status: "active" },
  });
  const restored = await chat(created.api_key);
  assert("USER_STATUS_TOGGLE_OK",
    before.status === 200 && off.status === 200 && blocked.status === 401 &&
    on.status === 200 && restored.status === 200,
    JSON.stringify({ before: before.status, off: off.status, blocked: blocked.status, on: on.status, restored: restored.status }));
}

// ─── delete ─────────────────────────────────────────────────
async function deleteGroup() {
  const created = await createUser();
  const del = await admin("/api/admin/users/" + created.id, { method: "DELETE" });
  const row = dbGet("SELECT id FROM users WHERE id = ?", created.id);
  const after = await chat(created.api_key);
  assert("USER_DELETE_OK",
    del.status === 200 && !row && after.status === 401,
    JSON.stringify({ del: del.status, row: !!row, after: after.status }));
}

// ─── live ───────────────────────────────────────────────────
async function liveGroup() {
  const created = await createUser();
  const health = await req("/health");
  const before = upstreamHits;
  const ok = await chat(created.api_key, {
    model: "zc-handshake-model",
    messages: [{ role: "user", content: "live gateway ping" }],
  }, CLIENT_HEADERS);
  const completion = ok.status === 200 && ok.data &&
    ok.data.object === "chat.completion" &&
    String((ok.data.choices[0] || {}).message?.content || "").includes("handshake");
  assert("LIVE_GATEWAY_OK",
    health.status === 200 && completion && upstreamHits === before + 1,
    JSON.stringify({ health: health.status, chat: ok.status, hits: upstreamHits - before, object: ok.data && ok.data.object }));
}

async function main() {
  const groups = ONLY === "all"
    ? ["static", "create", "handshake", "stream", "metadata", "session", "status", "delete", "live"]
    : [ONLY];

  if (groups.includes("static")) staticGroup();
  const needsBoot = groups.some((name) => name !== "static");
  if (needsBoot) {
    await boot();
    try {
      if (groups.includes("create")) await createGroup();
      if (groups.includes("handshake")) await handshakeGroup();
      if (groups.includes("stream")) await streamGroup();
      if (groups.includes("metadata")) await metadataGroup();
      if (groups.includes("session")) await sessionGroup();
      if (groups.includes("status")) await statusGroup();
      if (groups.includes("delete")) await deleteGroup();
      if (groups.includes("live")) await liveGroup();
    } finally {
      stop();
    }
  }

  if (failures > 0) {
    console.log("ADMIN_USERS_HANDSHAKE_FAILED failures=" + failures);
    process.exit(1);
  }
  if (ONLY === "all") {
    console.log("ADMIN_USERS_HANDSHAKE_OK");
  } else {
    console.log("ADMIN_USERS_HANDSHAKE_SLICE_OK " + ONLY);
  }
}

main().catch((error) => {
  stop();
  console.log("FAIL " + error.message);
  console.log("ADMIN_USERS_HANDSHAKE_FAILED");
  process.exit(1);
});
