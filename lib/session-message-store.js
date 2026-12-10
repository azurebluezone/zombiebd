"use strict";

/**
 * lib/session-message-store.js — durable chat turns inside a conversation.
 *
 * session_conversations says which threads a session owns; this table keeps
 * the user prompt and the assistant answer of each turn so the admin can read a
 * conversation like the chat UI it came from. Bodies are capped and HTML is
 * escaped at render time; the store never evaluates content.
 *
 * Idempotent schema: CREATE TABLE IF NOT EXISTS plus ALTER for a missing
 * column. Existing rows are never replaced.
 */

const MAX_CONTENT_CHARS = 200000;

const COLUMNS = [
  ["id", "id INTEGER PRIMARY KEY AUTOINCREMENT"],
  ["session_id", "session_id TEXT NOT NULL"],
  ["conversation_id", "conversation_id TEXT NOT NULL"],
  ["role", "role TEXT NOT NULL"],
  ["content", "content TEXT NOT NULL"],
  ["content_chars", "content_chars INTEGER DEFAULT 0"],
  ["agent", "agent TEXT DEFAULT ''"],
  ["model", "model TEXT DEFAULT ''"],
  ["provider", "provider TEXT DEFAULT ''"],
  ["tokens", "tokens INTEGER DEFAULT 0"],
  ["req_id", "req_id TEXT DEFAULT ''"],
  ["metadata", "metadata TEXT DEFAULT '{}'"],
  ["created_at", "created_at INTEGER DEFAULT 0"],
];

const CREATE_SQL = `CREATE TABLE IF NOT EXISTS session_messages (
  ${COLUMNS.map(([, ddl]) => ddl).join(",\n  ")}
)`;

const INDEX_SQL = [
  "CREATE INDEX IF NOT EXISTS idx_session_msg_thread ON session_messages(session_id, conversation_id, id)",
  "CREATE INDEX IF NOT EXISTS idx_session_msg_created ON session_messages(created_at)",
];

function ensureSchema(db) {
  if (!db) return false;
  // id INTEGER PRIMARY KEY AUTOINCREMENT cannot be added by ALTER; an older
  // table without `id` is unrecoverable by design, so only the expected fresh
  // shape is created and every other column is added when missing.
  db.exec(CREATE_SQL);
  const existing = new Set(
    db.prepare("PRAGMA table_info(session_messages)").all().map((c) => c.name),
  );
  for (const [name, ddl] of COLUMNS) {
    if (existing.has(name)) continue;
    if (name === "id") continue;
    db.exec("ALTER TABLE session_messages ADD COLUMN " + ddl);
    existing.add(name);
  }
  for (const sql of INDEX_SQL) db.exec(sql);
  return true;
}

function hasTable(db) {
  if (!db) return false;
  try {
    return !!db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='session_messages'",
      )
      .get();
  } catch (_) {
    return false;
  }
}

function normalizeContent(content) {
  if (content == null) return "";
  let text;
  if (typeof content === "string") text = content;
  else {
    try {
      text = JSON.stringify(content);
    } catch (_) {
      text = String(content);
    }
  }
  return text.slice(0, MAX_CONTENT_CHARS);
}

/** Append one turn. Empty content is skipped so a failed call stores nothing. */
function append(db, row) {
  if (!db || !row || !row.session_id || !row.conversation_id || !row.role) {
    return 0;
  }
  const content = normalizeContent(row.content);
  if (!content.trim()) return 0;
  const metadata =
    row.metadata && typeof row.metadata === "object"
      ? JSON.stringify(row.metadata)
      : row.metadata || "{}";
  try {
    const result = db
      .prepare(
        `INSERT INTO session_messages
           (session_id, conversation_id, role, content, content_chars, agent,
            model, provider, tokens, req_id, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.session_id,
        row.conversation_id,
        String(row.role).slice(0, 24),
        content,
        content.length,
        row.agent || "",
        row.model || "",
        row.provider || "",
        Math.max(0, Number(row.tokens) || 0),
        row.req_id || "",
        metadata,
        Number(row.created_at) || Date.now(),
      );
    return Number(result.lastInsertRowid) || 0;
  } catch (_) {
    return 0;
  }
}

/**
 * Page a thread newest-last. `before_id` walks backwards (Load earlier), so the
 * caller gets at most `limit` messages in ascending order plus has_more.
 */
function list(db, options) {
  if (!db || !options || !options.session_id || !options.conversation_id) {
    return { messages: [], has_more: false, next_before_id: 0 };
  }
  const limit = Math.max(1, Math.min(Number(options.limit) || 10, 100));
  const before = Number(options.before_id) || 0;
  try {
    const rows = db
      .prepare(
        `SELECT * FROM session_messages
         WHERE session_id = ? AND conversation_id = ?
           ${before > 0 ? "AND id < ?" : ""}
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(
        ...(before > 0
          ? [options.session_id, options.conversation_id, before, limit + 1]
          : [options.session_id, options.conversation_id, limit + 1]),
      );
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit).reverse();
    return {
      messages: page,
      has_more: hasMore,
      next_before_id: page.length ? page[0].id : 0,
    };
  } catch (_) {
    return { messages: [], has_more: false, next_before_id: 0 };
  }
}

function count(db, sessionId, conversationId) {
  if (!db || !hasTable(db)) return 0;
  try {
    return conversationId
      ? db
          .prepare(
            "SELECT COUNT(*) c FROM session_messages WHERE session_id = ? AND conversation_id = ?",
          )
          .get(sessionId, conversationId).c
      : db
          .prepare("SELECT COUNT(*) c FROM session_messages WHERE session_id = ?")
          .get(sessionId).c;
  } catch (_) {
    return 0;
  }
}

function deleteForSession(db, sessionId) {
  if (!db || !sessionId || !hasTable(db)) return 0;
  try {
    return (
      db.prepare("DELETE FROM session_messages WHERE session_id = ?").run(sessionId)
        .changes || 0
    );
  } catch (_) {
    return 0;
  }
}

function deleteForConversation(db, sessionId, conversationId) {
  if (!db || !sessionId || !conversationId || !hasTable(db)) return 0;
  try {
    return (
      db
        .prepare(
          "DELETE FROM session_messages WHERE session_id = ? AND conversation_id = ?",
        )
        .run(sessionId, conversationId).changes || 0
    );
  } catch (_) {
    return 0;
  }
}

function purgeAll(db) {
  if (!db || !hasTable(db)) return 0;
  try {
    return db.prepare("DELETE FROM session_messages").run().changes || 0;
  } catch (_) {
    return 0;
  }
}

module.exports = {
  COLUMNS,
  MAX_CONTENT_CHARS,
  ensureSchema,
  hasTable,
  append,
  list,
  count,
  deleteForSession,
  deleteForConversation,
  purgeAll,
};
