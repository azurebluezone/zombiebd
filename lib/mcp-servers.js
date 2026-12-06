"use strict";

/**
 * lib/mcp-servers.js — MCP server registry (protocol owner).
 *
 * Scope: list every MCP server (local stdio config + runtime remote HTTP),
 * probe a candidate URL with its token before saving it, persist remote
 * entries through the gateway (encrypted token in SQLite settings), toggle
 * a server on/off and delete it.
 *
 * This module owns every MCP protocol detail (JSON-RPC 2.0, initialize,
 * tools/list, bearer auth, stdio config). api.js only mounts the route and
 * supplies auth, DB, logging and the remote-MCP bridge through ctx.
 * public/admin.html is a client: it only calls these routes.
 * Tokens are accepted on write and never returned; list responses only
 * report "stored" or "".
 *
 * Routes
 *   GET  /api/admin/mcp-servers
 *   POST /api/admin/mcp-servers {action:"test"|"save"|"toggle"|"delete"|"sync"}
 */

const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");

const PROBE_TIMEOUT_MS = 10000;
const MCP_PROTOCOL_VERSION = "2024-11-05";

function isRoute(url, method) {
  return (
    url === "/api/admin/mcp-servers" && (method === "GET" || method === "POST")
  );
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

function normaliseUrl(raw) {
  const url = String(raw || "").trim();
  if (!/^https?:\/\//i.test(url)) return "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.toString();
  } catch (_) {
    return "";
  }
}

function deriveName(url) {
  try {
    return new URL(url).hostname.replace(/[^a-z0-9]/gi, "-") || "remote-mcp";
  } catch (_) {
    return "remote-mcp";
  }
}

// One JSON-RPC 2.0 POST. Accepts JSON or SSE (text/event-stream) replies.
function rpcCall(url, token, method, params, timeoutMs) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (_) {
      resolve({ error: "invalid url" });
      return;
    }
    const lib = parsed.protocol === "https:" ? https : http;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: params || {},
    });
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Content-Length": Buffer.byteLength(payload),
      "User-Agent": "MissionBarisal-MCP/3.2.1",
    };
    if (token) headers.Authorization = "Bearer " + token;
    const req = lib.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: parsed.pathname + (parsed.search || ""),
        method: "POST",
        headers,
        timeout: timeoutMs || PROBE_TIMEOUT_MS,
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          raw += chunk;
          if (raw.length > 1024 * 1024) res.destroy();
        });
        res.on("end", () => {
          const status = res.statusCode || 0;
          if (status === 401 || status === 403) {
            resolve({ error: "unauthorized (" + status + ")" });
            return;
          }
          if (status >= 400) {
            resolve({ error: "http " + status + ": " + raw.slice(0, 200) });
            return;
          }
          const contentType = String(res.headers["content-type"] || "");
          let text = raw.trim();
          if (contentType.includes("text/event-stream")) {
            const dataLines = raw
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trim())
              .filter(Boolean);
            text = dataLines[dataLines.length - 1] || "";
          }
          if (!text) {
            resolve({ error: "empty response" });
            return;
          }
          try {
            const json = JSON.parse(text);
            if (json.error) {
              resolve({
                error: String(json.error.message || JSON.stringify(json.error)),
              });
              return;
            }
            resolve({ result: json.result || {} });
          } catch (e) {
            resolve({ error: "invalid JSON: " + text.slice(0, 160) });
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", (err) => resolve({ error: err.message }));
    req.write(payload);
    req.end();
  });
}

// Pure probe: initialize + tools/list. Writes nothing, registers nothing.
async function probeServer(rawUrl, token) {
  const url = normaliseUrl(rawUrl);
  if (!url) {
    return { ok: false, error: "URL must start with http:// or https://" };
  }
  const init = await rpcCall(url, token, "initialize", {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "mission-barisal", version: "3.2.1" },
  });
  if (init.error) return { ok: false, error: "initialize: " + init.error };
  const list = await rpcCall(url, token, "tools/list", {});
  if (list.error) return { ok: false, error: "tools/list: " + list.error };
  const tools = (list.result && list.result.tools) || [];
  return {
    ok: true,
    url,
    count: tools.length,
    tools: tools.map((t) => ({
      name: String((t && t.name) || ""),
      description: String((t && t.description) || "").slice(0, 160),
    })),
  };
}

