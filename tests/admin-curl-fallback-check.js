#!/usr/bin/env node
"use strict";

/*
 * Live acceptance check for the admin curl/fallback slice.
 *
 * Boots dist/api.js on a random port with a throwaway SQLite DB that starts
 * with a LEGACY users/sessions schema, so the startup migration has real work:
 *   go        — server is healthy and the panel cookie is minted.
 *   migrate   — users/sessions columns are added and the legacy row survives.
 *   seed      — agents/admin seed rows exist after boot.
 *   admin     — ADMIN_TOKEN + panel cookie unlock admin routes, missing = 401.
 *   fallback  — curl model falls back to the last used model when no auto
 *               group exists, and honors an explicit preferred model.
 *   api       — /api/admin/users/:id/api-key returns a full curl with that
 *               user's key, base URL and resolved model.
 *   button    — the panel has a curl copy button and handler.
 *   npm       — package.json start points at the real start.js entry.
 *   autoroute — with an auto group, the curl model is "auto" and /v1 does not
 *               return smart_route_empty.
 *
 * Run: node tests/admin-curl-fallback-check.js [--only=go|migrate|seed|admin|fallback|api|button|npm|autoroute|all]
 */

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist", "api.js");
const ONLY = (process.argv.find((arg) => arg.startsWith("--only=")) || "--only=all").slice(7);
const RUN = Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
const TMP = path.join("/tmp/opencode", "zc-curl-e2e-" + process.pid + "-" + RUN);
const DB_PATH = path.join(TMP, "models.db");
const ADMIN_TOKEN = "e2e-admin-" + crypto.randomBytes(8).toString("hex");
const ADMIN_API_KEY = "e2e-admin-key-" + crypto.randomBytes(8).toString("hex");
const usersAuth = require(path.join(ROOT, "lib", "users-auth.js"));
const smartRoute = require(path.join(ROOT, "lib", "smart-route.js"));

let BASE = "";
let failures = 0;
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

