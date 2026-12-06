"use strict";

/**
 * tests/session-log-schema.test.js — execution test for the session_log
 * columns. It builds a real SQLite file, starts from the OLD schema, applies
 * the migration, inserts a session, upserts it, and reads every column back.
 *
 * Run: node tests/session-log-schema.test.js
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const store = require("../lib/session-log-store.js");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zc-session-log-"));
const dbPath = path.join(dir, "models.db");
const db = new DatabaseSync(dbPath);

const NEW_COLUMNS = [
  "client_id",
  "conversation_id",
  "working_dir",
  "working_dir_id",
  "last_active",
  "transport",
  "user_id",
  "agent_id",
];

try {
  // 1. Start from the pre-2026-12-07 schema: no thin-session columns.
  db.exec(`CREATE TABLE session_log (
    id TEXT PRIMARY KEY,
    editor TEXT,
    agent TEXT,
    model TEXT,
    provider TEXT,
    status TEXT DEFAULT 'active',
    requests INTEGER DEFAULT 0,
    created_at INTEGER,
    last_seen INTEGER,
    user_agent TEXT
  )`);

  // 2. Migration adds every column, and is safe to run twice.
  assert.ok(store.ensureSchema(db), "ensureSchema must return true");
  assert.ok(store.ensureSchema(db), "ensureSchema must be idempotent");
  const cols = db
    .prepare("PRAGMA table_info(session_log)")
    .all()
    .map((c) => c.name);
  for (const name of NEW_COLUMNS) {
    assert.ok(cols.includes(name), "missing migrated column: " + name);
  }

  // 3. Insert through the real store.
  assert.ok(
    store.upsert(db, {
      id: "sess-1",
      editor: "mcp",
      status: "active",
      user_agent: "zc-test/1.0",
      client_id: "client-a",
      conversation_id: "conv-1",
      working_dir: "/tmp/ws-a",
      working_dir_id: "abcdef123456",
      transport: "mcp",
      user_id: 42,
      agent_id: "agent-x",
    }),
    "upsert must write the row",
  );

  const first = store.get(db, "sess-1");
  assert.ok(first, "row must be readable");
  assert.strictEqual(first.client_id, "client-a");
  assert.strictEqual(first.conversation_id, "conv-1");
  assert.strictEqual(first.working_dir, "/tmp/ws-a");
  assert.strictEqual(first.working_dir_id, "abcdef123456");
  assert.strictEqual(first.transport, "mcp");
  assert.strictEqual(first.user_id, 42, "user_id stored");
  assert.strictEqual(first.agent_id, "agent-x", "agent_id stored");
  assert.strictEqual(first.status, "active");
  assert.strictEqual(first.requests, 1, "first touch counts one request");
  assert.ok(first.last_active > 0, "last_active must be set");

  // 4. A second touch increments requests and must not erase the identity
  //    columns with empty values.
  assert.ok(store.upsert(db, { id: "sess-1", status: "active" }));
  const second = store.get(db, "sess-1");
  assert.strictEqual(second.requests, 2, "second touch increments requests");
  assert.strictEqual(second.client_id, "client-a", "client_id must survive");
  assert.strictEqual(
    second.conversation_id,
    "conv-1",
    "conversation_id must survive",
  );
  assert.strictEqual(
    second.working_dir_id,
    "abcdef123456",
    "working_dir_id must survive",
  );
  assert.strictEqual(second.user_id, 42, "user_id must survive");
  assert.strictEqual(second.agent_id, "agent-x", "agent_id must survive");
  assert.ok(
    second.last_active >= first.last_active,
    "last_active must slide forward",
  );

  console.log("SESSION_LOG_SCHEMA_OK");
} finally {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
