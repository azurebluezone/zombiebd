#!/usr/bin/env node
"use strict";

/**
 * scripts/build-tailwind.js — compile the two production stylesheets locally.
 *
 * Hard project rule: node_modules must never exist inside this repository.
 * The Tailwind CLI therefore lives outside the checkout and this script
 * refuses to run while a project-local node_modules directory exists.
 *
 * Run: npm run css:build
 * CLI lookup order:
 *   1. ZC_TAILWIND_CLI  (explicit path to tailwindcss/lib/cli.js)
 *   2. ZC_TAILWIND_HOME (default /tmp/opencode/zc-tailwind-cli)
 *   3. a globally resolvable tailwindcss install
 * Output:
 *   public/assets/tailwind.chat.css
 *   public/assets/tailwind.home.css
 */

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const INPUT = path.join(ROOT, "public", "assets", "tailwind.input.css");
const PROJECT_NODE_MODULES = path.join(ROOT, "node_modules");
const EXTERNAL_HOME = process.env.ZC_TAILWIND_HOME || "/tmp/opencode/zc-tailwind-cli";

const TARGETS = [
  { config: "tailwind.chat.config.js", output: "public/assets/tailwind.chat.css" },
  { config: "tailwind.home.config.js", output: "public/assets/tailwind.home.css" },
];

function fail(message) {
  console.error(message);
  process.exit(1);
}

// The repository ships zero node_modules; a local install would also break
// tests/portability-check.js and the project's dependency-free contract.
if (fs.existsSync(PROJECT_NODE_MODULES)) {
  fail(
    "NODE_MODULES_FORBIDDEN: /home/sahon/zombiebd must not contain node_modules.\n" +
      "Remove it (rm -rf node_modules) and keep the Tailwind CLI outside the repo.",
  );
}

function resolveCli() {
  const candidates = [];
  if (process.env.ZC_TAILWIND_CLI) candidates.push(process.env.ZC_TAILWIND_CLI);
  candidates.push(path.join(EXTERNAL_HOME, "node_modules", "tailwindcss", "lib", "cli.js"));
  try {
    candidates.push(require.resolve("tailwindcss/lib/cli.js"));
  } catch (_) {
    /* not installed inside or beside this script; expected */
  }
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return fail(
    "TAILWIND_CLI_MISSING: install the CLI outside this repo.\n" +
      "  mkdir -p " + EXTERNAL_HOME + " && cd " + EXTERNAL_HOME + "\n" +
      "  printf '{\"name\":\"zc-tailwind-cli\",\"private\":true}\\n' > package.json\n" +
      "  npm install --no-save tailwindcss@3.4.17 @tailwindcss/forms@0.5.10 @tailwindcss/container-queries@0.1.1\n" +
      "Then rerun: npm run css:build\n" +
      "Or set ZC_TAILWIND_CLI to an existing tailwindcss/lib/cli.js path.",
  );
}

// Config files require the plugins by bare name; NODE_PATH points that lookup
// at the external install without copying anything into the project.
function modulesRootFor(cliPath) {
  const parts = cliPath.split(path.sep);
  const index = parts.lastIndexOf("node_modules");
  if (index < 0) return "";
  return parts.slice(0, index + 1).join(path.sep);
}

function buildOne(cli, modulesRoot, target) {
  const env = { ...process.env };
  if (modulesRoot) {
    env.NODE_PATH = [modulesRoot, env.NODE_PATH].filter(Boolean).join(path.delimiter);
  }
  execFileSync(
    process.execPath,
    [
      cli,
      "-c",
      path.join(ROOT, target.config),
      "-i",
      INPUT,
      "-o",
      path.join(ROOT, target.output),
      "--minify",
    ],
    { cwd: ROOT, env, stdio: "inherit" },
  );
  const written = path.join(ROOT, target.output);
  const bytes = fs.existsSync(written) ? fs.statSync(written).size : 0;
  if (!bytes) fail("TAILWIND_OUTPUT_EMPTY: " + target.output);
  console.log("TAILWIND_CSS_OK " + target.output + " bytes=" + bytes);
}

function main() {
  const cli = resolveCli();
  const modulesRoot = modulesRootFor(cli);
  for (const target of TARGETS) buildOne(cli, modulesRoot, target);
  if (fs.existsSync(PROJECT_NODE_MODULES)) {
    fail("NODE_MODULES_FORBIDDEN: node_modules appeared during the build.");
  }
  console.log("TAILWIND_BUILD_OK targets=" + TARGETS.length);
}

main();
