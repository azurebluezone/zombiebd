"use strict";

/**
 * client.js — MCP client adapters for the ZombieCoder gateway.
 *
 * One adapter per supported editor. Each adapter knows three things:
 *   1. where that editor keeps its MCP configuration (docs URL + file path),
 *   2. the JSON shape that editor actually parses (root key and URL field),
 *   3. the identity headers this gateway reads (x-mcp-client-name, x-mcp-proxy).
 *
 * The identity rule is not re-implemented here: identify() delegates to
 * lib/mcp-identity.js so the editor label, the path rejection and the
 * User-Agent mapping stay in exactly one place.
 *
 * Field names verified against the official docs on 2026-12-10:
 *   VS Code    https://code.visualstudio.com/docs/agents/reference/mcp-configuration
 *              .vscode/mcp.json -> servers[].type "http" + url + headers
 *   OpenCode   https://opencode.ai/docs/mcp-servers/
 *              opencode.jsonc -> mcp.servers[].type "remote" + url + headers
 *   Windsurf   https://docs.devin.ai/windsurf/plugins/cascade/mcp
 *              mcp_config.json -> mcpServers[].serverUrl + headers
 *   Cursor     https://cursor.com/docs/context/mcp
 *              .cursor/mcp.json -> mcpServers[].url + headers
 *   JetBrains  https://www.jetbrains.com/help/ai-assistant/mcp.html
 *              mcpServers[].url (remote / Streamable HTTP)
 *
 * JetBrains AI Assistant supports the Streamable HTTP transport from 2025.1
 * onward; releases before that could only start a local STDIO server, which is
 * why `url` (not `command`) is the field here. The official page documents
 * `url` but still does not document a `headers` field (UNVERIFIED), so the
 * adapter writes only the URL and sets headersSupported=false. Identity still
 * resolves because the JetBrains transport sends a Ktor User-Agent and
 * lib/mcp-identity.js maps "ktor-client" to JetBrains.
 *
 * The proxy URL lives in MCP_PROXY_URL. It exists because the previous .env
 * carried a stray lowercase `proxy=` key that no code read; the gateway only
 * reads the x-mcp-proxy header (api.js:4456). Editor configs are where that
 * header is set, so the URL belongs here and in the environment, not in a
 * malformed key.
 */

const mcpIdentity = require("./lib/mcp-identity.js");

const SERVER_NAME = "zombiecoder";
const MCP_PATH = "/mcp";
const DEFAULT_PROXY_URL = "https://localhost:8444";

function normalizeOrigin(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  return raw.replace(/\/+$/, "");
}

const PROXY_URL = normalizeOrigin(process.env.MCP_PROXY_URL) || DEFAULT_PROXY_URL;

function endpoint(proxyUrl) {
  const origin = normalizeOrigin(proxyUrl) || DEFAULT_PROXY_URL;
  return origin + MCP_PATH;
}

/** The two headers this gateway reads for attribution. */
function headersFor(label) {
  return {
    "x-mcp-client-name": label,
    "x-mcp-proxy": PROXY_URL,
  };
}

const clients = Object.freeze({
  vscode: Object.freeze({
    id: "vscode",
    label: "Visual Studio Code",
    docs: "https://code.visualstudio.com/docs/agents/reference/mcp-configuration",
    configFile: ".vscode/mcp.json",
    rootKey: "servers",
    urlField: "url",
    headersSupported: true,
    headers: headersFor("Visual Studio Code"),
    config(options) {
      const o = options || {};
      return {
        servers: {
          [o.name || SERVER_NAME]: {
            type: "http",
            url: endpoint(o.proxyUrl),
            headers: headersFor("Visual Studio Code"),
          },
        },
      };
    },
  }),

  opencode: Object.freeze({
    id: "opencode",
    label: "OpenCode",
    docs: "https://opencode.ai/docs/mcp-servers/",
    configFile: "opencode.jsonc",
    rootKey: "mcp.servers",
    urlField: "url",
    headersSupported: true,
    headers: headersFor("OpenCode"),
    config(options) {
      const o = options || {};
      return {
        $schema: "https://opencode.ai/config.json",
        mcp: {
          servers: {
            [o.name || SERVER_NAME]: {
              type: "remote",
              url: endpoint(o.proxyUrl),
              // The gateway authenticates with headers, not OAuth.
              oauth: false,
              headers: headersFor("OpenCode"),
            },
          },
        },
      };
    },
  }),

  windsurf: Object.freeze({
    id: "windsurf",
    label: "Windsurf",
    docs: "https://docs.devin.ai/windsurf/plugins/cascade/mcp",
    configFile: "~/.codeium/windsurf/mcp_config.json",
    rootKey: "mcpServers",
    urlField: "serverUrl",
    headersSupported: true,
    headers: headersFor("Windsurf"),
    config(options) {
      const o = options || {};
      return {
        mcpServers: {
          [o.name || SERVER_NAME]: {
            serverUrl: endpoint(o.proxyUrl),
            headers: headersFor("Windsurf"),
          },
        },
      };
    },
  }),

  cursor: Object.freeze({
    id: "cursor",
    label: "Cursor",
    docs: "https://cursor.com/docs/context/mcp",
    configFile: ".cursor/mcp.json",
    rootKey: "mcpServers",
    urlField: "url",
    headersSupported: true,
    headers: headersFor("Cursor"),
    config(options) {
      const o = options || {};
      return {
        mcpServers: {
          [o.name || SERVER_NAME]: {
            url: endpoint(o.proxyUrl),
            headers: headersFor("Cursor"),
          },
        },
      };
    },
  }),

  jetbrains: Object.freeze({
    id: "jetbrains",
    label: "JetBrains",
    docs: "https://www.jetbrains.com/help/ai-assistant/mcp.html",
    configFile: "Settings | Tools | AI Assistant | Model Context Protocol (MCP)",
    rootKey: "mcpServers",
    urlField: "url",
    // AI Assistant documents url only; header support is UNVERIFIED.
    headersSupported: false,
    headers: headersFor("JetBrains"),
    config(options) {
      const o = options || {};
      return {
        mcpServers: {
          [o.name || SERVER_NAME]: {
            url: endpoint(o.proxyUrl),
          },
        },
      };
    },
  }),
});

/**
 * Resolve an editor identity from request headers.
 * Delegates to lib/mcp-identity.js; do not add matching rules here.
 */
function identify(headers, options) {
  const opts = options || {};
  return mcpIdentity.resolveIdentity({
    headers: headers || {},
    workspaces: opts.workspaces || [],
  });
}

/** Build the four actor fields the gateway logs (api.js requestActor). */
function actorFields(headers, options) {
  return mcpIdentity.actorFields({ headers: headers || {} }, options || {});
}

module.exports = {
  SERVER_NAME,
  MCP_PATH,
  DEFAULT_PROXY_URL,
  PROXY_URL,
  endpoint,
  clients,
  identify,
  actorFields,
  headerValue: mcpIdentity.headerValue,
};
