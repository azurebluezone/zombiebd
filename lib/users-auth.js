"use strict";

/**
 * lib/users-auth.js — user/account policy in one testable place.
 *
 * Owns:
 *   - the required users/sessions columns (schema contract)
 *   - password hashing (scrypt + per-user salt)
 *   - admin resolution (role, is_admin flag, ADMIN_USER_ID)
 *   - effective API limits (admins are always unlimited)
 *   - duration parsing ("20" / "20 days" / "2 weeks" -> days)
 *   - expiry computation (calendar date + duration)
 *   - the OpenAI-compatible curl command shown to the operator
 *   - the HttpOnly SameSite session cookie helpers
 *
 * api.js keeps the route wiring; this module has no I/O so the check script
 * can prove the behavior without booting the gateway.
 */

const crypto = require("crypto");

const SESSION_COOKIE = "zc_session";
const DAY_MS = 24 * 60 * 60 * 1000;

// Every column the account feature promises. The migration in api.js adds
// each missing column, so an old DB and a fresh DB end up with the same shape.
const REQUIRED_USER_COLUMNS = [
  "id",
  "name",
  "email",
  "phone",
  "password_hash",
  "role",
  "is_admin",
  "status",
  "source",
  "uuid",
  "session_cookie",
  "last_ip",
  "device_info",
  "api_key",
  "api_key_enc",
  "api_limit",
  "api_used",
  "api_expires_at",
  "token_prefix",
  "password_reset_at",
  "verified_at",
  "last_seen",
  "enabled",
  "token_limit",
  "valid_days",
  "token_used",
  "expires_at",
  "created_at",
  "updated_at",
];

const REQUIRED_SESSION_COLUMNS = [
  "id",
  "user_id",
  "token",
  "created_at",
  "expires_at",
  "verified",
  "verified_at",
  "last_seen",
  "ip",
  "user_agent",
  "device_info",
];

// Public fields safe to return to a client (never the password hash or key hash).
const PUBLIC_USER_FIELDS = [
  "id",
  "name",
  "email",
  "phone",
  "role",
  "is_admin",
  "status",
  "source",
  "uuid",
  "api_limit",
  "api_used",
  "api_expires_at",
  "token_prefix",
  "password_reset_at",
  "verified_at",
  "last_seen",
  "last_ip",
  "device_info",
  "enabled",
  "token_limit",
  "valid_days",
  "token_used",
  "expires_at",
  "created_at",
  "updated_at",
];

function generateUuid() {
  return crypto.randomUUID();
}

function generateApiKey() {
  return "mb_" + crypto.randomBytes(24).toString("hex");
}

function generateSessionToken() {
  return crypto.randomBytes(32).toString("hex");
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value == null ? "" : value)).digest("hex");
}

function hashApiKey(key) {
  return sha256Hex(key);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return "scrypt$" + salt + "$" + hash;
}

function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  let actual;
  try {
    actual = crypto.scryptSync(String(password), parts[1], 64);
  } catch (_) {
    return false;
  }
  const expected = Buffer.from(parts[2], "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function normalizeEmail(value) {
  return String(value == null ? "" : value).trim().toLowerCase();
}

