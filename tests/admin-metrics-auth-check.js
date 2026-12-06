#!/usr/bin/env node
"use strict";

/*
 * Live end-to-end check for the admin metrics/auth slice.
 *
 * Boots dist/api.js on a random port with a throwaway SQLite DB, then proves:
 *   metrics    — /api/admin/metrics/accounts aggregates users/sessions/requests
 *                and the legacy /api/admin/metrics still returns model data.
 *   copy       — GET api-key returns the created key; POST rotates it in place,
 *                the old key stops working and no duplicate user is created.
 *   device     — verify stores ip/user_agent/device_info; a Bearer-only /v1 call
 *                updates users.last_ip/device_info; an invalid key is 401.
 *   logout     — logout clears the cookie, kills the row, me becomes 401.
 *   expire     — admin sessions expire forces re-login; permanent disables the
 *                account while keeping the row.
 *   delete     — the account row and all its sessions are removed.
 *   password   — reset returns a one-time password, old login fails, new login
 *                works, and the DB keeps only a scrypt hash.
 *   regression — register/approve/login/session still work.
 *
 * Run: node tests/admin-metrics-auth-check.js [--only=metrics|copy|device|logout|expire|delete|password|regression|all]
 */

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist", "api.js");
const ONLY = (process.argv.find((arg) => arg.startsWith("--only=")) || "--only=all").slice(7);
const RUN = Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
const TMP = path.join("/tmp/opencode", "zc-admin-e2e-" + process.pid + "-" + RUN);
const DB_PATH = path.join(TMP, "models.db");
const ADMIN_TOKEN = "e2e-admin-" + crypto.randomBytes(8).toString("hex");
const DAY_MS = 86400000;

let BASE = "";
let failures = 0;
let sequence = 0;
let server = null;
let panelCookie = "";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function oneLine(value) {
  return String(value || "").replace(/\s+/g, " ").slice(0, 400);
}

function assert(marker, condition, detail) {
  if (condition) {
    console.log(marker);
    return;
  }
  failures += 1;
  console.log("FAIL " + marker + (detail ? " :: " + detail : ""));
}

