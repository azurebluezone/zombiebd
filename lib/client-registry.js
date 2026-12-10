"use strict";

/**
 * lib/client-registry.js — durable MCP client registry.
 *
 * One row per (client_id, workspace_dir). The table answers the operator's
 * question that clients.json could not: how many clients are connected, which
 * editor each one is, which workspace it works in, how many handshakes and
 * requests it made, and how confident the editor attribution really is.
 *
 * Honesty rule: a client that declares itself as the main-sync relay does not
 * reveal the editor behind it. Such a row stores editor="" and
 * identity_confidence="relay" instead of guessing. Guessing was the bug.
 *
 * The module is DB-agnostic: callers pass a node:sqlite DatabaseSync handle
 * (the gateway passes MODELS_DB, tests pass ":memory:").
 */

const identity = require("./mcp-identity.js");

// Profiles that are a relay/aggregator, not an editor. The editor behind them
// is not transmitted, so it must not be reported as a name.
const RELAY_IDS = new Set(["main-sync"]);

const COLUMNS = [
  ["client_key", "client_key TEXT PRIMARY KEY"],
  ["client_id", "client_id TEXT DEFAULT ''"],
  ["client_name", "client_name TEXT DEFAULT ''"],
  ["editor", "editor TEXT DEFAULT ''"],
  ["editor_source", "editor_source TEXT DEFAULT ''"],
  ["identity_confidence", "identity_confidence TEXT DEFAULT ''"],
  ["identity_note", "identity_note TEXT DEFAULT ''"],
  ["agent", "agent TEXT DEFAULT ''"],
  ["user_agent", "user_agent TEXT DEFAULT ''"],
  ["transport", "transport TEXT DEFAULT ''"],
  ["protocol_version", "protocol_version TEXT DEFAULT ''"],
  ["session_id", "session_id TEXT DEFAULT ''"],
  ["workspace_dir", "workspace_dir TEXT DEFAULT ''"],
  ["workspace_id", "workspace_id TEXT DEFAULT ''"],
  ["first_seen", "first_seen INTEGER DEFAULT 0"],
  ["last_seen", "last_seen INTEGER DEFAULT 0"],
  ["handshakes", "handshakes INTEGER DEFAULT 0"],
  ["requests", "requests INTEGER DEFAULT 0"],
  ["tools_used", "tools_used INTEGER DEFAULT 0"],
  ["status", "status TEXT DEFAULT ''"],
];

const CREATE_SQL = `CREATE TABLE IF NOT EXISTS mcp_clients (
  ${COLUMNS.map(([, ddl]) => ddl).join(",\n  ")}
)`;

const SELECT_COLUMNS = COLUMNS.map(([name]) => name).join(", ");

