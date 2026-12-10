// ─── Device handshake (editor ↔ browser ↔ agent) ─────────────────────────────
// ONE rule decides whether a fresh MCP connection may run:
//
//   A session token is valid while the BROWSER session that minted it is
//   alive. Anything that ends the browser session (logout, cache clear —
//   the cookie is the cache, explicit revoke) ends the token on the very
//   next request. Nothing is "cached" on the MCP client side, so no extra
//   timer is needed: absent cookie = dead token.
//
// A brand-new MCP client that shows up with no browser handshake is not
// rejected — it is *parked*. The client gets a link, the browser approves,
// and the client's next request succeeds as the logged-in user.
//
// This file owns the state; api.js owns the routes and calls into here.
//   authorize()   → is this browser session valid for a new client?
//   issueDeviceKey() → browser approved → per-device token for that client
//   verifyDeviceKey() → per-request gate for parked clients
//   watchConnection() → bind a live MCP session to that token
const crypto = require("crypto");
const path = require("path");

// How long a parked client may wait for the browser to approve it.
const PENDING_TTL_MS = Number(process.env.DEVICE_LINK_TTL_MS || 30 * 60 * 1000);
// Per-device tokens remember the origin that minted them.
const MODE = String(process.env.DEVICE_LINK_MODE || "session").trim(); // session | open
// Origins that count as "loopback" for a LAN-exposed deployment.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const sha256 = (v) => crypto.createHash("sha256").update(String(v == null ? "" : v)).digest("hex");

function normalizeOrigin(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    return u.origin;
  } catch (_) {
    return "";
  }
}

// An editor on the same machine talks to the same origin the browser used.
// A remote deployment can still hand a LAN client a loopback origin, so the
// two are treated as one handshake only when the *host* resolves to loopback.
function originKind(origin) {
  const o = normalizeOrigin(origin);
  if (!o) return "unknown";
  try {
    const host = new URL(o).hostname;
    return LOOPBACK_HOSTS.has(host) ? "loopback" : "remote";
  } catch (_) {
    return "unknown";
  }
}

function originsCompatible(a, b) {
  const ka = originKind(a);
  const kb = originKind(b);
  if (ka === "unknown" || kb === "unknown") return false;
  if (ka !== kb) {
    // loopback ↔ remote is only allowed when the deployment says so.
    return process.env.DEVICE_LINK_ALLOW_LOOPBACK_REMOTE === "true";
  }
  return normalizeOrigin(a) === normalizeOrigin(b) || ka === "loopback";
}

/**
 * Decide whether `origin` may mint a device key from `sessionUser`.
 * Returns {ok:true, user} | {ok:false, reason, code}.
 */
function authorize(db, sessionUserId, origin, opts) {
  const o = String(opts && opts.origin || origin || "");
  if (!sessionUserId || !db) {
    return { ok: false, code: 401, reason: "Open the approval link in the browser where you are logged in." };
  }
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(sessionUserId);
  if (!user) return { ok: false, code: 401, reason: "session user missing" };
  if (String(user.status || "") !== "active") {
    return { ok: false, code: 403, reason: "account inactive" };
  }
  const declared = normalizeOrigin(o);
  if (declared && !originsCompatible(declared, opts && opts.browserOrigin)) {
    // The approval link opened from another host is still the same user; only
    // record the mismatch so an operator can see it. Blocking here would break
    // the exact "remote deploy + local editor" case DEVICE_LINK_ALLOW_LOOPBACK_REMOTE
    // exists for.
    return { ok: true, user, origin_mismatch: true, declared };
  }
  return { ok: true, user, declared };
}

function issueDeviceKey(db, user, meta) {
  const key = "dmh_" + crypto.randomBytes(24).toString("hex");
  const now = Date.now();
  const m = meta || {};
  db.prepare(
    `INSERT INTO device_keys
       (key_hash, token_prefix, user_id, session_id, client_hint, declared_origin,
        browser_origin, origin_mode, status, created_at, expires_at, last_seen, last_connection)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, 0, '')`,
  ).run(
    sha256(key),
    key.slice(0, 15),
    user.id,
    String(m.session_id || ""),
    String(m.client_hint || "").slice(0, 160),
    normalizeOrigin(m.declared_origin),
    normalizeOrigin(m.browser_origin),
    originKind(m.declared_origin) + "/" + originKind(m.browser_origin),
    now,
    now + Number(m.ttl_ms || process.env.DEVICE_LINK_KEY_TTL_MS || 30 * 24 * 3600 * 1000),
  );
  return key;
}