function isValidEmail(value) {
  const email = normalizeEmail(value);
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/**
 * Admin resolution. A row is admin when any of these is true:
 *   1. is_admin = 1
 *   2. role = 'admin'
 *   3. row.id equals ADMIN_USER_ID (the "user id same" rule)
 */
function isAdminUser(row, env) {
  if (!row) return false;
  if (Number(row.is_admin) === 1) return true;
  if (String(row.role || "").trim().toLowerCase() === "admin") return true;
  const source = env || process.env;
  const adminId = parseInt(source.ADMIN_USER_ID, 10);
  if (Number.isFinite(adminId) && adminId > 0 && Number(row.id) === adminId) return true;
  return false;
}

function adminFlag(row, env) {
  return isAdminUser(row, env) ? 1 : 0;
}

/**
 * Effective limits. Admins are unlimited regardless of stored numbers:
 * "অ্যাডমিন তো অ্যাডমিনই" — no token/api/expiry cap.
 */
function effectiveLimits(row, env) {
  if (!row) {
    return { admin: false, unlimited: false, limit: 0, used: 0, expires_at: 0 };
  }
  if (isAdminUser(row, env)) {
    return { admin: true, unlimited: true, limit: 0, used: 0, expires_at: 0 };
  }
  const limit = Number(row.api_limit || row.token_limit || 0);
  const used = Number(row.api_used || row.token_used || 0);
  const expiresAt = Number(row.api_expires_at || row.expires_at || 0);
  return {
    admin: false,
    unlimited: limit <= 0,
    limit: limit > 0 ? limit : 0,
    used: used > 0 ? used : 0,
    expires_at: expiresAt > 0 ? expiresAt : 0,
  };
}

/**
 * Parse a duration field. A bare number means days.
 * Supports: "20", "20 দিন", "20 days", "2 weeks", "3 months", "1 year",
 * and unlimited words (returns 0).
 */
function parseDurationDays(value) {
  const text = String(value == null ? "" : value).trim().toLowerCase();
  if (!text) return 0;
  if (/unlimited|আনলিমিটেড|লিমিট\s*নেই|সীমাহীন/.test(text)) return 0;
  const match = /(\d+(?:\.\d+)?)/.exec(text);
  if (!match) return 0;
  let days = Number(match[1]);
  if (!Number.isFinite(days) || days <= 0) return 0;
  if (/week|সপ্তাহ/.test(text)) days *= 7;
  else if (/month|মাস/.test(text)) days *= 30;
  else if (/year|বছর/.test(text)) days *= 365;
  return Math.round(days);
}

/** Parse a calendar date (YYYY-MM-DD preferred) to local midnight ms. */
function parseDateInput(value) {
  const text = String(value == null ? "" : value).trim();
  if (!text) return 0;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (match) {
    const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0, 0);
    return Number.isNaN(date.getTime()) ? 0 : date.getTime();
  }
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Expiry = chosen calendar date + duration days.
 * "2026-12-06" + "20" -> 2026-12-26 local midnight.
 * No date -> now. No/zero duration -> 0 (unlimited).
 */
function computeExpiry(startDate, durationText, now) {
  const days = parseDurationDays(durationText);
  if (days <= 0) return 0;
  const base = parseDateInput(startDate) || Number(now || Date.now());
  return base + days * DAY_MS;
}

function shellSingleQuote(value) {
  return "'" + String(value == null ? "" : value).replace(/'/g, "'\\''") + "'";
}

/**
 * OpenAI-compatible curl command for the auto model. Copying it into a
 * terminal returns a real response because it targets /v1/chat/completions
 * with a Bearer key, the same path the gateway already serves.
 */
function buildCurl(options) {
  const opts = options || {};
  const base = String(opts.baseUrl || "http://localhost:3000").replace(/\/+$/, "");
  const key = String(opts.apiKey || "YOUR_API_KEY");
  const model = String(opts.model || "auto");
  const prompt = String(opts.prompt || "Hello");
  const body = JSON.stringify({
    model,
    messages: [{ role: "user", content: prompt }],
  });
  return (
    "curl -s " + base + "/v1/chat/completions \\\n" +
    "  -H " + shellSingleQuote("Authorization: Bearer " + key) + " \\\n" +
    "  -H 'Content-Type: application/json' \\\n" +
    "  -d " + shellSingleQuote(body)
  );
}

/**
 * Pick the model a generated curl command should request.
 *
 * "auto" is only truthful when the Smart Route group exists and has at least
 * one model. Otherwise the command would 404 with smart_route_empty, so the
 * last model this gateway actually served is used as the fallback. The DB is
 * passed in (never reached through api.js) so this stays unit-testable.
 */
function resolveCurlModel(options) {
  const opts = options || {};
  const preferred = String(opts.preferred || "").trim();
  if (preferred && preferred !== "auto") return preferred;
  const db = opts.db;
  if (db && opts.smartRoute && typeof opts.smartRoute.getGroup === "function") {
    try {
      const group = opts.smartRoute.getGroup(db, "auto");
      if (group && Array.isArray(group.models) && group.models.length > 0) return "auto";
    } catch (_) {
      /* no model_groups table yet: fall through to the last used model */
    }
  }
  if (db) {
    try {
      const stat = db
        .prepare(
          "SELECT model FROM model_stats " +
            "WHERE model IS NOT NULL AND model <> '' AND model NOT LIKE 'auto%' " +
            "ORDER BY last_used DESC LIMIT 1",
        )
        .get();
      if (stat && stat.model) return String(stat.model);
    } catch (_) {
      /* optional table */
    }
    try {
      const logged = db
        .prepare(
          "SELECT model FROM request_log " +
            "WHERE model IS NOT NULL AND model <> '' AND model NOT LIKE 'auto%' " +
            "ORDER BY ts DESC LIMIT 1",
        )
        .get();
      if (logged && logged.model) return String(logged.model);
    } catch (_) {
      /* optional table */
    }
  }
  return "auto";
}

function sessionCookie(token, options) {
  const opts = options || {};
  const maxAgeMs = Number(opts.maxAgeMs || DAY_MS);
  const maxAge = Math.max(0, Math.floor(maxAgeMs / 1000));
  return (
    SESSION_COOKIE + "=" + encodeURIComponent(String(token || "")) +
    "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + maxAge +
    (opts.secure === true ? "; Secure" : "")
  );
}

function clearSessionCookie() {
  return SESSION_COOKIE + "=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0";
}

function parseCookies(header) {
  const out = {};
  const raw = String(header || "");
  for (const part of raw.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    out[name] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
}

function sessionTokenFromRequest(req) {
  const cookies = parseCookies(req && req.headers && req.headers.cookie);
  if (cookies[SESSION_COOKIE]) return cookies[SESSION_COOKIE];
  const auth = String((req && req.headers && req.headers.authorization) || "");
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  return "";
}

function clientIp(req) {
  const forwarded = String((req && req.headers && req.headers["x-forwarded-for"]) || "")
    .split(",")[0].trim();
  if (forwarded) return forwarded;
  return String((req && req.socket && req.socket.remoteAddress) || "");
}

const DEVICE_INFO_MAX = 2048;

function deviceText(value, max) {
  if (value == null) return "";
  return String(value).slice(0, max || 128);
}

function deviceNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Normalise the device snapshot behind a login/session/API call.
 *
 * The browser may send a small JSON object (platform, language, timezone,
 * screen, viewport, dpr, touch, cores, memory, referrer). A legacy client may
 * send a plain string in the `x-device-info` header; that string is kept in
 * `device` so existing dashboards keep working. The result is always bounded
 * JSON so a hostile header cannot grow the users/sessions rows without limit.
 */
function deviceInfo(req, extra) {
  const headers = (req && req.headers) || {};
  let supplied = {};
  let rawDevice = "";
  if (extra != null && extra !== "") {
    if (typeof extra === "object") {
      supplied = extra;
    } else {
      rawDevice = deviceText(extra, 512);
      try {
        const parsed = JSON.parse(rawDevice);
        supplied =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed
            : { device: rawDevice };
      } catch (_) {
        supplied = { device: rawDevice };
      }
    }
  }
  const info = {
    user_agent: deviceText(headers["user-agent"] || supplied.user_agent, 512),
    device: deviceText(supplied.device || rawDevice, 160),
  };
  const textFields = [
    ["platform", 80],
    ["language", 40],
    ["timezone", 80],
    ["screen", 40],
    ["viewport", 40],
    ["referrer", 300],
  ];
  for (const [field, max] of textFields) {
    const value = deviceText(supplied[field], max);
    if (value) info[field] = value;
  }
  const numberFields = ["dpr", "hardware_concurrency", "device_memory"];
  for (const field of numberFields) {
    const value = deviceNumber(supplied[field]);
    if (value != null) info[field] = value;
  }
  if (supplied.touch === true || supplied.touch === false) info.touch = supplied.touch;
  if (Array.isArray(supplied.languages)) {
    const languages = supplied.languages
      .slice(0, 6)
      .map((value) => deviceText(value, 32))
      .filter(Boolean);
    if (languages.length) info.languages = languages;
  }
  const hints = {};
  if (headers["sec-ch-ua"]) hints.ua = deviceText(headers["sec-ch-ua"], 200);
  if (headers["sec-ch-ua-mobile"]) hints.mobile = deviceText(headers["sec-ch-ua-mobile"], 8);
  if (headers["sec-ch-ua-platform"]) hints.platform = deviceText(headers["sec-ch-ua-platform"], 40);
  if (Object.keys(hints).length) info.client_hints = hints;
  let out = JSON.stringify(info);
  if (out.length > DEVICE_INFO_MAX) {
    out = JSON.stringify({
      user_agent: info.user_agent,
      device: info.device,
      platform: info.platform || "",
    }).slice(0, DEVICE_INFO_MAX);
  }
  return out;
}

function publicUser(row) {
  if (!row) return null;
  const out = {};
  for (const field of PUBLIC_USER_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(row, field)) out[field] = row[field];
  }
  out.is_admin = isAdminUser(row) ? 1 : 0;
  return out;
}

function isActive(row, env) {
  if (!row) return false;
  if (isAdminUser(row, env)) return true;
  if (String(row.status || "").toLowerCase() === "inactive") return false;
  return Number(row.enabled) === 1;
}

// ─── API key copy support (reversible at rest, AES-256-GCM) ───────────
// The copy button needs the original key, but the users.api_key column keeps
// only sha256. We store a small encrypted copy in users.api_key_enc, keyed by
// ZC_SECRET (fallback: ADMIN_TOKEN) through HKDF. A DB dump without the env
// secret cannot recover any key.
const API_KEY_ENC_CONTEXT = "zombiecoder-api-key-enc-v1";
const API_KEY_ENC_SALT = "zombiecoder-api-key-enc";

function apiKeyEncryptionKey(env) {
  const source = env || process.env;
  const raw = String((source && (source.ZC_SECRET || source.ADMIN_TOKEN)) || "").trim();
  if (!raw) return null;
  try {
    return Buffer.from(
      crypto.hkdfSync(
        "sha256",
        Buffer.from(raw, "utf8"),
        Buffer.from(API_KEY_ENC_SALT, "utf8"),
        Buffer.from(API_KEY_ENC_CONTEXT, "utf8"),
        32,
      ),
    );
  } catch (_) {
    return null;
  }
}

function encryptSecret(plain, env) {
  const key = apiKeyEncryptionKey(env);
  if (!key || !plain) return "";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(String(plain), "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    "v1",
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

function decryptSecret(payload, env) {
  const key = apiKeyEncryptionKey(env);
  const parts = String(payload || "").split(".");
  if (!key || parts.length !== 4 || parts[0] !== "v1") return "";
  try {
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(parts[1], "base64url"),
    );
    decipher.setAuthTag(Buffer.from(parts[2], "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(parts[3], "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch (_) {
    return "";
  }
}

// Human-readable unique password for the admin reset flow. Ambiguous
// characters (0/O, 1/l/I) are skipped so it can be read over a phone.
const PASSWORD_ALPHABET =
  "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

function generatePassword(length) {
  const size = Math.max(12, Math.min(64, parseInt(length, 10) || 16));
  const bytes = crypto.randomBytes(size);
  let out = "";
  for (let i = 0; i < size; i += 1) {
    out += PASSWORD_ALPHABET[bytes[i] % PASSWORD_ALPHABET.length];
  }
  return out;
}

module.exports = {
  SESSION_COOKIE,
  DAY_MS,
  REQUIRED_USER_COLUMNS,
  REQUIRED_SESSION_COLUMNS,
  PUBLIC_USER_FIELDS,
  generateUuid,
  generateApiKey,
  generateSessionToken,
  sha256Hex,
  hashApiKey,
  hashPassword,
  verifyPassword,
  normalizeEmail,
  isValidEmail,
  isAdminUser,
  adminFlag,
  effectiveLimits,
  parseDurationDays,
  parseDateInput,
  computeExpiry,
  buildCurl,
  resolveCurlModel,
  sessionCookie,
  clearSessionCookie,
  parseCookies,
  sessionTokenFromRequest,
  clientIp,
  deviceInfo,
  publicUser,
  isActive,
  encryptSecret,
  decryptSecret,
  generatePassword,
};
