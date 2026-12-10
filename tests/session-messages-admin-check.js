#!/usr/bin/env node
"use strict";

/*
 * Acceptance check for contract gc-mxez9ji2.
 *
 * Proves with a real SQLite file and real source reads:
 *   1. Pasted chat text and the pasted user dump were treated as context, not
 *      as features, while the user fields shown in that dump are real columns.
 *   2. The dbBackupGrid DataTables warning cannot recur on the empty state.
 *   3. session_messages exists, accepts user/assistant turns and pages 10 at a
 *      time; deleting a thread removes its messages.
 *   4. Sessions expose user, working directory and transport.
 *   5. The admin conversation view renders chat bubbles with Load earlier.
 *   6. The user list enriches last_ip/device and MCP session counts.
 *   7. Phase 2 admin verify, device auth and /chat routes are documented with
 *      official sources.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join("/tmp/opencode", "session-messages-check-" + process.pid);

const messageStore = require(path.join(ROOT, "lib", "session-message-store.js"));
const conversationStore = require(path.join(ROOT, "lib", "session-conversation-store.js"));

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) {
    pass++;
    console.log("PASS " + name + (detail ? " - " + detail : ""));
  } else {
    fail++;
    console.log("FAIL " + name + (detail ? " - " + detail : ""));
  }
}

function read(rel) {
  try {
    return fs.readFileSync(path.join(ROOT, rel), "utf8");
  } catch (_) {
    return "";
  }
}

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

const api = read("api.js");
const adminHtml = read("public/admin.html");
const bootstrap = read("scripts/bootstrap-db.js");
const docs = read("docs/CHAT-ROUTES-AND-DEVICE-AUTH.md");
const convoStore = read("lib/session-conversation-store.js");
const messageStoreSrc = read("lib/session-message-store.js");

// 1. Pasted transcript is context, not a feature.
const pastedStrings = ["5 + 5/0", "5+5/0=", "architecture seat", "অনির্ধারিত"];
const pastedLeak = pastedStrings.filter(
  (s) => api.includes(s) || adminHtml.includes(s) || messageStoreSrc.includes(s),
);
check(
  "pasted transcript context",
  pastedLeak.length === 0,
  "no pasted chat text baked into production files",
);

// 2. The pasted user dump maps to real, persisted fields.
check(
  "pasted user dump context",
  adminHtml.includes("API key prefix") &&
    adminHtml.includes("Last IP") &&
    adminHtml.includes("UUID") &&
    api.includes("last_ip TEXT DEFAULT ''") &&
    api.includes("device_info TEXT DEFAULT ''") &&
    api.includes("token_prefix TEXT DEFAULT ''") &&
    api.includes("last_ip = ?, device_info = ?"),
  "user dump fields are real columns and are written",
);

// 3. dbBackupGrid warning fix.
check(
  "db backup grid empty state",
  adminHtml.includes("jQuery.fn.dataTable.isDataTable('#dbBackupGrid')") &&
    adminHtml.includes("jQuery('#dbBackupGrid').DataTable().destroy()") &&
    adminHtml.includes("if (files.length) initCdTable('#dbBackupGrid'") &&
    adminHtml.includes('<tbody id="dbBackupList"><tr><td colspan="4">'),
  "destroy before rewrite and never init the colspan empty row",
);

// 4. Message store: schema, WAL, append, 10-per-page, delete.
const dbPath = path.join(TMP, "messages.db");
const db = new DatabaseSync(dbPath);
db.exec("PRAGMA journal_mode=WAL");
const wal = String(db.prepare("PRAGMA journal_mode").get().journal_mode || "").toLowerCase();
const created = messageStore.ensureSchema(db);
const cols = db.prepare("PRAGMA table_info(session_messages)").all().map((c) => c.name);
const missing = messageStore.COLUMNS.map(([name]) => name).filter((n) => !cols.includes(n));

let userTurns = 0;
for (let i = 1; i <= 12; i++) {
  const role = i % 2 === 1 ? "user" : "assistant";
  if (role === "user") userTurns++;
  messageStore.append(db, {
    session_id: "ses_chat",
    conversation_id: "conv_chat",
    role,
    content: "turn " + i,
  });
}
messageStore.append(db, {
  session_id: "ses_chat",
  conversation_id: "conv_chat",
  role: "user",
  content: "   ",
});

const page1 = messageStore.list(db, {
  session_id: "ses_chat",
  conversation_id: "conv_chat",
  limit: 10,
});
const page2 = messageStore.list(db, {
  session_id: "ses_chat",
  conversation_id: "conv_chat",
  limit: 10,
  before_id: page1.next_before_id,
});

const big = messageStore.append(db, {
  session_id: "ses_chat",
  conversation_id: "conv_other",
  role: "user",
  content: "x".repeat(messageStore.MAX_CONTENT_CHARS + 5000),
});
const bigRow = db
  .prepare("SELECT content_chars FROM session_messages WHERE id = ?")
  .get(big);

check(
  "message store schema",
  wal === "wal" &&
    created === true &&
    missing.length === 0 &&
    cols.includes("role") &&
    cols.includes("content") &&
    page1.messages.length === 10 &&
    page1.has_more === true &&
    page1.messages[0].content === "turn 3" &&
    page1.messages[9].content === "turn 12" &&
    page2.messages.length === 2 &&
    page2.has_more === false &&
    bigRow.content_chars === messageStore.MAX_CONTENT_CHARS &&
    messageStore.count(db, "ses_chat", "conv_chat") === 12,
  "turns=" + messageStore.count(db, "ses_chat", "conv_chat") +
    " page1=" + page1.messages.length + " page2=" + page2.messages.length,
);

const removed = messageStore.deleteForConversation(db, "ses_chat", "conv_chat");
check(
  "message delete cascade",
  removed === 12 && messageStore.count(db, "ses_chat", "conv_chat") === 0,
  "removed=" + removed,
);

// 5. Session attribution: user, directory, method.
conversationStore.ensureSchema(db);
conversationStore.touch(db, {
  session_id: "ses_chat",
  conversation_id: "conv_chat",
  transport: "http",
  project_dir: "/home/sahon/projects/demo",
  agent: "jarin",
  model: "deepseek-v4.1-flash-free",
  provider: "opencode",
});
const conv = conversationStore.listForSession(db, "ses_chat")[0] || {};
check(
  "session attribution",
  convoStore.includes("u.name AS user_name") &&
    convoStore.includes("u.email AS user_email") &&
    convoStore.includes("s.working_dir AS working_dir") &&
    convoStore.includes("s.transport AS transport") &&
    api.includes("session.user_name") &&
    api.includes("session.user_email") &&
    adminHtml.includes("const userLabel = s.user_name || s.user_email") &&
    adminHtml.includes("const shortDir = (p) =>") &&
    adminHtml.includes("sessionMethodLabel(") &&
    conv.project_dir === "/home/sahon/projects/demo" &&
    conv.transport === "http",
  "project_dir=" + conv.project_dir + " transport=" + conv.transport,
);

// 6. Chat bubbles, 10 per page, Load earlier.
check(
  "chat bubbles",
  adminHtml.includes("function chatBubble(message)") &&
    adminHtml.includes("align-self:${isUser ? 'flex-end' : 'flex-start'}") &&
    adminHtml.includes("async function openConversation(") &&
    adminHtml.includes("limit: 10") &&
    adminHtml.includes("async function loadEarlierMessages()") &&
    adminHtml.includes("id=\"sessionChatEarlier\"") &&
    adminHtml.includes("escHtml(message.content)") &&
    api.includes('url === "/api/admin/sessions/messages"') &&
    messageStoreSrc.includes("next_before_id"),
  "user right, assistant left, page size 10",
);

// 7. User table enrichment.
check(
  "user fields",
  api.includes("mcp_session_count") &&
    api.includes("mcp_active_session_count") &&
    api.includes("key_copyable") &&
    api.includes("touchUserAccess(user, req)") &&
    api.includes("touchUserAccess(byKey, req)") &&
    adminHtml.includes("MCP sessions") &&
    adminHtml.includes("u.mcp_active_session_count") &&
    adminHtml.includes("u.mcp_session_count"),
  "MCP counts, last_ip/device written on API-key use",
);

// 8. Phase 2 admin verify documentation.
check(
  "phase2 admin verify documented",
  docs.includes("window.open") &&
    docs.includes("new window") &&
    docs.includes("notification") &&
    docs.includes("callback") &&
    docs.includes("sessionStorage") &&
    docs.includes("event.origin"),
  "popup, toast, callback and tab-scoped token are specified",
);

// 9. Phase 2 device research and sources.
const sources = [
  "https://code.visualstudio.com/docs/agent-customization/mcp-servers",
  "https://opencode.ai/docs/build/api",
  "https://kilocode.ai/docs/advanced-usage/sessions",
  "https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization",
  "https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow",
];
check(
  "phase2 device research documented",
  sources.every((u) => docs.includes(u)) &&
    docs.includes("device_code") &&
    docs.includes("user_code") &&
    docs.includes("verification_uri") &&
    docs.includes("authorization_pending") &&
    docs.includes("slow_down") &&
    docs.includes("expired_token") &&
    docs.includes("Bearer") &&
    docs.includes("WWW-Authenticate"),
  "device flow fields, errors and official URLs present",
);

// 10. Phase 2 /chat routes and directory distinction.
check(
  "phase2 chat routes documented",
  docs.includes("/chat/project/:id") &&
    docs.includes("/chat") &&
    docs.includes("project directory") &&
    docs.includes("working directory") &&
    docs.includes("x-conversation-id") &&
    docs.includes("x-working-dir") &&
    docs.includes("completion"),
  "separate chat and project routes, one completion rule",
);

// 11. Boot wiring and live table presence.
let liveMode = "";
let liveTable = false;
try {
  const live = new DatabaseSync(path.resolve(ROOT, process.env.DB_SQLITE_PATH || "data/models.db"), {
    readOnly: true,
  });
  liveMode = String(live.prepare("PRAGMA journal_mode").get().journal_mode || "").toLowerCase();
  liveTable = !!live
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_messages'")
    .get();
  live.close();
} catch (_) {
  liveMode = "open-failed";
}
check(
  "message store boot migration",
  bootstrap.includes("sessionMessageStore.ensureSchema(db)") &&
    api.includes("sessionMessageStore.ensureSchema(MODELS_DB)") &&
    liveTable === true &&
    liveMode === "wal",
  "bootstrap+api ensureSchema, live table=" + liveTable + " wal=" + liveMode,
);

console.log("\nRESULT: " + pass + " passed, " + fail + " failed");
if (fail > 0) {
  console.log("SESSION_MESSAGES_GATE_FAIL");
  process.exit(1);
}
console.log("SESSION_MESSAGES_GATE_OK");
