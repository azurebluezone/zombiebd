"use strict";

/**
 * tests/session-registry-thin.test.js — proves the thin-session schema.
 *
 * Checks that a new row carries working_dir, working_dir_id and last_active,
 * that touchSession slides the TTL, and that a row whose last_active is older
 * than the TTL is swept by cleanExpired even when expires_at is still ahead.
 *
 * Run: node tests/session-registry-thin.test.js
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const TTL_MS = 30 * 60 * 1000;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zc-sess-thin-"));

const registry = require("../lib/session-registry.js")({
  dataDir,
  sessionTtlMs: TTL_MS,
  fs,
  path,
  crypto,
  log: () => {},
});

try {
  const session = registry.createSession(
    "client-a",
    "mcp",
    "127.0.0.1",
    null,
    { working_dir: "/tmp/ws-a", session_source: "mcp" },
  );

  assert.ok(session.working_dir, "working_dir must be persisted on the row");
  assert.strictEqual(
    session.working_dir_id.length,
    12,
    "working_dir_id must be a 12 hex character id",
  );
  assert.match(session.working_dir_id, /^[0-9a-f]{12}$/);
  assert.ok(session.last_active, "last_active must be set on create");
  assert.ok(
    !Number.isNaN(new Date(session.last_active).getTime()),
    "last_active must be an ISO timestamp",
  );

  const firstExpiry = new Date(session.expires_at).getTime();
  const touched = registry.touchSession(session.id);
  assert.ok(touched, "touchSession must return the session");
  assert.ok(
    new Date(touched.expires_at).getTime() >= firstExpiry,
    "touchSession must slide expires_at forward",
  );

  const onDisk = JSON.parse(
    fs.readFileSync(path.join(dataDir, "sessions.json"), "utf8"),
  );
  assert.strictEqual(onDisk.length, 1, "one row must be persisted");
  assert.strictEqual(onDisk[0].working_dir_id, session.working_dir_id);
  assert.ok(onDisk[0].last_active, "last_active must reach disk");

  // Sliding TTL: an old last_active expires the row even if expires_at is ahead.
  registry.updateSession(session.id, {
    last_active: new Date(Date.now() - TTL_MS - 60000).toISOString(),
  });
  registry.flushAllSessions();
  const active = registry.cleanExpired();
  assert.strictEqual(active.length, 0, "stale last_active must be swept");

  console.log("THIN_SESSION_TEST_OK");
} finally {
  fs.rmSync(dataDir, { recursive: true, force: true });
}
