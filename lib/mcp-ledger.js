"use strict";

/**
 * lib/mcp-ledger.js — durable ledger of MCP connections and method calls.
 *
 * session_log answers "which session". This table answers a different
 * question the operator actually asked: "which URL did which client call,
 * with which method, on which negotiated protocol, and did the handshake
 * finish — and which tools were advertised?"
 *
 * One row per (url, method, session_id, tool). A repeat call increments
 * `requests` and slides `last_seen`; empty values never erase a known one.
 */

const COLUMNS = [
  ["key", "key TEXT PRIMARY KEY"],
  ["url", "url TEXT DEFAULT ''"],
  ["method", "method TEXT DEFAULT ''"],
  ["client", "client TEXT DEFAULT ''"],
  ["client_id", "client_id TEXT DEFAULT ''"],
  ["client_source", "client_source TEXT DEFAULT ''"],
  ["agent", "agent TEXT DEFAULT ''"],
  ["user_agent", "user_agent TEXT DEFAULT ''"],
  // proxy: the internal forwarder (main-sync) when the real editor identity is
  // carried on behalf of a client. Keeps "who the human's editor is" separate
  // from "which process relayed the call".
  ["proxy", "proxy TEXT DEFAULT ''"],
  ["protocol_version", "protocol_version TEXT DEFAULT ''"],
  ["handshake_status", "handshake_status TEXT DEFAULT ''"],
  ["session_id", "session_id TEXT DEFAULT ''"],
  ["workspace_dir", "workspace_dir TEXT DEFAULT ''"],
  ["tool", "tool TEXT DEFAULT ''"],
  ["tools_count", "tools_count INTEGER DEFAULT 0"],
  ["tools_list", "tools_list TEXT DEFAULT ''"],
  ["requests", "requests INTEGER DEFAULT 0"],
  ["created_at", "created_at INTEGER DEFAULT 0"],
  ["last_seen", "last_seen INTEGER DEFAULT 0"],
];

const CREATE_SQL = `CREATE TABLE IF NOT EXISTS mcp_connections (
  ${COLUMNS.map(([, ddl]) => ddl).join(",\n  ")}
)`;

function ensureSchema(db) {
  if (!db) return false;
  db.exec(CREATE_SQL);
  const existing = new Set(
    db.prepare("PRAGMA table_info(mcp_connections)").all().map((c) => c.name),
  );
  for (const [name, ddl] of COLUMNS) {
    if (existing.has(name)) continue;
    db.exec("ALTER TABLE mcp_connections ADD COLUMN " + ddl);
    existing.add(name);
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_mcp_connections_seen ON mcp_connections(last_seen)",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_mcp_connections_client ON mcp_connections(client_id)",
  );
  return true;
}

function record(db, row) {
  if (!db || !row) return false;
  try {
    const data = row || {};
  const now = Date.now();
  const url = String(data.url || "").slice(0, 400);
  const method = String(data.method || "").slice(0, 80);
  const sessionId = String(data.session_id || "").slice(0, 160);
  const tool = String(data.tool || "").slice(0, 160);
  const key = [url, method, sessionId, tool].join("|");
  db.prepare(
    `INSERT INTO mcp_connections
       (key, url, method, client, client_id, client_source, agent, user_agent,
        proxy, protocol_version, handshake_status, session_id, workspace_dir, tool,
        tools_count, tools_list, requests, created_at, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       requests = requests + 1,
       last_seen = excluded.last_seen,
       client = COALESCE(NULLIF(excluded.client, ''), client),
       client_id = COALESCE(NULLIF(excluded.client_id, ''), client_id),
       client_source = COALESCE(NULLIF(excluded.client_source, ''), client_source),
       agent = COALESCE(NULLIF(excluded.agent, ''), agent),
       user_agent = COALESCE(NULLIF(excluded.user_agent, ''), user_agent),
       proxy = COALESCE(NULLIF(excluded.proxy, ''), proxy),
       protocol_version = COALESCE(NULLIF(excluded.protocol_version, ''), protocol_version),
       handshake_status = COALESCE(NULLIF(excluded.handshake_status, ''), handshake_status),
       workspace_dir = COALESCE(NULLIF(excluded.workspace_dir, ''), workspace_dir),
       tools_count = CASE WHEN excluded.tools_count > 0 THEN excluded.tools_count ELSE tools_count END,
       tools_list = COALESCE(NULLIF(excluded.tools_list, ''), tools_list)`,
  ).run(
    key,
    url,
    method,
    String(data.client || "").slice(0, 160),
    String(data.client_id || "").slice(0, 160),
    String(data.client_source || "").slice(0, 80),
    String(data.agent || "").slice(0, 160),
    String(data.user_agent || "").slice(0, 160),
    String(data.proxy || "").slice(0, 160),
    String(data.protocol_version || "").slice(0, 40),
    String(data.handshake_status || "").slice(0, 80),
    sessionId,
    String(data.workspace_dir || "").slice(0, 400),
    tool,
    Number(data.tools_count) || 0,
    String(data.tools_list || "").slice(0, 200000),
    Number(data.created_at) || now,
    now,
  );
    return true;
  } catch (_) {
    return false;
  }
}

function list(db, limit) {
  if (!db) return [];
  const n = Math.min(Math.max(Number(limit) || 50, 1), 500);
  return db
    .prepare(
      "SELECT * FROM mcp_connections ORDER BY last_seen DESC, rowid DESC LIMIT ?",
    )
    .all(n);
}

module.exports = { COLUMNS, ensureSchema, record, list };
