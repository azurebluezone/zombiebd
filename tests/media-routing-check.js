#!/usr/bin/env node
"use strict";

/*
 * Media routing + sidebar account row acceptance check.
 *
 * Contract gc-mxfe2edy. Proves:
 *   ui        — the signed-in user chip lives in the sidebar footer, opens a
 *               Settings/Log out menu, and is gone from the composer.
 *   routing   — a request carrying image/audio parts moves a media-capable
 *               provider attempt to the front, and a text-only request keeps
 *               its original order.
 *   capability— MEDIA_MODELS grants media to one model on an otherwise
 *               text-only provider, while a non-declared model stays false.
 *
 * Run: node tests/media-routing-check.js
 */

const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert");

const ROOT = path.resolve(__dirname, "..");
let failures = 0;

function check(marker, fn) {
  try {
    fn();
    console.log(marker);
  } catch (error) {
    failures += 1;
    console.log(
      "FAIL " + marker + " :: " + (error && error.message ? error.message : error),
    );
  }
}

// Declared before the provider module loads so capabilitiesFor reads it.
process.env.MEDIA_MODELS = "gemini-3-8-flash,gemini-3.5-flash";

const mediaRouting = require(path.join(ROOT, "lib", "media-routing.js"));
const provider = require(path.join(ROOT, "provider", "index.js"));

const mediaMessage = [
  {
    role: "user",
    content: [
      { type: "text", text: "what is in this image?" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
    ],
  },
];
const textMessage = [{ role: "user", content: "plain text only" }];

check("MEDIA_ROUTING_OK", () => {
  assert.strictEqual(mediaRouting.messagesHaveMedia(mediaMessage), true);
  assert.strictEqual(mediaRouting.messagesHaveMedia(textMessage), false);

  const attempts = [
    { model: "text-only", providerId: "p1", candidate: { config: { id: "p1" } } },
    { model: "vision", providerId: "p2", candidate: { config: { id: "p2" } } },
  ];
  const caps = (_cfg, _providerId, model) => ({ media: model === "vision" });

  const ordered = mediaRouting.orderAttemptsForMedia(
    attempts,
    mediaMessage,
    caps,
  );
  assert.strictEqual(ordered[0].model, "vision", "vision attempt not first");
  assert.strictEqual(ordered[1].model, "text-only");

  const untouched = mediaRouting.orderAttemptsForMedia(
    attempts,
    textMessage,
    caps,
  );
  assert.strictEqual(untouched[0].model, "text-only");

  const noCapable = mediaRouting.orderAttemptsForMedia(
    attempts,
    mediaMessage,
    () => ({ media: false }),
  );
  assert.strictEqual(noCapable[0].model, "text-only");
});

check("MEDIA_CAPABILITY_OK", () => {
  // No models row: supports() treats an unknown row as "not vetoed".
  provider.setDatabase({ prepare: () => ({ get: () => undefined }) });
  const declared = provider.capabilitiesFor(
    { id: "coarena", type: "openai" },
    "coarena",
    "gemini-3-8-flash",
  );
  assert.strictEqual(declared.media, true, "declared media model stayed false");

  const textOnly = provider.capabilitiesFor(
    { id: "coarena", type: "openai" },
    "coarena",
    "deepseek-v4-1-flash-1017",
  );
  assert.strictEqual(textOnly.media, false, "text-only model gained media");
});

check("SIDEBAR_USER_CHIP_OK", () => {
  const html = fs.readFileSync(path.join(ROOT, "public", "chat.html"), "utf8");
  const sidebar = html.indexOf("<!-- Sidebar footer: account row");
  const main = html.indexOf("<main ");
  const chip = html.indexOf('id="authUserChip"');

  assert.ok(sidebar > 0, "sidebar account footer missing");
  assert.ok(main > 0, "main workspace marker missing");
  assert.ok(chip > sidebar, "authUserChip is not inside the sidebar footer");
  assert.ok(chip < main, "authUserChip still appears after the main workspace");

  assert.ok(html.includes('id="sidebarUserMenu"'), "user menu missing");
  assert.ok(html.includes('id="authUserAvatar"'), "avatar missing");
  assert.ok(html.includes('id="logoutBtn"'), "logout button missing");
  assert.ok(
    html.includes("onclick=\"closeUserMenu();openModal('settings')\""),
    "Settings menu item missing",
  );
  assert.ok(html.includes("function toggleUserMenu"), "toggleUserMenu missing");
  assert.ok(html.includes("function closeUserMenu"), "closeUserMenu missing");

  // The composer right-controls block must no longer carry the chip.
  const composer = html.slice(
    html.indexOf("<!-- Right controls:"),
    html.indexOf("<!-- BOTTOM INPUT PILL CONTAINER"),
  );
  assert.ok(
    composer.indexOf('id="authUserChip"') === -1,
    "authUserChip still present in the composer",
  );
});

check("MEDIA_WIRING_OK", () => {
  const api = fs.readFileSync(path.join(ROOT, "api.js"), "utf8");
  const providerSrc = fs.readFileSync(
    path.join(ROOT, "provider", "index.js"),
    "utf8",
  );
  assert.ok(
    api.includes('require("./lib/media-routing.js")'),
    "api.js does not import media-routing",
  );
  assert.ok(
    (api.match(/orderAttemptsForMedia\(/g) || []).length >= 3,
    "media-aware ordering is not applied to every attempt list",
  );
  assert.ok(providerSrc.includes("MEDIA_MODELS"), "MEDIA_MODELS not declared");
  assert.ok(
    providerSrc.includes("declaredMediaModel"),
    "declaredMediaModel helper missing",
  );
});

if (failures > 0) {
  console.log("MEDIA_ROUTING_CHECK_FAIL");
  process.exit(1);
}
console.log("MEDIA_ROUTING_CHECK_OK");
