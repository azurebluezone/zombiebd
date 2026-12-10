"use strict";

/**
 * lib/session-conversation-store.js — the SQLite session → conversation ledger.
 *
 * One transport session can carry many conversations (Kilo Code, OpenCode and
 * the Vercel AI SDK all persist a thread per conversation, not per process).
 * `session_log` answers "which session"; this table answers "which
 * conversations belonged to that session, and which agent/model served each
 * one" without replaying request_log.
 *
 * The schema is created idempotently: CREATE TABLE IF NOT EXISTS plus one ALTER
 * per missing column. An older DB keeps every existing row; only the missing
 * columns are added, so a reset/restart can never replace live data.
 */

const COLUMNS = [
  ["session_id", "session_id TEXT NOT NULL"],
  ["conversation_id", "conversation_id TEXT NOT NULL"],
  ["user_id", "user_id INTEGER DEFAULT 0"],
  ["editor", "editor TEXT DEFAULT ''"],
  ["client_id", "client_id TEXT DEFAULT ''"],
  ["agent_id", "agent_id TEXT DEFAULT ''"],
  ["agent", "agent TEXT DEFAULT ''"],
  ["model", "model TEXT DEFAULT ''"],
  ["provider", "provider TEXT DEFAULT ''"],
  ["transport", "transport TEXT DEFAULT 'http'"],
  ["project_dir", "project_dir TEXT DEFAULT ''"],
  ["project_id", "project_id TEXT DEFAULT ''"],
  ["title", "title TEXT DEFAULT ''"],
  ["message_count", "message_count INTEGER DEFAULT 0"],
  ["request_count", "request_count INTEGER DEFAULT 0"],
  ["prompt_tokens", "prompt_tokens INTEGER DEFAULT 0"],
  ["completion_tokens", "completion_tokens INTEGER DEFAULT 0"],
  ["created_at", "created_at INTEGER DEFAULT 0"],
  ["last_active", "last_active INTEGER DEFAULT 0"],
  ["metadata", "metadata TEXT DEFAULT '{}'"],
];

const CREATE_SQL = `CREATE TABLE IF NOT EXISTS session_conversations (
  ${COLUMNS.map(([, ddl]) => ddl).join(",\n  ")},
  PRIMARY KEY (session_id, conversation_id)
)`;

const INDEX_SQL = [
  "CREATE INDEX IF NOT EXISTS idx_session_conv_session ON session_conversations(session_id)",
  "CREATE INDEX IF NOT EXISTS idx_session_conv_conversation ON session_conversations(conversation_id)",
  "CREATE INDEX IF NOT EXISTS idx_session_conv_active ON session_conversations(last_active)",
  "CREATE INDEX IF NOT EXISTS idx_session_conv_user ON session_conversations(user_id, last_active)",
  "CREATE INDEX IF NOT EXISTS idx_session_conv_project ON session_conversations(project_id)",
];

/**
 * Create the table when missing and add any column an older DB lacks.
 * Safe to call on every boot; never drops or rewrites a row.
 */
function ensureSchema(db) {
  if (!db) return false;
  db.exec(CREATE_SQL);
  const existing = new Set(
    db.prepare("PRAGMA table_info(session_conversations)").all().map((c) => c.name),
  );
  for (const [name, ddl] of COLUMNS) {
    if (existing.has(name)) continue;
    db.exec("ALTER TABLE session_conversations ADD COLUMN " + ddl);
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
        "SELECT name FROM sqlite_master WHERE type='table' AND name='session_conversations'",
      )
      .get();
  } catch (_) {
    return false;
  }
}

/**
 * Record one conversation touch. A repeated touch increments request_count and
 * slides last_active; empty new values never erase an existing column.
 *
 * row.request === false records a conversation start without counting a
 * request. message_count is a high-water mark so a reconnect cannot shrink it.
 */
