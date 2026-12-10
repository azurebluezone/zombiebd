"use strict";

/**
 * lib/tool-paths.js — ONE root list for every tool surface.
 *
 * Why this module exists: the gateway, the universal adapter and the
 * connect/completion endpoints each used to decide for themselves where a
 * relative path lives. The adapter rooted itself at its own folder
 * (`__dirname`), so a read_file("/home/user/Documents/x.md") that the gateway
 * accepted was rejected as "path outside allowed roots" when it arrived
 * through the adapter — the same tool, two different answers.
 *
 * Every surface now asks this module instead:
 *   • gateway executeMcpTool  → resolveInput() for relative paths
 *   • universal-adapter       → roots() for its sandbox
 *   • system_info / info      → describe() to publish the real path list
 *
 * Precedence for a relative path: the caller's working dir first, then each
 * configured root in order. Nothing is guessed silently: resolveInput()
 * reports the full `tried` list so a caller can say where it looked.
 */

const path = require("path");
const fs = require("fs");
const os = require("os");
const fsScope = require("./fs-scope");

// dist/ is a build output: when this module runs from dist/lib, the project
// root is one level higher, not dist itself.
const REPO_ROOT = (() => {
  const parent = path.resolve(__dirname, "..");
  return path.basename(parent) === "dist" ? path.dirname(parent) : parent;
})();

/** Split a list env var. Comma/semicolon only — ":" is a path separator on
 *  Windows and appears inside "C:\..." on every platform. */
function envList(name) {
  return String(process.env[name] || "")
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The project workspace root, in precedence order. */
function workspaceRoot() {
  for (const name of [
    "WORKSPACE_ROOT",
    "MISSION_WORKSPACE_ROOT",
    "MCP_WORKING_DIR",
  ]) {
    const v = String(process.env[name] || "").trim();
    if (v) return path.resolve(v);
  }
  return REPO_ROOT;
}

/**
 * Every directory a tool may resolve a path against, most specific first.
 * A filesystem root ("/") is never added implicitly — that is what
 * AGENT_FS_SCOPE=unrestricted is for.
 */
function roots() {
  const out = [];
  const push = (value) => {
    if (!value) return;
    const resolved = path.resolve(String(value));
    if (resolved === path.sep || resolved === path.parse(resolved).root) return;
    if (!out.includes(resolved)) out.push(resolved);
  };

  push(workspaceRoot());
  push(REPO_ROOT);
  push(process.cwd());
  for (const dir of envList("ALLOWED_DIRS")) push(dir);
  for (const dir of envList("EXTRA_ROOTS")) push(dir);
  // Home is only part of the tool base when the operator widened the scope;
  // otherwise a relative "Documents/x.md" could silently leave the project.
  if (fsScope.mode() === "unrestricted") push(os.homedir());
  return out;
}

/** Expand "~/x" without touching the filesystem. */
function expandHome(value) {
  const raw = String(value == null ? "" : value).trim();
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

/**
 * Resolve a tool path argument.
 *
 * @param {string} input     the argument as the caller sent it
 * @param {string} [base]    the caller's working directory (for relative paths)
 * @returns {{path:string, base:string|null, exists:boolean, fallback:boolean,
 *            tried:string[]}}
 */
function resolveInput(input, base) {
  const expanded = expandHome(input) || ".";
  const tried = [];
  const candidates = [];

  if (path.isAbsolute(expanded)) {
    candidates.push({ dir: null, target: path.resolve(expanded) });
  } else {
    if (base) {
      const dir = path.resolve(String(base));
      candidates.push({ dir, target: path.resolve(dir, expanded) });
    }
    for (const root of roots()) {
      const target = path.resolve(root, expanded);
      if (candidates.some((c) => c.target === target)) continue;
      candidates.push({ dir: root, target });
    }
  }

  for (const cand of candidates) {
    if (tried.includes(cand.target)) continue;
    tried.push(cand.target);
    let exists = false;
    try {
      exists = fs.existsSync(cand.target);
    } catch (_) {
      exists = false;
    }
    if (exists) {
      return {
        path: cand.target,
        base: cand.dir,
        exists: true,
        fallback: Boolean(base && cand.dir && cand.dir !== path.resolve(String(base))),
        tried,
      };
    }
  }

  const first = candidates[0];
  return {
    path: first ? first.target : path.resolve(expanded),
    base: first ? first.dir : null,
    exists: false,
    fallback: false,
    tried,
  };
}

/** The path list published by system_info / the adapter's info tool. */
function describe() {
  const list = roots().map((dir) => {
    let exists = false;
    let isDirectory = false;
    try {
      const st = fs.statSync(dir);
      exists = true;
      isDirectory = st.isDirectory();
    } catch (_) {
      exists = false;
    }
    return { path: dir, exists, directory: isDirectory };
  });
  return {
    cwd: process.cwd(),
    repo_root: REPO_ROOT,
    workspace_root: workspaceRoot(),
    home: os.homedir(),
    scope: fsScope.mode(),
    roots: list,
  };
}

module.exports = {
  REPO_ROOT,
  workspaceRoot,
  roots,
  expandHome,
  resolveInput,
  describe,
  envList,
};
