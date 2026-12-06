"use strict";

/**
 * lib/projects-store.js — per-user projects (the browser workspace layer).
 *
 * A project row owns a directory on disk. The row is the source of truth for
 * "which working directory does this browser execution use"; the directory
 * itself only holds the generated .zombie/ workspace files.
 *
 * Boundary: a project path must stay inside PROJECTS_ROOT (default
 * <project>/workspaces, override with ZC_PROJECTS_ROOT). An explicit path
 * outside that root is rejected, so a crafted POST cannot register /etc or
 * the checkout root as a user project.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// The gateway can run from the rebuilt dist/ copy; projects must live in the
// checkout, not in the throwaway runtime directory.
const RUNTIME_DIR = path.resolve(__dirname, "..");
const CHECKOUT_DIR =
  path.basename(RUNTIME_DIR) === "dist" ? path.dirname(RUNTIME_DIR) : RUNTIME_DIR;

function projectsRoot() {
  return path.resolve(
    process.env.ZC_PROJECTS_ROOT || path.join(CHECKOUT_DIR, "workspaces"),
  );
}

const CREATE_SQL = `CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  slug TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL UNIQUE,
  description TEXT DEFAULT '',
  status TEXT DEFAULT 'active',
  created_at INTEGER DEFAULT 0,
  updated_at INTEGER DEFAULT 0
)`;

function ensureSchema(db) {
  if (!db) return false;
  db.exec(CREATE_SQL);
  db.exec("CREATE INDEX IF NOT EXISTS idx_projects_user ON projects(user_id)");
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_path ON projects(path)",
  );
  db.exec("CREATE INDEX IF NOT EXISTS idx_projects_created ON projects(created_at)");
  return true;
}

function slugify(name) {
  const raw = String(name == null ? "" : name).trim().toLowerCase();
  const cleaned = raw
    // Keep ASCII letters/digits and Bengali letters so a Bengali project name
    // still produces a stable directory slug.
    .replace(/[^a-z0-9\u0980-\u09ff]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (cleaned || "project").slice(0, 48);
}

function insideRoot(target) {
  const root = projectsRoot();
  const rel = path.relative(root, path.resolve(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve a new project directory. A name gets a unique slug under the root;
 * an explicit path must already be inside the root.
 */
function resolvePath(name, explicitPath) {
  const root = projectsRoot();
  if (explicitPath) {
    const target = path.resolve(String(explicitPath));
    if (!insideRoot(target)) {
      throw new Error("Project path must stay inside " + root);
    }
    return target;
  }
  const slug = slugify(name);
  let target = path.join(root, slug);
  let n = 2;
  while (fs.existsSync(target)) {
    target = path.join(root, slug + "-" + n);
    n += 1;
  }
  return target;
}

function scaffold(target, row) {
  fs.mkdirSync(target, { recursive: true });
  const metaDir = path.join(target, ".zombie");
  fs.mkdirSync(metaDir, { recursive: true });
  const meta = {
    id: row.id,
    name: row.name,
    user_id: row.user_id,
    created_at: row.created_at,
  };
  fs.writeFileSync(
    path.join(metaDir, "project.json"),
    JSON.stringify(meta, null, 2) + "\n",
    "utf8",
  );
}

function create(db, input) {
  if (!db) throw new Error("database unavailable");
  const name = String((input && input.name) || "").trim();
  if (!name) throw new Error("Project name is required");
  if (name.length > 120) throw new Error("Project name is too long (max 120)");
  const userId = Number((input && input.user_id) || 0) || 0;
  const target = resolvePath(name, input && input.path);
  const alreadyRegistered = getByPath(db, target);
  if (alreadyRegistered) {
    throw new Error("A project is already registered at " + target);
  }
  const existed = fs.existsSync(target);
  const now = Date.now();
  const row = {
    id: crypto.randomUUID(),
    user_id: userId,
    name,
    slug: path.basename(target),
    path: target,
    description: String((input && input.description) || "").trim(),
    status: "active",
    created_at: now,
    updated_at: now,
  };
  scaffold(target, row);
  try {
    db.prepare(
      `INSERT INTO projects (id, user_id, name, slug, path, description, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.user_id,
      row.name,
      row.slug,
      row.path,
      row.description,
      row.status,
      row.created_at,
      row.updated_at,
    );
  } catch (e) {
    // A failed insert must not leave an orphan directory behind, and must
    // never delete a directory that already existed before this call.
    try {
      if (!existed && fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    } catch (_) {
      /* the directory is advisory; the row is the truth */
    }
    if (/UNIQUE/i.test(String(e && e.message))) {
      throw new Error("A project is already registered at " + target);
    }
    throw e;
  }
  return get(db, row.id);
}

function get(db, id) {
  if (!db || !id) return null;
  return (
    db
      .prepare(
        `SELECT p.*, u.name AS owner_name
           FROM projects p
           LEFT JOIN users u ON u.id = p.user_id
          WHERE p.id = ?`,
      )
      .get(String(id)) || null
  );
}

function getByPath(db, dir) {
  if (!db || !dir) return null;
  return (
    db
      .prepare("SELECT * FROM projects WHERE path = ?")
      .get(path.resolve(String(dir))) || null
  );
}

function list(db, opts) {
  if (!db) return [];
  const o = opts || {};
  const rows = o.isAdmin
    ? db
        .prepare(
          `SELECT p.*, u.name AS owner_name
             FROM projects p
             LEFT JOIN users u ON u.id = p.user_id
            ORDER BY p.created_at DESC`,
        )
        .all()
    : db
        .prepare(
          `SELECT p.*, u.name AS owner_name
             FROM projects p
             LEFT JOIN users u ON u.id = p.user_id
            WHERE p.user_id = ?
            ORDER BY p.created_at DESC`,
        )
        .all(Number(o.userId) || 0);
  return rows;
}

function remove(db, id) {
  if (!db || !id) return false;
  const row = get(db, id);
  if (!row) return false;
  db.prepare("DELETE FROM projects WHERE id = ?").run(String(id));
  return true;
}

function count(db) {
  if (!db) return 0;
  return (db.prepare("SELECT COUNT(*) AS c FROM projects").get() || {}).c || 0;
}

module.exports = {
  ensureSchema,
  create,
  get,
  getByPath,
  list,
  remove,
  count,
  slugify,
  resolvePath,
  projectsRoot,
  CREATE_SQL,
};
