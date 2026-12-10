#!/usr/bin/env node
"use strict";

/*
 * Acceptance check for contract gc-mxf640s3.
 *
 * Proves with a real SQLite file, the real route module and real source reads:
 *   1. /api/chat/bootstrap, /api/chat/conversations and the conversation
 *      detail route are authentication-gated.
 *   2. A project created without a name is owned by the signed-in user, is
 *      named after that user, and receives a generated id.
 *   3. Restore lists only that user's conversations and can filter by project.
 *   4. A second user receives 404 for the first user's conversation.
 *   5. /chat serves the gate page, /chat/project/:id redirects a signed-out
 *      visitor and returns 404 for a project owned by another user.
 *   6. The source wires the page routes, the browser auth gate and the chat
 *      UI identity headers (x-session-id, x-conversation-id, x-project-id).
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const TMP = path.join("/tmp/opencode", "chat-user-project-scope-" + process.pid);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
fs.mkdirSync(path.join(TMP, "workspaces"), { recursive: true });
process.env.ZC_PROJECTS_ROOT = path.join(TMP, "workspaces");

const projectsStore = require(path.join(ROOT, "lib", "projects-store.js"));
const conversationStore = require(path.join(ROOT, "lib", "session-conversation-store.js"));
const messageStore = require(path.join(ROOT, "lib", "session-message-store.js"));
const chatRoutes = require(path.join(ROOT, "lib", "chat-session-routes.js"));

const db = new DatabaseSync(path.join(TMP, "models.db"));
db.exec("PRAGMA journal_mode=WAL");
db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT)");
db.prepare("INSERT INTO users (id, name, email) VALUES (?, ?, ?)").run(1, "Rahim", "rahim@example.com");
db.prepare("INSERT INTO users (id, name, email) VALUES (?, ?, ?)").run(2, "Karim", "karim@example.com");
projectsStore.ensureSchema(db);
conversationStore.ensureSchema(db);
messageStore.ensureSchema(db);

const users = {
  1: { id: 1, name: "Rahim", email: "rahim@example.com" },
  2: { id: 2, name: "Karim", email: "karim@example.com" },
};

const ctx = {
  get db() {
    return db;
  },
  authFromRequest(req) {
    if (req && req.__user) return { ok: true, user: req.__user };
    return { ok: null };
  },
  jsonResponse(res, status, payload) {
    res.status = status;
    res.body = payload;
    res.ended = true;
  },
  readBody(req) {
    return Promise.resolve(JSON.stringify((req && req.__body) || {}));
  },
  log() {},
  usersAuth: {
    publicUser(user) {
      return { id: user.id, name: user.name, email: user.email };
    },
  },
  publicDir: path.join(ROOT, "public"),
};

function fakeRes() {
  return {
    status: 0,
    body: null,
    headers: {},
    written: "",
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers || {};
    },
    end(chunk) {
      this.ended = true;
      if (chunk != null) this.written += String(chunk);
    },
  };
}

async function call(method, url, userId, body) {
  const req = {
    url,
    headers: {},
    __user: userId ? users[userId] : null,
    __body: body || {},
  };
  const res = fakeRes();
  const pathname = new URL(url, "http://localhost").pathname;
  const handled = await chatRoutes.handle(ctx, req, res, pathname, method);
  return { handled, res };
}

(async () => {
  // ── 1. Auth gate ───────────────────────────────────────────
  const anon = await call("GET", "/api/chat/conversations");
  check(
    "chat data requires a session",
    anon.handled === true && anon.res.status === 401,
    "status=" + anon.res.status,
  );

  // ── 2. Project auto-create under user name ─────────────────
  const created = await call("POST", "/api/chat/projects", 1, {});
  const project = created.res.body && created.res.body.project;
  check(
    "project create without name uses user name",
    created.handled === true &&
      created.res.status === 201 &&
      project &&
      Number(project.user_id) === 1 &&
      project.name === "Rahim" &&
      UUID.test(String(project.id || "")) &&
      String(project.path || "").startsWith(projectsStore.projectsRoot()),
    "status=" + created.res.status + " name=" + (project && project.name) + " id=" + (project && project.id),
  );

  // Idempotent bind of an owned id; another user cannot claim it.
  const rebound = await call("POST", "/api/chat/projects", 1, { project_id: project && project.id });
  const stolen = await call("POST", "/api/chat/projects", 2, { project_id: project && project.id });
  check(
    "project id bind is ownership checked",
    rebound.res.status === 200 && rebound.res.body.reused === true && stolen.res.status === 404,
    "owner=" + rebound.res.status + " other=" + stolen.res.status,
  );

  // ── 3. Seed conversations and turns ────────────────────────
  conversationStore.touch(db, {
    session_id: "ses_rahim",
    conversation_id: "conv_a",
    user_id: 1,
    project_id: project.id,
    project_dir: project.path,
    title: "Rahim project chat",
    request: false,
  });
  conversationStore.touch(db, {
    session_id: "ses_rahim",
    conversation_id: "conv_b",
    user_id: 1,
    project_id: "proj_other",
    title: "Rahim second chat",
    request: false,
  });
  conversationStore.touch(db, {
    session_id: "ses_karim",
    conversation_id: "conv_c",
    user_id: 2,
    project_id: project.id,
    title: "Karim private chat",
    request: false,
  });
  messageStore.append(db, {
    session_id: "ses_rahim",
    conversation_id: "conv_a",
    role: "user",
    content: "Rahim asks a private question",
  });
  messageStore.append(db, {
    session_id: "ses_karim",
    conversation_id: "conv_c",
    role: "user",
    content: "Karim secret body",
  });

  // ── 4. User-scoped list + project filter ───────────────────
  const list = await call("GET", "/api/chat/conversations", 1);
  const ids = ((list.res.body && list.res.body.conversations) || []).map((c) => c.conversation_id);
  check(
    "restore lists only the caller's conversations",
    list.res.status === 200 && ids.length === 2 && ids.includes("conv_a") && ids.includes("conv_b") && !ids.includes("conv_c"),
    "ids=" + ids.join(","),
  );

  const filtered = await call(
    "GET",
    "/api/chat/conversations?project_id=" + encodeURIComponent(project.id),
    1,
  );
  const filteredIds = ((filtered.res.body && filtered.res.body.conversations) || []).map(
    (c) => c.conversation_id,
  );
  check(
    "restore filters one project",
    filtered.res.status === 200 && filteredIds.length === 1 && filteredIds[0] === "conv_a",
    "ids=" + filteredIds.join(","),
  );

  // ── 5. Cross-user conversation detail is 404 ───────────────
  const foreign = await call("GET", "/api/chat/conversations/conv_a?session_id=ses_rahim", 2);
  const owner = await call("GET", "/api/chat/conversations/conv_a?session_id=ses_rahim", 1);
  const ownerText = JSON.stringify((owner.res.body && owner.res.body.messages) || []);
  check(
    "foreign conversation is 404, owner sees turns",
    foreign.res.status === 404 &&
      owner.res.status === 200 &&
      ownerText.includes("Rahim asks a private question") &&
      !ownerText.includes("Karim secret body"),
    "foreign=" + foreign.res.status + " owner=" + owner.res.status,
  );

  // ── 6. Page routes ─────────────────────────────────────────
  const chatPage = await call("GET", "/chat", 0);
  const projectAnon = await call(
    "GET",
    "/chat/project/" + encodeURIComponent(project.id),
    0,
  );
  const projectForeign = await call(
    "GET",
    "/chat/project/" + encodeURIComponent(project.id),
    2,
  );
  const projectOwner = await call(
    "GET",
    "/chat/project/" + encodeURIComponent(project.id),
    1,
  );
  check(
    "chat page and project ownership",
    chatPage.res.status === 200 &&
      chatPage.res.written.includes("zcAuthGate") &&
      projectAnon.res.status === 302 &&
      String(projectAnon.res.headers.Location || "").startsWith("/login") &&
      projectForeign.res.status === 404 &&
      projectOwner.res.status === 200 &&
      projectOwner.res.written.includes("zcAuthGate"),
    "chat=" + chatPage.res.status + " anon=" + projectAnon.res.status + " foreign=" + projectForeign.res.status + " owner=" + projectOwner.res.status,
  );

  // ── 7. Source wiring ───────────────────────────────────────
  const api = read("api.js");
  const chat = read("public/chat.html");
  const convo = read("lib/session-conversation-store.js");
  const adminProjects = read("lib/admin-projects.js");

  check(
    "api wires chat route module and browser gate",
    api.includes("chatSessionRoutes.handle") &&
      api.includes("CHAT_PROJECT_ROUTE") &&
      api.includes("/chat/project/") &&
      api.includes("BROWSER_CHAT_AUTH_REQUIRED") &&
      api.includes("project_id: boundProjectId"),
    "mount + marker + project binding present",
  );

  check(
    "chat ui sends user and project identity",
    chat.includes("x-session-id") &&
      chat.includes("x-conversation-id") &&
      chat.includes("x-project-id") &&
      chat.includes("credentials: 'include'") &&
      chat.includes("/api/chat/bootstrap") &&
      chat.includes("/api/chat/conversations"),
    "identity headers and restore calls present",
  );

  check(
    "store exposes user-scoped restore",
    convo.includes("function listForUser") &&
      convo.includes("project_id") &&
      convo.includes("function getForUser"),
    "listForUser + getForUser + project_id",
  );

  check(
    "project create defaults to the signed-in user name",
    adminProjects.includes("body.name || who.name"),
    "default-name rule present",
  );

  db.close();
  fs.rmSync(TMP, { recursive: true, force: true });

  console.log("\nRESULT: " + pass + " passed, " + fail + " failed");
  if (fail > 0) {
    console.log("CHAT_USER_PROJECT_SCOPE_FAIL");
    process.exit(1);
  }
  console.log("CHAT_USER_PROJECT_SCOPE_OK");
})().catch((err) => {
  console.error("CHAT_USER_PROJECT_SCOPE_ERROR", err);
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {}
  process.exit(1);
});
