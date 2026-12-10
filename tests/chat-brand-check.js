#!/usr/bin/env node
"use strict";

/*
 * Branding acceptance check for contract gc-mxf0fgx3.
 *
 * Proves:
 *   1. chat.html now shows ZombieCoder as title and visible brand.
 *   2. assistant-ui is gone from source and built output.
 *   3. session_messages still accepts user/assistant turns (no regression).
 *   4. No conversation restore route or helper was added; old history stays gone.
 *   5. The rebuilt dist and the live /chat.html serve ZombieCoder.
 */

const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join("/tmp/opencode", "chat-brand-check-" + process.pid);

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

const source = read("public/chat.html");
const built = read("dist/public/chat.html");
const api = read("api.js");
const admin = read("public/admin.html");
const messageStoreSrc = read("lib/session-message-store.js");
const conversationStoreSrc = read("lib/session-conversation-store.js");
const messageStore = require(path.join(ROOT, "lib", "session-message-store.js"));
const conversationStore = require(path.join(ROOT, "lib", "session-conversation-store.js"));

// 1. The change is present in the real page now.
check(
  "chat brand next phase",
  source.includes("Header: zombiecoder brand") &&
    source.includes(">ZombieCoder</span>") &&
    source.includes("Signed out of ZombieCoder"),
  "visible brand and sign-out text updated",
);

// 2. Browser title.
check(
  "chat ui title zombiecoder",
  /<title>\s*ZombieCoder\s*<\/title>/i.test(source) &&
    /<title>\s*ZombieCoder\s*<\/title>/i.test(built),
  "source and built title",
);

// 3. assistant-ui must be gone.
const leftovers = [];
for (const [label, text] of [["public/chat.html", source], ["dist/public/chat.html", built]]) {
  const m = text.match(/assistant[- ]?ui/gi);
  if (m) leftovers.push(label + ":" + m.length);
}
check(
  "assistant-ui removed",
  leftovers.length === 0,
  leftovers.length ? leftovers.join(",") : "zero occurrences in source and dist",
);

// 4. Message store regression: schema, append, page, delete.
const db = new DatabaseSync(path.join(TMP, "messages.db"));
db.exec("PRAGMA journal_mode=WAL");
const schema = messageStore.ensureSchema(db);
const userTurn = messageStore.append(db, {
  session_id: "ses_brand",
  conversation_id: "conv_brand",
  role: "user",
  content: "brand regression question",
});
const agentTurn = messageStore.append(db, {
  session_id: "ses_brand",
  conversation_id: "conv_brand",
  role: "assistant",
  content: "brand regression answer",
  agent: "jarin",
  model: "deepseek-v4.1-flash-free",
});
conversationStore.ensureSchema(db);
conversationStore.touch(db, {
  session_id: "ses_brand",
  conversation_id: "conv_brand",
  agent: "jarin",
  model: "deepseek-v4.1-flash-free",
  request: true,
});
const page = messageStore.list(db, {
  session_id: "ses_brand",
  conversation_id: "conv_brand",
  limit: 10,
});
let liveTable = false;
try {
  const live = new DatabaseSync(path.resolve(ROOT, "data/models.db"), { readOnly: true });
  liveTable = !!live
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_messages'")
    .get();
  live.close();
} catch (_) {}
check(
  "message store unchanged",
  schema === true &&
    userTurn > 0 &&
    agentTurn > 0 &&
    page.messages.length === 2 &&
    page.messages[0].role === "user" &&
    page.messages[1].role === "assistant" &&
    page.messages[1].agent === "jarin" &&
    messageStore.count(db, "ses_brand", "conv_brand") === 2 &&
    liveTable === true &&
    (api.match(/assistant_text:/g) || []).length >= 5 &&
    api.includes("recordChatMessage("),
  "turns=" + page.messages.length + " live_table=" + liveTable,
);

// 5. No restore path for old conversations.
const restoreTokens = [
  "/api/admin/sessions/restore",
  "/api/admin/conversations/restore",
  "restoreConversation",
  "restoreMessages",
  "conversation_restore",
];
const restoreHits = restoreTokens.filter(
  (t) => api.includes(t) || admin.includes(t) || messageStoreSrc.includes(t) || conversationStoreSrc.includes(t),
);
check(
  "no conversation restore",
  restoreHits.length === 0,
  restoreHits.length ? restoreHits.join(",") : "no restore route or helper",
);

// 6. Live route after rebuild.
(async () => {
  let liveStatus = 0;
  let liveTitle = "";
  let liveHasBrand = false;
  let liveHasOld = false;
  try {
    const res = await fetch("http://127.0.0.1:5050/chat.html", {
      signal: AbortSignal.timeout(6000),
    });
    liveStatus = res.status;
    const html = await res.text();
    const m = html.match(/<title>([^<]*)<\/title>/i);
    liveTitle = m ? m[1].trim() : "";
    liveHasBrand = html.includes(">ZombieCoder</span>");
    liveHasOld = /assistant[- ]?ui/i.test(html);
  } catch (_) {
    liveStatus = 0;
  }
  check(
    "live chat route serves zombiecoder",
    liveStatus === 200 &&
      liveTitle === "ZombieCoder" &&
      liveHasBrand &&
      !liveHasOld &&
      built.includes(">ZombieCoder</span>"),
    "status=" + liveStatus + " title=" + liveTitle + " brand=" + liveHasBrand,
  );

  console.log("\nRESULT: " + pass + " passed, " + fail + " failed");
  if (fail > 0) {
    console.log("CHAT_BRAND_GATE_FAIL");
    process.exit(1);
  }
  console.log("CHAT_BRAND_GATE_OK");
})();
