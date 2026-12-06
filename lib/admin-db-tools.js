"use strict";

/**
 * lib/admin-db-tools.js — separate admin database module.
 *
 * Scope: read-only table browsing, JSON export, JSON import (upsert into
 * allow-listed tables) and a binary backup copy of models.db. The module
 * never touches routing, providers or the request path: the main API server
 * mounts it behind the same admin credential + panel session and nothing
 * else changes. File writes are confined to DATA_DIR/backups.
 *
 * Routes (admin credential + panel session required)
 *   GET  /api/admin/db/info        — db path, size, table count
 *   GET  /api/admin/db/tables      — table names + row counts
 *   GET  /api/admin/db/table       — ?name=&limit=&offset=&q= rows + columns
 *   GET  /api/admin/db/export      — ?table=<name> or all tables as JSON
 *   GET  /api/admin/db/backups     — backup files in DATA_DIR/backups
 *   GET  /api/admin/db/backup      — ?file=<name> download one backup
 *   POST /api/admin/db/backup      — create a new backup
 *   POST /api/admin/db/import      — {tables:{name:[rows]}} upsert
 */

const fs = require("fs");
const path = require("path");

const EXPORT_ROW_CAP = 50000;
const PAGE_MAX = 500;
const IDENT_RE = /^[A-Za-z0-9_]+$/;

function isRoute(url, method) {
  if (!url.startsWith("/api/admin/db")) return false;
  return method === "GET" || method === "POST";
}

function query(req, key) {
  try {
    return new URL(req.url, "http://localhost").searchParams.get(key) || "";
  } catch (_) {
    return "";
  }
}

function quoteIdent(name) {
  if (!IDENT_RE.test(String(name || ""))) {
    throw new Error("unsafe identifier: " + name);
  }
  return '"' + name + '"';
}

function listTableNames(db) {
  return db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
    )
    .all()
    .map((r) => r.name)
    .filter((name) => IDENT_RE.test(name));
}

function tableInfo(db, name) {
  const cols = db
    .prepare("PRAGMA table_info(" + quoteIdent(name) + ")")
    .all();
  return cols.map((c) => ({
    name: c.name,
    type: c.type || "",
    notnull: !!c.notnull,
    pk: !!c.pk,
  }));
}

function tableExists(db, name) {
  return listTableNames(db).includes(name);
}

function readJson(ctx, req, res) {
  return ctx.readBody(req).then((body) => {
    try {
      return { ok: true, value: JSON.parse(body) };
    } catch (_) {
      ctx.jsonResponse(res, 400, { ok: false, error: "Invalid JSON" });
      return { ok: false };
    }
  });
}

function backupDir(ctx) {
  return path.join(ctx.dataDir, "backups");
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function createBackup(ctx) {
  const dir = backupDir(ctx);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "models-" + stamp() + ".db");
  try {
    ctx.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (_) {
    /* non-WAL databases are fine */
  }
  fs.copyFileSync(ctx.dbPath, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch (_) {
    /* best effort */
  }
  return file;
}

function listBackups(ctx) {
  const dir = backupDir(ctx);
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => /^models-.*\.db$/.test(name))
      .map((name) => {
        const file = path.join(dir, name);
        const stat = fs.statSync(file);
        return { name, bytes: stat.size, created_at: stat.mtimeMs };
      })
      .sort((a, b) => b.created_at - a.created_at);
  } catch (_) {
    return [];
  }
}

function exportTable(db, name, cap) {
  if (!tableExists(db, name)) return null;
  const rows = db
    .prepare(
      "SELECT * FROM " + quoteIdent(name) + " LIMIT " + (cap || EXPORT_ROW_CAP),
    )
    .all();
  return { columns: tableInfo(db, name), rows };
}