function touch(db, row) {
  if (!db || !row || !row.session_id || !row.conversation_id) return false;
  const now = Date.now();
  const requestIncrement = row.request === false ? 0 : 1;
  const messages = Math.max(0, Number(row.message_count) || 0);
  const promptTokens = Math.max(0, Number(row.prompt_tokens) || 0);
  const completionTokens = Math.max(0, Number(row.completion_tokens) || 0);
  db.prepare(
    `INSERT INTO session_conversations
       (session_id, conversation_id, user_id, editor, client_id, agent_id,
        agent, model, provider, transport, project_dir, project_id, title,
        message_count, request_count, prompt_tokens, completion_tokens,
        created_at, last_active, metadata)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id, conversation_id) DO UPDATE SET
       user_id = CASE WHEN excluded.user_id > 0 THEN excluded.user_id ELSE user_id END,
       editor = COALESCE(NULLIF(excluded.editor, ''), editor),
       client_id = COALESCE(NULLIF(excluded.client_id, ''), client_id),
       agent_id = COALESCE(NULLIF(excluded.agent_id, ''), agent_id),
       agent = COALESCE(NULLIF(excluded.agent, ''), agent),
       model = COALESCE(NULLIF(excluded.model, ''), model),
       provider = COALESCE(NULLIF(excluded.provider, ''), provider),
       transport = COALESCE(NULLIF(excluded.transport, ''), transport),
       project_dir = COALESCE(NULLIF(excluded.project_dir, ''), project_dir),
       project_id = COALESCE(NULLIF(excluded.project_id, ''), project_id),
       title = COALESCE(NULLIF(excluded.title, ''), title),
       message_count = MAX(message_count, excluded.message_count),
       request_count = request_count + excluded.request_count,
       prompt_tokens = prompt_tokens + excluded.prompt_tokens,
       completion_tokens = completion_tokens + excluded.completion_tokens,
       last_active = excluded.last_active,
       metadata = CASE
         WHEN excluded.metadata = '{}' THEN metadata
         ELSE excluded.metadata
       END`,
  ).run(
    row.session_id,
    row.conversation_id,
    Number.isFinite(row.user_id) ? row.user_id : 0,
    row.editor || "",
    row.client_id || "",
    row.agent_id || "",
    row.agent || "",
    row.model || "",
    row.provider || "",
    row.transport || "http",
    row.project_dir || "",
    row.project_id || "",
    row.title || "",
    messages,
    requestIncrement,
    promptTokens,
    completionTokens,
    Number(row.created_at) || now,
    now,
    row.metadata && typeof row.metadata === "object"
      ? JSON.stringify(row.metadata)
      : row.metadata || "{}",
  );
  return true;
}

/** All conversations of one session, newest first. */
function listForSession(db, sessionId) {
  if (!db || !sessionId) return [];
  try {
    return db
      .prepare(
        "SELECT * FROM session_conversations WHERE session_id = ? ORDER BY last_active DESC, created_at DESC",
      )
      .all(sessionId);
  } catch (_) {
    return [];
  }
}

/**
 * Conversations owned by one user, newest first. `projectId` narrows the list
 * to one project workspace, so /chat and /chat/project/:id share one query.
 * A missing or zero user id returns nothing: anonymous rows are never listed.
 */
function listForUser(db, options) {
  if (!db || !options) return [];
  const userId = Number(options.userId) || 0;
  if (userId <= 0) return [];
  const limit = Math.max(1, Math.min(Number(options.limit) || 50, 200));
  const projectId = String(options.projectId || "").trim();
  const filterProject = projectId ? " AND project_id = ?" : "";
  const params = projectId ? [userId, projectId, limit] : [userId, limit];
  try {
    return db
      .prepare(
        `SELECT sc.*,
                (SELECT COUNT(*) FROM session_messages m
                  WHERE m.session_id = sc.session_id
                    AND m.conversation_id = sc.conversation_id) AS stored_messages
           FROM session_conversations sc
          WHERE sc.user_id = ?${filterProject}
          ORDER BY sc.last_active DESC, sc.created_at DESC
          LIMIT ?`,
      )
      .all(...params);
  } catch (_) {
    try {
      return db
        .prepare(
          `SELECT * FROM session_conversations
            WHERE user_id = ?${filterProject}
            ORDER BY last_active DESC, created_at DESC
            LIMIT ?`,
        )
        .all(...params);
    } catch (_) {
      return [];
    }
  }
}

/** One conversation row only when it belongs to this user. */
function getForUser(db, userId, sessionId, conversationId) {
  const owner = Number(userId) || 0;
  if (!db || owner <= 0 || !sessionId || !conversationId) return null;
  try {
    return (
      db
        .prepare(
          `SELECT * FROM session_conversations
            WHERE session_id = ? AND conversation_id = ? AND user_id = ?`,
        )
        .get(String(sessionId), String(conversationId), owner) || null
    );
  } catch (_) {
    return null;
  }
}

/**
 * Session rows joined with their conversation summary. Works with or without
 * `session_log` rows so an admin can still see conversations on a fresh DB.
 */