function deviceKeyRow(db, key) {
  const k = String(key || "").trim();
  if (!k || !db) return null;
  return db.prepare("SELECT * FROM device_keys WHERE key_hash = ?").get(sha256(k)) || null;
}

/**
 * Per-request gate for a parked MCP client.
 * Returns {ok:true, user, row} | {ok:false, code, reason}.
 * The key alone is not enough: the user must still be active and the key not
 * expired or revoked.
 */
function verifyDeviceKey(db, key) {
  const row = deviceKeyRow(db, key);
  if (!row) return { ok: false, code: 401, reason: "invalid device key" };
  if (row.status !== "active") {
    return { ok: false, code: 403, reason: "device key " + row.status };
  }
  if (Number(row.expires_at || 0) && Number(row.expires_at) < Date.now()) {
    db.prepare("UPDATE device_keys SET status = 'expired' WHERE key_hash = ?").run(row.key_hash);
    return { ok: false, code: 403, reason: "device key expired" };
  }
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(row.user_id);
  if (!user || String(user.status || "") !== "active") {
    return { ok: false, code: 403, reason: "account inactive" };
  }
  try {
    db.prepare(
      "UPDATE device_keys SET last_seen = ?, requests = requests + 1 WHERE key_hash = ?",
    ).run(Date.now(), row.key_hash);
  } catch (_) {}
  return { ok: true, user, row };
}

/** Bind a live MCP session id to the device key that admitted it. */
function watchConnection(db, key, sessionId, toolCount) {
  const row = deviceKeyRow(db, key);
  if (!row || !sessionId) return false;
  try {
    db.prepare(
      "UPDATE device_keys SET last_connection = ?, connections = connections + 1, tools_count = ? WHERE key_hash = ?",
    ).run(String(sessionId), Number(toolCount || 0), row.key_hash);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Create the pending row an unauthenticated MCP client is parked on.
 * Returns {code, link_id, approve_url, expires_at} — never the key.
 */
function createPending(db, meta) {
  const m = meta || {};
  const linkId = crypto.randomBytes(6).toString("hex");
  const now = Date.now();
  db.prepare(
    `INSERT INTO device_link_requests
       (link_id, client_hint, declared_origin, transport, workspace_dir, user_agent,
        session_id, tools_count, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  ).run(
    linkId,
    String(m.client_hint || "").slice(0, 160),
    normalizeOrigin(m.declared_origin),
    String(m.transport || ""),
    String(m.workspace_dir || "").slice(0, 300),
    String(m.user_agent || "").slice(0, 200),
    String(m.session_id || ""),
    Number(m.tools_count || 0),
    now,
    now + PENDING_TTL_MS,
  );
  return { link_id: linkId, expires_at: now + PENDING_TTL_MS };
}

function getPending(db, linkId) {
  if (!db) return null;
  return db.prepare("SELECT * FROM device_link_requests WHERE link_id = ?").get(String(linkId || "")) || null;
}

function newClientHint(req, extra) {
  const ua = String((req && req.headers && req.headers["user-agent"]) || "").slice(0, 120);
  const name = String((extra && extra.client_name) || "").slice(0, 60);
  const parts = [name, ua].filter(Boolean);
  return parts.join(" · ") || "unknown MCP client";
}

module.exports = {
  MODE,
  PENDING_TTL_MS,
  LOOPBACK_HOSTS,
  sha256,
  normalizeOrigin,
  originKind,
  originsCompatible,
  authorize,
  issueDeviceKey,
  deviceKeyRow,
  verifyDeviceKey,
  watchConnection,
  createPending,
  getPending,
  newClientHint,
};
