#!/usr/bin/env node
"use strict";

/**
 * tests/chat-account-features-e2e-check.js
 *
 * The account features of the shipped chat UI, proven against an isolated live
 * gateway and a real Chromium over CDP (no HTTP-only browser mocks):
 *
 *   1. GET /chat serves the real page: user-id chip, logout, canvas panel,
 *      export hook and the /v1/models auto-load code.
 *   2. A real HTTP registration stays inactive until the real admin approval
 *      endpoint activates it; the browser then logs in through the page form,
 *      so users.device_info and sessions.device_info hold the browser's real
 *      platform / timezone / screen / viewport data.
 *   3. The header shows the signed-in user id and logout revokes the session
 *      on the server, not only in localStorage.
 *   4. The model list auto-loads from /v1/models with no Base URL pasted.
 *   5. Streaming answer, canvas render, web search and file ingest each travel
 *      the real browser path to a provider.
 *   6. GET /api/chat/export returns this user's rows only, needs a session and
 *      never carries a secret.
 *
 * Modes:
 *   node tests/chat-account-features-e2e-check.js
 *   node tests/chat-account-features-e2e-check.js --only=stream|canvas|websearch|upload
 *
 * Prints ZC_CHAT_ACCOUNT_FEATURES_OK only when every selected check passes.
 */

const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join("/tmp/opencode", "chat-account-e2e-" + process.pid);

const ONLY_ARG = process.argv.find((a) => a.startsWith("--only="));
const ONLY = ONLY_ARG ? ONLY_ARG.slice("--only=".length) : "";
const MODES = new Set(["stream", "canvas", "websearch", "upload"]);
if (ONLY && !MODES.has(ONLY)) {
  console.error("unknown --only=" + ONLY + " (stream|canvas|websearch|upload)");
  process.exit(2);
}

const EMAIL = "chat-account-e2e@example.test";
const PASSWORD = "chat-account-e2e-pass";
const ADMIN_TOKEN = "chat-account-e2e-admin";
const USER_NAME = "Chat Account E2E";
const STREAM_MARKER = "CHAT_ACCOUNT_STREAM_OK";
const CANVAS_MARKER = "CHAT_ACCOUNT_CANVAS_OK";
const UPLOAD_MARKER = "CHAT_ACCOUNT_UPLOAD_OK";
const ATTACH_NAME = "chat-account-e2e.txt";
const ATTACH_TEXT = "CHAT_ACCOUNT_ATTACHMENT_BYTES\n";

// This host has a snap shim named chromium-browser that exits immediately.
// Prefer a real binary: explicit CHROME_BIN, then Chromium/Chrome, then the
// Playwright headless shell that ships with the local browser tooling.
function usableChrome() {
  const explicit = process.env.CHROME_BIN;
  if (explicit && fs.existsSync(explicit)) return explicit;
  const names = ["chromium", "google-chrome", "google-chrome-stable", "chromium-browser"];
  for (const name of names) {
    try {
      const p = require("child_process")
        .execFileSync("sh", ["-c", "command -v " + name], { encoding: "utf8" })
        .trim();
      if (!p) continue;
      const probe = require("child_process").spawnSync(p, ["--version"], {
        encoding: "utf8",
        timeout: 5000,
      });
      if (probe.status === 0 && /chrom/i.test(String(probe.stdout))) return p;
    } catch (_) {}
  }
  const cache = path.join(os.homedir(), ".cache", "ms-playwright");
  try {
    for (const name of fs.readdirSync(cache).filter((n) => n.startsWith("chromium_headless_shell-")).sort().reverse()) {
      const p = path.join(cache, name, "chrome-headless-shell-linux64", "chrome-headless-shell");
      if (fs.existsSync(p)) return p;
    }
  } catch (_) {}
  return "";
}
const chrome = usableChrome();
if (chrome) process.env.CHROME_BIN = chrome;
const { CDPipe } = require(path.join(ROOT, "cdp-pipe.js"));

