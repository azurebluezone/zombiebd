#!/usr/bin/env node
"use strict";

/**
 * tests/admin-routing-ui-check.js
 *
 * Static gate for the Routing / Providers UI contract:
 *   - the Free filter lives inside the provider dropdown (no separate checkbox)
 *   - selected group chips and in-group catalog rows are blue
 *   - the Routing sidebar entry has no icon
 *   - the provider table has no Status column; one square green/red status
 *     button sits with Edit and Delete, and key/env are icons only
 *
 * Browser rendering is NOT covered here; this proves the shipped markup and
 * the values the render functions use.
 *
 * Prints ADMIN_ROUTING_UI_STATIC_OK only when every check passes.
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

function section(startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  assert.ok(start >= 0, "marker not found: " + startMarker);
  const end = html.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, "end marker not found after " + startMarker);
  return html.slice(start, end);
}

check("FREE_FILTER_IN_PROVIDER_DROPDOWN", () => {
  const select = section('id="routingProviderFilter"', "</select>");
  assert.ok(select.includes('value="__free__"'), "free option missing from the provider dropdown");
  assert.ok(select.includes("Free models only"), "free option label missing");
  assert.ok(!html.includes('id="routingFreeOnly"'), "separate free checkbox still present");
  assert.ok(!html.includes("routingFreeOnly"), "stale free checkbox reference still present");
});

check("FREE_FILTER_LOGIC", () => {
  assert.ok(
    html.includes("const freeOnly = provider === '__free__';"),
    "freeOnly is not derived from the dropdown value",
  );
  assert.ok(
    html.includes("if (provider && !freeOnly && m.provider !== provider) return false;"),
    "provider filter does not skip the free pseudo-provider",
  );
});

check("SELECTED_MODELS_BLUE", () => {
  const css = section(".routing-chip {", ".routing-row-selected");
  assert.ok(/background:var\(--blue\)/.test(css), "chips are not blue");
  assert.ok(html.includes(".routing-row-selected"), "selected catalog row class missing");
  assert.ok(
    html.includes('style="background:var(--blue)" title="In group"'),
    "in-group indicator is not blue",
  );
});

check("ROUTING_NAV_HAS_NO_ICON", () => {
  const nav = section('<div class="nav-item" data-page="routing"', "</div>");
  assert.ok(!/<i\b/.test(nav), "Routing nav still contains an icon element");
  assert.ok(nav.includes("Routing"), "Routing label missing");
});

check("PROVIDER_TABLE_NO_STATUS_COLUMN", () => {
  const table = section('<table id="providerGrid"', "</table>");
  const header = table.slice(0, table.indexOf("</thead>"));
  assert.ok(!header.includes("<th>Status</th>"), "Status column still present");
  const headers = (header.match(/<th>/g) || []).length;
  assert.strictEqual(headers, 10, "expected 10 columns, found " + headers);
  assert.ok(table.includes('colspan="10"'), "loading row colspan is not 10");
});

check("PROVIDER_KEY_ENV_ICON_ONLY", () => {
  assert.ok(html.includes("bi-key-fill"), "stored-key icon missing");
  assert.ok(html.includes("bi-file-earmark-code"), "env-source icon missing");
  assert.ok(html.includes("bi-database"), "db-source icon missing");
  assert.ok(!html.includes(">key: "), "visible key: text still rendered");
  assert.ok(!html.includes(">DB-managed<"), "visible DB-managed text still rendered");
  assert.ok(!html.includes(">from .env<"), "visible from .env text still rendered");
});

check("PROVIDER_STATUS_MERGED_WITH_ACTIONS", () => {
  const actions = section('class="refresh-btn prov-status-btn"', "</td>");
  assert.ok(actions.includes("background:${on ? 'var(--green)' : 'var(--red)'}"), "status button is not green/red");
  assert.ok(actions.includes("border-radius:0"), "status button still has a border radius");
  assert.ok(actions.includes("openProviderModal("), "edit button missing from the actions cell");
  assert.ok(actions.includes("deleteProvider("), "delete button missing from the actions cell");
});

check("NO_STALE_STATUS_SWITCH", () => {
  assert.ok(!html.includes("stateClass"), "stale stateClass reference");
  assert.ok(!html.includes("${toggle}"), "stale toggle cell reference");
});

console.log("");
console.log("passed=" + passed + " failed=" + failed);
if (failed === 0) console.log("ADMIN_ROUTING_UI_STATIC_OK");
process.exit(failed === 0 ? 0 : 1);
