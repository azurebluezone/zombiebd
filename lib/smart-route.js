"use strict";

/**
 * lib/smart-route.js — Smart Route group registry (routing subsystem).
 *
 * The admin panel is UI only. This module owns the persisted routing groups:
 * an ordered list of provider/model selections plus one default group. The
 * gateway turns a group into the virtual model "auto" (or "auto:<id>" for a
 * non-default group) and tries the selected models in order until one answers.
 *
 * It is deliberately NOT named admin-*: it is routing policy, not panel UI.
 *
 * Routes (mounted by api.js, admin credential + panel session required):
 *   GET  /api/admin/routing            → groups + default group
 *   POST /api/admin/routing            → save | toggle | delete | default
 *
 * Exports: handle, isRoute, ensureSchema, listGroups, getGroup, defaultGroup,
 *          hasDefault, isSmartRouteModel, SMART_ROUTE_MODEL.
 */

const SMART_ROUTE_MODEL = "auto";
const ALIASES = new Set([SMART_ROUTE_MODEL, "smart-route"]);

const ROUTE = "/api/admin/routing";

function isRoute(url, method) {
  return url === ROUTE && (method === "GET" || method === "POST");
}

function isSmartRouteModel(model) {
  const value = String(model || "").trim().toLowerCase();
  if (ALIASES.has(value)) return true;
  return /^auto:\d+$/.test(value);
}

function groupIdOf(model) {
  const match = /^auto:(\d+)$/.exec(String(model || "").trim().toLowerCase());
  return match ? Number(match[1]) : null;
}

