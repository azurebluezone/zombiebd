"use strict";

/**
 * lib/mcp-identity.js — truthful MCP client attribution.
 *
 * A client is an editor (JetBrains, OpenCode, Cursor, ...), never a project
 * and never a filesystem path. The workspace answers "where is the work";
 * this module answers "who is talking".
 *
 * Resolution order (first truthful signal wins):
 *   1. initialize params.clientInfo.name   (declared by the client)
 *   2. X-MCP-Client-Name / X-Client-Name   (declared by the client config)
 *   3. the identity cached on this socket  (from the initialize handshake)
 *   4. User-Agent                          (ktor-client => JetBrains)
 *
 * A path-like value or the basename of a known workspace is rejected, not
 * echoed. That is the exact bug this module fixes: the project directory used
 * to leak into the client column and the MCP page.
 *
 * The module is pure (no fs, no network, no api.js state) so the offline test
 * can prove the rule in isolation.
 */

const UNKNOWN = "unknown";

// A relay forwards for someone else. It is a real client id, but it is not the
// editor, so the editor field must stay empty (lib/client-registry.js enforces
// the same rule when it writes the durable row).
const RELAY_IDS = new Set(["main-sync"]);

/**
 * Known editor profiles. Order matters: JetBrains is checked before OpenCode
 * because the JetBrains MCP transport is a Ktor client, and a generic Ktor UA
 * must not be reported as a project.
 */
const clientOptions = Object.freeze([
  Object.freeze({
    id: "main-sync",
    label: "Mission Barisal Sync",
    match: /(main-sync|mission barisal sync)/i,
  }),
  Object.freeze({
    id: "jetbrains",
    label: "JetBrains",
    match:
      /(jetbrains|intellij|webstorm|pycharm|goland|rubymine|phpstorm|clion|rider|datagrip|appcode|ktor-client|ktor)/i,
  }),
  Object.freeze({ id: "opencode", label: "OpenCode", match: /opencode/i }),
  Object.freeze({
    id: "hermes-vscode",
    label: "Hermes Agent (VS Code)",
    match: /hermes/i,
  }),
  Object.freeze({ id: "cursor", label: "Cursor", match: /cursor/i }),
  Object.freeze({ id: "windsurf", label: "Windsurf", match: /windsurf/i }),
  Object.freeze({ id: "plot", label: "Plot", match: /\bplot\b/i }),
]);

function clean(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

/** Case-insensitive header read (Node lowercases, test doubles may not). */
function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const wanted = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const value = headers[key];
    return Array.isArray(value) ? value.map(clean).join(", ") : clean(value);
  }
  return "";
}

/** A value that names a place on disk, not a program. */
function isPathLike(value) {
  const v = clean(value);
  if (!v) return false;
  if (/^[\\/]/.test(v)) return true; // absolute POSIX path or UNC
  if (/^[A-Za-z]:[\\/]/.test(v)) return true; // Windows drive path
  if (v.startsWith("~")) return true;
  if (v.includes("\\")) return true; // backslash separator (never a UA token)
  if (/^\.{1,2}([\\/]|$)/.test(v)) return true; // ./ or ../
  // A relative path with two or more separators. A single slash is common in
  // a User-Agent token ("ktor-client/2.3.7"), so it stays a program.
  const separators = (v.match(/[\\/]/g) || []).length;
  return separators >= 2;
}

function workspaceBasenames(workspaces) {
  return (workspaces || [])
    .map(clean)
    .filter(Boolean)
    .map((dir) => {
      const trimmed = dir.replace(/[\\/]+$/, "");
      const parts = trimmed.split(/[\\/]+/);
      return (parts[parts.length - 1] || "").toLowerCase();
    })
    .filter(Boolean);
}

/**
 * True when a candidate is a filesystem path or the name of one of the known
 * workspaces. Such a value can never be a client identity.
 */
function looksLikeProject(value, workspaces) {
  const v = clean(value);
  if (!v) return false;
  if (isPathLike(v)) return true;
  return workspaceBasenames(workspaces).includes(v.toLowerCase());
}

function matchEditor(text) {
  const hay = clean(text);
  if (!hay) return null;
  for (const option of clientOptions) {
    if (option.match.test(hay)) return option;
  }
  return null;
}

/**
 * Resolve the client identity.
 * @param {{clientInfo?: object, headers?: object, cached?: object,
 *          workspaces?: string[]}} [input]
 * @returns {{id: string, label: string, name: string, source: string,
 *            editor: string, rejected: string[]}}
 */
function resolveIdentity(input) {
  const opts = input || {};
  const info = opts.clientInfo || {};
  const headers = opts.headers || {};
  const cached = opts.cached || {};
  const workspaces = opts.workspaces || [];
  const rejected = [];

  const candidates = [];
  const push = (value, source) => {
    const v = clean(value);
    if (!v) return;
    if (looksLikeProject(v, workspaces)) {
      rejected.push(v.slice(0, 160));
      return;
    }
    candidates.push({ value: v, source });
  };

  push(info.name, "clientInfo");
  push(info.title, "clientInfo");
  push(headerValue(headers, "x-mcp-client-name"), "header");
  push(headerValue(headers, "x-client-name"), "header");
  push(cached.client, "session");
  push(headerValue(headers, "user-agent"), "user-agent");

  for (const candidate of candidates) {
    const editor = matchEditor(candidate.value);
    if (!editor) continue;
    return {
      id: editor.id,
      label: editor.label,
      name: editor.label,
      source: candidate.source,
      editor: RELAY_IDS.has(editor.id) ? "" : editor.id,
      rejected,
    };
  }

  // No known profile, but a safe declared name is still useful. A bare
  // User-Agent is never promoted to a display name; only the profile match
  // above may do that.
  const declared = candidates.find((c) => c.source !== "user-agent");
  if (declared) {
    return {
      id: "custom",
      label: declared.value,
      name: declared.value,
      source: declared.source,
      editor: "",
      rejected,
    };
  }

  return {
    id: UNKNOWN,
    label: "Unknown client",
    name: UNKNOWN,
    source: "unknown",
    editor: "",
    rejected,
  };
}

/**
 * Build the actor fields that the MCP logs and the admin columns consume.
 * `agent` defaults to the real User-Agent: the request asked for the user
 * agent to be reported as the agent, not a guessed project label.
 */
function actorFields(req, options) {
  const opts = options || {};
  const headers = (req && req.headers) || {};
  const cached = opts.cached || {};
  const identity = resolveIdentity({
    clientInfo: opts.clientInfo,
    headers,
    cached,
    workspaces: opts.workspaces,
  });
  const userAgent =
    clean(headerValue(headers, "user-agent")).slice(0, 160) ||
    clean(cached.user_agent).slice(0, 160);
  const explicitAgent =
    clean(headerValue(headers, "x-agent-id")) ||
    clean(headerValue(headers, "x-mcp-agent")) ||
    clean(cached.agent);
  const known = identity.id !== UNKNOWN;
  return {
    client: known ? identity.label : "",
    client_id: known ? identity.id : "",
    client_source: identity.source,
    agent: String(explicitAgent || userAgent || (known ? identity.label : "")).slice(0, 160),
    user_agent: userAgent,
  };
}

module.exports = {
  UNKNOWN,
  clientOptions,
  actorFields,
  resolveIdentity,
  matchEditor,
  isPathLike,
  looksLikeProject,
  headerValue,
};