function createLegacyDb() {
  fs.mkdirSync(TMP, { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  try {
    db.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        created_at INTEGER DEFAULT 0
      );
      INSERT INTO users (name, created_at) VALUES ('Legacy Person', 1700000000000);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        token TEXT NOT NULL,
        created_at INTEGER DEFAULT 0,
        expires_at INTEGER DEFAULT 0,
        verified INTEGER DEFAULT 0
      );
    `);
  } finally {
    db.close();
  }
}

async function boot() {
  if (!fs.existsSync(DIST)) {
    throw new Error("dist/api.js missing; run node start.js --build-only first");
  }
  createLegacyDb();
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
    ADMIN_API_KEY,
    ADMIN_USER: "admin",
    SESSION_TTL: "3600000",
    NODE_ENV: "development",
    ADMIN_ALLOW_UNAUTHENTICATED: "false",
    GRPC_PORT: "0",
    BRIDGE_ENABLED: "false",
    OLLAMA_ENABLED: "false",
    DB_BOOTSTRAP: "1",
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
  while (Date.now() - started < 40000) {
    if (server.exitCode !== null) {
      throw new Error("server exited early: " + log.slice(-2500));
    }
    try {
      const res = await fetch(BASE + "/health", { signal: AbortSignal.timeout(1500) });
      if (res.status === 200) return;
    } catch (_) {
      /* not ready */
    }
    await delay(250);
  }
  throw new Error("server did not become healthy: " + log.slice(-2500));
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
  const db = new DatabaseSync(DB_PATH);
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

function dbRun(sql, ...args) {
  return withDb((db) => db.prepare(sql).run(...args));
}

async function createUser() {
  const res = await admin("/api/admin/users", {
    method: "POST",
    body: {
      name: "Curl E2E",
      email: "curl." + RUN + "." + crypto.randomBytes(3).toString("hex") + "@example.invalid",
      phone: "01700000000",
      role: "user",
      api_limit: 100,
    },
  });
  if (res.status !== 200 || !res.data || !res.data.user || !res.data.api_key) {
    throw new Error("create user failed: " + res.status + " " + oneLine(res.text));
  }
  return res.data;
}

async function goGroup() {
  const health = await req("/health");
  await adminSession();
  assert("REQ_GO_OK", health.status === 200 && !!panelCookie, JSON.stringify({ health: health.status }));
}

function migrateGroup() {
  const userColumns = dbAll("PRAGMA table_info(users)").map((c) => c.name);
  const sessionColumns = dbAll("PRAGMA table_info(sessions)").map((c) => c.name);
  const requiredUsers = [
    "id", "name", "email", "phone", "password_hash", "role", "is_admin", "status",
    "source", "uuid", "session_cookie", "last_ip", "device_info", "api_key",
    "api_key_enc", "api_limit", "api_used", "api_expires_at", "token_prefix",
    "password_reset_at", "verified_at", "last_seen", "enabled", "token_limit",
    "valid_days", "token_used", "expires_at", "created_at", "updated_at",
  ];
  const requiredSessions = ["ip", "user_agent", "device_info", "last_seen", "verified_at"];
  const missingUsers = requiredUsers.filter((c) => !userColumns.includes(c));
  const missingSessions = requiredSessions.filter((c) => !sessionColumns.includes(c));
  const legacy = dbGet("SELECT name, status, role, uuid, api_key, enabled, created_at FROM users WHERE id = 1");
  const legacyKept =
    !!legacy &&
    legacy.name === "Legacy Person" &&
    legacy.status === "active" &&
    legacy.role === "user" &&
    !!legacy.uuid &&
    String(legacy.api_key).startsWith("legacy:") &&
    Number(legacy.enabled) === 1 &&
    Number(legacy.created_at) === 1700000000000;
  assert(
    "REQ_DB_MIGRATE_OK",
    missingUsers.length === 0 && missingSessions.length === 0 && legacyKept,
    JSON.stringify({ missingUsers, missingSessions, legacy }),
  );
}

function seedGroup() {
  const tables = dbAll("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name);
  const required = ["users", "sessions", "agents", "models", "providers", "model_stats", "request_log"];
  const missing = required.filter((t) => !tables.includes(t));
  const agents = dbGet("SELECT COUNT(*) AS c FROM agents");
  const admins = dbGet("SELECT COUNT(*) AS c FROM users WHERE is_admin = 1");
  assert(
    "REQ_DB_SEED_OK",
    missing.length === 0 && Number(agents.c) > 0 && Number(admins.c) > 0,
    JSON.stringify({ missing, agents: agents && agents.c, admins: admins && admins.c }),
  );
}

function fallbackGroup() {
  const result = withDb((db) => {
    db.prepare("DELETE FROM model_stats").run();
    const empty = usersAuth.resolveCurlModel({ db, smartRoute });
    db.prepare(
      "INSERT INTO model_stats (model, provider, requests, errors, last_used) VALUES (?, ?, 1, 0, ?)",
    ).run("e2e/last-used-model", "e2e", Date.now());
    const picked = usersAuth.resolveCurlModel({ db, smartRoute });
    const explicit = usersAuth.resolveCurlModel({ db, smartRoute, preferred: "e2e/explicit-model" });
    return { empty, picked, explicit };
  });
  assert(
    "REQ_CURL_FALLBACK_OK",
    result.empty === "auto" && result.picked === "e2e/last-used-model" && result.explicit === "e2e/explicit-model",
    JSON.stringify(result),
  );
}

async function apiGroup() {
  dbRun(
    "INSERT OR REPLACE INTO model_stats (model, provider, requests, errors, last_used) VALUES (?, ?, 1, 0, ?)",
    "e2e/api-model",
    "e2e",
    Date.now(),
  );
  const created = await createUser();
  const id = created.user.id;
  const got = await admin("/api/admin/users/" + id + "/api-key");
  const rotated = await admin("/api/admin/users/" + id + "/api-key", {
    method: "POST",
    body: { regenerate: true },
  });
  const curlOk = (value) =>
    typeof value === "string" &&
    value.includes("/v1/chat/completions") &&
    value.includes('"model":"e2e/api-model"') &&
    value.includes("Authorization: Bearer ");
  const createdOk = curlOk(created.curl) && created.curl.includes(created.api_key);
  const gotOk = got.status === 200 && curlOk(got.data && got.data.curl);
  const rotatedOk = rotated.status === 200 && curlOk(rotated.data && rotated.data.curl);
  const curlModel = (value) => {
    const match = /"model":"([^"]*)"/.exec(String(value || ""));
    return match ? match[1] : "";
  };
  assert(
    "REQ_CURL_API_OK",
    createdOk && gotOk && rotatedOk,
    JSON.stringify({
      created: createdOk,
      createdModel: curlModel(created.curl),
      got: got.status,
      gotModel: curlModel(got.data && got.data.curl),
      rotated: rotated.status,
      rotatedModel: curlModel(rotated.data && rotated.data.curl),
    }),
  );
}

function buttonGroup() {
  const html = fs.readFileSync(path.join(ROOT, "public", "admin.html"), "utf8");
  const fn = /async function copyUserCurl\(/.test(html);
  const button = /onclick="copyUserCurl\(\$\{u\.id\}\)"/.test(html);
  const copies = /copyValue\(data\.curl\)/.test(html);
  assert("REQ_CURL_BUTTON_OK", fn && button && copies, JSON.stringify({ fn, button, copies }));
}

function npmGroup() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const scripts = pkg.scripts || {};
  const startOk = scripts.start === "node start.js --start-all -s";
  const entryOk = fs.existsSync(path.join(ROOT, "start.js"));
  const buildOk = scripts.build === "node start.js --build-only";
  assert("REQ_NPM_START_OK", startOk && entryOk && buildOk, JSON.stringify({ start: scripts.start, entryOk, build: scripts.build }));
}

async function adminGroup() {
  const noAuth = await req("/api/admin/metrics/accounts");
  const tokenOnly = await req("/api/admin/metrics/accounts", { token: true });
  const cookie = await adminSession();
  const withPanel = await req("/api/admin/metrics/accounts", { token: true, cookie });
  const panel = await req("/admin/zombie");
  const panelCookieSet = (panel.setCookies || []).some((c) => /zc_panel=/.test(String(c)));
  assert(
    "REQ_ADMIN_ENV_OK",
    noAuth.status === 401 &&
      tokenOnly.status === 401 &&
      withPanel.status === 200 &&
      panel.status === 200 &&
      panelCookieSet,
    JSON.stringify({ noAuth: noAuth.status, tokenOnly: tokenOnly.status, withPanel: withPanel.status, panel: panel.status, panelCookieSet }),
  );
}

async function autorouteGroup() {
  const now = Date.now();
  withDb((db) => {
    // ensureSchema is idempotent and creates model_groups when this slice runs
    // alone (the full run creates it earlier through resolveCurlModel).
    smartRoute.ensureSchema(db);
    db.prepare("DELETE FROM model_groups").run();
    db.prepare(
      "INSERT INTO model_groups (name, models, enabled, is_default, created_at, updated_at) VALUES (?, ?, 1, 1, ?, ?)",
    ).run(
      "team-heart",
      JSON.stringify([{ provider: "e2e", model: "__zc_e2e_model__" }]),
      now,
      now,
    );
  });
  const group = withDb((db) => smartRoute.getGroup(db, "auto"));
  const picked = withDb((db) => usersAuth.resolveCurlModel({ db, smartRoute }));

  const created = await createUser();
  const res = await req("/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: "Bearer " + created.api_key },
    body: { model: "auto", messages: [{ role: "user", content: "ping" }] },
    timeout: 20000,
  });
  const code = res.data && res.data.error && res.data.error.code;
  assert(
    "REQ_AUTO_GROUP_OK",
    picked === "auto" && !!group && group.models.length > 0 && code !== "smart_route_empty",
    JSON.stringify({ picked, models: group && group.models.length, status: res.status, code }),
  );
}

const GROUPS = {
  go: goGroup,
  migrate: migrateGroup,
  seed: seedGroup,
  admin: adminGroup,
  fallback: fallbackGroup,
  api: apiGroup,
  button: buttonGroup,
  npm: npmGroup,
  autoroute: autorouteGroup,
};
const ORDER = ["go", "migrate", "seed", "admin", "fallback", "api", "button", "npm", "autoroute"];

(async () => {
  const selected = ONLY === "all" ? ORDER : [ONLY];
  try {
    if (!GROUPS[selected[0]] && ONLY !== "all") {
      throw new Error("unknown group: " + ONLY);
    }
    await boot();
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
    console.log("ADMIN_CURL_FALLBACK_FAILED failures=" + failures);
    process.exit(1);
  }
  console.log(ONLY === "all" ? "ADMIN_CURL_FALLBACK_OK" : "ADMIN_CURL_FALLBACK_SLICE_OK " + ONLY);
})();
