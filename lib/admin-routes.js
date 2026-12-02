"use strict";

/**
 * lib/admin-routes.js - gateway-owned DB mutation routes.
 *
 * Scope: provider registry, model enable/disable and agent-to-model routing.
 * This module owns no socket, opens no polling loop, and loads no UI file.
 * Every route requires the admin credential plus the panel-session cookie
 * minted by GET /admin/zombie. api.js mounts the module and supplies auth,
 * response and DB helpers through ctx, so there is one implementation.
 */

function isRoutingRoute(url, method) {
  if (url === "/api/admin/providers" && (method === "GET" || method === "POST")) {
    return true;
  }
  if (url.startsWith("/api/admin/providers/") && method === "DELETE") return true;
  if (url === "/api/admin/models" && (method === "GET" || method === "POST")) {
    return true;
  }
  if (url === "/api/admin/metrics" && method === "GET") return true;
  if (url === "/api/admin/agents" && (method === "GET" || method === "POST")) {
    return true;
  }
  if (url.startsWith("/api/admin/agents/") && method === "DELETE") return true;
  return false;
}

function queryParam(req, key) {
  try {
    return new URL(req.url, "http://localhost").searchParams.get(key) || "";
  } catch (_) {
    return "";
  }
}

function rangeToMs(range) {
  switch (String(range || "24h").toLowerCase()) {
    case "1h":
      return 3600 * 1000;
    case "7d":
      return 7 * 86400 * 1000;
    case "30d":
      return 30 * 86400 * 1000;
    case "24h":
    default:
      return 86400 * 1000;
  }
}

async function readJson(ctx, req, res) {
  const body = await ctx.readBody(req);
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch (_) {
    ctx.jsonResponse(res, 400, { error: "Invalid JSON" });
    return { ok: false };
  }
}

