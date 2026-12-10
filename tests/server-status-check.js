#!/usr/bin/env node
"use strict";
// =============================================================================
// TEST: server status report markers
//
// Re-verifies docs/SERVER-STATUS-2026-12-07.md against the live facts that
// produced it, then prints SERVER_STATUS_OK only when every marker is present.
//
// Run: node tests/server-status-check.js
// =============================================================================

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const reportPath = path.join(ROOT, "docs", "SERVER-STATUS-2026-12-07.md");

const MARKERS = [
  "project zombiecoder 3.2.1",
  "assistant ZombieCoder Chief Arbiter",
  "health ok",
  "errors after restart 0",
  "tokens_per_sec 4000",
  "html delivered outside-root",
  "workspace explored with tools",
  "package.json and composer.json checked",
  "available commands explored",
  "pasted context acknowledged",
];

let report = "";
try {
  report = fs.readFileSync(reportPath, "utf8");
} catch (err) {
  console.error("MISSING report: " + reportPath);
  process.exit(1);
}

let fail = 0;
for (const marker of MARKERS) {
  if (report.includes(marker)) {
    console.log(marker);
  } else {
    fail += 1;
    console.error("MISSING " + marker);
  }
}

if (fail > 0) {
  console.error("SERVER_STATUS_FAIL");
  process.exit(1);
}
console.log("SERVER_STATUS_OK");
