"use strict";

/**
 * tests/mcp-identity-20261207.js — offline proof for truthful client identity.
 *
 * The rule under test: a client is an editor, never a project or a path.
 *
 *   1. ktor-client User-Agent (JetBrains transport) => JetBrains, not a path
 *   2. an absolute X-MCP-Client-Dir never becomes the client
 *   3. clientInfo.name set to a workspace path is rejected
 *   4. a stale cached path is rejected
 *   5. opencode UA => OpenCode
 *   6. actorFields reports the real User-Agent as the agent
 *
 * Run: node tests/mcp-identity-20261207.js
 * Prints MCP_IDENTITY_OK ... only when every assertion passes.
 */

const assert = require("assert");
const path = require("path");
const identity = require("../lib/mcp-identity.js");

const WORKSPACE = path.join("/home", "sahon", "zombiebd");
const OTHER_PROJECT = path.join(WORKSPACE, "workspaces", "zc-live-123");

function ua(value) {
  return { "user-agent": value };
}

// 1. JetBrains over Ktor, no explicit name: the UA decides, not the cwd.
const jetbrains = identity.resolveIdentity({
  clientInfo: {},
  headers: ua("ktor-client/2.3.7"),
  cached: {},
  workspaces: [WORKSPACE, OTHER_PROJECT],
});
assert.strictEqual(jetbrains.id, "jetbrains", "ktor-client resolves to JetBrains");
assert.strictEqual(jetbrains.name, "JetBrains");
assert.strictEqual(jetbrains.source, "user-agent");
assert.ok(!identity.isPathLike(jetbrains.name), "client name is not a path");

// 2. A client dir header is not a client identity.
const withDir = identity.resolveIdentity({
  clientInfo: {},
  headers: Object.assign(
    { "x-mcp-client-name": OTHER_PROJECT },
    ua("ktor-client"),
  ),
  cached: {},
  workspaces: [WORKSPACE, OTHER_PROJECT],
});
assert.strictEqual(withDir.id, "jetbrains", "path header skipped, UA wins");
assert.ok(
  withDir.rejected.some((v) => v === OTHER_PROJECT),
  "the project path was rejected, not echoed",
);

// 3. clientInfo.name set to a workspace path is rejected.
const pathName = identity.resolveIdentity({
  clientInfo: { name: OTHER_PROJECT },
  headers: ua("ktor-client"),
  cached: {},
  workspaces: [WORKSPACE, OTHER_PROJECT],
});
assert.strictEqual(pathName.id, "jetbrains");
assert.notStrictEqual(pathName.name, OTHER_PROJECT, "path name never displayed");

// 4. A stale cached path is rejected and the UA still attributes the client.
const cachedPath = identity.resolveIdentity({
  clientInfo: {},
  headers: ua("ktor-client"),
  cached: { client: path.join(process.cwd(), "workspaces", "zc-live-123") },
  workspaces: [WORKSPACE, OTHER_PROJECT],
});
assert.strictEqual(cachedPath.id, "jetbrains");
assert.ok(
  cachedPath.rejected.some((v) => v.includes("zc-live-123")),
  "stale cached path rejected",
);

// 5. OpenCode UA resolves to OpenCode.
const opencode = identity.resolveIdentity({
  headers: ua("opencode/0.9.1"),
  workspaces: [WORKSPACE],
});
assert.strictEqual(opencode.id, "opencode");
assert.strictEqual(opencode.name, "OpenCode");

// 6. actorFields: client is an editor label, agent is the real User-Agent.
const actor = identity.actorFields(
  {
    headers: {
      "user-agent": "ktor-client/2.3.7",
      "x-mcp-client-dir": OTHER_PROJECT,
    },
  },
  { cached: {}, workspaces: [WORKSPACE, OTHER_PROJECT] },
);
assert.strictEqual(actor.client, "JetBrains");
assert.strictEqual(actor.client_id, "jetbrains");
assert.strictEqual(actor.agent, "ktor-client/2.3.7", "agent is the user agent");
assert.strictEqual(actor.user_agent, "ktor-client/2.3.7");
assert.ok(!identity.isPathLike(actor.client), "logged client is not a path");

// 7. A session row recovered from Mcp-Session-Id (fresh socket, no headers)
// still attributes the editor and carries the User-Agent.
const fromSession = identity.actorFields(
  { headers: {} },
  {
    cached: {
      client: "jetbrains",
      agent: "ktor-client/2.3.7",
      user_agent: "ktor-client/2.3.7",
    },
    workspaces: [WORKSPACE],
  },
);
assert.strictEqual(fromSession.client, "JetBrains");
assert.strictEqual(fromSession.agent, "ktor-client/2.3.7");
assert.strictEqual(fromSession.user_agent, "ktor-client/2.3.7");

// 8. A UA product/version token is not a path; an absolute path is.
assert.strictEqual(identity.isPathLike("ktor-client/2.3.7"), false);
assert.strictEqual(identity.isPathLike(OTHER_PROJECT), true);

// 9. The exported profile table is the single source for both api.js and the
// page: all six editors stay addressable.
assert.strictEqual(Array.isArray(identity.clientOptions), true);
assert.ok(identity.clientOptions.length >= 6, "clientOptions carries the profiles");

const line =
  "MCP_IDENTITY_OK client=" +
  actor.client +
  " agent=" +
  actor.agent +
  " paths_rejected=" +
  withDir.rejected.length;
console.log(line);
// Mirror to stderr: the release gate pipes stdout through `grep -q`, which
// consumes it. The same verified line must stay observable.
console.error(line);
