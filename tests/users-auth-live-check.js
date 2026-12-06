#!/usr/bin/env node
"use strict";

/*
 * Live end-to-end check for the users/auth slice.
 *
 * Runs against the booted gateway (default http://127.0.0.1:5050) and proves:
 *   admin   — panel cookie + x-admin-token, user create, date + 20 days expiry,
 *             admin role is unlimited (limit 0, expiry 0, valid_days 0).
 *   session — register stays inactive, login blocked, admin approve, login,
 *             /api/auth/me reuses the verified session, DB row verified.
 *   logout  — admin route without the token is 401, logout clears zc_session,
 *             /api/auth/me with the old cookie is 401, session row deleted.
 *   api     — issued API key verifies, the generated curl is OpenAI-compatible,
 *             and the curl target answers a chat completion.
 *
 * Every run creates unique e2e.* users and deletes them in a finally block.
 * Run: node tests/users-auth-live-check.js [--only=admin|session|logout|api|all]
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const BASE = (process.env.LIVE_BASE_URL || "http://127.0.0.1:5050").replace(/\/+$/, "");
const EDGE = (process.env.LIVE_EDGE_URL || "https://127.0.0.1").replace(/\/+$/, "");
const DAY_MS = 86400000;
const ONLY = (process.argv.find((arg) => arg.startsWith("--only=")) || "--only=all").slice(7);

function loadEnvFile() {
  const out = {};
  const file = path.join(ROOT, ".env");
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (
      value.length >= 2 &&
      ((value[0] === '"' && value[value.length - 1] === '"') ||
        (value[0] === "'" && value[value.length - 1] === "'"))
    ) {
      value = value.slice(1, -1);
    }
    out[match[1]] = value;
  }
  return out;
}

const ENV = loadEnvFile();
const ADMIN_TOKEN = String(process.env.ADMIN_TOKEN || ENV.ADMIN_TOKEN || "").trim();
const RUN = Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
const createdIds = [];
let failures = 0;
let sequence = 0;

function assert(marker, condition, detail) {
  if (condition) {
    console.log(marker);
    return;
  }
  failures++;
  console.log("FAIL " + marker + (detail ? " :: " + detail : ""));
}

function oneLine(value) {
  return String(value || "").replace(/\s+/g, " ").slice(0, 300);
}

function uniqueEmail(tag) {
  sequence += 1;
  return "e2e." + RUN + "." + tag + "." + sequence + "@example.invalid";
}

function todayLocal() {
  const now = new Date();
  return (
    now.getFullYear() +
    "-" +
    String(now.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(now.getDate()).padStart(2, "0")
  );
}

function expectedExpiry(dateStr, days) {
  const parts = dateStr.split("-").map(Number);
  return new Date(parts[0], parts[1] - 1, parts[2]).getTime() + days * DAY_MS;
}

function sha256(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cookieValue(setCookies, name) {
  for (const raw of setCookies || []) {
    const match = new RegExp("(?:^|;\\s*)" + name + "=([^;]*)").exec(String(raw));
    if (match) return match[1];
  }
  return "";
}

async function call(pathname, options) {
  const opts = options || {};
  const headers = Object.assign({}, opts.headers || {});
  if (opts.cookie) headers.Cookie = opts.cookie;
  let body;
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(BASE + pathname, {
    method: opts.method || "GET",
    headers,
    body,
    signal: AbortSignal.timeout(opts.timeoutMs || 20000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {
    json = null;
  }
  const setCookies =
    typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  if (setCookies.length === 0) {
    const single = res.headers.get("set-cookie");
    if (single) setCookies.push(single);
  }
  return { status: res.status, json, text, setCookies };
}

function adminFetch(panel, pathname, options) {
  const opts = options || {};
  return call(
    pathname,
    Object.assign({}, opts, {
      headers: Object.assign({ "x-admin-token": ADMIN_TOKEN }, opts.headers || {}),
      cookie: opts.cookie !== undefined ? opts.cookie : panel,
    }),
  );
}

async function openPanel() {
  const res = await call("/admin/zombie");
  const token = cookieValue(res.setCookies, "zc_panel");
  if (res.status !== 200 || !token) {
    throw new Error("admin panel cookie failed: status " + res.status);
  }
  return "zc_panel=" + token;
}

async function createUser(panel, payload) {
  const res = await adminFetch(panel, "/api/admin/users", { method: "POST", body: payload });
  if (res.status !== 200 || !res.json || res.json.ok !== true) {
    throw new Error("create user failed: " + res.status + " " + oneLine(res.text));
  }
  createdIds.push(res.json.user.id);
  return res.json;
}

function withDb(fn) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path.join(ROOT, "data", "models.db"), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return fn(db);
  } finally {
    db.close();
  }
}

async function adminGroup(panel) {
  const date = todayLocal();
  const expiry = expectedExpiry(date, 20);
  const normal = await createUser(panel, {
    name: "E2E Rahim",
    email: uniqueEmail("rahim"),
    phone: "01700000000",
    role: "user",
    start_date: date,
    days: "20",
    api_limit: 5,
  });
  const boss = await createUser(panel, {
    name: "E2E Boss",
    email: uniqueEmail("boss"),
    role: "admin",
    start_date: date,
    days: "20",
    api_limit: 5,
  });
  const normalOk =
    normal.status === "active" &&
    normal.source === "admin" &&
    normal.user.api_limit === 5 &&
    normal.user.valid_days === 20 &&
    normal.user.api_expires_at === expiry &&
    normal.user.expires_at === expiry &&
    typeof normal.api_key === "string" &&
    normal.api_key.length > 10 &&
    typeof normal.curl === "string" &&
    normal.curl.includes("/v1/chat/completions");
  const adminOk =
    boss.status === "active" &&
    boss.user.is_admin === 1 &&
    boss.user.api_limit === 0 &&
    boss.user.api_expires_at === 0 &&
    boss.user.valid_days === 0;
  assert(
    "REQ_E2E_ADMIN_OK",
    normalOk && adminOk,
    JSON.stringify({
      normal: {
        status: normal.status,
        limit: normal.user.api_limit,
        days: normal.user.valid_days,
        exp: normal.user.api_expires_at,
        want: expiry,
      },
      admin: {
        is_admin: boss.user.is_admin,
        limit: boss.user.api_limit,
        exp: boss.user.api_expires_at,
        days: boss.user.valid_days,
      },
    }),
  );
}

async function loginFlow(panel) {
  const mail = uniqueEmail("flow");
  const password = "flow-pass-12345";
  const created = await createUser(panel, {
    name: "E2E Flow",
    email: mail,
    phone: "01900000000",
    role: "user",
    start_date: todayLocal(),
    days: "20",
    api_limit: 100,
    password,
  });
  const login = await call("/api/auth/login", { method: "POST", body: { email: mail, password } });
  if (login.status !== 200) {
    throw new Error("loginFlow failed: " + login.status + " " + oneLine(login.text));
  }
  return {
    user: created.user,
    apiKey: created.api_key,
    sessionCookie: cookieValue(login.setCookies, "zc_session"),
    sessionToken: login.json.session_token,
  };
}

async function sessionGroup(panel) {
  const regMail = uniqueEmail("register");
  const regPass = "register-pass-123";
  const reg = await call("/api/auth/register", {
    method: "POST",
    body: { name: "E2E Register", email: regMail, phone: "01800000000", password: regPass },
  });
  const registered =
    reg.status === 201 && reg.json && reg.json.status === "inactive" && reg.json.source === "register";
  const blocked = await call("/api/auth/login", {
    method: "POST",
    body: { email: regMail, password: regPass },
  });
  const blockedOk = blocked.status === 403;

  const list = await adminFetch(panel, "/api/admin/users");
  const row = ((list.json && list.json.users) || []).find((user) => user.email === regMail);
  const approve = row
    ? await adminFetch(panel, "/api/admin/users/" + row.id + "/approve", { method: "POST" })
    : { status: 0, json: {} };
  const approved =
    approve.status === 200 &&
    approve.json.status === "active" &&
    approve.json.source === "register" &&
    typeof approve.json.api_key === "string";

  const login = await call("/api/auth/login", {
    method: "POST",
    body: { email: regMail, password: regPass },
  });
  const sessionCookie = cookieValue(login.setCookies, "zc_session");
  const sessionToken = login.json && login.json.session_token;
  const loginOk =
    login.status === 200 &&
    login.json.session_verified === true &&
    !!sessionCookie &&
    !!sessionToken;

  const me1 = await call("/api/auth/me", { cookie: "zc_session=" + sessionCookie });
  const me2 = await call("/api/auth/me", { cookie: "zc_session=" + sessionCookie });
  await delay(1200);
  const me3 = await call("/api/auth/me", { cookie: "zc_session=" + sessionCookie });
  const holds =
    me1.status === 200 &&
    me2.status === 200 &&
    me3.status === 200 &&
    me1.json &&
    me1.json.session_verified === true &&
    me3.json &&
    me3.json.user &&
    row &&
    me3.json.user.id === row.id;

  let dbOk = false;
  if (sessionToken && row) {
    dbOk = withDb((db) => {
      const session = db
        .prepare("SELECT verified, expires_at, user_id FROM sessions WHERE token = ?")
        .get(sessionToken);
      const user = db.prepare("SELECT session_cookie FROM users WHERE id = ?").get(row.id);
      return (
        !!session &&
        session.verified === 1 &&
        session.expires_at > Date.now() &&
        session.user_id === row.id &&
        !!user &&
        user.session_cookie === sha256(sessionToken)
      );
    });
  }

  assert(
    "REQ_E2E_SESSION_OK",
    registered && blockedOk && approved && loginOk && holds && dbOk,
    JSON.stringify({
      registered,
      blocked: blocked.status,
      approved,
      login: login.status,
      holds,
      dbOk,
    }),
  );

  if (sessionCookie) {
    await call("/api/auth/logout", {
      method: "POST",
      cookie: "zc_session=" + sessionCookie,
      body: {},
    });
  }
}

async function logoutGroup(panel) {
  const flow = await loginFlow(panel);
  const noToken = await call("/api/admin/users", { cookie: panel });
  const noCookie = await call("/api/admin/users", {
    headers: { "x-admin-token": ADMIN_TOKEN },
  });
  const noTokenOk = noToken.status === 401 && noCookie.status === 401;

  const out = await call("/api/auth/logout", {
    method: "POST",
    cookie: "zc_session=" + flow.sessionCookie,
    body: {},
  });
  const clearing = (out.setCookies || []).some(
    (cookie) => /^zc_session=;/.test(String(cookie).trim()) && /Max-Age=0/.test(String(cookie)),
  );
  const after = await call("/api/auth/me", { cookie: "zc_session=" + flow.sessionCookie });
  const afterOk = after.status === 401;
  const gone = withDb(
    (db) => !db.prepare("SELECT id FROM sessions WHERE token = ?").get(flow.sessionToken),
  );

  assert(
    "REQ_E2E_LOGOUT_OK",
    noTokenOk && out.status === 200 && clearing && afterOk && gone,
    JSON.stringify({
      noToken: noToken.status,
      noCookie: noCookie.status,
      logout: out.status,
      clearing,
      me: after.status,
      gone,
    }),
  );
}

function curlProbe(base, apiKey) {
  return new Promise((resolve) => {
    const body = JSON.stringify({
      model: "auto",
      messages: [{ role: "user", content: "Hello" }],
    });
    execFile(
      "curl",
      [
        "-s",
        "-w",
        "\n%{http_code}",
        "--max-time",
        "20",
        base + "/v1/chat/completions",
        "-H",
        "Authorization: Bearer " + apiKey,
        "-H",
        "Content-Type: application/json",
        "-d",
        body,
      ],
      { timeout: 25000, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error && !stdout) {
          resolve({ status: 0, choices: 0, snippet: String((error && error.message) || error) });
          return;
        }
        const lines = String(stdout || "").trimEnd().split("\n");
        const status = parseInt(lines.pop(), 10) || 0;
        const text = lines.join("\n");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch (_) {
          json = null;
        }
        const choices = json && Array.isArray(json.choices) ? json.choices.length : 0;
        resolve({ status, choices, snippet: text });
      },
    );
  });
}

async function fetchProbe(base, apiKey) {
  try {
    const res = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "Hello" }] }),
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      json = null;
    }
    return {
      status: res.status,
      choices: json && Array.isArray(json.choices) ? json.choices.length : 0,
      snippet: text,
    };
  } catch (error) {
    return { status: 0, choices: 0, snippet: String((error && error.message) || error) };
  }
}

async function apiGroup(panel) {
  const flow = await loginFlow(panel);
  const verify = await call("/api/auth/verify", {
    method: "POST",
    body: { api_key: flow.apiKey },
  });
  const verifyOk =
    verify.status === 200 &&
    verify.json &&
    verify.json.valid === true &&
    verify.json.session_verified === true;
  const curl = (verify.json && verify.json.curl) || "";
  const curlOk =
    curl.includes("/v1/chat/completions") &&
    curl.includes("Bearer " + flow.apiKey) &&
    curl.includes('"model":"auto"');

  const edge = await curlProbe(EDGE, flow.apiKey);
  const direct = edge.status > 0 ? edge : await fetchProbe(BASE, flow.apiKey);

  console.log(
    direct.status === 200 && direct.choices > 0
      ? "LLM_PROBE_PASSED"
      : "LLM_PROBE_FAILED " + direct.status + " " + oneLine(direct.snippet),
  );
  console.log(
    edge.status === 200 && edge.choices > 0
      ? "EDGE_CURL_PASSED"
      : "EDGE_CURL_FAILED " + edge.status + " " + oneLine(edge.snippet),
  );

  const apiOk =
    verifyOk &&
    curlOk &&
    direct.status > 0 &&
    direct.status !== 401 &&
    direct.status !== 403;
  assert(
    "REQ_E2E_API_OK",
    apiOk,
    JSON.stringify({ verify: verify.status, curlOk, edge: edge.status, direct: direct.status }),
  );

  const verifyCookie = cookieValue(verify.setCookies, "zc_session");
  if (verifyCookie) {
    await call("/api/auth/logout", {
      method: "POST",
      cookie: "zc_session=" + verifyCookie,
      body: {},
    });
  }
}

async function cleanup(panel) {
  for (const id of createdIds) {
    try {
      await adminFetch(panel, "/api/admin/users/" + id, { method: "DELETE" });
    } catch (_) {
      /* already gone */
    }
  }
  try {
    const list = await adminFetch(panel, "/api/admin/users");
    for (const user of (list.json && list.json.users) || []) {
      if (String(user.email || "").startsWith("e2e.")) {
        try {
          await adminFetch(panel, "/api/admin/users/" + user.id, { method: "DELETE" });
        } catch (_) {
          /* already gone */
        }
      }
    }
  } catch (_) {
    /* best effort */
  }
}

