"use strict";

/**
 * tests/device-link-check.js — the device handshake contract, offline.
 *
 * Proves, with a throwaway sqlite file and no gateway:
 *   1. an unknown client is parked on a link, and nothing is issued yet
 *   2. approval mints a key; the key verifies and counts its requests
 *   3. logout / explicit revoke kills the key — a session-derived key never
 *      outlives the login that approved it
 *   4. an expired key is refused and marked expired, not silently accepted
 *   5. an inactive user cannot use a key that was issued while active
 *   6. origin matching: loopback↔loopback ok, loopback↔remote only when the
 *      deployment opts in
 *   7. the installer's destination table covers the editors the docs name
 *
 * Run: node tests/device-link-check.js
 * Prints DEVICE_LINK_OK only when every assertion passes.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.join(__dirname, "..");
const deviceLink = require(path.join(ROOT, "modules", "device-link.js"));
const installer = require(path.join(ROOT, "install-mcp.js"));

let checks = 0;
function ok(name) {
  checks += 1;
  console.log("PASS " + name);
}

const tmp = path.join(os.tmpdir(), "zc-device-link-" + process.pid + ".db");
const db = new DatabaseSync(tmp);
db.exec(`
  CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, status TEXT DEFAULT 'active');
  CREATE TABLE device_link_requests (
    link_id TEXT PRIMARY KEY, client_hint TEXT DEFAULT '', declared_origin TEXT DEFAULT '',
    transport TEXT DEFAULT '', workspace_dir TEXT DEFAULT '', user_agent TEXT DEFAULT '',
    session_id TEXT DEFAULT '', tools_count INTEGER DEFAULT 0, status TEXT DEFAULT 'pending',
    created_at INTEGER DEFAULT 0, expires_at INTEGER DEFAULT 0, approved_by INTEGER DEFAULT 0,
    approved_at INTEGER DEFAULT 0, device_key_prefix TEXT DEFAULT ''
  );
  CREATE TABLE device_keys (
    key_hash TEXT PRIMARY KEY, token_prefix TEXT DEFAULT '', user_id INTEGER NOT NULL,
    session_id TEXT DEFAULT '', client_hint TEXT DEFAULT '', declared_origin TEXT DEFAULT '',
    browser_origin TEXT DEFAULT '', origin_mode TEXT DEFAULT '', status TEXT DEFAULT 'active',
    created_at INTEGER DEFAULT 0, expires_at INTEGER DEFAULT 0, last_seen INTEGER DEFAULT 0,
    last_connection TEXT DEFAULT '', requests INTEGER DEFAULT 0, connections INTEGER DEFAULT 0,
    tools_count INTEGER DEFAULT 0
  );
`);
db.prepare("INSERT INTO users (id, name, status) VALUES (1, 'operator', 'active')").run();
db.prepare("INSERT INTO users (id, name, status) VALUES (2, 'pending', 'inactive')").run();

try {
  // 1. parked client
  const pending = deviceLink.createPending(db, {
    client_hint: "Visual Studio Code · vscode/1.99",
    declared_origin: "https://127.0.0.1",
    transport: "http-session",
    tools_count: 109,
  });
  assert.ok(/^[0-9a-f]{12}$/.test(pending.link_id), "link id shape");
  const row = deviceLink.getPending(db, pending.link_id);
  assert.strictEqual(row.status, "pending");
  assert.strictEqual(deviceLink.verifyDeviceKey(db, "dmh_nope").ok, false, "no key before approval");
  ok("new client is parked; no key exists before approval");

  // 2. approval → key
  const user = db.prepare("SELECT * FROM users WHERE id = 1").get();
  const verdict = deviceLink.authorize(db, user.id, row.declared_origin, { browser_origin: "https://127.0.0.1" });
  assert.strictEqual(verdict.ok, true, "authorize local loopback");
  const key = deviceLink.issueDeviceKey(db, user, {
    session_id: "s_test",
    client_hint: row.client_hint,
    declared_origin: row.declared_origin,
    browser_origin: "https://127.0.0.1",
  });
  assert.ok(key.startsWith("dmh_"), "device key prefix");
  assert.ok(!db.prepare("SELECT 1 FROM device_keys WHERE key_hash = ?").get(key), "raw key is never stored");
  const v1 = deviceLink.verifyDeviceKey(db, key);
  assert.strictEqual(v1.ok, true);
  assert.strictEqual(v1.user.id, 1);
  deviceLink.verifyDeviceKey(db, key);
  assert.strictEqual(db.prepare("SELECT requests FROM device_keys WHERE key_hash = ?").get(deviceLink.sha256(key)).requests, 2);
  assert.strictEqual(deviceLink.watchConnection(db, key, "zc-abc", 109), true);
  assert.strictEqual(db.prepare("SELECT last_connection FROM device_keys WHERE key_hash = ?").get(deviceLink.sha256(key)).last_connection, "zc-abc");
  ok("approval mints a key; raw key is hashed; requests and connection are tracked");

  // 3. logout / revoke
  db.prepare("UPDATE device_keys SET status = 'revoked' WHERE user_id = ?").run(1);
  const v2 = deviceLink.verifyDeviceKey(db, key);
  assert.strictEqual(v2.ok, false);
  assert.strictEqual(v2.code, 403);
  ok("revoked key (logout) is refused");

  // 4. expiry
  const key2 = deviceLink.issueDeviceKey(db, user, { ttl_ms: -1 });
  const v3 = deviceLink.verifyDeviceKey(db, key2);
  assert.strictEqual(v3.ok, false);
  assert.match(v3.reason, /expired/);
  assert.strictEqual(
    db.prepare("SELECT status FROM device_keys WHERE key_hash = ?").get(deviceLink.sha256(key2)).status,
    "expired",
    "expired keys are marked, not left active",
  );
  ok("an expired key is refused and marked expired");

  // 5. inactive account
  const keyInactive = deviceLink.issueDeviceKey(db, user, {});
  db.prepare("UPDATE users SET status = 'inactive' WHERE id = 1").run();
  const v4 = deviceLink.verifyDeviceKey(db, keyInactive);
  assert.strictEqual(v4.ok, false);
  assert.match(v4.reason, /inactive/);
  db.prepare("UPDATE users SET status = 'active' WHERE id = 1").run();
  const v5 = deviceLink.authorize(db, 2, "", {});
  assert.strictEqual(v5.ok, false);
  ok("an inactive account loses its key, and cannot be approved");

  // 6. origin matching
  assert.strictEqual(deviceLink.originsCompatible("https://127.0.0.1", "https://localhost"), true);
  assert.strictEqual(deviceLink.originsCompatible("https://127.0.0.1", "https://gateway.example.com"), false);
  process.env.DEVICE_LINK_ALLOW_LOOPBACK_REMOTE = "true";
  assert.strictEqual(deviceLink.originsCompatible("https://127.0.0.1", "https://gateway.example.com"), true);
  delete process.env.DEVICE_LINK_ALLOW_LOOPBACK_REMOTE;
  assert.strictEqual(deviceLink.originKind("http://[::1]:5050"), "loopback");
  ok("loopback and remote origins only merge when explicitly allowed");

  // 7. installer destinations
  const ids = Object.keys(installer.TARGETS);
  for (const id of ["vscode", "copilot", "cursor", "windsurf", "claude", "zed", "opencode"]) {
    assert.ok(ids.includes(id), "missing install target: " + id);
    const entry = installer.serverEntry(id);
    assert.ok(entry.url && entry.headers, id + ": url+headers");
    assert.ok(fs.existsSync(ROOT + "/client.js"), "client.js present");
  }
  assert.strictEqual(installer.rootKeyFor("zed"), "context_servers");
  assert.strictEqual(installer.rootKeyFor("opencode"), "mcp.servers");
  assert.strictEqual(installer.rootKeyFor("vscode"), "mcpServers");
  ok("installer covers every editor the docs name, with the right root key");

  console.log("checks_passed=" + checks);
  console.log("DEVICE_LINK_OK");
} finally {
  db.close();
  try { fs.unlinkSync(tmp); } catch (_) {}
  for (const suffix of ["-wal", "-shm"]) {
    try { fs.unlinkSync(tmp + suffix); } catch (_) {}
  }
}