function stdioConfigPath(ctx) {
  return (
    ctx.externalMcpConfig ||
    path.join(ctx.projectRoot || process.cwd(), "external mcp", "servers.json")
  );
}

function readStdioConfig(ctx) {
  const file = stdioConfigPath(ctx);
  try {
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(json.servers)) json.servers = [];
    return { file, json };
  } catch (_) {
    return { file, json: { servers: [] } };
  }
}

function writeStdioConfig(ctx, file, json) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(json, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch (_) {
    /* best effort */
  }
}

function listStdioServers(ctx) {
  const { json } = readStdioConfig(ctx);
  const live = new Map();
  const statusRows =
    ctx.externalMcp && typeof ctx.externalMcp.getStatus === "function"
      ? ctx.externalMcp.getStatus()
      : [];
  for (const row of statusRows) {
    if (row && row.name) live.set(row.name, row);
  }
  return json.servers
    .filter((s) => s && s.name)
    .map((s) => {
      const row = live.get(s.name) || {};
      return {
        name: String(s.name),
        transport: String(s.transport || "stdio"),
        url: s.script ? "stdio:" + s.script : String(s.url || ""),
        enabled: s.enabled !== false,
        status: s.enabled === false ? "disabled" : row.status || "unknown",
        tools: Number(row.tools || 0),
        lastSeen: row.lastSeen || null,
        error: row.error || null,
        token: "",
        local: true,
      };
    });
}