function today() {
  const now = new Date();
  return (
    now.getFullYear() +
    "-" +
    String(now.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(now.getDate()).padStart(2, "0")
  );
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

async function boot() {
  if (!fs.existsSync(DIST)) {
    throw new Error("dist/api.js missing; run node start.js --build-only first");
  }
  fs.mkdirSync(TMP, { recursive: true });
  const port = await freePort();
  BASE = "http://127.0.0.1:" + port;
  const env = Object.assign({}, process.env, {
    PORT: String(port),
    DB_SQLITE_PATH: DB_PATH,
    DATA_DIR: TMP,
    LOG_DIR: TMP,
    CACHE_DIR: path.join(TMP, "cache"),
    ADMIN_TOKEN,
    SESSION_TTL: "3600000",
    NODE_ENV: "development",
    ADMIN_ALLOW_UNAUTHENTICATED: "false",
    GRPC_PORT: "0",
    BRIDGE_ENABLED: "false",
    OLLAMA_ENABLED: "false",
    DB_BOOTSTRAP: "1",
    LOCK_DIR: path.join(TMP, "locks"),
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
  if (!server) return;
  try { server.kill("SIGTERM"); } catch (_) { /* already gone */ }
}

async function req(pathname, opts) {
  const options = opts || {};
  const headers = Object.assign({}, options.headers || {});
  if (options.token) headers["x-admin-token"] = ADMIN_TOKEN;
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.ua) headers["User-Agent"] = options.ua;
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
  return { status: res.status, data, text, setCookies };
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

function withDb(fn) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return fn(db);
  } finally {
    db.close();
  }
}

function dbGet(sql, ...args) {
  return withDb((db) => db.prepare(sql).get(...args));
}

function dbAll(sql, ...args) {
  return withDb((db) => db.prepare(sql).all(...args));
}

async function createUser(overrides) {
  sequence += 1;
  const payload = Object.assign({
    name: "E2E " + sequence,
    email: "e2e." + RUN + "." + sequence + "@example.invalid",
    phone: "0170000000" + (sequence % 10),
    role: "user",
    start_date: today(),
    days: "20",
    api_limit: 100,
  }, overrides || {});
  const res = await admin("/api/admin/users", { method: "POST", body: payload });
  if (res.status !== 200 || !res.data || !res.data.api_key) {
    throw new Error("create user failed: " + res.status + " " + oneLine(res.text));
  }
  return res.data;
}

function login(email, password, ua) {
  return req("/api/auth/login", {
    method: "POST",
    body: { email, password },
    ua: ua || "ZcE2E/1.0",
  });
}

function me(token) {
  return req("/api/auth/me", { headers: { Authorization: "Bearer " + token } });
}

async function metricsGroup() {
  const noAuth = await req("/api/admin/metrics/accounts");
  const tokenOnly = await req("/api/admin/metrics/accounts", { token: ADMIN_TOKEN });
  const panelOnly = await req("/api/admin/metrics/accounts", { cookie: await adminSession() });
  const ok = await admin("/api/admin/metrics/accounts");
  const legacy = await admin("/api/admin/metrics?range=24h");
  const shape =
    ok.status === 200 &&
    ok.data &&
    ok.data.users &&
    ok.data.sessions &&
    ok.data.requests &&
    Array.isArray(ok.data.per_user) &&
    Array.isArray(ok.data.per_session);
  const legacyOk =
    legacy.status === 200 &&
    legacy.data &&
    legacy.data.totals &&
    Array.isArray(legacy.data.models) &&
    Array.isArray(legacy.data.providers);
  assert(
    "REQ_METRICS_OK",
    noAuth.status === 401 && tokenOnly.status === 401 && panelOnly.status === 401 && shape && legacyOk,
    JSON.stringify({
      noAuth: noAuth.status,
      tokenOnly: tokenOnly.status,
      panelOnly: panelOnly.status,
      ok: ok.status,
      legacy: legacy.status,
    }),
  );
}

async function copyGroup() {
  const created = await createUser({ password: "CopyPass12345" });
  const id = created.user.id;
  const key1 = created.api_key;
  const got = await admin("/api/admin/users/" + id + "/api-key");
  const same = got.status === 200 && got.data && got.data.api_key === key1;
  const rotated = await admin("/api/admin/users/" + id + "/api-key", {
    method: "POST",
    body: { regenerate: true },
  });
  const key2 = rotated.data && rotated.data.api_key;
  const oldVerify = await req("/api/auth/verify", { method: "POST", body: { api_key: key1 } });
  const newVerify = await req("/api/auth/verify", { method: "POST", body: { api_key: key2 } });
  const list = await admin("/api/admin/users");
  const rows = ((list.data && list.data.users) || []).filter((u) => u.email === created.user.email);
  assert(
    "REQ_COPY_OK",
    same &&
      rotated.status === 200 &&
      typeof key2 === "string" &&
      key2 !== key1 &&
      oldVerify.status === 401 &&
      newVerify.status === 200 &&
      rows.length === 1,
    JSON.stringify({
      same,
      rotate: rotated.status,
      old: oldVerify.status,
      next: newVerify.status,
      rows: rows.length,
    }),
  );
}

async function deviceGroup() {
  const created = await createUser();
  const id = created.user.id;
  const key = created.api_key;
  const verify = await req("/api/auth/verify", {
    method: "POST",
    body: { api_key: key },
    ua: "ZcVerifyAgent/1.0",
  });
  const sessionToken = verify.data && verify.data.session_token;
  const session = sessionToken
    ? dbGet("SELECT ip, user_agent, device_info FROM sessions WHERE token = ?", sessionToken)
    : null;
  const sessionStored =
    verify.status === 200 &&
    !!session &&
    !!session.ip &&
    String(session.user_agent).includes("ZcVerifyAgent");

  const direct = await req("/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer " + key },
    ua: "VSCode/1.99 (zc-test)",
    body: { model: "zc-no-such-model", messages: [{ role: "user", content: "ping" }] },
    timeout: 25000,
  });
  const userRow = dbGet("SELECT last_ip, device_info FROM users WHERE id = ?", id);
  const deviceStored =
    !!userRow &&
    String(userRow.device_info || "").includes("VSCode") &&
    !!userRow.last_ip;

  const bad = await req("/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer mb_invalid_key" },
    body: { model: "auto", messages: [{ role: "user", content: "x" }] },
  });

  assert(
    "REQ_DEVICE_OK",
    sessionStored && deviceStored,
    JSON.stringify({ verify: verify.status, sessionStored, direct: direct.status, deviceStored }),
  );
  assert(
    "REQ_EDITOR_URL_OK",
    direct.status !== 401 && direct.status > 0,
    "direct=" + direct.status,
  );
  assert(
    "REQ_TOKEN_ONLY_OK",
    direct.status !== 401 && bad.status === 401,
    JSON.stringify({ direct: direct.status, bad: bad.status }),
  );
}

