#!/usr/bin/env node
"use strict";

/**
 * tests/admin-english-ui-check.js
 *
 * The admin panel is English-only. A Bengali browser locale used to turn
 * "04:02:04" into "০৪:০২:০৪" in the header, and the Routing free filter
 * matched a Bengali word that the UI never shows. This gate keeps both out.
 *
 * Allowed Bengali source: the asciiDigits() digit normalizer, which exists
 * because a bn-BD <input type="number"> can submit Bengali digits. It never
 * renders text.
 *
 * Prints ADMIN_UI_ENGLISH_STATIC_OK only when every check passes.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const FILE = path.join(ROOT, "public", "admin.html");
const html = fs.readFileSync(FILE, "utf8");

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log("PASS " + name);
  } catch (error) {
    failed++;
    console.log("FAIL " + name + " — " + (error && error.message ? error.message : String(error)));
  }
}

check("NO_BN_LOCALE", () => {
  assert.ok(!html.includes("bn-BD"), "bn-BD locale still present");
});

check("FMT_TIME_USES_EN_GB", () => {
  const match = /function fmtTime\(ts\) \{[\s\S]*?\n    \}/.exec(html);
  assert.ok(match, "fmtTime not found");
  assert.ok(match[0].includes("toLocaleTimeString('en-GB'"), "fmtTime does not use en-GB");
  assert.ok(!/[\u0980-\u09FF]/.test(match[0]), "fmtTime source contains Bengali");
});

check("ALL_LOCALE_CALLS_PINNED", () => {
  const calls = html.match(/toLocale(?:Date|Time)?String\([^)]*\)/g) || [];
  assert.ok(calls.length >= 4, "expected the panel locale calls, found " + calls.length);
  for (const call of calls) {
    assert.ok(/toLocale(?:Date|Time)?String\('en-GB'/.test(call), "unpinned locale call: " + call);
  }
});

check("FREE_FILTER_IS_ENGLISH_ONLY", () => {
  const match = /function routingIsFree\(m\) \{[\s\S]*?\n    \}/.exec(html);
  assert.ok(match, "routingIsFree not found");
  assert.ok(/includes\('free'\)/.test(match[0]), "free filter does not match the English word");
  assert.ok(!/[\u0980-\u09FF]/.test(match[0]), "free filter still matches Bengali text");
});

check("NO_RENDERED_BENGALI_TEXT", () => {
  const lines = html.split("\n");
  const offenders = [];
  lines.forEach((line, index) => {
    if (!/[\u0980-\u09FF]/.test(line)) return;
    // Only the digit normalizer may contain Bengali glyphs, and it never renders.
    if (line.includes("BN_DIGITS") || line.includes("০-৯")) return;
    offenders.push((index + 1) + ": " + line.trim().slice(0, 90));
  });
  assert.deepStrictEqual(offenders, [], "Bengali text found:\n" + offenders.join("\n"));
});

check("ROUTING_PAGE_STILL_PRESENT", () => {
  for (const marker of ['id="page-routing"', 'id="routingSearch"', 'id="routingProviderFilter"', 'value="__free__"']) {
    assert.ok(html.includes(marker), "missing " + marker);
  }
});

console.log("");
console.log("passed=" + passed + " failed=" + failed);
if (failed === 0) console.log("ADMIN_UI_ENGLISH_STATIC_OK");
process.exit(failed === 0 ? 0 : 1);
