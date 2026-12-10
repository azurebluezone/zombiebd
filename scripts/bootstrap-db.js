#!/usr/bin/env node
"use strict";

/**
 * scripts/bootstrap-db.js — idempotent SQLite bootstrap.
 *
 * Runs before the gateway and can be run by hand after a reset:
 *
 *   node scripts/bootstrap-db.js
 *   node scripts/bootstrap-db.js --purge-conversations
 *
 * Guarantees:
 *   - journal_mode = WAL, busy_timeout set.
 *   - session_log, session_conversations and session_messages exist with every
 *     expected column.
 *   - an older DB keeps every row; only missing columns are added (ALTER).
 *   - nothing is dropped or rewritten, so a restart can never replace data.
 *
 * `--purge-conversations` is the explicit destructive switch: it clears the
 * session → conversation ledger and its stored turns only when the operator
 * asks for it.
 */

const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const DB_PATH = process.env.DB_SQLITE_PATH
  ? path.resolve(process.env.DB_SQLITE_PATH)
  : path.join(ROOT, "data", "models.db");

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode=WAL");
db.exec("PRAGMA busy_timeout=5000");
db.exec("PRAGMA synchronous=NORMAL");

const sessionLogStore = require("../lib/session-log-store.js");
const sessionConversationStore = require("../lib/session-conversation-store.js");
const sessionMessageStore = require("../lib/session-message-store.js");

sessionLogStore.ensureSchema(db);
sessionConversationStore.ensureSchema(db);
sessionMessageStore.ensureSchema(db);

const wantPurge = process.argv.includes("--purge-conversations");
let purged = 0;
let purgedMessages = 0;
if (wantPurge) {
  purgedMessages = sessionMessageStore.purgeAll(db);
  purged = sessionConversationStore.purgeConversations(db);
}

const journal = String(
  db.prepare("PRAGMA journal_mode").get().journal_mode || "",
).toLowerCase();
const tables = db
  .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
  .all()
  .map((row) => row.name);
const conversationColumns = db
  .prepare("PRAGMA table_info(session_conversations)")
  .all()
  .map((row) => row.name);
const conversationRows = sessionConversationStore.count(db);
const messageColumns = db
  .prepare("PRAGMA table_info(session_messages)")
  .all()
  .map((row) => row.name);
const messageRows = sessionMessageStore.count(db, "", "");

console.log(
  "BOOTSTRAP_DB_OK " +
    JSON.stringify({
      path: DB_PATH,
      journal_mode: journal,
      session_log: tables.includes("session_log"),
      session_conversations: tables.includes("session_conversations"),
      session_messages: tables.includes("session_messages"),
      columns: conversationColumns.length,
      message_columns: messageColumns.length,
      conversation_rows: conversationRows,
      message_rows: messageRows,
      purged,
      purged_messages: purgedMessages,
    }),
);

db.close();
