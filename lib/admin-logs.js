"use strict";

/**
 * lib/admin-logs.js — runtime log rack and per-request trace (admin only).
 *
 * Scope: read-only visibility. The module never writes and never touches the
 * request path; api.js mounts it behind the same admin credential + panel
 * session as the other admin modules.
 *
 * Routes (admin credential + panel session required)
 *   GET /api/admin/logs
 *       ?limit=&status=ok|fail&level=&q=&req=&since=
 *       Returns { requests, logs, stats }:
 *         requests — request_log rows (authoritative per-request outcome)
 *         logs     — bounded tail of logs/zc.jsonl (runtime events)
 *   GET /api/admin/logs/trace?req=<id>
 *       Returns every request_log row and runtime line carrying that id.
 *
 * Sources are the real files/DB the running gateway already writes. The log
 * file is read as a bounded tail so a multi-megabyte journal never blocks the
 * event loop for a page refresh.
 */

const fs = require("fs");
const path = require("path");

const ROUTE = "/api/admin/logs";
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;
const TRACE_LIMIT = 500;
const TAIL_BYTES = 2 * 1024 * 1024;
const MAX_REQ_ID = 128;

function isRoute(url, method) {
  if (method !== "GET") return false;
  return url === ROUTE || url === ROUTE + "/trace";
}

function query(req, key) {
  try {
    return new URL(req.url, "http://localhost").searchParams.get(key) || "";
  } catch (_) {
    return "";
  }
}

function intParam(value, fallback, max) {
  const parsed = parseInt(String(value || ""), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, max);
}

function sinceParam(value) {
  const raw = String(value || "").trim();
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) return parseInt(raw, 10);
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function logPath(ctx) {
  if (ctx && ctx.logFile) return ctx.logFile;
  const dir = (ctx && ctx.logDir) || path.join(process.cwd(), "logs");
  return path.join(dir, "zc.jsonl");
}

/**
 * Read the last maxBytes of a file and return whole lines (oldest first).
 * The first line is dropped when the read started mid-file, because a partial
 * JSON line would otherwise be reported as a corrupt entry.
 */
function readTail(file, maxBytes) {
  let fd;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0) {
      return { lines: [], truncated: false, bytes: 0, size: 0 };
    }
    const start = Math.max(0, stat.size - maxBytes);
    const length = stat.size - start;
    const buffer = Buffer.alloc(length);
    fd = fs.openSync(file, "r");
    fs.readSync(fd, buffer, 0, length, start);
    let text = buffer.toString("utf8");
    if (start > 0) {
      const newline = text.indexOf("\n");
      text = newline >= 0 ? text.slice(newline + 1) : "";
    }
    const lines = text.split("\n").filter((line) => line.trim().length > 0);
    return { lines, truncated: start > 0, bytes: length, size: stat.size };
  } catch (_) {
    return { lines: [], truncated: false, bytes: 0, size: 0 };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (_) {
        /* already closed */
      }
    }
  }
}

function entryOk(record) {
  if (record.status !== undefined && record.status !== null) {
    const status = Number(record.status);
    if (Number.isFinite(status)) return status < 400;
  }
  if (record.ok !== undefined) {
    return record.ok === true || record.ok === 1 || record.ok === "true";
  }
  if (record.level === "ERROR") return false;
  return true;
}