async function handle(ctx, req, res, url, method) {
  if (!isRoutingRoute(url, method)) return false;

  if (!ctx.adminAuthorized(req)) {
    ctx.jsonResponse(res, 401, {
      error: "Unauthorized: ADMIN_TOKEN and panel session required",
    });
    return true;
  }

  // ─── Models: DB-backed catalog + per-model call metrics ─────
  // This is the only source for the Available Models page: rows come from the
  // models table (written by a live provider sync), and call counts come from
  // request_log. No env list is read here.
  if (url === "/api/admin/models" && method === "GET") {
    const db = ctx.db;
    if (!db) {
      ctx.jsonResponse(res, 503, { error: "sqlite unavailable" });
      return true;
    }
    const range = queryParam(req, "range") || "24h";
    const since = range === "all" ? 0 : Date.now() - rangeToMs(range);
    try {
      const rows = db.prepare(`
        SELECT m.provider,
               m.name,
               m.api_model,
               m.provider_name,
               COALESCE(m.type, 'chat') AS type,
               m.priority,
               m.updated_at,
               COALESCE(m.enabled, 1) AS enabled,
               COALESCE(l.requests, 0) AS requests,
               COALESCE(l.failed, 0) AS failed,
               l.avg_ms,
               l.last_ts
          FROM models m
          LEFT JOIN (
            SELECT provider,
                   model,
                   COUNT(*) AS requests,
                   SUM(CASE WHEN ok = 0 AND status <> 401 THEN 1 ELSE 0 END) AS failed,
                   CAST(AVG(elapsed_ms) AS INTEGER) AS avg_ms,
                   MAX(ts) AS last_ts
              FROM request_log
             WHERE ts >= ? AND model IS NOT NULL AND model <> ''
             GROUP BY provider, model
          ) l
            ON l.provider = m.provider
           AND (l.model = m.name OR l.model = m.api_model)
         ORDER BY m.provider ASC, m.name ASC
      `).all(since);
      const seen = new Map();
      for (const row of rows) {
        if (!seen.has(row.provider)) {
          seen.set(row.provider, row.provider_name || row.provider);
        }
      }
      const include = String(queryParam(req, "include") || "").toLowerCase();
      const includeVirtual = /(^|,)(virtual|groups)(,|$)/.test(include);
      if (includeVirtual && ctx.smartRoute) {
        const entries = ctx.smartRoute.modelEntries(db, {
          includeDisabled: true,
        });
        if (entries.length) {
          const names = [];
          for (const entry of entries) {
            if (!names.includes(entry.id)) names.push(entry.id);
            if (!names.includes(entry.canonical)) names.push(entry.canonical);
          }
          const metricMap = new Map();
          if (names.length) {
            const placeholders = names.map(() => "?").join(",");
            const metricRows = db
              .prepare(
                `SELECT model,
                        COUNT(*) AS requests,
                        SUM(CASE WHEN ok = 0 AND status <> 401 THEN 1 ELSE 0 END) AS failed,
                        CAST(AVG(elapsed_ms) AS INTEGER) AS avg_ms,
                        MAX(ts) AS last_ts
                   FROM request_log
                  WHERE ts >= ? AND model IN (${placeholders})
                  GROUP BY model`,
              )
              .all(since, ...names);
            for (const row of metricRows) metricMap.set(row.model, row);
          }
          for (const entry of entries) {
            const primary = metricMap.get(entry.id) || null;
            const canonical = metricMap.get(entry.canonical) || null;
            const requests =
              Number(primary?.requests || 0) + Number(canonical?.requests || 0);
            const failed =
              Number(primary?.failed || 0) + Number(canonical?.failed || 0);
            const avgMs =
              requests > 0
                ? Math.round(
                    (Number(primary?.avg_ms || 0) * Number(primary?.requests || 0) +
                      Number(canonical?.avg_ms || 0) *
                        Number(canonical?.requests || 0)) /
                      requests,
                  )
                : null;
            rows.push({
              provider: "smart-route",
              name: entry.id,
              model: entry.id,
              model_id: entry.canonical,
              api_model: entry.canonical,
              provider_name: "Smart Route",
              type: "chat",
              priority: entry.group.isDefault ? 0 : 99,
              updated_at: entry.group.updatedAt,
              enabled: entry.group.enabled ? 1 : 0,
              requests,
              failed,
              avg_ms: avgMs,
              last_ts: Math.max(
                Number(primary?.last_ts || 0),
                Number(canonical?.last_ts || 0),
              ) || null,
              virtual: true,
              group_id: entry.group.id,
              group_name: entry.group.name,
              members: entry.group.models.length,
            });
          }
          if (!seen.has("smart-route")) {
            seen.set("smart-route", "Smart Route");
          }
        }
      }
      ctx.jsonResponse(res, 200, {
        ok: true,
        range,
        count: rows.length,
        models: rows,
        providers: Array.from(seen, ([id, name]) => ({ id, name })),
      });
    } catch (e) {
      ctx.jsonResponse(res, 500, {
        ok: false,
        error: "model list failed: " + e.message,
      });
    }
    return true;
  }

  // ─── Agents: DB-first routing table ─────────────────────────
  if (url === "/api/admin/agents" && method === "GET") {
    const db = ctx.db;
    if (!db) {
      ctx.jsonResponse(res, 503, { error: "sqlite unavailable" });
      return true;
    }
    const rows = db.prepare(
      "SELECT id, name, role, model, expertise, persona, enabled, priority, updated_at FROM agents ORDER BY priority ASC, name ASC",
    ).all();
    ctx.jsonResponse(res, 200, { count: rows.length, agents: rows });
    return true;
  }

  if (url === "/api/admin/agents" && method === "POST") {
    const db = ctx.db;
    if (!db) {
      ctx.jsonResponse(res, 503, { error: "sqlite unavailable" });
      return true;
    }
    const parsed = await readJson(ctx, req, res);
    if (!parsed.ok) return true;
    const a = parsed.value;
    if (!a || !a.id) {
      ctx.jsonResponse(res, 400, { error: "id is required" });
      return true;
    }
    const existing = db.prepare(
      "SELECT name, role, model, expertise, persona, enabled, priority FROM agents WHERE id = ?",
    ).get(a.id);
    // persona required only when CREATING — updates (model mapping,
    // enable/disable) may omit it and inherit the stored persona.
    if (!a.persona && !existing) {
      ctx.jsonResponse(res, 400, { error: "id and persona are required" });
      return true;
    }
    const now = Date.now();
    db.prepare(`
      INSERT INTO agents (id, name, role, model, expertise, persona, enabled, priority, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        role = excluded.role,
        model = excluded.model,
        expertise = excluded.expertise,
        persona = excluded.persona,
        enabled = excluded.enabled,
        priority = excluded.priority,
        updated_at = excluded.updated_at
    `).run(
      a.id,
      a.name || existing?.name || a.id,
      a.role || existing?.role || "general",
      a.model || existing?.model || "",
      a.expertise || existing?.expertise || "",
      a.persona || existing?.persona || "Agent",
      a.enabled === undefined
        ? (existing?.enabled === undefined ? 1 : existing.enabled)
        : a.enabled ? 1 : 0,
      a.priority === undefined ? (existing?.priority ?? 99) : a.priority,
      now,
    );
    if (ctx.clearAgentModelCache) ctx.clearAgentModelCache();
    await ctx.refreshAgents();
    ctx.jsonResponse(res, 200, { ok: true, id: a.id, totalAgents: ctx.agents.length });
    return true;
  }

  if (url.startsWith("/api/admin/agents/") && method === "DELETE") {
    const db = ctx.db;
    if (!db) {
      ctx.jsonResponse(res, 503, { error: "sqlite unavailable" });
      return true;
    }
    const id = decodeURIComponent(url.slice("/api/admin/agents/".length));
    db.prepare("DELETE FROM agents WHERE id = ?").run(id);
    if (ctx.clearAgentModelCache) ctx.clearAgentModelCache();
    await ctx.refreshAgents();
    ctx.jsonResponse(res, 200, { ok: true, id, totalAgents: ctx.agents.length });
    return true;
  }

  // ─── Providers: DB/env key origin, enable/disable, save, delete ──
  if (url === "/api/admin/providers" && method === "GET") {
    ctx.jsonResponse(res, 200, {
      ok: true,
      providers: Object.entries(ctx.PROVIDER_CONFIG)
        .sort(
          ([, a], [, b]) =>
            ctx.providerPriority(a) - ctx.providerPriority(b) ||
            String(a.name || "").localeCompare(String(b.name || "")),
        )
        .map(([id, p]) => ctx.providerSummary(id, p)),
    });
    return true;
  }

  if (url === "/api/admin/providers" && method === "POST") {
    const parsed = await readJson(ctx, req, res);
    if (!parsed.ok) return true;
    const b = parsed.value;
    const action = String((b && b.action) || "").toLowerCase();
    const isToggle =
      action === "toggle" ||
      (!action &&
        b &&
        b.id &&
        b.enabled !== undefined &&
        b.name === undefined &&
        b.baseUrl === undefined &&
        b.socketPath === undefined &&
        b.apiKey === undefined &&
        b.type === undefined);
    if (isToggle) {
      if (!b || !b.id || !ctx.PROVIDER_CONFIG[b.id]) {
        ctx.jsonResponse(res, 404, { error: "Unknown provider: " + (b && b.id) });
        return true;
      }
      const provider = ctx.PROVIDER_CONFIG[b.id];
      // Env is the off switch of last resort. A runtime toggle must not reopen
      // a provider that OPENCODE_ENABLED=false (or an equivalent env flag)
      // closed; only changing the env flag and restarting can do that.
      if (b.enabled && provider.envDisabled === true) {
        ctx.log("WARN", "ADMIN_PROVIDER_TOGGLE_REFUSED", {
          provider: b.id,
          reason: "env-disabled",
        });
        ctx.jsonResponse(res, 409, {
          ok: false,
          id: b.id,
          enabled: false,
          envDisabled: true,
          error:
            "Provider " +
            b.id +
            " is disabled by the environment (envDisabled). " +
            "Change its env flag and restart instead of toggling it.",
        });
        return true;
      }
      provider.enabled = b.enabled ? true : false;
      const off = ctx.persistProviderDisabled();
      ctx.normalizeProviderPriorities("providerToggle");
      ctx.refreshFreeModels();
      ctx.log("INFO", "ADMIN_PROVIDER_TOGGLE", {
        provider: b.id,
        enabled: ctx.PROVIDER_CONFIG[b.id].enabled,
        disabled_list: off,
      });
      ctx.jsonResponse(res, 200, {
        ok: true,
        id: b.id,
        enabled: ctx.PROVIDER_CONFIG[b.id].enabled,
        disabledProviders: off,
      });
      return true;
    }
    // Discovery before save: the panel's Test button calls this with the
    // entered URL/key. Nothing is written unless persist:true and the row
    // already exists, so a typo cannot poison the provider registry.
    if (action === "test") {
      const tested = await ctx.testProviderFromAdmin(b);
      ctx.jsonResponse(res, tested.status, tested.payload);
      return true;
    }
    // Runtime sync: match the live /v1/models list for one provider (b.id) or
    // every DB-managed provider, then persist the result in SQLite.
    if (action === "sync") {
      const synced = await ctx.syncProvidersFromAdmin(b);
      ctx.jsonResponse(res, synced.status, synced.payload);
      return true;
    }
    if (
      action === "save" ||
      (b &&
        (b.name !== undefined ||
          b.baseUrl !== undefined ||
          b.socketPath !== undefined ||
          b.type !== undefined ||
          b.apiKey !== undefined))
    ) {
      const saved = await ctx.saveProviderFromAdmin(b);
      ctx.jsonResponse(res, saved.status, saved.payload);
      return true;
    }
    ctx.jsonResponse(res, 400, { error: "Unsupported provider action" });
    return true;
  }

  if (url.startsWith("/api/admin/providers/") && method === "DELETE") {
    const providerId = decodeURIComponent(
      url.slice("/api/admin/providers/".length),
    );
    const removed = ctx.deleteProviderFromAdmin(providerId);
    ctx.jsonResponse(res, removed.status, removed.payload);
    return true;
  }

  // ─── Models: per-model enable/disable ───────────────────────
  if (url === "/api/admin/models" && method === "POST") {
    const db = ctx.db;
    if (!db) {
      ctx.jsonResponse(res, 503, { error: "sqlite unavailable" });
      return true;
    }
    const parsed = await readJson(ctx, req, res);
    if (!parsed.ok) return true;
    const b = parsed.value;
    if (!b || !b.provider || !b.name) {
      ctx.jsonResponse(res, 400, { error: "provider and name are required" });
      return true;
    }
    if (b.provider === "smart-route" && ctx.smartRoute) {
      const requested = String(b.name || b.model_id || b.model || "");
      const entries = ctx.smartRoute.modelEntries(db, {
        includeDisabled: true,
      });
      const entry = entries.find(
        (item) =>
          item.id === requested ||
          item.canonical === requested ||
          item.alias === requested,
      );
      if (!entry) {
        ctx.jsonResponse(res, 404, {
          error: "Smart Route group not found: " + requested,
        });
        return true;
      }
      const enabled = !!b.enabled;
      const changed = ctx.smartRoute.setGroupEnabled(db, entry.group.id, enabled);
      if (!changed) {
        ctx.jsonResponse(res, 404, {
          error: "Smart Route group not found: " + requested,
        });
        return true;
      }
      if (ctx.clearAgentModelCache) ctx.clearAgentModelCache();
      ctx.log("INFO", "ADMIN_MODEL_TOGGLE", {
        provider: "smart-route",
        name: entry.id,
        modelId: entry.canonical,
        groupId: entry.group.id,
        enabled,
        virtual: true,
      });
      ctx.jsonResponse(res, 200, {
        ok: true,
        provider: "smart-route",
        name: entry.id,
        modelId: entry.canonical,
        groupId: entry.group.id,
        enabled,
        virtual: true,
      });
      return true;
    }
    const r = db.prepare(
      "UPDATE models SET enabled = ? WHERE provider = ? AND name = ?",
    ).run(b.enabled ? 1 : 0, b.provider, b.name);
    if (r.changes === 0) {
      ctx.jsonResponse(res, 404, { error: "Model not found in DB" });
      return true;
    }
    if (b.enabled) ctx.DISABLED_MODELS.delete(b.provider + "::" + b.name);
    else ctx.DISABLED_MODELS.add(b.provider + "::" + b.name);
    ctx.log("INFO", "ADMIN_MODEL_TOGGLE", {
      provider: b.provider,
      name: b.name,
      enabled: !!b.enabled,
    });
    ctx.jsonResponse(res, 200, {
      ok: true,
      provider: b.provider,
      name: b.name,
      enabled: !!b.enabled,
      disabledCount: ctx.DISABLED_MODELS.size,
    });
    return true;
  }

  // ─── Metrics: per-model / per-provider behaviour ────────────
  // request_log is the truthful source (status codes, latency, tokens);
  // model_stats/provider_stats are the lifetime fallback so the page is not
  // blank after a quiet restart.
  if (url === "/api/admin/metrics" && method === "GET") {
    const db = ctx.db;
    if (!db) {
      ctx.jsonResponse(res, 503, { ok: false, error: "sqlite unavailable" });
      return true;
    }
    const range = queryParam(req, "range") || "24h";
    const since = Date.now() - rangeToMs(range);
    let models = [];
    let providers = [];
    let totals = {
      requests: 0,
      ok: 0,
      failed: 0,
      unauthorized: 0,
      tokens: 0,
      avg_ms: 0,
    };
    try {
      models = db
        .prepare(
          `SELECT model,
                  provider,
                  COUNT(*) AS requests,
                  SUM(CASE WHEN ok = 1 THEN 1 ELSE 0 END) AS ok,
                  SUM(CASE WHEN status = 401 THEN 1 ELSE 0 END) AS unauthorized,
                  SUM(CASE WHEN ok = 0 AND status <> 401 THEN 1 ELSE 0 END) AS failed,
                  CAST(AVG(elapsed_ms) AS INTEGER) AS avg_ms,
                  MAX(elapsed_ms) AS max_ms,
                  SUM(total_tokens) AS tokens,
                  MAX(ts) AS last_ts
             FROM request_log
            WHERE ts >= ? AND model IS NOT NULL AND model <> ''
         GROUP BY model, provider
         ORDER BY requests DESC
            LIMIT 500`,
        )
        .all(since);
      providers = db
        .prepare(
          `SELECT provider,
                  COUNT(*) AS requests,
                  SUM(CASE WHEN ok = 1 THEN 1 ELSE 0 END) AS ok,
                  SUM(CASE WHEN status = 401 THEN 1 ELSE 0 END) AS unauthorized,
                  SUM(CASE WHEN ok = 0 AND status <> 401 THEN 1 ELSE 0 END) AS failed,
                  CAST(AVG(elapsed_ms) AS INTEGER) AS avg_ms,
                  MAX(elapsed_ms) AS max_ms,
                  SUM(total_tokens) AS tokens,
                  MAX(ts) AS last_ts
             FROM request_log
            WHERE ts >= ? AND provider IS NOT NULL AND provider <> ''
         GROUP BY provider
         ORDER BY requests DESC
            LIMIT 200`,
        )
        .all(since);
      const agg = db
        .prepare(
          `SELECT COUNT(*) AS requests,
                  SUM(CASE WHEN ok = 1 THEN 1 ELSE 0 END) AS ok,
                  SUM(CASE WHEN status = 401 THEN 1 ELSE 0 END) AS unauthorized,
                  SUM(CASE WHEN ok = 0 AND status <> 401 THEN 1 ELSE 0 END) AS failed,
                  CAST(AVG(elapsed_ms) AS INTEGER) AS avg_ms,
                  SUM(total_tokens) AS tokens
             FROM request_log
            WHERE ts >= ?`,
        )
        .get(since);
      totals = {
        requests: Number(agg.requests || 0),
        ok: Number(agg.ok || 0),
        failed: Number(agg.failed || 0),
        unauthorized: Number(agg.unauthorized || 0),
        avg_ms: Number(agg.avg_ms || 0),
        tokens: Number(agg.tokens || 0),
      };
      if (!totals.requests) {
        // Lifetime fallback (pre-request-log installs).
        const modelStats = db
          .prepare(
            "SELECT model, provider, requests, errors, last_used FROM model_stats ORDER BY requests DESC LIMIT 200",
          )
          .all();
        models = modelStats.map((r) => ({
          model: r.model,
          provider: r.provider || "",
          requests: Number(r.requests || 0),
          ok: Math.max(0, Number(r.requests || 0) - Number(r.errors || 0)),
          failed: Number(r.errors || 0),
          unauthorized: 0,
          avg_ms: null,
          max_ms: null,
          tokens: 0,
          last_ts: r.last_used || null,
        }));
        const providerStats = db
          .prepare(
            "SELECT provider, requests, errors, last_used FROM provider_stats ORDER BY requests DESC LIMIT 100",
          )
          .all();
        providers = providerStats.map((r) => ({
          provider: r.provider,
          requests: Number(r.requests || 0),
          ok: Math.max(0, Number(r.requests || 0) - Number(r.errors || 0)),
          failed: Number(r.errors || 0),
          unauthorized: 0,
          avg_ms: null,
          max_ms: null,
          tokens: 0,
          last_ts: r.last_used || null,
        }));
        totals = {
          requests: providers.reduce((s, p) => s + p.requests, 0),
          ok: providers.reduce((s, p) => s + p.ok, 0),
          failed: providers.reduce((s, p) => s + p.failed, 0),
          unauthorized: 0,
          avg_ms: 0,
          tokens: 0,
        };
      }
    } catch (e) {
      ctx.jsonResponse(res, 500, {
        ok: false,
        error: "metrics query failed: " + e.message,
      });
      return true;
    }
    const totalRequests = totals.requests || 0;
    ctx.jsonResponse(res, 200, {
      ok: true,
      range,
      since,
      fallback: totalRequests === 0,
      totals,
      models: models.map((m) => ({
        ...m,
        share: totalRequests
          ? Math.round((Number(m.requests) / totalRequests) * 1000) / 10
          : 0,
      })),
      providers: providers.map((p) => ({
        ...p,
        share: totalRequests
          ? Math.round((Number(p.requests) / totalRequests) * 1000) / 10
          : 0,
      })),
    });
    return true;
  }

  return false;
}

module.exports = { handle, isRoutingRoute };
