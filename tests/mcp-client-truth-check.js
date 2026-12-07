#!/usr/bin/env node
"use strict";

/**
 * tests/mcp-client-truth-check.js
 *
 * Gate for contract gc-mxco3wyb:
 *   - the adapter resolves the real editor and logs CLIENT_IDENTIFIED
 *   - transports hand headers to handleRpc
 *   - main-sync forwards editor identity + X-MCP-Proxy
 *   - the gateway logs client and proxy separately
 *   - mcp_connections has a proxy column and a real SQLite round-trip keeps it
 *
 * Prints T1=OK ... then MCP_CLIENT_TRUTH_OK only when every check passes.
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

const registry = read("universal-adapter/registry.js");
const httpTransport = read("universal-adapter/transport-http.js");
const sync = read("universal-adapter/main-sync.js");
const api = read("api.js");
const ledger = read("lib/mcp-ledger.js");

check(
  "T1",
  registry.includes("resolveIdentity") &&
    registry.includes("CLIENT_IDENTIFIED") &&
    registry.includes("clientInfo"),
  "adapter does not resolve/log the editor identity",
);

check(
  "T2",
  /handleRpc\(parsed,\s*\{/.test(httpTransport) &&
    httpTransport.includes("headers: req.headers"),
  "transport-http does not pass request headers to handleRpc",
);

check(
  "T3",
  sync.includes("X-MCP-Proxy") &&
    (sync.includes("opts.identity") || sync.includes("options.identity")) &&
    sync.includes("X-MCP-Client-Name"),
  "main-sync does not forward editor identity + proxy header",
);

const actorIndex = api.indexOf("function requestActor");
const actorSeg = actorIndex < 0 ? "" : api.slice(actorIndex, actorIndex + 1400);
check(
  "T4",
  /proxy:/.test(actorSeg) && /x-mcp-proxy/.test(actorSeg),
  "gateway requestActor does not expose client/proxy separately",
);

check(
  "T5",
  ledger.includes('"proxy"') && /proxy = COALESCE/.test(ledger),
  "mcp_connections is missing the proxy column or its upsert",
);

try {
  const { DatabaseSync } = require("node:sqlite");
  const store = require(path.join(ROOT, "lib/mcp-ledger.js"));
  const db = new DatabaseSync(":memory:");
  store.ensureSchema(db);
  store.record(db, {
    url: "/mcp",
    method: "tools/call",
    client: "JetBrains",
    client_id: "jetbrains",
    proxy: "main-sync",
    agent: "jetbrains",
    handshake_status: "tool_called",
    session_id: "s1",
  });
  const row = store.list(db, 5)[0];
  const cols = db.prepare("PRAGMA table_info(mcp_connections)").all().map((c) => c.name);
  const ok =
    row &&
    row.client === "JetBrains" &&
    row.proxy === "main-sync" &&
    cols.includes("proxy");
  check("T6", ok, "sqlite proxy round-trip failed; columns=" + cols.join(","));
} catch (error) {
  check("T6", false, String((error && error.message) || error).slice(0, 160));
}

for (const file of [
  "api.js",
  "lib/mcp-ledger.js",
  "universal-adapter/registry.js",
  "universal-adapter/main-sync.js",
  "universal-adapter/transport-http.js",
  "universal-adapter/transport-stdio.js",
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
  console.error("MCP_CLIENT_TRUTH_FAILED");
  process.exit(1);
}
console.log("MCP_CLIENT_TRUTH_OK");
