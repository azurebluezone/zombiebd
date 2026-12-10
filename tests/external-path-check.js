#!/usr/bin/env node
"use strict";
// =============================================================================
// TEST: external directory delivery
//
// Proves the agent is not limited to the working directory:
//   1. /home/sahon/Desktop/today/work/server-status.html exists outside the root
//   2. the page is well formed and carries the live status markers
//   3. the working directory is still writable and readable (probe file)
//   4. docs/SERVER-STATUS-2026-12-07.md records the delivered result
//   5. tests/server-status-check.js still passes
//
// Prints ZC_EXTERNAL_PATH_OK only when every check passes.
// Run: node tests/external-path-check.js
// =============================================================================

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const EXTERNAL_DIR = "/home/sahon/Desktop/today/work";
const PAGE = path.join(EXTERNAL_DIR, "server-status.html");
const REPORT = path.join(ROOT, "docs", "SERVER-STATUS-2026-12-07.md");

const results = [];
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ ok: true, name, detail });
  } catch (err) {
    results.push({ ok: false, name, detail: err && err.message ? err.message : String(err) });
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

check("external page exists", () => {
  assert(fs.existsSync(PAGE), "missing " + PAGE);
  const stat = fs.statSync(PAGE);
  assert(stat.isFile() && stat.size > 2000, "page too small: " + stat.size);
  return stat.size + " bytes";
});

check("page is well formed", () => {
  const html = fs.readFileSync(PAGE, "utf8");
  assert(/<!doctype html>/i.test(html), "missing doctype");
  assert(/<title>[^<]+<\/title>/i.test(html), "missing title");
  assert(/<table/i.test(html), "missing table");
  assert(/<\/html>\s*$/i.test(html), "missing closing html tag");
  return "doctype, title, table, closing tag";
});

check("page carries live status markers", () => {
  const html = fs.readFileSync(PAGE, "utf8");
  const markers = ["zombiecoder", "3.2.1", "healthy", "81446", "errors after restart", "tokens_per_sec", "uptime"];
  for (const marker of markers) assert(html.includes(marker), "missing marker: " + marker);
  return markers.join(", ");
});

check("external directory is writable and readable", () => {
  const probe = path.join(EXTERNAL_DIR, ".zc-write-probe.txt");
  fs.writeFileSync(probe, "probe-" + process.pid);
  const back = fs.readFileSync(probe, "utf8");
  fs.unlinkSync(probe);
  assert(back === "probe-" + process.pid, "read-back mismatch");
  return "write, read, delete round trip";
});

check("working directory is still writable", () => {
  const probe = path.join(ROOT, ".zc-root-probe.txt");
  fs.writeFileSync(probe, "root");
  const back = fs.readFileSync(probe, "utf8");
  fs.unlinkSync(probe);
  assert(back === "root", "read-back mismatch");
  return "root write round trip";
});

check("report records the delivered page", () => {
  const report = fs.readFileSync(REPORT, "utf8");
  assert(report.includes("html delivered outside-root"), "report still says blocked");
  assert(report.includes("END_TO_END_TESTED"), "report has no end-to-end label");
  return "html delivered outside-root";
});

check("server status regression passes", () => {
  const out = execFileSync(process.execPath, [path.join(ROOT, "tests", "server-status-check.js")], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert(out.includes("SERVER_STATUS_OK"), "server-status-check did not print SERVER_STATUS_OK");
  return "SERVER_STATUS_OK";
});

let failed = 0;
for (const result of results) {
  if (result.ok) console.log("PASS " + result.name + " (" + result.detail + ")");
  else {
    failed += 1;
    console.error("FAIL " + result.name + " (" + result.detail + ")");
  }
}

if (failed > 0) {
  console.error("ZC_EXTERNAL_PATH_FAIL");
  process.exit(1);
}
console.log("ZC_EXTERNAL_PATH_OK");
