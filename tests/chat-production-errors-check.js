#!/usr/bin/env node
"use strict";

/*
 * Acceptance check for contract gc-mxf6rxy3.
 *
 * Proves with real files and the real browser helper:
 *   1. No public page references cdn.tailwindcss.com.
 *   2. chat.html and home.html link a real, non-empty locally compiled Tailwind
 *      stylesheet that carries preflight plus the project's custom tokens.
 *   3. package.json declares the reproducible css:build script and the Tailwind
 *      CLI version, while the repository itself has no node_modules and no
 *      package-lock.json (the CLI lives outside the checkout).
 *   4. public/assets/chat-url.js normalizes a loopback provider URL onto the
 *      page origin, keeps a remote provider URL untouched, and dedupes probes.
 *   5. chat.html uses ZCUrl.probePlan and stops after one hard network error.
 *   6. Every inline script block in both pages still parses.
 *
 * Run: node tests/chat-production-errors-check.js
 * Prints CHAT_PRODUCTION_ERRORS_OK only when everything passes.
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) {
    pass++;
    console.log("PASS " + name + (detail ? " - " + detail : ""));
  } else {
    fail++;
    console.log("FAIL " + name + (detail ? " - " + detail : ""));
  }
}

function read(rel) {
  try {
    return fs.readFileSync(path.join(ROOT, rel), "utf8");
  } catch (_) {
    return "";
  }
}

function bytes(rel) {
  try {
    return fs.statSync(path.join(ROOT, rel)).size;
  } catch (_) {
    return 0;
  }
}

// ── 1. No CDN on any served page ──────────────────────────────
const publicDir = path.join(ROOT, "public");
const htmlFiles = fs
  .readdirSync(publicDir)
  .filter((name) => name.toLowerCase().endsWith(".html"));
const cdnHits = htmlFiles.filter((name) =>
  /cdn\.tailwindcss\.com/i.test(read(path.join("public", name))),
);
check(
  "no page loads the Tailwind CDN",
  htmlFiles.length > 0 && cdnHits.length === 0,
  "pages=" + htmlFiles.join(",") + " cdn_hits=" + (cdnHits.join(",") || "0"),
);

// ── 2. Local compiled stylesheets ─────────────────────────────
const chatHtml = read("public/chat.html");
const homeHtml = read("public/home.html");
const chatCssPath = "public/assets/tailwind.chat.css";
const homeCssPath = "public/assets/tailwind.home.css";
const chatCss = read(chatCssPath);
const homeCss = read(homeCssPath);

check(
  "chat.html links the compiled stylesheet",
  chatHtml.includes('href="/assets/tailwind.chat.css"') &&
    bytes(chatCssPath) > 5000 &&
    chatCss.includes("box-sizing:border-box"),
  "bytes=" + bytes(chatCssPath),
);
check(
  "home.html links the compiled stylesheet",
  homeHtml.includes('href="/assets/tailwind.home.css"') &&
    bytes(homeCssPath) > 5000 &&
    homeCss.includes("box-sizing:border-box"),
  "bytes=" + bytes(homeCssPath),
);
check(
  "compiled CSS carries the project tokens",
  chatCss.includes("text-\\[13px\\]") &&
    chatCss.includes("h-\\[100dvh\\]") &&
    chatCss.includes("bg-\\[\\#9ca3af\\]") &&
    chatCss.includes("dark\\:bg-zinc-700") &&
    homeCss.includes("bg-obsidian") &&
    homeCss.includes("text-light-primary"),
  "chat arbitrary + dark variants, home custom colors",
);

// ── 3. Reproducible build metadata and repo purity ────────────
let pkg = null;
try {
  pkg = JSON.parse(read("package.json"));
} catch (_) {
  pkg = null;
}
const scripts = (pkg && pkg.scripts) || {};
const tooling = (pkg && pkg.buildTooling) || {};
check(
  "package.json declares the Tailwind build",
  String(scripts["css:build"] || "").includes("scripts/build-tailwind.js") &&
    /tailwindcss/.test(read("package.json")) &&
    String(tooling.tailwindcss || "").length > 0,
  "css:build=" + (scripts["css:build"] || "missing") + " cli=" + (tooling.tailwindcss || "missing"),
);
check(
  "node_modules never enters the repository",
  !fs.existsSync(path.join(ROOT, "node_modules")) &&
    !fs.existsSync(path.join(ROOT, "package-lock.json")) &&
    read("scripts/build-tailwind.js").includes("NODE_MODULES_FORBIDDEN"),
  "node_modules=" + (fs.existsSync(path.join(ROOT, "node_modules")) ? "present" : "absent") +
    " lock=" + (fs.existsSync(path.join(ROOT, "package-lock.json")) ? "present" : "absent"),
);

// ── 4. Loopback URL normalization (real helper) ───────────────
const helperSource = read("public/assets/chat-url.js");
function loadHelper(origin) {
  const sandbox = {
    console,
    URL,
    location: { origin },
    module: { exports: {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(helperSource, sandbox, { filename: "chat-url.js" });
  return sandbox.ZCUrl;
}

const origin = "http://localhost:5050";
const helper = loadHelper(origin);
const normalizedHttps = helper.normalizeChatBaseUrl("https://127.0.0.1/v1");
const normalizedPort = helper.normalizeChatBaseUrl("https://127.0.0.1:5050/v1/");
const remote = helper.normalizeChatBaseUrl("https://api.openai.com/v1");
check(
  "loopback provider URL becomes same-origin",
  normalizedHttps === origin + "/v1" &&
    normalizedPort === origin + "/v1" &&
    helper.isSameOrigin("https://127.0.0.1/v1") === true &&
    helper.isSameOrigin("https://api.openai.com/v1") === false,
  "https=" + normalizedHttps + " port=" + normalizedPort,
);
check(
  "remote provider URL is preserved",
  remote === "https://api.openai.com/v1",
  remote,
);
const deduped = helper.probePlan("https://127.0.0.1:5050/v1", ["https://127.0.0.1/v1/models"]);
const remotePlan = helper.probePlan("https://api.openai.com", ["https://api.openai.com/v1/models"]);
check(
  "probe plan is deduped and same-origin",
  deduped.endpoints.length === 1 &&
    deduped.endpoints[0] === origin + "/v1/models" &&
    deduped.sameOrigin === true &&
    remotePlan.endpoints.length === 2 &&
    remotePlan.sameOrigin === false,
  "loopback=" + JSON.stringify(deduped.endpoints) + " remote=" + remotePlan.endpoints.length,
);

// ── 5. chat.html uses the helper and stops on a hard failure ──
check(
  "verify flow uses the helper and stops once",
  chatHtml.includes("ZCUrl.probePlan") &&
    chatHtml.includes("hardNetworkError") &&
    chatHtml.includes("/assets/chat-url.js"),
  "probePlan + hardNetworkError + script tag",
);

// ── 6. Inline scripts still parse ─────────────────────────────
function inlineScriptsOk(html) {
  const blocks = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const block of blocks) {
    try {
      new vm.Script(block[1], { filename: "inline-script" });
    } catch (_) {
      return false;
    }
  }
  return blocks.length > 0;
}
check(
  "inline scripts parse in both pages",
  inlineScriptsOk(chatHtml) && inlineScriptsOk(homeHtml),
  "chat and home inline JS",
);

console.log("\nRESULT: " + pass + " passed, " + fail + " failed");
if (fail > 0) {
  console.log("CHAT_PRODUCTION_ERRORS_FAIL");
  process.exit(1);
}
console.log("CHAT_PRODUCTION_ERRORS_OK");
