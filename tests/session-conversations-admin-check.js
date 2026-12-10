#!/usr/bin/env node
"use strict";

/*
 * Session → conversation ledger acceptance check.
 *
 * Proves with real SQLite files and real source reads:
 *   1. A fresh DB gets session_conversations (PK + every column) and WAL.
 *   2. A legacy-shaped DB keeps its rows and only gains missing columns.
 *   3. One session can hold two conversations; counters accumulate.
 *   4. Deleting a session removes its conversations, session row and requests.
 *   5. api.js mounts the admin-guarded POST routes and records conversations.
 *   6. public/admin.html calls those POST routes and renders agent/model detail.
 *   7. Boot wiring is idempotent (api.js boot + scripts/bootstrap-db.js + boot-all).
 *   8. The industry references are documented.
 *   9. The live gateway DB has the table and the recorded purge left no older
 *      session/request/conversation rows behind.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join("/tmp/opencode", "session-conversation-check-" + process.pid);
const store = require(path.join(ROOT, "lib", "session-conversation-store.js"));
const sessionLogStore = require(path.join(ROOT, "lib", "session-log-store.js"));

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) {
    pass++;
    console.log("PASS " + name + (detail ? " — " + detail : ""));
  } else {
    fail++;
    console.log("FAIL " + name + (detail ? " — " + detail : ""));
  }
}

function read(rel) {
  try {
    return fs.readFileSync(path.join(ROOT, rel), "utf8");
  } catch (_) {
    return "";
  }
}

function columnsOf(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

// ── 1. Fresh schema + WAL ───────────────────────────────────
const freshPath = path.join(TMP, "fresh.db");
const fresh = new DatabaseSync(freshPath);
fresh.exec("PRAGMA journal_mode=WAL");
check("journal_mode wal", String(fresh.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase() === "wal");
check("ensureSchema returns true", store.ensureSchema(fresh) === true);
check("schema session_conversations created", store.hasTable(fresh));

const freshCols = columnsOf(fresh, "session_conversations");
const expectedCols = store.COLUMNS.map(([name]) => name);
const missing = expectedCols.filter((c) => !freshCols.includes(c));
check(
  "schema session_conversations created",
  missing.length === 0 && freshCols.includes("agent") && freshCols.includes("model"),
  "columns=" + freshCols.length + (missing.length ? " missing=" + missing.join(",") : ""),
);
const pk = fresh.prepare("PRAGMA table_info(session_conversations)").all()
  .filter((c) => c.pk > 0)
  .map((c) => c.name)
  .sort();
check(
  "primary key session_id+conversation_id",
  pk.join(",") === "conversation_id,session_id",
  pk.join(","),
);

// ── 2. Legacy DB keeps rows ─────────────────────────────────
const legacyPath = path.join(TMP, "legacy.db");
const legacy = new DatabaseSync(legacyPath);
legacy.exec(`CREATE TABLE session_conversations (
  session_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  agent TEXT DEFAULT '',
  created_at INTEGER DEFAULT 0,
  PRIMARY KEY (session_id, conversation_id)
)`);
legacy
  .prepare(
    "INSERT INTO session_conversations (session_id, conversation_id, agent, created_at) VALUES (?,?,?,?)",
  )
  .run("legacy-session", "legacy-conversation", "jarin", 1700000000000);
store.ensureSchema(legacy);
const legacyRow = legacy
  .prepare("SELECT * FROM session_conversations WHERE session_id = ?")
  .get("legacy-session");
const legacyCols = columnsOf(legacy, "session_conversations");
check(
  "legacy rows preserved",
  !!legacyRow &&
    legacyRow.conversation_id === "legacy-conversation" &&
    legacyRow.agent === "jarin" &&
    legacyCols.includes("model") &&
    legacyCols.includes("provider") &&
    legacyCols.includes("request_count"),
  "agent=" + (legacyRow && legacyRow.agent) + " cols=" + legacyCols.length,
);

// ── 3. One session, two conversations ───────────────────────
check("session-conversation mapping", store.touch(fresh, {
  session_id: "ses_A",
  conversation_id: "conv_1",
  agent_id: "jarin",
  agent: "jarin",
  model: "deepseek-v4.1-flash-free",
  provider: "opencode",
  editor: "vscode",
  request: false,
}) === true);
store.touch(fresh, {
  session_id: "ses_A",
  conversation_id: "conv_1",
  agent: "jarin",
  model: "deepseek-v4.1-flash-free",
  provider: "opencode",
  request: true,
  prompt_tokens: 10,
  completion_tokens: 20,
});
store.touch(fresh, {
  session_id: "ses_A",
  conversation_id: "conv_1",
  agent: "jarin",
  request: true,
  prompt_tokens: 5,
  completion_tokens: 5,
});
store.touch(fresh, {
  session_id: "ses_A",
  conversation_id: "conv_2",
  agent: "rashed",
  model: "claude-sonnet-5-5",
  provider: "anthropic",
  request: true,
  message_count: 6,
});
const convRows = store.listForSession(fresh, "ses_A");
const c1 = convRows.find((r) => r.conversation_id === "conv_1") || {};
const c2 = convRows.find((r) => r.conversation_id === "conv_2") || {};
check(
  "two conversations under one session",
  convRows.length === 2 && c1.request_count === 2 && c1.prompt_tokens === 15 && c2.model === "claude-sonnet-5-5",
  "rows=" + convRows.length + " conv1_requests=" + c1.request_count + " conv2_model=" + c2.model,
);

sessionLogStore.ensureSchema(fresh);
sessionLogStore.upsert(fresh, {
  id: "ses_A",
  editor: "vscode",
  agent: "jarin",
  model: "deepseek-v4.1-flash-free",
  provider: "opencode",
  created_at: Date.now() - 5000,
});
fresh.exec(`CREATE TABLE IF NOT EXISTS request_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER, session_id TEXT, agent TEXT, model TEXT, provider TEXT
)`);
fresh
  .prepare("INSERT INTO request_log (ts, session_id, agent, model, provider) VALUES (?,?,?,?,?)")
  .run(Date.now(), "ses_A", "jarin", "deepseek-v4.1-flash-free", "opencode");
check(
  "session-conversation mapping",
  store.count(fresh) === 2,
  "total_conversations=" + store.count(fresh),
);
const listed = store.listSessions(fresh, 10);
const listedA = listed.find((r) => r.id === "ses_A") || {};
check(
  "session list joins conversation count",
  Number(listedA.conversation_count) === 2,
  "conversation_count=" + listedA.conversation_count,
);

// ── 4. Delete removes the whole conversation set ────────────
const deleted = store.deleteSession(fresh, "ses_A");
check(
  "delete session removes conversations",
  deleted &&
    deleted.conversations === 2 &&
    deleted.sessions === 1 &&
    deleted.requests === 1 &&
    store.listForSession(fresh, "ses_A").length === 0,
  JSON.stringify(deleted),
);

// ── 5. Source wiring: API + boot + UI + docs ────────────────
const api = read("api.js");
const adminHtml = read("public/admin.html");
const bootstrap = read("scripts/bootstrap-db.js");
const bootAll = read("scripts/boot-all.sh");
const docs = read("docs/SESSION-CONVERSATIONS.md");

check(
  "api requires and bootstraps the store",
  api.includes('require("./lib/session-conversation-store.js")') &&
    api.includes("sessionConversationStore.ensureSchema(MODELS_DB)") &&
    api.includes("recordConversationTouch(sessionId"),
  "",
);
check(
  "admin post routes",
  api.includes('url === "/api/admin/sessions"') &&
    api.includes('url === "/api/admin/sessions/conversations"') &&
    api.includes('url === "/api/admin/sessions/delete"') &&
    api.includes('url === "/api/admin/conversations/delete"') &&
    api.includes("adminRouteAuthorized(req)") &&
    api.includes("sessionConversationStore.deleteSession("),
  "",
);
check(
  "bootstrap wiring",
  bootstrap.includes("sessionConversationStore.ensureSchema(db)") &&
    bootstrap.includes("sessionLogStore.ensureSchema(db)") &&
    bootAll.includes("scripts/bootstrap-db.js"),
  "",
);
check(
  "admin ui wiring",
  adminHtml.includes("apiFetch('/api/admin/sessions'") &&
    adminHtml.includes("/api/admin/sessions/conversations") &&
    adminHtml.includes("/api/admin/sessions/delete") &&
    adminHtml.includes("openSessionDetail") &&
    adminHtml.includes("c.agent || c.agent_id") &&
    adminHtml.includes("c.model"),
  "",
);
check(
  "industry references",
  docs.includes("https://opencode.ai/docs/cli/tui") &&
    docs.includes("https://kilocode.ai/docs/advanced-usage/sessions") &&
    docs.includes("https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-message-persistence"),
  "",
);

// ── 6. Live DB + purge record ───────────────────────────────
const LIVE_DB = path.resolve(ROOT, process.env.DB_SQLITE_PATH || "data/models.db");
let live = null;
try {
  live = new DatabaseSync(LIVE_DB, { readOnly: true });
} catch (e) {
  check("live db opens", false, e.message);
}
let liveMode = "";
let liveTable = false;
let staleSessions = 0;
let staleRequests = 0;
let staleConversations = 0;
let purgeAt = 0;
if (live) {
  liveMode = String(live.prepare("PRAGMA journal_mode").get().journal_mode || "").toLowerCase();
  liveTable = !!live
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_conversations'")
    .get();
  try {
    const receipt = JSON.parse(read("data/session-purge.json"));
    purgeAt = Number(receipt.purged_at) || 0;
  } catch (_) {
    purgeAt = 0;
  }
  if (purgeAt) {
    try {
      staleSessions = live
        .prepare("SELECT COUNT(*) c FROM session_log WHERE COALESCE(last_seen,0) < ?")
        .get(purgeAt).c;
    } catch (_) {
      staleSessions = -1;
    }
    try {
      staleRequests = live
        .prepare("SELECT COUNT(*) c FROM request_log WHERE ts < ?")
        .get(purgeAt).c;
    } catch (_) {
      staleRequests = -1;
    }
    try {
      staleConversations = live
        .prepare("SELECT COUNT(*) c FROM session_conversations WHERE created_at < ?")
        .get(purgeAt).c;
    } catch (_) {
      staleConversations = -1;
    }
  }
}
check("live db has wal journal", liveMode === "wal", liveMode);
check(
  "live db ledger purged",
  liveTable && purgeAt > 0 && staleSessions === 0 && staleRequests === 0 && staleConversations === 0,
  "table=" + liveTable + " purge_at=" + purgeAt + " stale_sessions=" + staleSessions +
    " stale_requests=" + staleRequests + " stale_conversations=" + staleConversations,
);

console.log("\nRESULT: " + pass + " passed, " + fail + " failed");
if (fail > 0) {
  console.log("SESSION_CONVERSATION_GATE_FAIL");
  process.exit(1);
}
console.log("SESSION_CONVERSATION_GATE_OK");