function entryTs(record) {
  const parsed = Date.parse(record.ts || "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function runtimeEntries(ctx, options) {
  const tail = readTail(logPath(ctx), TAIL_BYTES);
  const out = [];
  for (let i = tail.lines.length - 1; i >= 0 && out.length < options.limit; i--) {
    let record;
    try {
      record = JSON.parse(tail.lines[i]);
    } catch (_) {
      continue; // a torn line from a concurrent write is skipped, not fatal
    }
    if (!record || typeof record !== "object") continue;
    const tsMs = entryTs(record);
    if (options.since > 0 && tsMs > 0 && tsMs < options.since) break;
    const ok = entryOk(record);
    if (options.status === "ok" && !ok) continue;
    if (options.status === "fail" && ok) continue;
    if (options.level && String(record.level || "").toUpperCase() !== options.level) continue;
    if (options.req && String(record.req_id || "") !== options.req) continue;
    if (options.q) {
      const haystack = JSON.stringify(record).toLowerCase();
      if (!haystack.includes(options.q)) continue;
    }
    out.push(Object.assign({}, record, { ok, source: "runtime" }));
  }
  return { entries: out, truncated: tail.truncated, bytes: tail.bytes, size: tail.size };
}

function requestRows(ctx, options) {
  const db = ctx && ctx.db;
  if (!db) return [];
  try {
    const where = [];
    const params = [];
    if (options.since > 0) {
      where.push("ts >= ?");
      params.push(options.since);
    }
    if (options.req) {
      where.push("req_id = ?");
      params.push(options.req);
    }
    const sql =
      "SELECT * FROM request_log" +
      (where.length ? " WHERE " + where.join(" AND ") : "") +
      " ORDER BY id DESC LIMIT ?";
    params.push(options.limit);
    const rows = db.prepare(sql).all(...params);
    const out = [];
    for (const row of rows) {
      const ok = row.ok === 1 || row.ok === true;
      if (options.status === "ok" && !ok) continue;
      if (options.status === "fail" && ok) continue;
      if (options.level && options.level !== "INFO" && options.level !== "ERROR") continue;
      if (options.level === "INFO" && !ok) continue;
      if (options.level === "ERROR" && ok) continue;
      if (options.q) {
        const haystack = JSON.stringify(row).toLowerCase();
        if (!haystack.includes(options.q)) continue;
      }
      out.push({
        id: row.id,
        ts: new Date(row.ts).toISOString(),
        ts_ms: row.ts,
        req_id: row.req_id || "",
        path: row.path || "",
        session_id: row.session_id || "",
        editor: row.editor || "",
        agent: row.agent || "",
        model: row.model || "",
        provider: row.provider || "",
        upstream_provider: row.upstream_provider || "",
        status: row.status,
        ok,
        elapsed_ms: row.elapsed_ms,
        swap_count: row.swap_count,
        domain: row.domain || "",
        tokens: row.total_tokens || 0,
        source: "request",
      });
    }
    return out;
  } catch (_) {
    // Older databases without req_id still answer the unfiltered rack.
    if (options.req) return [];
    try {
      return db
        .prepare("SELECT * FROM request_log ORDER BY id DESC LIMIT ?")
        .all(options.limit)
        .map((row) => ({
          id: row.id,
          ts: new Date(row.ts).toISOString(),
          ts_ms: row.ts,
          req_id: "",
          path: row.path || "",
          status: row.status,
          ok: row.ok === 1 || row.ok === true,
          elapsed_ms: row.elapsed_ms,
          agent: row.agent || "",
          model: row.model || "",
          provider: row.provider || "",
          tokens: row.total_tokens || 0,
          source: "request",
        }));
    } catch (_) {
      return [];
    }
  }
}

function sessionFor(ctx, sessionId) {
  if (!ctx || !ctx.db || !sessionId) return null;
  try {
    return ctx.db.prepare("SELECT * FROM session_log WHERE id = ?").get(sessionId) || null;
  } catch (_) {
    return null;
  }
}

function statsOf(requests, logs) {
  let requestsOk = 0;
  let logsFailed = 0;
  for (const row of requests) if (row.ok) requestsOk++;
  for (const entry of logs) if (!entry.ok) logsFailed++;
  return {
    requests: requests.length,
    requests_ok: requestsOk,
    requests_failed: requests.length - requestsOk,
    logs: logs.length,
    logs_failed: logsFailed,
  };
}

async function handle(ctx, req, res, url, method) {
  if (!isRoute(url, method)) return false;
  if (!ctx.adminAuthorized(req)) {
    ctx.jsonResponse(res, 401, {
      error: "Unauthorized: ADMIN_TOKEN and panel session required",
    });
    return true;
  }

  const limit = intParam(query(req, "limit"), DEFAULT_LIMIT, MAX_LIMIT);
  const status = String(query(req, "status") || "").toLowerCase();
  const level = String(query(req, "level") || "").toUpperCase();
  const q = String(query(req, "q") || "").trim().toLowerCase().slice(0, 120);
  const reqId = String(query(req, "req") || "").trim().slice(0, MAX_REQ_ID);
  const since = sinceParam(query(req, "since"));
  const options = {
    limit,
    status: status === "ok" || status === "fail" ? status : "",
    level: ["INFO", "WARN", "ERROR", "DEBUG"].includes(level) ? level : "",
    q,
    req: url === ROUTE + "/trace" ? reqId : reqId,
    since,
  };

  if (url === ROUTE + "/trace") {
    if (!reqId) {
      ctx.jsonResponse(res, 400, { error: "req query parameter required" });
      return true;
    }
    const traceOptions = { limit: TRACE_LIMIT, status: "", level: "", q: "", req: reqId, since: 0 };
    const runtime = runtimeEntries(ctx, traceOptions);
    const requests = requestRows(ctx, traceOptions);
    const sessionId = (requests[0] && requests[0].session_id) || "";
    ctx.jsonResponse(res, 200, {
      ok: true,
      req_id: reqId,
      generated_at: new Date().toISOString(),
      file: logPath(ctx),
      truncated: runtime.truncated,
      requests,
      logs: runtime.entries,
      session: sessionFor(ctx, sessionId),
      stats: statsOf(requests, runtime.entries),
    });
    return true;
  }

  const runtime = runtimeEntries(ctx, options);
  const requests = requestRows(ctx, options);
  ctx.jsonResponse(res, 200, {
    ok: true,
    generated_at: new Date().toISOString(),
    file: logPath(ctx),
    truncated: runtime.truncated,
    requests,
    logs: runtime.entries,
    stats: statsOf(requests, runtime.entries),
  });
  return true;
}

module.exports = { handle, isRoute, readTail, entryOk };