function ensureSchema(db) {
  if (!db) return false;
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      models TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_model_groups_default
      ON model_groups(is_default, enabled);
  `);
  return true;
}

function parseModels(raw) {
  try {
    const value = JSON.parse(raw || "[]");
    return Array.isArray(value) ? value : [];
  } catch (_) {
    return [];
  }
}

// Accept ["provider::name"] or [{provider, model|name}] and keep click order.
function normalizeSelection(list) {
  const out = [];
  const seen = new Set();
  for (const entry of Array.isArray(list) ? list : []) {
    let provider = "";
    let model = "";
    if (typeof entry === "string") {
      const at = entry.indexOf("::");
      if (at > 0) {
        provider = entry.slice(0, at).trim();
        model = entry.slice(at + 2).trim();
      }
    } else if (entry && typeof entry === "object") {
      provider = String(entry.provider || "").trim();
      model = String(entry.model || entry.name || "").trim();
    }
    const key = provider + "::" + model;
    if (!provider || !model || seen.has(key)) continue;
    seen.add(key);
    out.push({ provider, model });
  }
  return out;
}

function rowToGroup(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    name: row.name,
    models: normalizeSelection(parseModels(row.models)),
    enabled: Number(row.enabled) !== 0,
    isDefault: Number(row.is_default) === 1,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function listGroups(db) {
  if (!db) return [];
  ensureSchema(db);
  return db
    .prepare(
      "SELECT id, name, models, enabled, is_default, created_at, updated_at " +
        "FROM model_groups ORDER BY is_default DESC, id ASC",
    )
    .all()
    .map(rowToGroup);
}

function defaultGroup(db) {
  if (!db) return null;
  ensureSchema(db);
  const row =
    db
      .prepare(
        "SELECT id, name, models, enabled, is_default, created_at, updated_at " +
          "FROM model_groups WHERE enabled = 1 AND is_default = 1 ORDER BY id ASC LIMIT 1",
      )
      .get() ||
    db
      .prepare(
        "SELECT id, name, models, enabled, is_default, created_at, updated_at " +
          "FROM model_groups WHERE enabled = 1 ORDER BY id ASC LIMIT 1",
      )
      .get();
  return rowToGroup(row);
}

function hasDefault(db) {
  const group = defaultGroup(db);
  return Boolean(group && group.models.length);
}

function getGroup(db, model) {
  if (!db || !isSmartRouteModel(model)) return null;
  ensureSchema(db);
  const id = groupIdOf(model);
  if (id != null) {
    const row = db
      .prepare(
        "SELECT id, name, models, enabled, is_default, created_at, updated_at " +
          "FROM model_groups WHERE id = ? AND enabled = 1",
      )
      .get(id);
    return rowToGroup(row);
  }
  return defaultGroup(db);
}

function virtualName(group, defaultId) {
  if (!group) return SMART_ROUTE_MODEL;
  return Number(group.id) === Number(defaultId)
    ? SMART_ROUTE_MODEL
    : "auto:" + group.id;
}

function groupView(db, group) {
  const fallback = defaultGroup(db);
  return Object.assign({}, group, {
    virtualModel: virtualName(group, fallback && fallback.id),
    modelCount: group.models.length,
  });
}

// One row per group is the authoritative bridge between the DB group id and
// the model ids a client may request. The canonical id always contains the
// numeric id ("auto:<id>"); the default group additionally keeps the stable
// "auto" alias. Nothing here is provider-specific or hardcoded per model.
function modelEntries(db, options) {
  const opts = options || {};
  const includeDisabled = opts.includeDisabled === true;
  const fallback = defaultGroup(db);
  const defaultId = fallback ? Number(fallback.id) : null;
  const entries = [];
  for (const group of listGroups(db)) {
    if (!includeDisabled && (!group.enabled || !group.models.length)) continue;
    const canonical = "auto:" + group.id;
    const isDefault = Number(group.id) === defaultId;
    const alias = isDefault ? SMART_ROUTE_MODEL : "";
    entries.push({
      id: alias || canonical,
      alias: alias || null,
      canonical,
      group,
    });
  }
  return entries;
}

function setGroupEnabled(db, groupId, enabled) {
  if (!db) return false;
  ensureSchema(db);
  const id = Number(groupId);
  if (!Number.isFinite(id) || id <= 0) return false;
  const row = db
    .prepare("SELECT id, is_default FROM model_groups WHERE id = ?")
    .get(id);
  if (!row) return false;
  db.prepare("UPDATE model_groups SET enabled = ?, updated_at = ? WHERE id = ?").run(
    enabled ? 1 : 0,
    Date.now(),
    id,
  );
  if (!enabled && Number(row.is_default) === 1) promoteDefault(db);
  return true;
}

function clearDefault(db) {
  db.prepare("UPDATE model_groups SET is_default = 0 WHERE is_default = 1").run();
}

function promoteDefault(db) {
  const next = db
    .prepare(
      "SELECT id FROM model_groups WHERE enabled = 1 ORDER BY id ASC LIMIT 1",
    )
    .get();
  if (!next) return;
  db.prepare("UPDATE model_groups SET is_default = 1 WHERE id = ?").run(next.id);
}

function validateSelection(db, models) {
  const missing = [];
  const check = db.prepare(
    "SELECT 1 AS ok FROM models WHERE provider = ? AND (name = ? OR api_model = ?) LIMIT 1",
  );
  for (const entry of models) {
    if (!check.get(entry.provider, entry.model, entry.model)) {
      missing.push(entry.provider + "::" + entry.model);
    }
  }
  return missing;
}

function json(ctx, res, status, payload) {
  ctx.jsonResponse(res, status, payload);
}

async function readJson(ctx, req, res) {
  const body = await ctx.readBody(req);
  try {
    return { ok: true, value: JSON.parse(body || "{}") };
  } catch (_) {
    json(ctx, res, 400, { ok: false, error: "Invalid JSON" });
    return { ok: false };
  }
}

async function handle(ctx, req, res, url, method) {
  if (!isRoute(url, method)) return false;

  if (!ctx.adminAuthorized(req)) {
    json(ctx, res, 401, {
      error: "Unauthorized: ADMIN_TOKEN and panel session required",
    });
    return true;
  }

  const db = ctx.db;
  if (!db) {
    json(ctx, res, 503, { ok: false, error: "sqlite unavailable" });
    return true;
  }
  ensureSchema(db);

  if (method === "GET") {
    const groups = listGroups(db).map((group) => groupView(db, group));
    const fallback = defaultGroup(db);
    json(ctx, res, 200, {
      ok: true,
      virtualModel: SMART_ROUTE_MODEL,
      defaultGroupId: fallback ? fallback.id : null,
      groups,
    });
    return true;
  }

  const parsed = await readJson(ctx, req, res);
  if (!parsed.ok) return true;
  const body = parsed.value || {};
  const action = String(body.action || "save").toLowerCase();

  if (action === "save") {
    const models = normalizeSelection(body.models);
    if (!models.length) {
      json(ctx, res, 400, {
        ok: false,
        error: "Select at least one model for the group",
      });
      return true;
    }
    const missing = validateSelection(db, models);
    if (missing.length) {
      json(ctx, res, 400, {
        ok: false,
        error: "Model is not in the stored catalog: " + missing.join(", "),
        missing,
      });
      return true;
    }
    const requestedId = Number(body.id) || null;
    const now = Date.now();
    const name = String(body.name || "").trim() || "Auto Group " + (requestedId || "");
    let id = requestedId;
    if (id) {
      const existing = db
        .prepare("SELECT id FROM model_groups WHERE id = ?")
        .get(id);
      if (!existing) {
        json(ctx, res, 404, { ok: false, error: "Group not found: " + id });
        return true;
      }
      db.prepare(
        "UPDATE model_groups SET name = ?, models = ?, enabled = ?, updated_at = ? WHERE id = ?",
      ).run(
        name,
        JSON.stringify(models),
        body.enabled === false ? 0 : 1,
        now,
        id,
      );
    } else {
      const result = db
        .prepare(
          "INSERT INTO model_groups (name, models, enabled, is_default, created_at, updated_at) " +
            "VALUES (?, ?, ?, 0, ?, ?)",
        )
        .run(name, JSON.stringify(models), body.enabled === false ? 0 : 1, now, now);
      id = Number(result.lastInsertRowid);
    }
    const isFirst = !db.prepare("SELECT id FROM model_groups WHERE is_default = 1").get();
    if (body.isDefault === true || isFirst) {
      clearDefault(db);
      db.prepare("UPDATE model_groups SET is_default = 1 WHERE id = ?").run(id);
    }
    const group = getGroup(db, "auto:" + id);
    ctx.log("INFO", "SMART_ROUTE_SAVE", {
      id,
      models: models.length,
      default: body.isDefault === true || isFirst,
    });
    json(ctx, res, 200, {
      ok: true,
      group: groupView(db, group),
      groups: listGroups(db).map((entry) => groupView(db, entry)),
    });
    return true;
  }

  const id = Number(body.id) || 0;
  if (!id) {
    json(ctx, res, 400, { ok: false, error: "id is required" });
    return true;
  }
  const row = db.prepare("SELECT id, is_default FROM model_groups WHERE id = ?").get(id);
  if (!row) {
    json(ctx, res, 404, { ok: false, error: "Group not found: " + id });
    return true;
  }

  if (action === "toggle") {
    const enabled = body.enabled === false ? 0 : 1;
    db.prepare("UPDATE model_groups SET enabled = ?, updated_at = ? WHERE id = ?").run(
      enabled,
      Date.now(),
      id,
    );
    if (!enabled && Number(row.is_default) === 1) promoteDefault(db);
    ctx.log("INFO", "SMART_ROUTE_TOGGLE", { id, enabled: !!enabled });
  } else if (action === "delete") {
    db.prepare("DELETE FROM model_groups WHERE id = ?").run(id);
    if (Number(row.is_default) === 1) promoteDefault(db);
    ctx.log("INFO", "SMART_ROUTE_DELETE", { id });
  } else if (action === "default") {
    clearDefault(db);
    db.prepare("UPDATE model_groups SET is_default = 1, enabled = 1, updated_at = ? WHERE id = ?").run(
      Date.now(),
      id,
    );
    ctx.log("INFO", "SMART_ROUTE_DEFAULT", { id });
  } else {
    json(ctx, res, 400, { ok: false, error: "Unknown action: " + action });
    return true;
  }

  if (ctx.clearAgentModelCache) ctx.clearAgentModelCache();
  json(ctx, res, 200, {
    ok: true,
    groups: listGroups(db).map((group) => groupView(db, group)),
    defaultGroupId: (defaultGroup(db) || {}).id || null,
  });
  return true;
}

module.exports = {
  handle,
  isRoute,
  ensureSchema,
  listGroups,
  modelEntries,
  setGroupEnabled,
  getGroup,
  defaultGroup,
  hasDefault,
  isSmartRouteModel,
  SMART_ROUTE_MODEL,
};
