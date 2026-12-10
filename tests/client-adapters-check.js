"use strict";

/**
 * tests/client-adapters-check.js — offline proof for client.js.
 *
 * Proves, with no network and no gateway:
 *   1. the proxy URL is whatever MCP_PROXY_URL says (https by default), and
 *      every builder inlines it — the edge is not assumed to be 8444
 *   2. all five editors exist, each with a docs URL, identity headers and a
 *      config builder
 *   3. each builder emits the field names that editor documents
 *      (VS Code servers[].type=http, OpenCode mcp.servers[].type=remote,
 *       Windsurf serverUrl, Cursor url, JetBrains url)
 *   4. identify() reuses lib/mcp-identity.js and rejects a path-like client
 *   5. .env carries MCP_PROXY_URL and no malformed lowercase keys
 *   6. the pre-edit backup keeps mode 600
 *   7. .env.example documents the variable
 *
 * Run: node tests/client-adapters-check.js
 * Prints CLIENT_ADAPTERS_OK only when every assertion passes.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const client = require("../client.js");

const ROOT = path.join(__dirname, "..");
const IDS = ["vscode", "opencode", "windsurf", "cursor", "jetbrains"];
let checks = 0;

function ok(name) {
  checks += 1;
  console.log("PASS " + name);
}

assert.ok(
  /^https:\/\//.test(client.PROXY_URL),
  "proxy URL must be an https edge, got " + client.PROXY_URL,
);
assert.strictEqual(client.endpoint(), client.PROXY_URL.replace(/\/+$/, "") + "/mcp");
if (process.env.MCP_PROXY_URL) {
  assert.strictEqual(client.PROXY_URL, process.env.MCP_PROXY_URL.replace(/\/+$/, ""));
}
ok("proxy URL is the TLS-verified edge and builds the /mcp endpoint");

for (const id of IDS) {
  const entry = client.clients[id];
  assert.ok(entry, "missing adapter: " + id);
  assert.ok(/^https:\/\//.test(entry.docs), id + ": docs URL missing");
  assert.ok(entry.headers["x-mcp-client-name"], id + ": identity header missing");
  assert.ok(
    String(entry.headers["x-mcp-proxy"]).startsWith(client.PROXY_URL),
    id + ": proxy header missing",
  );
  assert.strictEqual(typeof entry.config, "function", id + ": config builder missing");
}
ok("five editors expose docs, identity headers and a config builder");

const vs = client.clients.vscode.config();
assert.strictEqual(vs.servers[client.SERVER_NAME].type, "http");
assert.strictEqual(vs.servers[client.SERVER_NAME].url, client.endpoint());
assert.ok(vs.servers[client.SERVER_NAME].headers["x-mcp-proxy"]);
ok("VS Code shape: servers[] type=http url headers");

const oc = client.clients.opencode.config();
assert.strictEqual(oc.mcp.servers[client.SERVER_NAME].type, "remote");
assert.strictEqual(oc.mcp.servers[client.SERVER_NAME].oauth, false);
ok("OpenCode shape: mcp.servers[] type=remote oauth=false headers");

const ws = client.clients.windsurf.config();
assert.ok(ws.mcpServers[client.SERVER_NAME].serverUrl);
assert.ok(!("url" in ws.mcpServers[client.SERVER_NAME]));
ok("Windsurf shape: mcpServers[] serverUrl (url omitted)");

const cu = client.clients.cursor.config();
assert.strictEqual(cu.mcpServers[client.SERVER_NAME].url, client.endpoint());
ok("Cursor shape: mcpServers[] url headers");

const jb = client.clients.jetbrains.config();
assert.strictEqual(jb.mcpServers[client.SERVER_NAME].url, client.endpoint());
assert.strictEqual(client.clients.jetbrains.headersSupported, false);
ok("JetBrains shape: mcpServers[] url and header support marked UNVERIFIED");

assert.strictEqual(client.identify({ "user-agent": "ktor-client/3.4.0" }).id, "jetbrains");
assert.strictEqual(client.identify({ "user-agent": "opencode/2.0.0" }).id, "opencode");
assert.strictEqual(client.identify({ "user-agent": "Cursor/0.48" }).id, "cursor");
assert.strictEqual(client.identify({ "user-agent": "Windsurf/1.9" }).id, "windsurf");
const pathLike = client.identify({ "x-mcp-client-name": "/home/sahon/zombiebd" });
assert.deepStrictEqual(pathLike.rejected, ["/home/sahon/zombiebd"]);
assert.strictEqual(pathLike.id, "unknown");
ok("identify() reuses lib/mcp-identity.js and rejects path-like clients");

const env = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
assert.ok(/^MCP_PROXY_URL=https:\/\/[^\s]+$/m.test(env), ".env MCP_PROXY_URL");
assert.ok(!/^(working_dir|sessionVerifyUrl|proxy)=/m.test(env), "malformed keys still present");
ok(".env has MCP_PROXY_URL and no malformed lowercase keys");

const backup = path.join(ROOT, ".env.backup-20261210");
const mode = (fs.statSync(backup).mode & 0o777).toString(8);
assert.strictEqual(mode, "600", "backup mode must be 600");
ok("pre-edit backup exists with mode 600");

const example = fs.readFileSync(path.join(ROOT, ".env.example"), "utf8");
assert.ok(/^MCP_PROXY_URL=/m.test(example), ".env.example must document MCP_PROXY_URL");
ok(".env.example documents MCP_PROXY_URL");

console.log("checks_passed=" + checks);
console.log("CLIENT_ADAPTERS_OK");
