#!/usr/bin/env node
"use strict";

/*
 * Home page + registration/login + chat gate acceptance check.
 *
 * Proves the user request end to end:
 *   - "/" serves the new one-page home page, not the old copilot index.
 *   - Home uses the ZombieCoder logo copied from ~/Pictures/zc, inline CSS/JS,
 *     no external template stylesheet and no wildcard/harmful CSS.
 *   - Registration creates an inactive account; login is refused until an
 *     admin activates it, then login and /api/auth/me succeed.
 *   - The chat page shows a login popup and locks message sending until login.
 *   - Chat thread storage is namespaced per user id.
 *   - The message store still records turns and no restore route was added.
 */

const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const BASE = "http://127.0.0.1:5050";
const TMP = path.join("/tmp/opencode", "home-auth-gate-" + process.pid);

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) {
    pass++;
    console.log("PASS " + name + (detail ? " - " + detail : ""));
  } else {
    fail++;
    console.log("FAIL " + name + (detail ? " - " + detail : ""));
  }
}
function read(rel) {
  try {
    return fs.readFileSync(path.join(ROOT, rel), "utf8");
  } catch (_) {
    return "";
  }
}
function exists(rel) {
  try {
    return fs.statSync(path.join(ROOT, rel)).isFile();
  } catch (_) {
    return false;
  }
}
function titleOf(html) {
  const m = html.match(/<title>([^<]*)<\/title>/i);
  return m ? m[1].trim() : "";
}

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

const home = read("public/index.html");
const chat = read("public/chat.html");
const api = read("api.js");
const admin = read("public/admin.html");
const messageStoreSrc = read("lib/session-message-store.js");
const conversationStoreSrc = read("lib/session-conversation-store.js");

// 1. Index replaced.
let liveHome = "";
let liveHomeStatus = 0;
let liveChat = "";
let liveChatStatus = 0;
let liveLogo = { status: 0, type: "", bytes: 0 };