function importRows(ctx, table, rows) {
  if (!tableExists(ctx.db, table)) {
    return { ok: false, error: "Unknown table: " + table };
  }
  if (!Array.isArray(rows)) {
    return { ok: false, error: "rows must be an array for table " + table };
  }
  const columns = tableInfo(ctx.db, table).map((c) => c.name);
  let inserted = 0;
  let skipped = 0;
  ctx.db.exec("BEGIN");
  try {
    for (const row of rows) {
      if (!row || typeof row !== "object") {
        skipped++;
        continue;
      }
      const use = columns.filter((c) =>
        Object.prototype.hasOwnProperty.call(row, c),
      );
      if (!use.length) {
        skipped++;
        continue;
      }
      const placeholders = use.map(() => "?").join(",");
      const sql =
        "INSERT OR REPLACE INTO " +
        quoteIdent(table) +
        " (" +
        use.map(quoteIdent).join(",") +
        ") VALUES (" +
        placeholders +
        ")";
      try {
        ctx.db
          .prepare(sql)
          .run(...use.map((c) => normaliseValue(row[c])));
        inserted++;
      } catch (_) {
        skipped++;
      }
    }
    ctx.db.exec("COMMIT");
  } catch (e) {
    try {
      ctx.db.exec("ROLLBACK");
    } catch (_) {
      /* already rolled back */
    }
    return { ok: false, error: "import failed: " + e.message };
  }
  return { ok: true, table, inserted, skipped };
}

function normaliseValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "object") return JSON.stringify(value);
  return value;
}