async function logoutGroup() {
  const created = await createUser({ password: "LogoutPass12345" });
  const email = created.user.email;
  const signedIn = await login(email, "LogoutPass12345", "ZcLogout/1.0");
  const token = signedIn.data && signedIn.data.session_token;
  const before = await me(token);
  const out = await req("/api/auth/logout", {
    method: "POST",
    headers: { Authorization: "Bearer " + token },
    body: {},
  });
  const after = await me(token);
  const gone = !dbGet("SELECT id FROM sessions WHERE token = ?", token);
  const cleared = (out.setCookies || []).some(
    (cookie) => /zc_session=;/.test(String(cookie)) && /Max-Age=0/.test(String(cookie)),
  );
  assert(
    "REQ_LOGOUT_OK",
    signedIn.status === 200 &&
      before.status === 200 &&
      out.status === 200 &&
      cleared &&
      after.status === 401 &&
      gone,
    JSON.stringify({
      login: signedIn.status,
      before: before.status,
      logout: out.status,
      cleared,
      after: after.status,
      gone,
    }),
  );
}

async function expireGroup() {
  const created = await createUser({ password: "ExpirePass12345" });
  const id = created.user.id;
  const email = created.user.email;
  const key = created.api_key;
  const first = await login(email, "ExpirePass12345", "ZcExpireA/1.0");
  const second = await login(email, "ExpirePass12345", "ZcExpireB/1.0");
  const tokenA = first.data && first.data.session_token;
  const tokenB = second.data && second.data.session_token;

  const expired = await admin("/api/admin/users/" + id + "/expire", {
    method: "POST",
    body: { scope: "sessions" },
  });
  const meA = await me(tokenA);
  const meB = await me(tokenB);
  const relogin = await login(email, "ExpirePass12345", "ZcExpireC/1.0");
  const tokenC = relogin.data && relogin.data.session_token;

  const permanent = await admin("/api/admin/users/" + id + "/expire", {
    method: "POST",
    body: { scope: "permanent" },
  });
  const afterPermanent = await login(email, "ExpirePass12345", "ZcExpireD/1.0");
  const keyAfter = await req("/api/auth/verify", { method: "POST", body: { api_key: key } });
  const row = dbGet("SELECT id, status, enabled FROM users WHERE id = ?", id);

  assert(
    "REQ_EXPIRE_OK",
    expired.status === 200 &&
      Number(expired.data && expired.data.revoked_sessions) >= 2 &&
      meA.status === 401 &&
      meB.status === 401 &&
      relogin.status === 200 &&
      !!tokenC &&
      permanent.status === 200 &&
      afterPermanent.status === 403 &&
      keyAfter.status === 403 &&
      !!row &&
      row.status === "inactive" &&
      Number(row.enabled) === 0,
    JSON.stringify({
      expire: expired.status,
      revoked: expired.data && expired.data.revoked_sessions,
      meA: meA.status,
      meB: meB.status,
      relogin: relogin.status,
      permanent: permanent.status,
      afterPermanent: afterPermanent.status,
      key: keyAfter.status,
      status: row && row.status,
    }),
  );
}

async function deleteGroup() {
  const created = await createUser({ password: "DeletePass12345" });
  const id = created.user.id;
  const email = created.user.email;
  const signedIn = await login(email, "DeletePass12345", "ZcDelete/1.0");
  const del = await admin("/api/admin/users/" + id, { method: "DELETE" });
  const list = await admin("/api/admin/users");
  const present = ((list.data && list.data.users) || []).some((u) => u.id === id);
  const relogin = await login(email, "DeletePass12345", "ZcDelete2/1.0");
  const sessions = dbGet("SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?", id);
  assert(
    "REQ_DELETE_OK",
    signedIn.status === 200 &&
      del.status === 200 &&
      !present &&
      relogin.status === 401 &&
      Number(sessions && sessions.c) === 0,
    JSON.stringify({
      login: signedIn.status,
      del: del.status,
      present,
      relogin: relogin.status,
      sessions: sessions && sessions.c,
    }),
  );
}

