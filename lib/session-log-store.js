"use strict";

/**
 * lib/session-log-store.js — the SQLite session_log ledger.
 *
 * The JSON file (sessions.json) is the live transport ledger; session_log is
 * the durable history the admin Sessions page reads. This module owns its
 * schema so the thin-session columns are added the same way on a fresh DB and
 * on an old one (CREATE + PRAGMA + ALTER, idempotent).
 */

const COLUMNS = [
  // Existing history columns.
  ["id", "id TEXT PRIMARY KEY"],
  ["editor", "editor TEXT"],
  ["agent", "agent TEXT"],
  ["model", "model TEXT"],
  ["provider", "provider TEXT"],
  ["status", "status TEXT DEFAULT 'active'"],
  ["requests", "requests INTEGER DEFAULT 0"],
  ["created_at", "created_at INTEGER"],
  ["last_seen", "last_seen INTEGER"],
  ["user_agent", "user_agent TEXT"],
  // Thin-session columns (2026-12-07).
  ["client_id", "client_id TEXT DEFAULT ''"],
  ["conversation_id", "conversation_id TEXT DEFAULT ''"],
  ["working_dir", "working_dir TEXT DEFAULT ''"],
  ["working_dir_id", "working_dir_id TEXT DEFAULT ''"],
  ["last_active", "last_active INTEGER DEFAULT 0"],
  ["transport", "transport TEXT DEFAULT 'mcp'"],
  ["user_id", "user_id INTEGER DEFAULT 0"],
  ["agent_id", "agent_id TEXT DEFAULT ''"],
  // Reconnect chain (2026-12-07): workspace_id keeps the durable row tied to
  // a project, replaces keeps the previous transport id so a reconnect is a
  // linked chain rather than an overwrite.
  ["workspace_id", "workspace_id TEXT DEFAULT ''"],
  ["replaces", "replaces TEXT DEFAULT ''"],
  // MCP handshake facts (2026-12-07): the negotiated protocol and the identity
  // that produced it belong in the durable row, so the admin page can answer
  // "which client, on which protocol, from which source" without replaying logs.
  ["protocol_version", "protocol_version TEXT DEFAULT ''"],
  ["requested_protocol_version", "requested_protocol_version TEXT DEFAULT ''"],
  ["protocol_fallback", "protocol_fallback INTEGER DEFAULT 0"],
  ["client_source", "client_source TEXT DEFAULT ''"],
  ["client_version", "client_version TEXT DEFAULT ''"],
  ["handshake_at", "handshake_at INTEGER DEFAULT 0"],
];

const CREATE_SQL = `CREATE TABLE IF NOT EXISTS session_log (
  ${COLUMNS.map(([, ddl]) => ddl).join(",\n  ")}
)`;

/**
 * Create the table when missing and add any column an older DB lacks.
 * Safe to call on every boot.
 */
function ensureSchema(db) {
  if (!db) return false;
  db.exec(CREATE_SQL);
  const existing = new Set(
    db.prepare("PRAGMA table_info(session_log)").all().map((c) => c.name),
  );
  for (const [name, ddl] of COLUMNS) {
    if (existing.has(name)) continue;
    db.exec("ALTER TABLE session_log ADD COLUMN " + ddl);
    existing.add(name);
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_session_log_seen ON session_log(last_seen)",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_session_log_last_active ON session_log(last_active)",
  );
  return true;
}

/**
 * Upsert one session touch. A repeat touch increments requests and slides
 * last_seen/last_active; empty new values never erase an existing column.
 */
function upsert(db, row) {
  if (!db || !row || !row.id) return false;
  const now = Date.now();
  db.prepare(
    `INSERT INTO session_log
       (id, editor, agent, model, provider, status, requests, created_at,
        last_seen, user_agent, client_id, conversation_id, working_dir,
        working_dir_id, last_active, transport, user_id, agent_id,
        workspace_id, replaces, protocol_version, requested_protocol_version,
        protocol_fallback, client_source, client_version, handshake_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       requests = requests + 1,
       last_seen = excluded.last_seen,
       last_active = excluded.last_active,
       editor = COALESCE(excluded.editor, editor),
       agent = COALESCE(excluded.agent, agent),
       model = COALESCE(excluded.model, model),
       provider = COALESCE(excluded.provider, provider),
       status = COALESCE(excluded.status, status),
       user_agent = COALESCE(excluded.user_agent, user_agent),
       client_id = COALESCE(NULLIF(excluded.client_id, ''), client_id),
       conversation_id = COALESCE(NULLIF(excluded.conversation_id, ''), conversation_id),
       working_dir = COALESCE(NULLIF(excluded.working_dir, ''), working_dir),
       working_dir_id = COALESCE(NULLIF(excluded.working_dir_id, ''), working_dir_id),
       transport = COALESCE(NULLIF(excluded.transport, ''), transport),
       user_id = CASE WHEN excluded.user_id > 0 THEN excluded.user_id ELSE user_id END,
       agent_id = COALESCE(NULLIF(excluded.agent_id, ''), agent_id),
       workspace_id = COALESCE(NULLIF(excluded.workspace_id, ''), workspace_id),
       replaces = COALESCE(NULLIF(excluded.replaces, ''), replaces),
       protocol_version = COALESCE(NULLIF(excluded.protocol_version, ''), protocol_version),
       requested_protocol_version = COALESCE(NULLIF(excluded.requested_protocol_version, ''), requested_protocol_version),
       protocol_fallback = CASE WHEN excluded.protocol_fallback > 0 THEN excluded.protocol_fallback ELSE protocol_fallback END,
       client_source = COALESCE(NULLIF(excluded.client_source, ''), client_source),
       client_version = COALESCE(NULLIF(excluded.client_version, ''), client_version),
       handshake_at = CASE WHEN excluded.handshake_at > 0 THEN excluded.handshake_at ELSE handshake_at END`,
  ).run(
    row.id,
    row.editor || null,
    row.agent || null,
    row.model || null,
    row.provider || null,
    row.status || "active",
    row.created_at || now,
    now,
    row.user_agent || null,
    row.client_id || "",
    row.conversation_id || "",
    row.working_dir || "",
    row.working_dir_id || "",
    now,
    row.transport || "mcp",
    Number.isFinite(row.user_id) ? row.user_id : 0,
    row.agent_id || "",
    row.workspace_id || "",
    row.replaces || "",
    row.protocol_version || "",
    row.requested_protocol_version || "",
    Number(row.protocol_fallback) ? 1 : 0,
    row.client_source || "",
    row.client_version || "",
    Number(row.handshake_at) || 0,
  );
  return true;
}

function get(db, id) {
  if (!db || !id) return null;
  return db.prepare("SELECT * FROM session_log WHERE id = ?").get(id) || null;
}

module.exports = { COLUMNS, ensureSchema, upsert, get };
