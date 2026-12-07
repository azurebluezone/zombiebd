#!/usr/bin/env node
"use strict";

/**
 * tests/mcp-handshake-sync-check.js
 *
 * Deterministic gate for contract gc-mxcnfu0y:
 *   - mcp_connections ledger exists with the required columns
 *   - api.js persists initialize / notifications/initialized / tools/list / tools/call
 *   - main-sync declares its identity and completes the MCP handshake
 *   - both identity sources know the main-sync client
 *   - real SQLite round-trip returns client, handshake status and tools list
 *   - the tools/list log segment keeps identity + tools_list
 *   - the gate file is tracked and origin remote exists
 *
 * Prints L1=OK ... then MCP_HANDSHAKE_SYNC_OK only when every check passes.
 */

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const results = [];
function check(id, ok, detail) {
  results.push({ id, ok, detail: detail || "" });
}

const api = read("api.js");
const ledger = read("lib/mcp-ledger.js");
const sync = read("universal-adapter/main-sync.js");
const identity = read("lib/mcp-identity.js");
const protocol = read("modules/mcp-protocol.js");

// L1 — ledger columns
const needed = [
  "url",
  "method",
  "client",
  "client_id",
  "client_source",
  "agent",
  "user_agent",
  "handshake_status",
  "session_id",
  "tools_count",
  "tools_list",
];
const missing = needed.filter((n) => !ledger.includes('"' + n + '"'));
check("L1", missing.length === 0, "ledger missing columns: " + missing.join(","));

// L2 — four method sites persist
const recordCalls = (api.match(/mcpLedger\.record\(/g) || []).length;
const methods = ["initialize", "notifications/initialized", "tools/list", "tools/call"];
const missingMethods = methods.filter((m) => !api.includes(m));
check(
  "L2",
  recordCalls >= 4 && missingMethods.length === 0,
  "record calls=" + recordCalls + " missing=" + missingMethods.join(","),
);

// L3 — main-sync identity headers
const headersNeeded = ["X-MCP-Client-Name", "X-Agent-Id", "User-Agent"];
const missingHeaders = headersNeeded.filter((h) => !sync.includes(h));
check("L3", missingHeaders.length === 0, "missing headers: " + missingHeaders.join(","));

// L4 — full handshake
const lower = sync.toLowerCase();
const handshakeNeeded = ["initialize", "notifications/initialized", "mcp-session-id"];
const missingHandshake = handshakeNeeded.filter((h) => !lower.includes(h));
check(
  "L4",
  missingHandshake.length === 0,
  "missing handshake steps: " + missingHandshake.join(","),
);

// L5 — both identity sources know main-sync
const identityOk =
  identity.includes("main-sync") &&
  identity.includes("Mission Barisal Sync") &&
  protocol.includes("main-sync") &&
  protocol.includes("Mission Barisal Sync");
check("L5", identityOk, "main-sync profile missing from an identity source");

// L6 — real SQLite round-trip
try {
  const { DatabaseSync } = require("node:sqlite");
  const store = require(path.join(ROOT, "lib/mcp-ledger.js"));
  const db = new DatabaseSync(":memory:");
  store.ensureSchema(db);
  store.record(db, {
    url: "/mcp",
    method: "tools/list",
    client: "Mission Barisal Sync",
    client_id: "main-sync",
    client_source: "header",
    agent: "main-sync",
    handshake_status: "tools_listed",
    session_id: "s1",
    tools_count: 2,
    tools_list: JSON.stringify(["a", "b"]),
  });
  const row = store.list(db, 5)[0];
  const ok =
    row &&
    row.client_id === "main-sync" &&
    row.handshake_status === "tools_listed" &&
    JSON.parse(row.tools_list).length === 2;
  check("L6", ok, "sqlite round-trip failed");
} catch (error) {
  check("L6", false, String((error && error.message) || error).slice(0, 160));
}

// L7 — tools/list log segment keeps identity + tools_list
const segIndex = api.indexOf('"MCP_TOOLS_LIST"');
const seg = segIndex < 0 ? "" : api.slice(segIndex, segIndex + 900);
check(
  "L7",
  /mcpLedger\.record\(/.test(seg) && /tools_list/.test(seg) && /requestActor/.test(seg),
  "tools/list log segment lost identity or tools_list",
);

// L8 — gate tracked + origin remote
let gitOk = false;
let gitDetail = "";
try {
  const run = (args) =>
    execFileSync("git", args, { cwd: ROOT, stdio: "pipe" }).toString().trim();
  const remote = run(["remote", "get-url", "origin"]);
  const tracked = run(["ls-files", "--error-unmatch", "tests/mcp-handshake-sync-check.js"]);
  gitOk = remote.includes("zombiebd") && tracked.includes("mcp-handshake-sync-check.js");
  gitDetail = "remote=" + remote + " tracked=" + (tracked || "no");
} catch (error) {
  gitDetail = String((error && error.message) || error).slice(0, 160);
}
check("L8", gitOk, gitDetail);

// Syntax — every touched source must parse
for (const file of [
  "api.js",
  "lib/mcp-ledger.js",
  "lib/mcp-identity.js",
  "modules/mcp-protocol.js",
  "universal-adapter/main-sync.js",
]) {
  try {
    execFileSync(process.execPath, ["--check", path.join(ROOT, file)], { stdio: "pipe" });
    check("SYNTAX:" + file, true);
  } catch (error) {
    check(
      "SYNTAX:" + file,
      false,
      String((error && error.message) || error).slice(0, 160),
    );
  }
}

let failed = false;
for (const row of results) {
  console.log(row.id + "=" + (row.ok ? "OK" : "FAIL"));
  if (!row.ok) {
    failed = true;
    if (row.detail) console.error("  " + row.id + ": " + row.detail);
  }
}
if (failed) {
  console.error("MCP_HANDSHAKE_SYNC_FAILED");
  process.exit(1);
}
console.log("MCP_HANDSHAKE_SYNC_OK");
