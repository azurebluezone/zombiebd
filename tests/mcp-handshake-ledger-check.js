#!/usr/bin/env node
"use strict";
/**
 * tests/mcp-handshake-ledger-check.js
 *
 * Deterministic gate for contract gc-mxcmof84:
 *   - no guessed "hermes" editor in the HTTP/API path
 *   - resolveClientIdentity derives attribution from lib/mcp-identity
 *   - session_log carries protocol/handshake/client columns and writes them
 *   - MCP initialize persists the negotiated handshake
 *
 * Prints H1=OK ... then MCP_HANDSHAKE_LEDGER_OK only when every check passes.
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
const store = read("lib/session-log-store.js");

const REQUIRED_COLUMNS = [
  "protocol_version",
  "requested_protocol_version",
  "protocol_fallback",
  "client_source",
  "client_version",
  "handshake_at",
];

check(
  "H1",
  !api.includes('parsed.editor || "hermes"'),
  "hardcoded hermes editor fallback is still present in api.js",
);

const ciStart = api.indexOf("function resolveClientIdentity");
const ciEnd = api.indexOf("function actorHeader");
const ciBody = ciStart >= 0 && ciEnd > ciStart ? api.slice(ciStart, ciEnd) : "";
check(
  "H2",
  /mcpIdentity\.(actorFields|resolveIdentity)/.test(ciBody),
  "resolveClientIdentity does not derive attribution from lib/mcp-identity",
);

const missingColumns = REQUIRED_COLUMNS.filter(
  (name) => !store.includes('"' + name + '"'),
);
check(
  "H3",
  missingColumns.length === 0,
  "session_log is missing columns: " + missingColumns.join(","),
);

check(
  "H4",
  /protocol_version\s*=\s*COALESCE/.test(store),
  "session_log upsert does not write protocol_version",
);

const initStart = api.indexOf('"MCP_INIT"');
const initEnd = api.indexOf("jsonResponse(res, 200, {", initStart);
const initSeg = initStart >= 0 ? api.slice(initStart, initEnd + 60) : "";
check(
  "H5",
  /protocol_version:/.test(initSeg),
  "MCP initialize does not persist the negotiated protocol in session_log",
);

check(
  "H7",
  store.includes('"client_source"') && store.includes('"handshake_at"'),
  "session_log does not persist client_source/handshake_at",
);

for (const file of ["api.js", "lib/session-log-store.js"]) {
  try {
    execFileSync(process.execPath, ["--check", path.join(ROOT, file)], {
      stdio: "pipe",
    });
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
  console.error("MCP_HANDSHAKE_LEDGER_FAILED");
  process.exit(1);
}
console.log("MCP_HANDSHAKE_LEDGER_OK");
