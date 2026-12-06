#!/usr/bin/env node
"use strict";

/*
 * USERS_AUTH_OK — proves the account/auth slice with real files and helpers.
 *
 *  1. users table exists and the CREATE block carries every promised column.
 *  2. role/id resolves the admin flag; ADMIN_USER_ID is the "user id same" rule.
 *  3. Admins are unlimited (no API cap, no expiry).
 *  4. The admin panel has an Add User form: name, gmail, calendar date, "20" days.
 *  5. "20" (or "20 দিন") means chosen date + 20 days.
 *  6. The generated curl is OpenAI-compatible and targets the auto model.
 *  7. Sessions use an HttpOnly SameSite cookie and persist verification.
 *  8. /api/auth/register and /api/auth/login exist, plus /register and /login pages.
 *  9. Registration is inactive; admin-created users are active with an API key.
 *
 * Run: node tests/users-auth-check.js
 */

const fs = require("node:fs");
const path = require("node:path");
const usersAuth = require("../lib/users-auth.js");

const ROOT = path.resolve(__dirname, "..");
const API_SOURCE = fs.readFileSync(path.join(ROOT, "api.js"), "utf8");
const PANEL_SOURCE = fs.readFileSync(path.join(ROOT, "public", "admin.html"), "utf8");
const FALLBACK_SOURCE = fs.readFileSync(path.join(ROOT, "lib", "admin-panel.js"), "utf8");

let failures = 0;

function check(label, condition, detail) {
  if (condition) {
    console.log(label);
    return true;
  }
  failures++;
  console.log("FAIL " + label + (detail ? " :: " + detail : ""));
  return false;
}

// 1. users table exists in the live DB (read-only) and the source has the shape.
let tableExists = false;
try {
  const { DatabaseSync } = require("node:sqlite");
  const dbPath = path.join(ROOT, "data", "models.db");
  if (fs.existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'")
      .get();
    tableExists = !!row;
    db.close();
  }
} catch (_) {
  tableExists = false;
}
const createBlockMatch = /CREATE TABLE IF NOT EXISTS users \(([\s\S]*?)\);/.exec(API_SOURCE);
const createBlock = createBlockMatch ? createBlockMatch[1] : "";
const missingColumns = usersAuth.REQUIRED_USER_COLUMNS.filter(
  (column) => !new RegExp("\\b" + column + "\\b").test(createBlock),
);
check(
  "REQ_USERS_TABLE_OK",
  tableExists && !!createBlock && missingColumns.length === 0,
  "table=" + tableExists + " missing=" + missingColumns.join(","),
);

// R3 (explicit marker): every required profile/identity column exists in the
// CREATE block — id, name, phone, password, ip, device info, session cookie, uuid.
check(
  "REQ_USERS_SCHEMA_OK",
  !!createBlock && missingColumns.length === 0,
  "missing=" + missingColumns.join(","),
);

// R4 (explicit marker): the API surface — gmail, api key/limit/expiry/token —
// exists in the schema and the curl builder is wired into the routes.
check(
  "REQ_API_FIELDS_OK",
  /\bemail\b/.test(createBlock) &&
    /\bapi_limit\b/.test(createBlock) &&
    /\bapi_expires_at\b/.test(createBlock) &&
    /\btoken_prefix\b/.test(createBlock) &&
    /\bapi_key\b/.test(createBlock) &&
    /usersAuth\.buildCurl/.test(API_SOURCE),
  "API fields missing from the schema or the curl builder is not wired",
);

// 2. Admin flag from role, is_admin flag, or the configured admin id.
check(
  "REQ_ADMIN_FLAG_OK",
  usersAuth.isAdminUser({ id: 1, role: "admin" }) === true &&
    usersAuth.isAdminUser({ id: 2, role: "user", is_admin: 1 }) === true &&
    usersAuth.isAdminUser({ id: 3, role: "user", is_admin: 0 }) === false &&
    usersAuth.isAdminUser({ id: 7, role: "user", is_admin: 0 }, { ADMIN_USER_ID: "7" }) === true,
  "admin resolution mismatch",
);