let pass = 0;
let fail = 0;
function ok(name, detail) {
  pass += 1;
  console.log("PASS " + name + (detail ? " :: " + detail : ""));
}
function bad(name, detail) {
  fail += 1;
  console.log("FAIL " + name + (detail ? " :: " + detail : ""));
}
function check(name, cond, detail) {
  cond ? ok(name, detail) : bad(name, detail);
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function request(port, pathname, options) {
  const opts = options || {};
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? null : Buffer.from(String(opts.body));
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method: opts.method || "GET",
        headers: Object.assign(
          {},
          payload ? { "content-length": payload.length } : {},
          opts.headers || {},
        ),
        timeout: opts.timeout || 30000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          let json = null;
          try {
            json = JSON.parse(body.toString("utf8"));
          } catch (_) {}
          resolve({ status: res.statusCode, headers: res.headers, text: body.toString("utf8"), json });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(payload || undefined);
  });
}

/**
 * Local OpenAI-compatible provider. The reply depends on the prompt so one
 * stub can prove streaming, canvas and file ingest without a cloud model.
 * Every request body is kept for assertions.
 */
function startStub() {
  const state = { hits: 0, last: null, bodies: [] };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      state.hits += 1;
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch (_) {}
      state.last = body;
      state.bodies.push(raw);
      // Only the last user turn decides the reply: earlier turns stay in the
      // history, so matching the whole transcript would answer an old task.
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const lastUser = messages.filter((m) => m && m.role === "user").pop();
      const prompt = Array.isArray(lastUser && lastUser.content)
        ? lastUser.content.map((part) => (part && part.text) || "").join("\n")
        : String((lastUser && lastUser.content) || "");
      let reply = STREAM_MARKER;
      if (prompt.includes("CANVAS_TASK")) {
        reply =
          "Here is the page you asked for:\n\n```html\n<!doctype html><html><body><h1>" +
          CANVAS_MARKER +
          "</h1></body></html>\n```\n";
      } else if (prompt.includes("UPLOAD_TASK")) {
        reply = UPLOAD_MARKER;
      }
      if (body.stream) {
        const head = reply.slice(0, Math.max(1, Math.floor(reply.length / 2)));
        const tail = reply.slice(head.length);
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const frame = (delta, finish) =>
          "data: " +
          JSON.stringify({
            id: "chatcmpl-chat-account-" + state.hits,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: "stub-chat",
            choices: [{ index: 0, delta, finish_reason: finish }],
          }) +
          "\n\n";
        res.write(frame({ role: "assistant", content: head }, null));
        res.write(frame({ content: tail }, null));
        res.write(frame({}, "stop"));
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      const text = JSON.stringify({
        id: "chatcmpl-chat-account-" + state.hits,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "stub-chat",
        choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, state, port: server.address().port }));
  });
}

async function waitHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await request(port, "/health", { timeout: 2000 });
      if (res.status === 200 && res.json && res.json.healthy === true) return res.json;
    } catch (_) {}
    await sleep(250);
  }
  return null;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  child.kill("SIGTERM");
  for (let i = 0; i < 40; i++) {
    if (child.exitCode !== null || child.signalCode) return;
    await sleep(100);
  }
  child.kill("SIGKILL");
}

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
      last = value;
    } catch (error) {
      last = error.message;
    }
    await sleep(200);
  }
  throw new Error(
    "timeout waiting for " + label + (last ? " (last=" + String(last).slice(0, 200) + ")" : ""),
  );
}

function readRow(dbPath, sql) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).get();
  } finally {
    db.close();
  }
}

function parseJson(raw) {
  try {
    return JSON.parse(String(raw || "{}"));
  } catch (_) {
    return {};
  }
}

