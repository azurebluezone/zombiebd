#!/usr/bin/env node
"use strict";

/**
 * scripts/mcp-clients-backfill.js — one-way, insert-only import of the clients
 * this gateway already knows (data/clients.json + session_log) into the
 * mcp_clients table.
 *
 * Idempotent: seed() never increments counters and never overwrites a known
 * editor. Running it twice leaves the same rows.
 *
 * Run: node scripts/mcp-clients-backfill.js
 * Prints CLIENT_BACKFILL_OK rows=<n>.
 */

const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const registry = require("../lib/client-registry.js");

const ROOT = path.resolve(__dirname, "..");
const DB_PATH =
  process.env.DB_SQLITE_PATH && path.isAbsolute(process.env.DB_SQLITE_PATH)
    ? process.env.DB_SQLITE_PATH
    : path.join(ROOT, "data", "models.db");

if (!fs.existsSync(DB_PATH)) {
  console.error("DB_MISSING " + DB_PATH);
  process.exit(1);
}

const db = new DatabaseSync(DB_PATH);
registry.ensureSchema(db);

function ms(value) {
  if (value === undefined || value === null || value === "") return 0;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Older backfill runs stamped first_seen/last_seen with the import time. For a
 * row that never saw live traffic (requests = 0) and still points at the same
 * session, the clients.json values are the truth, so restore them. A row with
 * real requests is left alone: its live last_seen is newer and must win.
 */
function repairSeededTimes(key, firstMs, lastMs, sessionId) {
  if (!key || !sessionId || !lastMs) return 0;
  const info = db
    .prepare(
      `UPDATE mcp_clients
          SET last_seen = ?,
              first_seen = CASE WHEN ? > 0 THEN MIN(first_seen, ?) ELSE first_seen END
        WHERE client_key = ? AND session_id = ? AND requests = 0
          AND identity_note LIKE 'backfilled%'`,
    )
    .run(lastMs, firstMs, firstMs, key, sessionId);
  return Number(info.changes || 0);
}

function seedFromClientsFile() {
  const file = path.join(ROOT, "data", "clients.json");
  if (!fs.existsSync(file)) return 0;
  let rows = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    rows = Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return 0;
  }
  let n = 0;
  for (const client of rows) {
    if (!client || typeof client !== "object") continue;
    const classified = registry.classifyIdentity({
      clientInfo: { name: client.name || "" },
      headers: { "user-agent": client.user_agent || "" },
    });
    // A relay declares a forwarder, not an editor. Never copy the relay name
    // into the editor column just because clients.json had it there.
    const relay = classified.identity_confidence === "relay";
    const connectedMs = ms(client.connected_at);
    const seenMs = ms(client.last_seen) || connectedMs;
    const ok = registry.seed(db, {
      client_id: client.client_id || client.name || "unknown",
      client_name: client.name || "",
      editor: relay ? "" : classified.editor || client.editor || "",
      editor_source: relay ? "relay" : classified.editor_source,
      identity_confidence:
        classified.identity_confidence !== "unknown"
          ? classified.identity_confidence
          : client.editor
            ? "user_agent"
            : "unknown",
      identity_note: classified.identity_note || "backfilled from data/clients.json",
      agent: client.agent || "",
      user_agent: client.user_agent || "",
      transport: "mcp",
      protocol_version: client.protocolVersion || "",
      session_id: client.session_id || "",
      workspace_dir: client.working_dir || "",
      first_seen: connectedMs,
      last_seen: seenMs,
      status: client.status || "known",
    });
    if (ok) {
      n += 1;
      repairSeededTimes(
        registry.keyFor({ client_id: client.client_id, workspace_dir: client.working_dir || "" }),
        connectedMs,
        seenMs,
        client.session_id || "",
      );
    }
  }
  return n;
}

function seedFromSessionLog() {
  let rows = [];
  try {
    rows = db
      .prepare(
        `SELECT client_id, editor, working_dir, user_agent, MAX(updated_at) AS seen
           FROM session_log
          WHERE transport = 'mcp' AND client_id <> ''
          GROUP BY client_id, working_dir`,
      )
      .all();
  } catch (_) {
    return 0;
  }
  let n = 0;
  for (const row of rows) {
    if (!row || !row.client_id) continue;
    const declaredEditor = String(row.editor || "").trim();
    const usableEditor = declaredEditor && declaredEditor !== "mcp" ? declaredEditor : "";
    const ok = registry.seed(db, {
      client_id: row.client_id,
      client_name: row.client_id,
      editor: usableEditor === "main-sync" ? "" : usableEditor,
      editor_source: usableEditor ? "session_log" : "session_log_missing",
      identity_confidence: usableEditor === "main-sync" ? "relay" : usableEditor ? "session_log" : "unknown",
      identity_note: "backfilled from session_log",
      agent: "",
      user_agent: row.user_agent || "",
      transport: "mcp",
      workspace_dir: row.working_dir || "",
      last_seen: ms(row.seen),
      status: "known",
    });
    if (ok) n += 1;
  }
  return n;
}

/**
 * Older rows could store the relay name in `editor` while the confidence said
 * `relay`. That combination is self-contradictory, so repair it: a relay row
 * keeps an empty editor. Idempotent; counts only rows it actually changed.
 */
function repairRelayRows() {
  const info = db
    .prepare(
      `UPDATE mcp_clients
          SET editor = '',
              editor_source = 'relay',
              identity_note = CASE
                WHEN identity_note = '' THEN 'client declares itself as the main-sync relay; the editor is not transmitted'
                ELSE identity_note END
        WHERE identity_confidence = 'relay' AND editor <> ''`,
    )
    .run();
  return Number(info.changes || 0);
}

const fromFile = seedFromClientsFile();
const fromLog = seedFromSessionLog();
const repaired = repairRelayRows();
const total = registry.list(db, 500).length;
console.log(
  "CLIENT_BACKFILL_OK rows=" +
    total +
    " from_clients_json=" +
    fromFile +
    " from_session_log=" +
    fromLog +
    " relay_rows_repaired=" +
    repaired,
);