function listSessions(db, limit) {
  if (!db) return [];
  const max = Math.max(1, Math.min(Number(limit) || 100, 500));
  try {
    return db
      .prepare(
        `SELECT
           s.id AS id,
           s.editor AS editor,
           s.agent AS agent,
           s.agent_id AS agent_id,
           s.model AS model,
           s.provider AS provider,
           s.status AS status,
           s.requests AS requests,
           s.created_at AS created_at,
           s.last_seen AS last_seen,
           s.last_active AS last_active,
           s.transport AS transport,
           s.client_id AS client_id,
           s.working_dir AS working_dir,
           s.user_agent AS user_agent,
           u.name AS user_name,
           u.email AS user_email,
           COUNT(c.conversation_id) AS conversation_count,
           MAX(c.last_active) AS conversation_last_active,
           GROUP_CONCAT(DISTINCT NULLIF(c.agent, '')) AS conversation_agents,
           GROUP_CONCAT(DISTINCT NULLIF(c.model, '')) AS conversation_models,
           GROUP_CONCAT(DISTINCT NULLIF(c.provider, '')) AS conversation_providers
         FROM session_log s
         LEFT JOIN users u ON u.id = s.user_id
         LEFT JOIN session_conversations c ON c.session_id = s.id
         GROUP BY s.id
         ORDER BY COALESCE(MAX(c.last_active), s.last_active, s.last_seen, s.created_at) DESC
         LIMIT ?`,
      )
      .all(max);
  } catch (_) {
    try {
      return db
        .prepare(
          `SELECT session_id AS id, COUNT(*) AS conversation_count,
                  MAX(last_active) AS conversation_last_active,
                  GROUP_CONCAT(DISTINCT NULLIF(agent, '')) AS conversation_agents,
                  GROUP_CONCAT(DISTINCT NULLIF(model, '')) AS conversation_models,
                  GROUP_CONCAT(DISTINCT NULLIF(provider, '')) AS conversation_providers
           FROM session_conversations GROUP BY session_id
           ORDER BY MAX(last_active) DESC LIMIT ?`,
        )
        .all(max);
    } catch (_) {
      return [];
    }
  }
}

function count(db) {
  if (!db || !hasTable(db)) return 0;
  try {
    return db.prepare("SELECT COUNT(*) AS c FROM session_conversations").get().c || 0;
  } catch (_) {
    return 0;
  }
}

/**
 * Delete one session and everything that made it a conversation: its
 * conversation rows, the durable session row, and its request_log rows. Shared
 * counters (provider_stats/model_stats) are intentionally kept.
 */
function deleteSession(db, sessionId) {
  if (!db || !sessionId) return null;
  const out = { session_id: sessionId, conversations: 0, sessions: 0, requests: 0 };
  const tx = () => {
    if (!hasTable(db)) {
      // Still let a fresh DB delete the durable session and its requests.
      try {
        out.conversations = 0;
      } catch (_) {}
    } else {
      out.conversations =
        db.prepare("DELETE FROM session_conversations WHERE session_id = ?").run(sessionId)
          .changes || 0;
    }
    try {
      out.sessions =
        db.prepare("DELETE FROM session_log WHERE id = ?").run(sessionId).changes || 0;
    } catch (_) {}
    try {
      out.requests =
        db
          .prepare("DELETE FROM request_log WHERE session_id = ?")
          .run(sessionId).changes || 0;
    } catch (_) {}
  };
  try {
    db.exec("BEGIN IMMEDIATE");
    tx();
    db.exec("COMMIT");
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch (_) {}
    return null;
  }
  return out;
}

function deleteConversation(db, sessionId, conversationId) {
  if (!db || !sessionId || !conversationId) return 0;
  try {
    return (
      db
        .prepare(
          "DELETE FROM session_conversations WHERE session_id = ? AND conversation_id = ?",
        )
        .run(sessionId, conversationId).changes || 0
    );
  } catch (_) {
    return 0;
  }
}

/** One-time cleanup used by the bootstrap purge; returns rows removed. */
function purgeConversations(db) {
  if (!db || !hasTable(db)) return 0;
  try {
    return db.prepare("DELETE FROM session_conversations").run().changes || 0;
  } catch (_) {
    return 0;
  }
}

module.exports = {
  COLUMNS,
  ensureSchema,
  hasTable,
  touch,
  listForSession,
  listForUser,
  getForUser,
  listSessions,
  count,
  deleteSession,
  deleteConversation,
  purgeConversations,
};
