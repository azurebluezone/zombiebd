#!/usr/bin/env node
"use strict";

/**
 * scripts/mcp-clients-report.js — read the mcp_clients table and print it.
 *
 * Every line states what is known, not what is hoped:
 *   editor=... confidence=declared|user_agent|relay|unknown|session_log
 * A relay client (main-sync) prints editor=UNKNOWN, never a guessed editor.
 *
 * Run:   node scripts/mcp-clients-report.js
 *        node scripts/mcp-clients-report.js --verdict   (attribution only)
 * Prints EDITOR_ATTRIBUTION= per client and CLIENT_REPORT_OK.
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
const verdictOnly = process.argv.includes("--verdict");

if (!fs.existsSync(DB_PATH)) {
  console.error("DB_MISSING " + DB_PATH);
  process.exit(1);
}

const db = new DatabaseSync(DB_PATH, { readOnly: true });
let rows = [];
try {
  rows = registry.list(db, 100);
} catch (err) {
  console.error("mcp_clients table missing: " + err.message);
  process.exit(1);
}

if (!verdictOnly) {
  console.log("client_id                editor        confidence    handshakes requests  status  workspace");
}
for (const row of rows) {
  const editor = row.editor || "UNKNOWN";
  const confidence = row.identity_confidence || "unknown";
  const workspace = row.workspace_dir || "-";
  if (!verdictOnly) {
    console.log(
      String(row.client_id).padEnd(24) +
        " " +
        String(editor).padEnd(13) +
        " " +
        String(confidence).padEnd(13) +
        " " +
        String(row.handshakes).padStart(10) +
        " " +
        String(row.requests).padStart(8) +
        "  " +
        String(row.status || "unknown").padEnd(6) +
        "  " +
        workspace,
    );
  }
  console.log(
    "EDITOR_ATTRIBUTION=client_id=" +
      row.client_id +
      " editor=" +
      editor +
      " confidence=" +
      confidence +
      " status=" +
      (row.status || "unknown") +
      " workspace=" +
      workspace +
      " session=" +
      (row.session_id || "-") +
      " last_seen=" +
      (row.last_seen ? new Date(Number(row.last_seen)).toISOString() : "-"),
  );
}

const summary = registry.summary(db);
console.log(
  "active_clients=" +
    summary.active +
    " total_clients=" +
    summary.rows +
    " by_confidence=" +
    JSON.stringify(summary.by_confidence) +
    " editors=" +
    JSON.stringify(summary.editors),
);
console.log("CLIENT_REPORT_OK");