(async () => {
  try {
    const res = await fetch(BASE + "/", { signal: AbortSignal.timeout(8000) });
    liveHomeStatus = res.status;
    liveHome = await res.text();
  } catch (_) {}
  try {
    const res = await fetch(BASE + "/chat.html", { signal: AbortSignal.timeout(8000) });
    liveChatStatus = res.status;
    liveChat = await res.text();
  } catch (_) {}
  try {
    const res = await fetch(BASE + "/assets/zc/zombiecoder-logo.png", { signal: AbortSignal.timeout(8000) });
    liveLogo.status = res.status;
    liveLogo.type = res.headers.get("content-type") || "";
    liveLogo.bytes = (await res.arrayBuffer()).byteLength;
  } catch (_) {}

  check(
    "old index removed new home at root",
    liveHomeStatus === 200 &&
      titleOf(liveHome) === "ZombieCoder" &&
      liveHome.includes("swarm of agents") &&
      !liveHome.includes("Copilot Interface") &&
      !liveHome.includes("assistant-ui") &&
      !home.includes("Copilot Interface") &&
      home.includes("id=\"registerForm\"") &&
      home.includes("id=\"loginForm\""),
    "status=" + liveHomeStatus + " title=" + titleOf(liveHome),
  );

  // 2. Branding image from ~/Pictures/zc, served by the gateway.
  const logoRel = "public/assets/zc/zombiecoder-logo.png";
  const logoSize = exists(logoRel) ? fs.statSync(path.join(ROOT, logoRel)).size : 0;
  check(
    "branding images from pictures zc",
    logoSize > 50000 &&
      home.includes("/assets/zc/zombiecoder-logo.png") &&
      liveLogo.status === 200 &&
      liveLogo.type.includes("image/png") &&
      liveLogo.bytes > 50000,
    "source_bytes=" + logoSize + " live=" + liveLogo.status + " live_bytes=" + liveLogo.bytes,
  );

  // 3. Template direction (large display hero, gradient, sticky header, cards).
  check(
    "template design direction",
    home.includes("--navy:#0B1F44") &&
      home.includes("hero-grid") &&
      home.includes("linear-gradient(100deg") &&
      home.includes("position:sticky") &&
      home.includes("class=\"card\"") &&
      home.includes("@media (max-width:980px)"),
    "hero, gradient and responsive card grid present",
  );

  // 4. One page inline CSS/JS, no external template bundle.
  const styleBlocks = home.match(/<style>[\s\S]*?<\/style>/g) || [];
  const inlineScripts = (home.match(/<script>[\s\S]*?<\/script>/g) || []).length;
  const externalAssets =
    /<script[^>]+src=/i.test(home) ||
    /<link[^>]+rel=["']stylesheet["']/i.test(home) ||
    /assets\/css\//.test(home) ||
    /assets\/js\//.test(home) ||
    /cdn\.tailwindcss\.com/.test(home);
  check(
    "single page inline css js",
    styleBlocks.length === 1 &&
      inlineScripts >= 1 &&
      !externalAssets &&
      !home.includes("tailwind"),
    "styles=" + styleBlocks.length + " inline_scripts=" + inlineScripts,
  );

  // 5. Registration + login only, no dashboard surface.
  const dashboardHits = [
    "id=\"dashboard\"",
    "data-page=\"dashboard\"",
    "adminDashboard",
    "userDashboard",
  ].filter((t) => home.includes(t));
  check(
    "registration login no dashboard",
    home.includes("data-open=\"register\"") &&
      home.includes("data-open=\"login\"") &&
      home.includes("/api/auth/register") &&
      home.includes("/api/auth/login") &&
      home.includes("Create account") &&
      dashboardHits.length === 0,
    "register and login forms wired to the real API",
  );

  // 6. Inactive by default, admin activation flips it, then login works.
  let regStatus = 0;
  let inactiveStatus = 0;
  let activeStatus = 0;
  let meStatus = 0;
  let loginUser = "";
  const stamp = Date.now() + "-" + process.pid;
  const email = "homegate+" + stamp + "@example.com";
  const password = "GatePass-" + stamp;
  let userId = 0;
  try {
    const reg = await fetch(BASE + "/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({ name: "Home Gate " + stamp, email, phone: "+8801700000000", password }),
      signal: AbortSignal.timeout(10000),
    });
    regStatus = reg.status;
    const regBody = await reg.json().catch(() => ({}));
    if (regBody && regBody.status) loginUser = regBody.status;

    const db = new DatabaseSync(path.join(ROOT, "data/models.db"));
    const row = db.prepare("SELECT id, status FROM users WHERE email = ?").get(email);
    if (row) {
      userId = row.id;
      const inactiveLogin = await fetch(BASE + "/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify({ email, password }),
        signal: AbortSignal.timeout(10000),
      });
      inactiveStatus = inactiveLogin.status;

      db.prepare("UPDATE users SET status = 'active', enabled = 1, updated_at = ? WHERE id = ?").run(Date.now(), userId);
    }
    db.close();

    if (userId) {
      const activeLogin = await fetch(BASE + "/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify({ email, password }),
        signal: AbortSignal.timeout(10000),
      });
      activeStatus = activeLogin.status;
      const cookies = activeLogin.headers.getSetCookie ? activeLogin.headers.getSetCookie() : [];
      const cookie = cookies.length ? cookies[0].split(";")[0] : "";
      if (cookie) {
        const me = await fetch(BASE + "/api/auth/me", {
          headers: { "Accept": "application/json", Cookie: cookie },
          signal: AbortSignal.timeout(10000),
        });
        meStatus = me.status;
        const meBody = await me.json().catch(() => ({}));
        if (meBody && meBody.ok && meBody.user && meBody.user.email === email) loginUser = meBody.user.email;
      }
    }
  } catch (err) {
    loginUser = "error:" + err.message;
  } finally {
    try {
      const db = new DatabaseSync(path.join(ROOT, "data/models.db"));
      const found = db.prepare("SELECT id FROM users WHERE email = ?").get(email);
      if (found) {
        db.prepare("DELETE FROM sessions WHERE user_id = ?").run(found.id);
        db.prepare("DELETE FROM users WHERE id = ?").run(found.id);
      }
      db.close();
    } catch (_) {}
  }
  check(
    "inactive default admin activation",
    regStatus === 201 &&
      loginUser === email &&
      inactiveStatus === 403 &&
      activeStatus === 200 &&
      meStatus === 200,
    "register=" + regStatus + " inactive_login=" + inactiveStatus + " active_login=" + activeStatus + " me=" + meStatus,
  );

  // 7. Chat login popup gate.
  check(
    "chat login popup gate",
    chat.includes("id=\"zcAuthGate\"") &&
      chat.includes("fetch('/api/auth/me'") &&
      chat.includes("fetch('/api/auth/login'") &&
      chat.includes("if (!state.authUser)") &&
      chat.includes("zcOpenAuthGate()") &&
      chat.includes("Sending messages or using a project URL needs an approved account") &&
      liveChatStatus === 200 &&
      liveChat.includes("zcAuthGate"),
    "status=" + liveChatStatus + " gate markup and guard present",
  );

  // 8. Login unlocks chat and the project URL (the chat route itself).
  check(
    "login unlocks chat and project",
    chat.includes("applyUser(out.data.user)") &&
      chat.includes("hideGate()") &&
      chat.includes("setLocked(!user)") &&
      liveChat.includes("/api/auth/login") &&
      home.includes("href=\"/chat.html\""),
    "login success applies user, hides gate and unlocks the composer",
  );

  // 9. Project content, no core gateway logic on the home page.
  const homeScripts = (home.match(/<script>[\s\S]*?<\/script>/g) || []).join("\n");
  const coreLogic = [
    "/v1/chat/completions",
    "recordChatMessage",
    "sqlite",
    "DatabaseSync",
    "api_key",
    "req.headers",
    "proxyResult",
  ].filter((t) => homeScripts.includes(t));
  check(
    "project content no core logic",
    coreLogic.length === 0 &&
      home.includes("ZombieCoder") &&
      home.includes("MCP") &&
      home.includes("session ledger") &&
      home.includes("Mission Barisal"),
    coreLogic.length ? coreLogic.join(",") : "home is presentation + auth calls only",
  );

  // 10. Wildcard / harmful CSS scan.
  const css = styleBlocks.join("\n");
  const strippedCss = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const harmful = [
    ["wildcard selector", /(^|[};])\s*\*\s*\{/],
    ["at-import", /@import\b/i],
    ["expression", /expression\s*\(/i],
    ["javascript url", /javascript\s*:/i],
    ["behavior", /(^|[;{])\s*behavior\s*:/i],
    ["moz-binding", /-moz-binding/i],
    ["html data url", /url\s*\(\s*["']?\s*data:text\/html/i],
  ].filter(([, re]) => re.test(strippedCss)).map(([name]) => name);
  check(
    "wildcard css scan clean",
    harmful.length === 0 && !/\*\s*,\s*\*/.test(strippedCss),
    harmful.length ? harmful.join(",") : "no wildcard selector or harmful CSS function",
  );

  // 11. Chat is user scoped.
  check(
    "chat user scoped",
    chat.includes("function zcScopePrefix()") &&
      chat.includes("'u' + state.authUser.id") &&
      chat.includes("zcScopedKey(STORAGE.THREADS)") &&
      chat.includes("zcScopedKey(STORAGE.ACTIVE_THREAD)") &&
      chat.includes("authUser: null"),
    "thread and active-thread keys carry the user id",
  );

  // 12. No extra pages or routes for this slice.
  const extraPages = ["public/register.html", "public/login.html", "public/signup.html", "public/dashboard.html"]
    .filter((p) => exists(p));
  check(
    "to the point scope",
    extraPages.length === 0 &&
      !home.includes("href=\"/register.html\"") &&
      !home.includes("href=\"/login.html\""),
    extraPages.length ? extraPages.join(",") : "one home page, chat gate, no extra pages",
  );

  // 13. Message store unchanged and no restore path.
  let storeOk = false;
  let storeDetail = "";
  try {
    const store = require(path.join(ROOT, "lib", "session-message-store.js"));
    const db = new DatabaseSync(path.join(TMP, "messages.db"));
    db.exec("PRAGMA journal_mode=WAL");
    const schema = store.ensureSchema(db);
    store.append(db, { session_id: "ses_home", conversation_id: "conv_home", role: "user", content: "home gate question" });
    store.append(db, { session_id: "ses_home", conversation_id: "conv_home", role: "assistant", content: "home gate answer", agent: "jarin" });
    const page = store.list(db, { session_id: "ses_home", conversation_id: "conv_home", limit: 10 });
    storeOk = schema === true && page.messages.length === 2 && page.messages[0].role === "user" && page.messages[1].role === "assistant";
    storeDetail = "schema=" + schema + " turns=" + page.messages.length;
    db.close();
  } catch (err) {
    storeDetail = String(err.message);
  }
  const restoreTokens = [
    "/api/admin/sessions/restore",
    "/api/admin/conversations/restore",
    "restoreConversation",
    "restoreMessages",
    "conversation_restore",
  ].filter(
    (t) =>
      api.includes(t) ||
      admin.includes(t) ||
      messageStoreSrc.includes(t) ||
      conversationStoreSrc.includes(t),
  );
  check(
    "message store unchanged no restore",
    storeOk && restoreTokens.length === 0 && api.includes("recordChatMessage") && (api.match(/assistant_text:/g) || []).length >= 5,
    storeDetail + " restore_hits=" + restoreTokens.length,
  );

  console.log("\nRESULT: " + pass + " passed, " + fail + " failed");
  if (fail > 0) {
    console.log("HOME_AUTH_GATE_FAIL");
    process.exit(1);
  }
  console.log("HOME_AUTH_GATE_OK");
})();
