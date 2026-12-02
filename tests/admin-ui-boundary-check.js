#!/usr/bin/env node
"use strict";

/**
 * tests/admin-ui-boundary-check.js
 *
 * Enforces the operator's rule: the admin panel is HTML UI only, and MCP
 * protocol/registry logic does not live in the admin layer.
 *
 *   Page:   public/admin.html carries no JSON-RPC/initialize/tools-list code,
 *           no backend logic, and every MCP action calls /api/admin/mcp-servers.
 *   Layer:  no lib/admin-*.js module contains MCP protocol code; the old
 *           lib/admin-mcp-servers.js is gone.
 *   Owner:  lib/mcp-servers.js owns probeServer/rpcCall/listServers.
 *   Mount:  api.js requires lib/mcp-servers.js and mounts its route handler.
 *
 * Prints ADMIN_UI_BOUNDARY_OK only when every check passes.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log("PASS " + name);
  } catch (error) {
    failed++;
    console.log(
      "FAIL " + name + " — " + (error && error.message ? error.message : String(error)),
    );
  }
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// Protocol markers only. Words like "MCP" or "token" in labels are fine.
const MCP_PROTOCOL =
  /jsonrpc|MCP_PROTOCOL_VERSION|tools\/list|tools\/call|protocolVersion|mcp-session|method\s*:\s*["']initialize["']/i;
const BACKEND_LOGIC = /child_process|node:sqlite|DatabaseSync|servers\.json/;

const html = read("public/admin.html");
const api = read("api.js");

check("ADMIN_PAGE_UI_ONLY", () => {
  assert.ok(!MCP_PROTOCOL.test(html), "admin.html carries MCP protocol code");
  assert.ok(!BACKEND_LOGIC.test(html), "admin.html carries backend logic");
  const calls = (html.match(/\/api\/admin\/mcp-servers/g) || []).length;
  assert.ok(calls >= 5, "MCP actions do not route through the admin API: " + calls);
  assert.ok(
    !/fetch\(\s*(url|mcpUrl|serverUrl|endpoint)\b/.test(html),
    "admin.html dials a user-supplied URL directly",
  );
});

check("ADMIN_LAYER_HAS_NO_MCP_LOGIC", () => {
  const dir = path.join(ROOT, "lib");
  const adminFiles = fs
    .readdirSync(dir)
    .filter((name) => /^admin-.*\.js$/.test(name));
  assert.ok(adminFiles.length >= 2, "admin modules not found");
  for (const name of adminFiles) {
    const src = fs.readFileSync(path.join(dir, name), "utf8");
    assert.ok(
      !MCP_PROTOCOL.test(src),
      "lib/" + name + " carries MCP protocol code",
    );
  }
});

check("MCP_LOGIC_OWNED_OUTSIDE_ADMIN", () => {
  assert.ok(
    !fs.existsSync(path.join(ROOT, "lib", "admin-mcp-servers.js")),
    "lib/admin-mcp-servers.js still exists",
  );
  const src = read("lib/mcp-servers.js");
  assert.ok(/jsonrpc/.test(src), "lib/mcp-servers.js does not own JSON-RPC");
  assert.ok(/MCP_PROTOCOL_VERSION/.test(src), "protocol version missing");
  assert.ok(/function rpcCall/.test(src), "rpcCall missing");
  assert.ok(/function probeServer/.test(src), "probeServer missing");
  assert.ok(/function listServers/.test(src), "listServers missing");
  assert.ok(/module\.exports = \{ handle, isRoute, probeServer, listServers \}/.test(src), "exports changed");
});

check("API_MOUNTS_MCP_MODULE", () => {
  assert.ok(
    api.includes('require("./lib/mcp-servers")'),
    "api.js does not require lib/mcp-servers.js",
  );
  assert.ok(
    !api.includes("./lib/admin-mcp-servers"),
    "api.js still points at the admin-named MCP module",
  );
  assert.ok(
    /mcpServers\.handle\(adminApiContext\(\)/.test(api),
    "api.js does not mount the MCP route handler",
  );
});

console.log("");
console.log("passed=" + passed + " failed=" + failed);
if (failed === 0) console.log("ADMIN_UI_BOUNDARY_OK");
process.exit(failed === 0 ? 0 : 1);