function ensureSchema(db) {
  if (!db) return false;
  db.exec(CREATE_SQL);
  const existing = new Set(
    db.prepare("PRAGMA table_info(mcp_clients)").all().map((c) => c.name),
  );
  for (const [name, ddl] of COLUMNS) {
    if (existing.has(name)) continue;
    db.exec("ALTER TABLE mcp_clients ADD COLUMN " + ddl);
    existing.add(name);
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_mcp_clients_seen ON mcp_clients(last_seen)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_mcp_clients_client ON mcp_clients(client_id)");
  return true;
}

function text(value, max) {
  return String(value === undefined || value === null ? "" : value).slice(0, max || 400);
}

function keyFor(row) {
  const id = text(row && row.client_id, 160) || "unknown";
  const workspace = text(row && row.workspace_dir, 400);
  return id + "|" + workspace;
}

/**
 * Decide what may truthfully be said about the editor.
 * @param {{clientInfo?: object, headers?: object}} [input]
 * @returns {{editor: string, editor_source: string,
 *            identity_confidence: string, identity_note: string}}
 */
function classifyIdentity(input) {
  const opts = input || {};
  const headers = opts.headers || {};
  const clientInfo = opts.clientInfo || {};

  // 1. An explicit, validated editor hint from the forwarding adapter.
  const declared = identity.headerValue(headers, "x-mcp-editor");
  if (declared) {
    const match = identity.matchEditor(declared);
    if (match && !RELAY_IDS.has(match.id)) {
      return {
        editor: match.id,
        editor_source: "header_declared",
        identity_confidence: "declared",
        identity_note: "",
      };
    }
  }

  const resolved = identity.resolveIdentity({ clientInfo, headers });
  const declaredName = [
    text(clientInfo.name, 160),
    text(clientInfo.title, 160),
    identity.headerValue(headers, "user-agent"),
  ]
    .join(" ")
    .trim();

  // 2. A relay profile says "someone forwards for an editor", not who.
  if (RELAY_IDS.has(resolved.id) || /main-sync|mission barisal sync/i.test(declaredName)) {
    return {
      editor: "",
      editor_source: "relay",
      identity_confidence: "relay",
      identity_note: "client declares itself as the main-sync relay; the editor is not transmitted",
    };
  }

  // 3. A real editor profile matched from the client declaration or User-Agent.
  if (resolved.editor) {
    return {
      editor: resolved.editor,
      editor_source: resolved.source || "user_agent",
      identity_confidence: "user_agent",
      identity_note: "",
    };
  }

  return {
    editor: "",
    editor_source: "unknown",
    identity_confidence: "unknown",
    identity_note: "",
  };
}

function rowValues(row, now, handshakes, requests) {
  const data = row || {};
  const workspace = text(data.workspace_dir, 400);
  // A relay row may never carry an editor name: confidence "relay" means the
  // editor was not transmitted, so storing one would be the exact guess this
  // table exists to prevent. Enforced here for every caller.
  const relay = text(data.identity_confidence, 40) === "relay";
  const editor = relay ? "" : text(data.editor, 160);
  return [
    keyFor({ client_id: data.client_id, workspace_dir: workspace }),
    text(data.client_id, 160) || "unknown",
    text(data.client_name, 160),
    editor,
    text(data.editor_source, 80),
    text(data.identity_confidence, 40),
    text(data.identity_note, 400),
    text(data.agent, 160),
    text(data.user_agent, 160),
    text(data.transport, 40),
    text(data.protocol_version, 40),
    text(data.session_id, 160),
    workspace,
    text(data.workspace_id, 80),
    now,
    now,
    handshakes,
    requests,
    Number(data.tools_used) || 0,
    text(data.status, 40) || "active",
  ];
}

// Non-empty incoming value wins only where the stored one is empty.
const FILL = (col) => `${col} = COALESCE(NULLIF(excluded.${col}, ''), ${col})`;

const UPSERT_FILL = [
  FILL("client_name"),
  FILL("editor"),
  FILL("editor_source"),
  FILL("identity_confidence"),
  FILL("identity_note"),
  FILL("agent"),
  FILL("user_agent"),
  FILL("transport"),
  FILL("protocol_version"),
  FILL("session_id"),
  FILL("workspace_dir"),
  FILL("workspace_id"),
  FILL("status"),
].join(",\n    ");

function recordHandshake(db, row) {
  if (!db || !row) return false;
  try {
    const now = Date.now();
    const values = rowValues(row, now, 1, 0);
    db.prepare(
      `INSERT INTO mcp_clients (${SELECT_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(client_key) DO UPDATE SET
         handshakes = handshakes + 1,
         last_seen = excluded.last_seen,
         first_seen = CASE WHEN first_seen = 0 THEN excluded.last_seen ELSE first_seen END,
         ${UPSERT_FILL}`,
    ).run(...values);
    return true;
  } catch (_) {
    return false;
  }
}

function touch(db, row) {
  if (!db || !row) return false;
  try {
    const id = text(row.client_id, 160);
    if (!id) return false;
    let key = "";
    const existing = db
      .prepare("SELECT client_key FROM mcp_clients WHERE client_id = ? ORDER BY last_seen DESC LIMIT 1")
      .get(id);
    if (existing && existing.client_key) key = existing.client_key;
    const now = Date.now();
    const workspace = text(row.workspace_dir, 400);
    const values = rowValues(Object.assign({}, row, { workspace_dir: workspace }), now, 0, 1);
    if (key) values[0] = key;
    db.prepare(
      `INSERT INTO mcp_clients (${SELECT_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(client_key) DO UPDATE SET
         requests = requests + 1,
         last_seen = excluded.last_seen,
         first_seen = CASE WHEN first_seen = 0 THEN excluded.last_seen ELSE first_seen END,
         ${UPSERT_FILL}`,
    ).run(...values);
    return true;
  } catch (_) {
    return false;
  }
}

/** Insert-only backfill: never increments counters, never erases an editor. */
function seed(db, row) {
  if (!db || !row) return false;
  try {
    const now = Date.now();
    const values = rowValues(row, now, 0, 0);
    // A backfilled row keeps the connection time that was actually observed;
    // stamping "now" would invent activity that never happened.
    if (Number(row.first_seen) > 0) values[14] = Number(row.first_seen);
    if (Number(row.last_seen) > 0) values[15] = Number(row.last_seen);
    if (Number(row.handshakes) > 0) values[16] = Number(row.handshakes);
    if (Number(row.requests) > 0) values[17] = Number(row.requests);
    db.prepare(
      `INSERT INTO mcp_clients (${SELECT_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(client_key) DO UPDATE SET
         first_seen = CASE
           WHEN first_seen = 0 THEN excluded.first_seen
           WHEN excluded.first_seen > 0 AND excluded.first_seen < first_seen THEN excluded.first_seen
           ELSE first_seen END,
         last_seen = CASE
           WHEN last_seen = 0 THEN excluded.last_seen
           WHEN excluded.last_seen > last_seen THEN excluded.last_seen
           ELSE last_seen END,
         ${UPSERT_FILL}`,
    ).run(...values);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Close the row that belongs to one MCP session. A late DELETE must not close
 * a newer reconnect: the WHERE matches the session id, so once the row has
 * moved to a new session this becomes a no-op.
 */
function closeSession(db, sessionId) {
  if (!db || !sessionId) return 0;
  try {
    const info = db
      .prepare(
        "UPDATE mcp_clients SET status = 'closed', last_seen = ? WHERE session_id = ? AND status <> 'closed'",
      )
      .run(Date.now(), text(sessionId, 160));
    return Number(info.changes || 0);
  } catch (_) {
    return 0;
  }
}

function list(db, limit) {
  if (!db) return [];
  const n = Math.min(Math.max(Number(limit) || 50, 1), 500);
  return db
    .prepare("SELECT * FROM mcp_clients ORDER BY last_seen DESC, rowid DESC LIMIT ?")
    .all(n);
}

function summary(db) {
  const rows = list(db, 500);
  const byConfidence = {};
  const editors = {};
  let active = 0;
  const cutoff = Date.now() - 12 * 60 * 60 * 1000;
  for (const row of rows) {
    byConfidence[row.identity_confidence || "unknown"] =
      (byConfidence[row.identity_confidence || "unknown"] || 0) + 1;
    if (row.editor) editors[row.editor] = (editors[row.editor] || 0) + 1;
    if (row.status === "active" && Number(row.last_seen) >= cutoff) active += 1;
  }
  return { rows: rows.length, active, editors, by_confidence: byConfidence };
}

module.exports = {
  COLUMNS,
  RELAY_IDS,
  ensureSchema,
  classifyIdentity,
  keyFor,
  recordHandshake,
  touch,
  seed,
  closeSession,
  list,
  summary,
};