// 3. Admin limits are forced unlimited in the helper and in the route.
const adminLimits = usersAuth.effectiveLimits(
  { id: 1, role: "admin", api_limit: 5, api_used: 99, api_expires_at: 123 },
);
check(
  "REQ_ADMIN_UNLIMITED_OK",
  adminLimits.admin === true &&
    adminLimits.unlimited === true &&
    adminLimits.limit === 0 &&
    adminLimits.expires_at === 0 &&
    /if \(isAdmin\) \{\s*apiLimit = 0;\s*expiresAt = 0;/.test(API_SOURCE),
  "admin limit policy missing",
);

// 4. Panel form: name, gmail, calendar date, duration input.
const panelForm =
  /id="addUserForm"/.test(PANEL_SOURCE) &&
  /id="newUserName"/.test(PANEL_SOURCE) &&
  /id="newUserEmail" type="email"/.test(PANEL_SOURCE) &&
  /id="newUserDate" type="date"/.test(PANEL_SOURCE) &&
  /id="newUserDays"/.test(PANEL_SOURCE) &&
  /id="newUserApiLimit"/.test(PANEL_SOURCE) &&
  /Add User/.test(PANEL_SOURCE) &&
  /\/api\/admin\/users/.test(PANEL_SOURCE);
check("REQ_PANEL_FORM_OK", panelForm, "panel form markup missing");

// 5. "20" from the chosen calendar date means date + 20 days.
const start = usersAuth.parseDateInput("2026-12-06");
const expiry = usersAuth.computeExpiry("2026-12-06", "20");
check(
  "REQ_EXPIRY_PARSE_OK",
  usersAuth.parseDurationDays("20") === 20 &&
    usersAuth.parseDurationDays("20 দিন") === 20 &&
    usersAuth.parseDurationDays("2 weeks") === 14 &&
    start > 0 &&
    expiry - start === 20 * usersAuth.DAY_MS,
  "duration/expiry parse mismatch",
);

// 6. OpenAI-compatible curl for the auto model.
const curl = usersAuth.buildCurl({
  baseUrl: "http://localhost:3000",
  apiKey: "mb_test",
  model: "auto",
});
check(
  "REQ_CURL_OK",
  curl.startsWith("curl ") &&
    curl.includes("/v1/chat/completions") &&
    curl.includes("Authorization: Bearer mb_test") &&
    curl.includes('"model":"auto"') &&
    /curl: usersAuth\.buildCurl/.test(API_SOURCE),
  "curl builder mismatch",
);

// 7. Session cookie policy and persistent verification.
const cookie = usersAuth.sessionCookie("tok", { maxAgeMs: 86400000, secure: true });
const sessionSource =
  /\/api\/auth\/me/.test(API_SOURCE) &&
  /issueUserSession/.test(API_SOURCE) &&
  /verified = 1/.test(API_SOURCE) &&
  /session_verified: true/.test(API_SOURCE);
check(
  "REQ_SESSION_OK",
  /HttpOnly/.test(cookie) &&
    /SameSite=Lax/.test(cookie) &&
    /Max-Age=86400/.test(cookie) &&
    /Secure/.test(cookie) &&
    sessionSource,
  "session policy missing",
);

// 8. External register/login routes and pages.
check(
  "REQ_ROUTES_OK",
  /url === "\/api\/auth\/register"/.test(API_SOURCE) &&
    /url === "\/api\/auth\/login"/.test(API_SOURCE) &&
    /url === "\/register"/.test(API_SOURCE) &&
    /url === "\/login"/.test(API_SOURCE) &&
    /renderUserAuthPage\("register"\)/.test(API_SOURCE) &&
    /renderUserAuthPage\("login"\)/.test(API_SOURCE),
  "auth routes missing",
);

// 9. Registration inactive, admin creation active with an API key.
const registerInactive =
  /'inactive', 'register'/.test(API_SOURCE) &&
  usersAuth.isActive({ status: "inactive", enabled: 1 }) === false &&
  usersAuth.isActive({ status: "active", enabled: 1 }) === true;
const adminActive =
  /const status = String\(a\.status \|\| "active"\)/.test(API_SOURCE) &&
  /source: "admin"/.test(API_SOURCE) &&
  /api_key: apiKey/.test(API_SOURCE);
check("REQ_STATUS_OK", registerInactive && adminActive, "status policy mismatch");

// Bonus: password hashing and public projection.
const stored = usersAuth.hashPassword("correct horse battery staple");
check(
  "PASSWORD_HASH_OK",
  usersAuth.verifyPassword("correct horse battery staple", stored) === true &&
    usersAuth.verifyPassword("wrong", stored) === false,
  "password hash mismatch",
);
const projected = usersAuth.publicUser({
  id: 1,
  name: "Rahim",
  email: "rahim@example.com",
  password_hash: "secret",
  api_key: "hash",
  role: "user",
  status: "active",
});
check(
  "PUBLIC_USER_OK",
  projected.password_hash === undefined &&
    projected.api_key === undefined &&
    projected.name === "Rahim",
  "public projection leaked secrets",
);

// The fallback panel must also carry the Users card, so deleting admin.html
// does not silently remove the feature.
check(
  "REQ_FALLBACK_PANEL_OK",
  /id="userRows"/.test(FALLBACK_SOURCE) &&
    /id="uDays"/.test(FALLBACK_SOURCE) &&
    /\/api\/admin\/users/.test(FALLBACK_SOURCE),
  "fallback panel missing users card",
);

if (failures > 0) {
  console.log("USERS_AUTH_FAILED failures=" + failures);
  process.exit(1);
}
console.log("USERS_AUTH_OK");