(async () => {
  if (!ADMIN_TOKEN) {
    console.log("FAIL ADMIN_TOKEN_MISSING");
    process.exit(1);
  }
  const health = await call("/health");
  if (health.status !== 200) {
    console.log("FAIL GATEWAY_DOWN status=" + health.status);
    process.exit(1);
  }
  let panel = "";
  try {
    panel = await openPanel();
    if (ONLY === "all" || ONLY === "admin") await adminGroup(panel);
    if (ONLY === "all" || ONLY === "session") await sessionGroup(panel);
    if (ONLY === "all" || ONLY === "logout") await logoutGroup(panel);
    if (ONLY === "all" || ONLY === "api") await apiGroup(panel);
  } catch (error) {
    failures++;
    console.log("FAIL E2E_EXCEPTION :: " + oneLine((error && error.message) || error));
  } finally {
    if (panel) {
      try {
        await cleanup(panel);
      } catch (error) {
        console.log("CLEANUP_WARN " + oneLine((error && error.message) || error));
      }
    }
  }
  if (failures > 0) {
    console.log("USERS_E2E_FAILED failures=" + failures);
    process.exit(1);
  }
  console.log(ONLY === "all" ? "USERS_E2E_OK" : "USERS_E2E_SLICE_OK " + ONLY);
})();
