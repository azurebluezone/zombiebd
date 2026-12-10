"use strict";

/**
 * lib/admin-projects.js — the projects API.
 *
 * Routes (admin credential + panel cookie, or a user API key):
 *   GET    /api/projects            list visible projects
 *   POST   /api/projects            create a project for the caller (admin may
 *                                   assign any user via user_id)
 *   GET    /api/projects/{id}       one project
 *   DELETE /api/projects/{id}       remove the row (files stay on disk)
 *
 * /api/admin/projects is an alias for the panel. The module owns no socket and
 * loads no UI file; api.js supplies auth, DB and response helpers through ctx.
 */

const projectsStore = require("./projects-store.js");

const MAX_PROJECTS = 500;

function normalize(url) {
  const raw = String(url || "");
  return raw.startsWith("/api/admin/projects")
    ? raw.replace("/api/admin/projects", "/api/projects")
    : raw;
}

function isProjectsRoute(url, method) {
  const u = normalize(url);
  if (u === "/api/projects" && (method === "GET" || method === "POST")) {
    return true;
  }
  if (u.startsWith("/api/projects/")) {
    const id = u.slice("/api/projects/".length);
    if (!id || id.includes("/")) return false;
    return method === "GET" || method === "DELETE";
  }
  return false;
}

async function readJson(ctx, req, res) {
  const body = await ctx.readBody(req);
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch (_) {
    ctx.jsonResponse(res, 400, { ok: false, error: "Invalid JSON" });
    return null;
  }
}

/** Admin (credential + panel cookie) or a portal user (API key). */
function actor(ctx, req) {
  try {
    if (ctx.adminAuthorized(req)) return { admin: true, userId: 0, name: "admin" };
  } catch (_) {
    /* fall through to the user check */
  }
  try {
    const u =
      typeof ctx.authFromRequest === "function" ? ctx.authFromRequest(req) : null;
    if (u && u.ok === true && u.user) {
      return {
        admin: false,
        userId: Number(u.user.id) || 0,
        name: u.user.name || "user",
      };
    }
  } catch (_) {
    /* unauthenticated */
  }
  return null;
}

function visibleProject(row, who) {
  return Boolean(row) && (who.admin || Number(row.user_id) === Number(who.userId));
}

async function handle(ctx, req, res, url, method) {
  if (!isProjectsRoute(url, method)) return false;
  const u = normalize(url);

  const who = actor(ctx, req);
  if (!who) {
    ctx.jsonResponse(res, 401, {
      ok: false,
      error: "Unauthorized: admin credential with panel session, or a user API key",
    });
    return true;
  }
  const db = ctx.db;
  if (!db) {
    ctx.jsonResponse(res, 503, { ok: false, error: "sqlite unavailable" });
    return true;
  }

  // ─── Create ────────────────────────────────────────────────
  if (u === "/api/projects" && method === "POST") {
    const body = await readJson(ctx, req, res);
    if (body === null) return true;
    const requestedOwner = Number(body.user_id || 0) || 0;
    const userId = who.admin ? requestedOwner : who.userId;
    if (!userId && !who.admin) {
      ctx.jsonResponse(res, 400, {
        ok: false,
        error: "Your account has no user id; ask an admin to create the project",
      });
      return true;
    }
    if (userId > 0) {
      const owner = db.prepare("SELECT id FROM users WHERE id = ?").get(userId);
      if (!owner) {
        ctx.jsonResponse(res, 400, { ok: false, error: "Unknown user_id: " + userId });
        return true;
      }
    }
    if (projectsStore.count(db) >= MAX_PROJECTS) {
      ctx.jsonResponse(res, 409, {
        ok: false,
        error: "Project limit reached (" + MAX_PROJECTS + ")",
      });
      return true;
    }
    try {
      // body.name || who.name : when a signed-in user creates a project
      // without a name, the row is created under that user's own name, and
      // projectsStore.create() generates the project id.
      let name = String(body.name || "").trim();
      if (!name && !who.admin) name = String(who.name || "").trim();
      const row = projectsStore.create(db, {
        name,
        description: body.description,
        user_id: userId,
        path: body.path,
      });
      ctx.log("INFO", "PROJECT_CREATED", {
        id: row.id,
        name: row.name,
        path: row.path,
        user_id: row.user_id,
        by: who.admin ? "admin" : who.name,
      });
      ctx.jsonResponse(res, 201, { ok: true, project: row });
    } catch (e) {
      ctx.log("WARN", "PROJECT_CREATE_FAILED", {
        name: String(body.name || ""),
        error: e.message,
        by: who.admin ? "admin" : who.name,
      });
      const conflict = /already registered|UNIQUE/i.test(String(e.message));
      ctx.jsonResponse(res, conflict ? 409 : 400, {
        ok: false,
        error: e.message,
      });
    }
    return true;
  }

  // ─── List ─────────────────────────────────────────────────
  if (u === "/api/projects" && method === "GET") {
    const rows = projectsStore.list(db, { isAdmin: who.admin, userId: who.userId });
    ctx.log("INFO", "PROJECT_LISTED", {
      count: rows.length,
      scope: who.admin ? "all" : "user:" + who.userId,
    });
    ctx.jsonResponse(res, 200, {
      ok: true,
      projects: rows,
      root: projectsStore.projectsRoot(),
      count: rows.length,
    });
    return true;
  }

  // ─── One / delete ─────────────────────────────────────────
  const id = decodeURIComponent(u.slice("/api/projects/".length));
  const row = projectsStore.get(db, id);
  if (!row) {
    ctx.jsonResponse(res, 404, { ok: false, error: "Project not found" });
    return true;
  }
  if (!visibleProject(row, who)) {
    ctx.log("WARN", "PROJECT_DENIED", { id, by: who.name });
    ctx.jsonResponse(res, 403, { ok: false, error: "Project belongs to another user" });
    return true;
  }

  if (method === "GET") {
    ctx.jsonResponse(res, 200, { ok: true, project: row });
    return true;
  }

  projectsStore.remove(db, id);
  ctx.log("INFO", "PROJECT_DELETED", {
    id: row.id,
    name: row.name,
    path: row.path,
    by: who.admin ? "admin" : who.name,
    files_kept: true,
  });
  ctx.jsonResponse(res, 200, { ok: true, id: row.id, files_kept: true });
  return true;
}

module.exports = { handle, isProjectsRoute, normalize, MAX_PROJECTS };