(async () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(path.join(TMP, "data"), { recursive: true });
  fs.mkdirSync(path.join(TMP, "logs"), { recursive: true });
  fs.mkdirSync(path.join(TMP, "admin"), { recursive: true });

  const stub = await startStub();
  const port = await freePort();
  const env = Object.assign({}, process.env, {
    PORT: String(port),
    GRPC: "0",
    GRPC_PORT: String(await freePort()),
    HTTPS_PORT: String(await freePort()),
    UDS_PORT: String(await freePort()),
    APP_ROOT: TMP,
    DATA_DIR: path.join(TMP, "data"),
    LOG_DIR: path.join(TMP, "logs"),
    DB_SQLITE_PATH: path.join(TMP, "models.db"),
    DB_BOOTSTRAP: "1",
    UDS: path.join(TMP, "mcp.sock"),
    UDS_OPENAI: "0",
    ADMIN_DIR: path.join(TMP, "admin"),
    INSTANCE_ID: "chat-account-e2e-" + Date.now(),
    ADMIN_TOKEN,
    ADMIN_ALLOW_UNAUTHENTICATED: "false",
    OPENCODE_ENABLED: "false",
    GROQ_BASE: "http://127.0.0.1:9/v1",
    GEMINI_BASE: "http://127.0.0.1:9",
    OLLAMA_BASE: "http://127.0.0.1:9",
    OLLAMA_CLOUD_BASE: "http://127.0.0.1:9",
    BRIDGE_ENABLED: "0",
    MAX_BODY_SIZE: "10485760",
    CUSTOM_PROVIDER_1_URL: "http://127.0.0.1:" + stub.port + "/v1",
    CUSTOM_PROVIDER_1_NAME: "StubChat",
    CUSTOM_PROVIDER_1_MODELS: "stub-chat",
    CUSTOM_PROVIDER_1_MEDIA: "true",
  });

  const gateway = spawn(process.execPath, [path.join(ROOT, "api.js")], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let gatewayLog = "";
  gateway.stdout.on("data", (chunk) => (gatewayLog += chunk.toString()));
  gateway.stderr.on("data", (chunk) => (gatewayLog += chunk.toString()));
  const cdp = new CDPipe({ viewport: { width: 1280, height: 900 } });
  const tab = { page: null };
  let userId = 0;

  const evalIn = (expression) => cdp.eval(expression, tab.page.sessionId);
  const sendChat = async (text) => {
    await evalIn(
      "(function(){const el=document.getElementById('chatInputArea');" +
        "el.value=" + JSON.stringify(text) + ";" +
        "el.dispatchEvent(new Event('input',{bubbles:true}));" +
        "document.getElementById('sendMsgBtn').click();return true;})()",
    );
  };

  try {
    const health = await waitHealth(port, 60000);
    if (!health) {
      bad("isolated gateway healthy", gatewayLog.slice(-2500));
      throw new Error("gateway did not start");
    }
    ok("isolated gateway healthy", "models=" + health.models + " agents=" + health.agents);

    // ── The shipped page, not a fixture ──────────────────────────────
    const served = await request(port, "/chat");
    check(
      "GET /chat serves the real chat UI",
      served.status === 200 &&
        served.text.includes('id="authUserId"') &&
        served.text.includes('id="logoutBtn"') &&
        served.text.includes('id="canvasPanel"') &&
        served.text.includes("exportMyData") &&
        served.text.includes("loadServerModels"),
      "status=" + served.status + " bytes=" + served.text.length,
    );

    // ── Register -> admin approve -> browser login ───────────────────
    const reg = await request(port, "/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: USER_NAME,
        email: EMAIL,
        password: PASSWORD,
        device_info: { source: "register-http" },
      }),
    });
    check(
      "register creates an inactive account",
      reg.status === 201 && reg.json && reg.json.status === "inactive",
      "status=" + reg.status + " body=" + reg.text.slice(0, 120),
    );

    const panel = await request(port, "/admin/zombie", {
      headers: { "x-admin-token": ADMIN_TOKEN },
    });
    const panelCookie = String((panel.headers["set-cookie"] || [])[0] || "").split(";")[0];
    check(
      "admin panel mints a panel session",
      panel.status === 200 && /^zc_panel=/.test(panelCookie),
      "status=" + panel.status,
    );
    const adminHeaders = { "x-admin-token": ADMIN_TOKEN, cookie: panelCookie };
    const list = await request(port, "/api/admin/users", { headers: adminHeaders });
    const rows = (list.json && list.json.users) || [];
    const row = rows.find((u) => String(u.email || "").toLowerCase() === EMAIL);
    userId = row ? Number(row.id) : 0;
    check("admin list shows the new user", !!row, "users=" + rows.length + " id=" + userId);

    const approve = await request(port, "/api/admin/users/" + userId + "/approve", {
      method: "POST",
      headers: adminHeaders,
    });
    check(
      "admin approval activates the account",
      approve.status === 200 && approve.json && approve.json.status === "active",
      "status=" + approve.status,
    );

    // ── Browser: login through the page form ─────────────────────────
    await cdp.start();
    tab.page = await cdp.ensurePage({ keepOpen: true });
    await cdp.navigate(tab.page, "http://127.0.0.1:" + port + "/chat", 30000);
    await waitFor(async () => await evalIn("!!document.getElementById('zcGateForm')"), 25000, "chat gate");
    await evalIn(
      "(function(){document.querySelector('#zcGateForm input[name=email]').value=" +
        JSON.stringify(EMAIL) +
        ";document.querySelector('#zcGateForm input[name=password]').value=" +
        JSON.stringify(PASSWORD) +
        ";document.getElementById('zcGateForm').dispatchEvent(new Event('submit',{cancelable:true,bubbles:true}));return true;})()",
    );
    await waitFor(
      async () => await evalIn("document.body.dataset.authUserId || ''"),
      30000,
      "signed-in user id",
    );

    const chip = await evalIn("document.getElementById('authUserId').textContent");
    check(
      "chat header shows the signed-in user id",
      String(chip).startsWith(String(userId)),
      "chip=" + String(chip).slice(0, 60),
    );
    check(
      "the user id comes from the session, not storage",
      (await evalIn("document.body.dataset.authUserId")) === String(userId),
      "dataset=" + (await evalIn("document.body.dataset.authUserId")),
    );

    const dbPath = path.join(TMP, "models.db");
    const userDevice = readRow(dbPath, "SELECT device_info FROM users WHERE id = " + userId);
    const device = parseJson(userDevice && userDevice.device_info);
    check(
      "users.device_info stores the real browser device snapshot",
      !!device.timezone &&
        /x/.test(String(device.screen || "")) &&
        /x/.test(String(device.viewport || "")) &&
        Number(device.dpr) > 0,
      JSON.stringify(device).slice(0, 180),
    );
    const sessionDevice = readRow(
      dbPath,
      "SELECT device_info FROM sessions WHERE user_id = " + userId + " ORDER BY created_at DESC LIMIT 1",
    );
    const sessionInfo = parseJson(sessionDevice && sessionDevice.device_info);
    check(
      "sessions.device_info stores the same device snapshot",
      !!sessionInfo.timezone && sessionInfo.platform !== undefined,
      JSON.stringify(sessionInfo).slice(0, 180),
    );

    // ── Model list auto-load ─────────────────────────────────────────
    await waitFor(
      async () => await evalIn("Array.isArray(state.models) && state.models.length > 0"),
      20000,
      "server models",
    );
    const modelIds = JSON.parse(await evalIn("JSON.stringify(state.models)"));
    const servedModels = await request(port, "/v1/models");
    const servedIds = ((servedModels.json && servedModels.json.data) || []).map((m) => m.id);
    check(
      "model list auto-loads from /v1/models",
      servedModels.status === 200 &&
        servedIds.length > 0 &&
        modelIds.length >= servedIds.length &&
        servedIds.every((id) => modelIds.includes(id)),
      "ui=" + modelIds.length + " server=" + servedIds.length + " has_mission=" + modelIds.includes("mission"),
    );
    const label = await evalIn("document.getElementById('activeModelLabel').textContent");
    check(
      "header shows the auto-selected model",
      !!String(label).trim() && String(label) !== "Connect a model",
      "label=" + String(label),
    );
    // The shipped Settings panel accepts a manual model id; use it so the
    // browser talks to the one provider this isolated gateway really serves.
    await evalIn(
      "(function(){document.getElementById('settingManualModelInput').value='stub-chat';" +
        "saveAllSettings();return document.getElementById('activeModelLabel').textContent;})()",
    );

    const runAll = !ONLY;

    // ── Streaming through the browser ────────────────────────────────
    if (runAll || ONLY === "stream") {
      await sendChat("STREAM_TASK reply with the marker");
      await waitFor(
        async () => await evalIn("document.body.innerText.includes(" + JSON.stringify(STREAM_MARKER) + ")"),
        45000,
        "streamed answer",
      );
      const lastBody = JSON.stringify(stub.state.last || {});
      check("provider received a streaming chat request", /"stream":true/.test(lastBody), "hits=" + stub.state.hits);
      check("provider received the gateway model id", /"model":"stub-chat"/.test(lastBody), "");
      const assistantText = await evalIn(
        "(function(){const nodes=document.querySelectorAll('[id^=content-msg_ai_]');return nodes.length?nodes[nodes.length-1].innerText:'';})()",
      );
      check(
        "browser assembled the two stream frames into one answer",
        String(assistantText).trim() === STREAM_MARKER,
        "text=" + String(assistantText).trim().slice(0, 80),
      );
      if (ONLY === "stream") console.log("CHAT_STREAM_E2E_OK");
    }

    // ── Canvas through the browser ───────────────────────────────────
    if (runAll || ONLY === "canvas") {
      await evalIn("state.canvasMode = true; true");
      await sendChat("CANVAS_TASK build a one line page");
      await waitFor(
        async () => await evalIn("!document.getElementById('canvasPanel').classList.contains('hidden')"),
        45000,
        "canvas panel",
      );
      const code = await evalIn("document.getElementById('canvasEditor').value");
      check("canvas opened with the streamed html", String(code).includes(CANVAS_MARKER), "bytes=" + String(code).length);
      const srcdoc = await evalIn("document.getElementById('canvasPreview').getAttribute('srcdoc') || ''");
      check(
        "canvas preview rendered the same html",
        String(srcdoc).includes(CANVAS_MARKER),
        "srcdoc_bytes=" + String(srcdoc).length,
      );
      await evalIn("closeCanvas(); state.canvasMode = false; true");
      if (ONLY === "canvas") console.log("CANVAS_E2E_OK");
    }

    // ── Web search through the browser ───────────────────────────────
    if (runAll || ONLY === "websearch") {
      const netRequests = [];
      cdp.on("Network.requestWillBeSent", (msg) => {
        const u = msg && msg.params && msg.params.request && msg.params.request.url;
        if (u) netRequests.push(String(u));
      });
      await cdp.send("Network.enable", {}, tab.page.sessionId);
      await sendChat("/search ZombieCoder MCP gateway");
      await waitFor(
        async () =>
          await evalIn(
            "document.body.innerText.includes('Web search results for') || document.body.innerText.includes('No live results returned')",
          ),
        60000,
        "web search answer",
      );
      const providerCalls = netRequests.filter((u) =>
        /duckduckgo\.com|wikipedia\.org|news\.google\.com/.test(u),
      );
      check(
        "browser issued real web-search provider requests",
        providerCalls.length > 0,
        providerCalls.slice(0, 3).join(" ").slice(0, 200),
      );
      const bodyText = await evalIn("document.body.innerText");
      const found = /Web search results for/.test(String(bodyText));
      const link = await evalIn(
        "(function(){var a=document.querySelector('a[href^=\"http\"]');return a?a.getAttribute('href'):'';})()",
      );
      check(
        "web search returned live results with links",
        found && /^https?:\/\//.test(String(link)),
        found ? "link=" + String(link).slice(0, 80) : "results=no",
      );
      if (ONLY === "websearch") console.log("WEB_SEARCH_E2E_OK");
    }

    // ── File ingest through the browser ──────────────────────────────
    if (runAll || ONLY === "upload") {
      const bytes = Array.from(Buffer.from(ATTACH_TEXT, "utf8"));
      const attached = await evalIn(
        "(function(){const f=new File([new Uint8Array(" + JSON.stringify(bytes) + ")]," +
          JSON.stringify(ATTACH_NAME) +
          ",{type:'text/plain'});const dt=new DataTransfer();dt.items.add(f);" +
          "const input=document.getElementById('hiddenFileInput');input.files=dt.files;" +
          "input.dispatchEvent(new Event('change',{bubbles:true}));" +
          "return document.getElementById('attachmentTray').innerText.length > 0;})()",
      );
      check("real file input accepted a File", attached === true, "tray_rendered=" + attached);
      await waitFor(
        async () =>
          await evalIn(
            "Array.from(document.querySelectorAll('.attachment-chip')).some(function(el){return /Ready/.test(el.textContent);})",
          ),
        25000,
        "attachment ready",
      );
      const chipText = await evalIn("document.getElementById('attachmentTray').innerText");
      check(
        "attachment tray names the file",
        String(chipText).includes(ATTACH_NAME),
        String(chipText).replace(/\s+/g, " ").slice(0, 80),
      );
      await sendChat("UPLOAD_TASK read the attached file");
      await waitFor(
        async () => await evalIn("document.body.innerText.includes(" + JSON.stringify(UPLOAD_MARKER) + ")"),
        45000,
        "upload answer",
      );
      const sent = JSON.stringify(stub.state.last || {});
      check("provider received the file bytes", sent.includes("CHAT_ACCOUNT_ATTACHMENT_BYTES"), "hits=" + stub.state.hits);
      check("provider received the attachment metadata", sent.includes(ATTACH_NAME), "");
      if (ONLY === "upload") console.log("UPLOAD_E2E_OK");
    }

    // ── Export, then logout ──────────────────────────────────────────
    if (runAll) {
      const exported = await evalIn(
        "fetch('/api/chat/export',{credentials:'include',headers:{Accept:'application/json'}})" +
          ".then(function(r){return r.json().then(function(j){return {status:r.status,json:j};});})",
      );
      check(
        "export returns this user's rows",
        !!exported &&
          exported.status === 200 &&
          !!exported.json &&
          !!exported.json.user &&
          Number(exported.json.user.id) === userId,
        "status=" +
          (exported && exported.status) +
          " user=" +
          (exported && exported.json && exported.json.user && exported.json.user.id),
      );
      const dump = JSON.stringify((exported && exported.json) || {});
      // publicUser exposes token_prefix by design, but only as a masked
      // prefix. A hash, a session token or a full key must never travel.
      const prefix =
        exported && exported.json && exported.json.user && exported.json.user.token_prefix
          ? String(exported.json.user.token_prefix)
          : "";
      check(
        "export never carries a secret",
        !/"password_hash"|"session_token"|"api_key_enc"|"api_key":/.test(dump) &&
          (!prefix || /…$/.test(prefix)),
        "bytes=" + dump.length + " token_prefix=" + prefix,
      );
      check(
        "export reads the sqlite ledger",
        !!exported && exported.json && exported.json.source === "models.db",
        (exported && exported.json && exported.json.source) || "",
      );
      const anon = await request(port, "/api/chat/export");
      check("export requires a session", anon.status === 401, "status=" + anon.status);

      await evalIn("document.getElementById('logoutBtn').click(); true");
      await waitFor(
        async () => await evalIn("document.getElementById('authUserChip').classList.contains('hidden')"),
        20000,
        "logout hides the user chip",
      );
      const me = await evalIn(
        "fetch('/api/auth/me',{credentials:'include'}).then(function(r){return r.status;})",
      );
      check("logout revoked the server session", me === 401, "status=" + me);
      const gone = await evalIn("document.body.dataset.authUserId || ''");
      check("logout cleared the signed-in user id", gone === "", "dataset=" + gone);
    }
  } catch (error) {
    try {
      const body = await evalIn("document.body.innerText");
      console.log("DEBUG page_tail=" + String(body).slice(-1200).replace(/\s+/g, " "));
    } catch (_) {}
    console.log("DEBUG stub_hits=" + stub.state.hits + " last=" + JSON.stringify(stub.state.last).slice(0, 1000));
    console.log("DEBUG gateway_tail=" + gatewayLog.slice(-1800).replace(/\s+/g, " "));
    bad("chat account E2E execution", (error && error.stack) || String(error));
  } finally {
    try {
      cdp.stop();
    } catch (_) {}
    await stopChild(gateway);
    stub.server.close();
  }

  if (fail > 0) {
    console.log("CHAT_ACCOUNT_FEATURES_FAIL pass=" + pass + " fail=" + fail + " only=" + (ONLY || "all"));
    process.exit(1);
  }
  console.log("CHAT_ACCOUNT_FEATURES_OK pass=" + pass + " fail=0 only=" + (ONLY || "all"));
})().catch((error) => {
  console.error("CHAT_ACCOUNT_FEATURES_ERROR " + ((error && error.stack) || error));
  process.exit(2);
});