async function passwordGroup() {
  const oldPassword = "OldPass12345";
  const created = await createUser({ password: oldPassword });
  const id = created.user.id;
  const email = created.user.email;
  const reset = await admin("/api/admin/users/" + id + "/reset-password", {
    method: "POST",
    body: {},
  });
  const newPassword = reset.data && reset.data.password;
  const oldLogin = await login(email, oldPassword, "ZcPwOld/1.0");
  const newLogin = await login(email, newPassword, "ZcPwNew/1.0");
  const row = dbGet("SELECT password_hash, password_reset_at FROM users WHERE id = ?", id);
  const columns = dbAll("PRAGMA table_info(users)").map((c) => c.name);
  const noPlain =
    !columns.includes("password") &&
    !columns.includes("password_plain") &&
    !columns.includes("plain_password");
  const hashOk =
    !!row &&
    String(row.password_hash).startsWith("scrypt$") &&
    row.password_hash !== newPassword &&
    Number(row.password_reset_at) > 0;
  assert(
    "REQ_PASSWORD_OK",
    reset.status === 200 &&
      typeof newPassword === "string" &&
      newPassword.length >= 12 &&
      oldLogin.status === 401 &&
      newLogin.status === 200,
    JSON.stringify({
      reset: reset.status,
      old: oldLogin.status,
      next: newLogin.status,
      length: typeof newPassword === "string" ? newPassword.length : 0,
    }),
  );
  assert(
    "REQ_PASSWORD_HASH_OK",
    hashOk && noPlain,
    JSON.stringify({ hashOk, noPlain, columns: columns.filter((c) => /pass/i.test(c)) }),
  );
}

async function regressionGroup() {
  sequence += 1;
  const email = "e2e.reg." + RUN + "." + sequence + "@example.invalid";
  const password = "RegPass12345";
  const registered = await req("/api/auth/register", {
    method: "POST",
    body: { name: "Reg User", email, phone: "01800000000", password },
  });
  const blocked = await login(email, password, "ZcReg/1.0");
  const list = await admin("/api/admin/users");
  const row = ((list.data && list.data.users) || []).find((u) => u.email === email);
  const approve = row
    ? await admin("/api/admin/users/" + row.id + "/approve", { method: "POST" })
    : { status: 0 };
  const approvedLogin = await login(email, password, "ZcReg/1.0");
  const token = approvedLogin.data && approvedLogin.data.session_token;
  const alive = await me(token);
  const out = await req("/api/auth/logout", {
    method: "POST",
    headers: { Authorization: "Bearer " + token },
  });
  const dead = await me(token);
  assert(
    "REQ_REGRESSION_OK",
    registered.status === 201 &&
      registered.data &&
      registered.data.status === "inactive" &&
      blocked.status === 403 &&
      approve.status === 200 &&
      approvedLogin.status === 200 &&
      alive.status === 200 &&
      out.status === 200 &&
      dead.status === 401,
    JSON.stringify({
      register: registered.status,
      blocked: blocked.status,
      approve: approve.status,
      login: approvedLogin.status,
      me: alive.status,
      logout: out.status,
      after: dead.status,
    }),
  );
}

const GROUPS = {
  metrics: metricsGroup,
  copy: copyGroup,
  device: deviceGroup,
  logout: logoutGroup,
  expire: expireGroup,
  delete: deleteGroup,
  password: passwordGroup,
  regression: regressionGroup,
};

(async () => {
  const selected = ONLY === "all" ? Object.keys(GROUPS) : [ONLY];
  try {
    if (!GROUPS[selected[0]] && ONLY !== "all") {
      throw new Error("unknown group: " + ONLY);
    }
    await boot();
    await adminSession();
    for (const name of selected) {
      try {
        await GROUPS[name]();
      } catch (error) {
        failures += 1;
        console.log("FAIL " + name.toUpperCase() + "_EXCEPTION :: " + oneLine(error.message));
      }
    }
  } catch (error) {
    failures += 1;
    console.log("FAIL BOOT :: " + oneLine(error.message));
  } finally {
    stop();
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  }
  if (failures > 0) {
    console.log("ADMIN_METRICS_AUTH_FAILED failures=" + failures);
    process.exit(1);
  }
  console.log(ONLY === "all" ? "ADMIN_METRICS_AUTH_OK" : "ADMIN_METRICS_SLICE_OK " + ONLY);
})();
