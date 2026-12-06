"use strict";

/**
 * tests/projects-20261207.js — offline proof for the projects layer.
 *
 * Covers:
 *   1. projects table schema (user_id, path, unique path index)
 *   2. create under ZC_PROJECTS_ROOT, directory + .zombie/project.json
 *   3. unique slug for a repeated name
 *   4. explicit path inside the root accepted; outside the root rejected
 *   5. duplicate explicit path rejected
 *   6. list scoping (admin sees all, a user sees only its rows)
 *   7. delete removes the row
 *   8. session_log gains workspace_id + replaces and keeps the reconnect chain
 *
 * Run: node tests/projects-20261207.js
 * Prints PROJECTS_OK only when every assertion passes.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zc-projects-"));
process.env.ZC_PROJECTS_ROOT = tmpRoot;

const projectsStore = require("../lib/projects-store.js");
const sessionLogStore = require("../lib/session-log-store.js");

function cleanup() {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch (_) {
    /* temp dir is disposable */
  }
}

try {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)");
  db.prepare("INSERT INTO users (id, name) VALUES (?, ?)").run(7, "Rahim");
  db.prepare("INSERT INTO users (id, name) VALUES (?, ?)").run(8, "Karim");

  // 1. schema
  assert.strictEqual(projectsStore.ensureSchema(db), true, "ensureSchema returns true");
  const cols = new Set(
    db.prepare("PRAGMA table_info(projects)").all().map((c) => c.name),
  );
  for (const name of ["id", "user_id", "name", "path", "created_at"]) {
    assert.ok(cols.has(name), "projects column " + name);
  }
  const indexes = db
    .prepare("PRAGMA index_list(projects)")
    .all()
    .map((i) => i.name);
  assert.ok(
    indexes.includes("idx_projects_path") || indexes.includes("sqlite_autoindex_projects_1"),
    "unique path index exists",
  );

  // 2. create
  const first = projectsStore.create(db, {
    name: "Demo App",
    user_id: 7,
    description: "offline fixture",
  });
  assert.ok(first && first.id, "project row returned");
  assert.strictEqual(first.path, path.join(tmpRoot, "demo-app"), "slug path");
  assert.strictEqual(first.owner_name, "Rahim", "owner name joined");
  assert.ok(fs.statSync(first.path).isDirectory(), "project directory exists");
  const meta = JSON.parse(
    fs.readFileSync(path.join(first.path, ".zombie", "project.json"), "utf8"),
  );
  assert.strictEqual(meta.id, first.id, "project.json carries the row id");
  assert.strictEqual(meta.user_id, 7, "project.json carries the owner");

  // 3. repeated name gets a suffix
  const second = projectsStore.create(db, { name: "Demo App", user_id: 7 });
  assert.strictEqual(second.path, path.join(tmpRoot, "demo-app-2"), "unique slug");

  // 4. explicit path inside the root / outside the root
  const explicit = projectsStore.create(db, {
    name: "Explicit",
    user_id: 8,
    path: path.join(tmpRoot, "explicit-dir"),
  });
  assert.strictEqual(explicit.path, path.join(tmpRoot, "explicit-dir"), "explicit path");
  assert.throws(
    () => projectsStore.create(db, { name: "Esc", path: "/tmp/zc-outside" }),
    /must stay inside/i,
    "path outside the root rejected",
  );

  // 5. duplicate explicit path
  assert.throws(
    () =>
      projectsStore.create(db, {
        name: "Explicit twin",
        path: path.join(tmpRoot, "explicit-dir"),
      }),
    /already registered/i,
    "duplicate path rejected",
  );

  // 6. list scoping
  assert.strictEqual(projectsStore.list(db, { isAdmin: true }).length, 3, "admin sees all");
  assert.strictEqual(projectsStore.list(db, { userId: 7 }).length, 2, "user 7 rows");
  assert.strictEqual(projectsStore.list(db, { userId: 8 }).length, 1, "user 8 rows");
  assert.strictEqual(projectsStore.list(db, { userId: 99 }).length, 0, "unknown user sees none");
  assert.strictEqual(
    projectsStore.getByPath(db, first.path).id,
    first.id,
    "lookup by path",
  );

  // 7. delete
  assert.strictEqual(projectsStore.remove(db, second.id), true, "remove returns true");
  assert.strictEqual(projectsStore.get(db, second.id), null, "row is gone");
  assert.ok(fs.existsSync(second.path), "files stay on disk after row delete");

  // 8. session_log reconnect columns
  assert.strictEqual(sessionLogStore.ensureSchema(db), true, "session_log schema");
  const slogCols = new Set(
    db.prepare("PRAGMA table_info(session_log)").all().map((c) => c.name),
  );
  assert.ok(slogCols.has("workspace_id"), "session_log workspace_id");
  assert.ok(slogCols.has("replaces"), "session_log replaces");
  sessionLogStore.upsert(db, {
    id: "old-session",
    working_dir: first.path,
    workspace_id: "ws-abc123",
    client_id: "zc-live",
    transport: "mcp",
  });
  sessionLogStore.upsert(db, {
    id: "new-session",
    working_dir: first.path,
    workspace_id: "ws-abc123",
    replaces: "old-session",
    client_id: "zc-live",
    transport: "mcp",
  });
  const chained = sessionLogStore.get(db, "new-session");
  assert.strictEqual(chained.replaces, "old-session", "replaces links the chain");
  assert.strictEqual(chained.workspace_id, "ws-abc123", "workspace_id stored");

  console.log(
    "PROJECTS_OK count=" +
      projectsStore.count(db) +
      " root=" +
      tmpRoot +
      " chain=" +
      chained.replaces,
  );
  cleanup();
} catch (err) {
  console.error(
    "PROJECTS_FAIL " + (err && err.message ? err.message : String(err)),
  );
  cleanup();
  process.exit(1);
}