function sendJsonFile(res, filename, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Disposition": 'attachment; filename="' + filename + '"',
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function handle(ctx, req, res, url, method) {
  if (!isRoute(url, method)) return false;

  if (!ctx.adminAuthorized(req)) {
    ctx.jsonResponse(res, 401, {
      ok: false,
      error: "Unauthorized: ADMIN_TOKEN and panel session required",
    });
    return true;
  }
  if (!ctx.db || !ctx.dbPath) {
    ctx.jsonResponse(res, 503, { ok: false, error: "sqlite unavailable" });
    return true;
  }

  try {
    if (url === "/api/admin/db/info" && method === "GET") {
      const stat = fs.statSync(ctx.dbPath);
      ctx.jsonResponse(res, 200, {
        ok: true,
        path: ctx.dbPath,
        bytes: stat.size,
        modified_at: stat.mtimeMs,
        tables: listTableNames(ctx.db).length,
        backups: listBackups(ctx).length,
      });
      return true;
    }

    if (url === "/api/admin/db/tables" && method === "GET") {
      const tables = listTableNames(ctx.db).map((name) => {
        let rows = 0;
        try {
          rows = ctx.db
            .prepare("SELECT COUNT(*) AS c FROM " + quoteIdent(name))
            .get().c;
        } catch (_) {
          rows = 0;
        }
        return { name, rows, columns: tableInfo(ctx.db, name).length };
      });
      ctx.jsonResponse(res, 200, { ok: true, count: tables.length, tables });
      return true;
    }

    if (url === "/api/admin/db/table" && method === "GET") {
      const name = query(req, "name");
      if (!tableExists(ctx.db, name)) {
        ctx.jsonResponse(res, 404, {
          ok: false,
          error: "Unknown table: " + (name || "(none)"),
        });
        return true;
      }
      const limit = Math.min(
        PAGE_MAX,
        Math.max(1, parseInt(query(req, "limit") || "50", 10) || 50),
      );
      const offset = Math.max(0, parseInt(query(req, "offset") || "0", 10) || 0);
      const q = query(req, "q").trim();
      const columns = tableInfo(ctx.db, name);
      const where = q
        ? " WHERE " +
          columns
            .map((c) => "CAST(" + quoteIdent(c.name) + " AS TEXT) LIKE ?")
            .join(" OR ")
        : "";
      const params = q ? columns.map(() => "%" + q + "%") : [];
      const total = ctx.db
        .prepare(
          "SELECT COUNT(*) AS c FROM " + quoteIdent(name) + where,
        )
        .get(...params).c;
      const rows = ctx.db
        .prepare(
          "SELECT * FROM " +
            quoteIdent(name) +
            where +
            " LIMIT " +
            limit +
            " OFFSET " +
            offset,
        )
        .all(...params);
      ctx.jsonResponse(res, 200, {
        ok: true,
        table: name,
        columns,
        total,
        limit,
        offset,
        rows,
      });
      return true;
    }

    if (url === "/api/admin/db/export" && method === "GET") {
      const only = query(req, "table");
      const tables = only ? [only] : listTableNames(ctx.db);
      const payload = { exported_at: Date.now(), source: "models.db", tables: {} };
      for (const name of tables) {
        const data = exportTable(ctx.db, name, EXPORT_ROW_CAP);
        if (data) payload.tables[name] = data;
      }
      if (only && !payload.tables[only]) {
        ctx.jsonResponse(res, 404, {
          ok: false,
          error: "Unknown table: " + only,
        });
        return true;
      }
      sendJsonFile(
        res,
        "zombiecoder-db-" + (only || "all") + "-" + stamp() + ".json",
        payload,
      );
      ctx.log("INFO", "ADMIN_DB_EXPORT", {
        tables: Object.keys(payload.tables).length,
        only: only || null,
      });
      return true;
    }

    if (url === "/api/admin/db/backups" && method === "GET") {
      ctx.jsonResponse(res, 200, {
        ok: true,
        dir: backupDir(ctx),
        backups: listBackups(ctx),
      });
      return true;
    }

    if (url === "/api/admin/db/backup" && method === "GET") {
      const name = path.basename(query(req, "file"));
      const file = path.join(backupDir(ctx), name);
      if (!/^models-.*\.db$/.test(name) || !fs.existsSync(file)) {
        ctx.jsonResponse(res, 404, { ok: false, error: "Backup not found" });
        return true;
      }
      const stat = fs.statSync(file);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": 'attachment; filename="' + name + '"',
        "Content-Length": stat.size,
        "Cache-Control": "no-store",
      });
      fs.createReadStream(file).pipe(res);
      return true;
    }

    if (url === "/api/admin/db/backup" && method === "POST") {
      const file = createBackup(ctx);
      const stat = fs.statSync(file);
      ctx.log("INFO", "ADMIN_DB_BACKUP", {
        file: path.basename(file),
        bytes: stat.size,
      });
      ctx.jsonResponse(res, 200, {
        ok: true,
        file: path.basename(file),
        bytes: stat.size,
        backups: listBackups(ctx),
      });
      return true;
    }

    if (url === "/api/admin/db/import" && method === "POST") {
      const parsed = await readJson(ctx, req, res);
      if (!parsed.ok) return true;
      const body = parsed.value || {};
      const tables = body.tables && typeof body.tables === "object" ? body.tables : null;
      if (!tables) {
        ctx.jsonResponse(res, 400, {
          ok: false,
          error: "Body must be {tables:{name:[rows]}} (use an export file)",
        });
        return true;
      }
      const results = {};
      let inserted = 0;
      let safetyBackup = "";
      try {
        safetyBackup = path.basename(createBackup(ctx));
      } catch (e) {
        ctx.log("WARN", "ADMIN_DB_IMPORT_BACKUP_FAIL", { error: e.message });
      }
      for (const [name, rows] of Object.entries(tables)) {
        const result = importRows(ctx, name, rows);
        results[name] = result;
        if (result.ok) inserted += result.inserted;
      }
      ctx.log("INFO", "ADMIN_DB_IMPORT", {
        tables: Object.keys(tables).length,
        inserted,
      });
      ctx.jsonResponse(res, 200, {
        ok: Object.values(results).every((r) => r.ok),
        inserted,
        safetyBackup: safetyBackup || null,
        results,
      });
      return true;
    }

    ctx.jsonResponse(res, 404, { ok: false, error: "Unknown db route" });
    return true;
  } catch (e) {
    ctx.log("WARN", "ADMIN_DB_TOOLS_FAIL", { url, error: e.message });
    ctx.jsonResponse(res, 500, { ok: false, error: e.message });
    return true;
  }
}

module.exports = { handle, isRoute };
