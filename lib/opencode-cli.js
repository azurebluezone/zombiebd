"use strict";

/*
 * lib/opencode-cli.js - one resolver for every OpenCode CLI consumer.
 *
 * The desktop app installs its CLI under a versioned directory
 * (~/.config/ai.opencode.desktop/cli/<version>-<arch>/opencode-cli). Tests
 * must not pin a version: an app update would make the path stale while the
 * CLI is still installed. Resolution order is explicit env override, the
 * newest desktop CLI, PATH, then the usual user-local locations.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

function isExecutable(file) {
  if (!file) return false;
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && (stat.mode & 0o111) !== 0;
  } catch (_) {
    return false;
  }
}

function realOrSelf(file) {
  try {
    return fs.realpathSync(file);
  } catch (_) {
    return file;
  }
}

function desktopCliDirs() {
  const roots = [];
  if (process.env.OPENCODE_CLI_DIR) roots.push(process.env.OPENCODE_CLI_DIR);
  const home = process.env.HOME || os.homedir();
  if (home) {
    roots.push(path.join(home, ".config", "ai.opencode.desktop", "cli"));
  }
  const dirs = [];
  for (const root of roots) {
    let names = [];
    try {
      names = fs.readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    } catch (_) {
      continue;
    }
    for (const name of names) dirs.push(path.join(root, name));
  }
  return dirs;
}

function pathCandidates() {
  const out = [];
  const names = process.platform === "win32"
    ? ["opencode.exe", "opencode-cli.exe"]
    : ["opencode", "opencode-cli"];
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) out.push(path.join(dir, name));
  }
  return out;
}

function candidates() {
  const out = [];
  const add = (file) => {
    if (!file) return;
    const resolved = realOrSelf(file);
    if (!out.includes(resolved)) out.push(resolved);
  };
  add(process.env.OPENCODE_CLI);
  for (const dir of desktopCliDirs()) {
    add(path.join(dir, "opencode-cli"));
    add(path.join(dir, "opencode"));
  }
  for (const file of pathCandidates()) add(file);
  const home = process.env.HOME || os.homedir();
  if (home) {
    add(path.join(home, ".local", "node", "bin", "opencode"));
    add(path.join(home, ".local", "bin", "opencode"));
  }
  add("/usr/local/bin/opencode");
  add("/usr/bin/opencode");
  return out;
}

function resolveOpencodeCli() {
  for (const file of candidates()) {
    if (isExecutable(file)) return file;
  }
  return "";
}

function describeOpencodeCli() {
  const resolved = resolveOpencodeCli();
  return {
    resolved,
    candidates: candidates().map((file) => ({ file, executable: isExecutable(file) })),
  };
}

module.exports = { resolveOpencodeCli, describeOpencodeCli, candidates };