function listServers(ctx) {
  const local = listStdioServers(ctx);
  const localNames = new Set(local.map((s) => s.name));
  const remote =
    typeof ctx.remoteMcpList === "function" ? ctx.remoteMcpList() : [];
  return [
    ...local,
    ...remote.filter((s) => s && s.name && !localNames.has(s.name)),
  ];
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

  if (method === "GET") {
    let servers = [];
    try {
      servers = listServers(ctx);
    } catch (e) {
      ctx.jsonResponse(res, 500, {
        ok: false,
        error: "list failed: " + e.message,
      });
      return true;
    }
    ctx.jsonResponse(res, 200, {
      ok: true,
      config: stdioConfigPath(ctx),
      servers,
      total: servers.length,
      enabled: servers.filter((s) => s.enabled).length,
      tools: servers.reduce((sum, s) => sum + (s.tools || 0), 0),
    });
    return true;
  }

  const parsed = await readJson(ctx, req, res);
  if (!parsed.ok) return true;
  const body = parsed.value || {};
  const action = String(body.action || "").toLowerCase();

  if (action === "test") {
    const token = typeof body.token === "string" ? body.token.trim() : "";
    const probe = await probeServer(body.url, token);
    if (!probe.ok) {
      ctx.jsonResponse(res, 502, {
        ok: false,
        error: probe.error,
        tested: false,
      });
      return true;
    }
    ctx.log("INFO", "MCP_TEST", {
      url: probe.url,
      tools: probe.count,
    });
    ctx.jsonResponse(res, 200, {
      ok: true,
      tested: true,
      url: probe.url,
      count: probe.count,
      tools: probe.tools,
    });
    return true;
  }

  if (action === "save") {
    const token = typeof body.token === "string" ? body.token.trim() : "";
    const urlValue = normaliseUrl(body.url);
    if (!urlValue) {
      ctx.jsonResponse(res, 400, {
        ok: false,
        error: "URL must start with http:// or https://",
      });
      return true;
    }
    // Defence in depth: a save is always a fresh probe, so a stale "tested"
    // flag in the browser cannot smuggle in a dead endpoint.
    const probe = await probeServer(urlValue, token);
    if (!probe.ok) {
      ctx.jsonResponse(res, 502, {
        ok: false,
        error: "test failed: " + probe.error,
      });
      return true;
    }
    const name =
      String(body.name || "").trim() || deriveName(urlValue);
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(name)) {
      ctx.jsonResponse(res, 400, {
        ok: false,
        error:
          "name may only contain letters, digits, dot, underscore or dash (max 64)",
      });
      return true;
    }
    const transport = /^sse$/i.test(body.transport) ? "sse" : "http";
    const saved = await ctx.addRemoteMcp({
      name,
      url: urlValue,
      token,
      transport,
    });
    const status = saved && saved.ok === false ? 502 : 200;
    ctx.jsonResponse(res, status, {
      ok: !!(saved && saved.status === "connected"),
      server: saved,
      tested: true,
      toolCount: probe.count,
    });
    return true;
  }

  if (action === "toggle") {
    const name = String(body.name || "").trim();
    if (!name) {
      ctx.jsonResponse(res, 400, { ok: false, error: "name is required" });
      return true;
    }
    const enabled = !!body.enabled;
    // Remote entries toggle live through the gateway bridge.
    const remoteNames = new Set(
      (typeof ctx.remoteMcpList === "function" ? ctx.remoteMcpList() : []).map(
        (s) => s.name,
      ),
    );
    if (remoteNames.has(name)) {
      const result = await ctx.setRemoteMcpEnabled(name, enabled);
      ctx.jsonResponse(res, result && result.ok === false ? 400 : 200, result);
      return true;
    }
    // Local stdio entries are spawned by external-mcp.js at boot; persist the
    // flag and say plainly that a restart applies it.
    const { file, json } = readStdioConfig(ctx);
    const row = json.servers.find((s) => s && s.name === name);
    if (!row) {
      ctx.jsonResponse(res, 404, {
        ok: false,
        error: "Unknown MCP server: " + name,
      });
      return true;
    }
    row.enabled = enabled;
    writeStdioConfig(ctx, file, json);
    ctx.log("INFO", "MCP_TOGGLE_LOCAL", { name, enabled });
    ctx.jsonResponse(res, 200, {
      ok: true,
      name,
      enabled,
      local: true,
      status: enabled ? "restart-required" : "disabled",
      restartRequired: true,
      message: enabled
        ? "Saved. Restart the gateway to start this local MCP server."
        : "Saved. Restart the gateway to stop this local MCP server.",
    });
    return true;
  }

  if (action === "delete") {
    const name = String(body.name || "").trim();
    if (!name) {
      ctx.jsonResponse(res, 400, { ok: false, error: "name is required" });
      return true;
    }
    const remoteNames = new Set(
      (typeof ctx.remoteMcpList === "function" ? ctx.remoteMcpList() : []).map(
        (s) => s.name,
      ),
    );
    if (remoteNames.has(name)) {
      const removed = ctx.removeRemoteMcp(name);
      ctx.jsonResponse(res, 200, removed);
      return true;
    }
    const { file, json } = readStdioConfig(ctx);
    const before = json.servers.length;
    json.servers = json.servers.filter((s) => !(s && s.name === name));
    if (json.servers.length === before) {
      ctx.jsonResponse(res, 404, {
        ok: false,
        error: "Unknown MCP server: " + name,
      });
      return true;
    }
    writeStdioConfig(ctx, file, json);
    ctx.log("INFO", "MCP_DELETE_LOCAL", { name });
    ctx.jsonResponse(res, 200, {
      ok: true,
      name,
      local: true,
      restartRequired: true,
    });
    return true;
  }

  if (action === "sync") {
    if (typeof ctx.syncRemoteMcp !== "function") {
      ctx.jsonResponse(res, 503, {
        ok: false,
        error: "remote MCP sync unavailable",
      });
      return true;
    }
    const result = await ctx.syncRemoteMcp();
    ctx.jsonResponse(res, 200, { ok: true, sync: result, servers: listServers(ctx) });
    return true;
  }

  ctx.jsonResponse(res, 400, {
    ok: false,
    error: "Unsupported MCP action: " + (action || "(none)"),
  });
  return true;
}

module.exports = { handle, isRoute, probeServer, listServers };
