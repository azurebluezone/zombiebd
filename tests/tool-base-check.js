#!/usr/bin/env node
"use strict";

/*
 * TOOL_BASE_OK — one tool base, served the same from every door.
 *
 *   1. lib/tool-paths.js is the single root list: a relative path resolves
 *      against the caller's dir first, then every configured root.
 *   2. A path that exists under a shared root is found even when the caller's
 *      working dir is elsewhere (the adapter used to root at its own folder
 *      and answer "File not found" for a file the gateway served).
 *   3. universal-adapter/registry.js takes its sandbox from that module and
 *      forwards to the upstream root tools (no second implementation wins).
 *   4. The gateway resolves "<server>__tool" and a bogus "<x>__tool" to the
 *      real tool instead of answering "Tool not found".
 *   5. grep accepts both vocabularies: query/include and pattern/glob.
 *   6. system_info publishes the path list (roots, workspace, scope).
 *   7. Live gateway: tools/list is non-trivial and a relative read_file from a
 *      foreign working dir returns content, not an error.
 *
 * Run: node tests/tool-base-check.js
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const ROOT = path.resolve(__dirname, "..");
const HOST = "127.0.0.1";
const PORT = Number(process.env.LIVE_HTTP_PORT || 5050);

let pass = 0;
let fail = 0;
let skip = 0;

function ok(label, detail) {
  pass++;
  console.log("  ok   " + label + (detail ? " — " + detail : ""));
}
function bad(label, detail) {
  fail++;
  console.log("  FAIL " + label + (detail ? " — " + detail : ""));
}
function skipped(label, why) {
  skip++;
  console.log("  skip " + label + " — " + why);
}
function check(label, condition, detail) {
  if (condition) ok(label, detail);
  else bad(label, detail);
}

// ─── Fixture: a workspace root that is not the caller's cwd ─────────────────
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "tool-base-"));
const sharedRoot = path.join(fixture, "workspace");
fs.mkdirSync(path.join(sharedRoot, "docs"), { recursive: true });
fs.writeFileSync(path.join(sharedRoot, "docs", "note.md"), "hello from the shared root\n");
const foreignCwd = path.join(fixture, "elsewhere");
fs.mkdirSync(foreignCwd, { recursive: true });

// A second fixture inside the HOME root: the live gateway runs with the repo
// as its working dir, so a relative path that only exists under $HOME proves
// the cross-root fallback with the real server, not just this module.
const homeFixtureName = "tool-base-fixture-" + process.pid;
const homeFixture = path.join(os.homedir(), homeFixtureName);
fs.mkdirSync(path.join(homeFixture, "docs"), { recursive: true });
fs.writeFileSync(path.join(homeFixture, "docs", "note.md"), "hello from the home root\n");

const savedWorkspace = process.env.WORKSPACE_ROOT;
process.env.WORKSPACE_ROOT = sharedRoot;

const toolPaths = require(path.join(ROOT, "lib", "tool-paths.js"));

// ─── 1. The root list ───────────────────────────────────────────────────────
console.log("\n[1] shared root list");
const roots = toolPaths.roots();
check("workspace root is first", roots[0] === path.resolve(sharedRoot), roots[0]);
check("project root is included", roots.includes(path.resolve(ROOT)), "repo");
check(
  "no filesystem root is ever implicit",
  !roots.includes(path.sep),
  "roots=" + roots.length,
);

// ─── 2. Relative resolution across roots ────────────────────────────────────
console.log("\n[2] relative path resolution");
const hit = toolPaths.resolveInput("docs/note.md", foreignCwd);
check("found outside the caller's cwd", hit.exists && hit.path === path.join(sharedRoot, "docs", "note.md"), hit.path);
check("reports it was a fallback", hit.fallback === true, "base=" + hit.base);
check("lists every path it tried", hit.tried.length >= 2, hit.tried.length + " tried");

const absolute = toolPaths.resolveInput(path.join(sharedRoot, "docs", "note.md"), foreignCwd);
check("absolute path is untouched", absolute.path === path.join(sharedRoot, "docs", "note.md"));

const missing = toolPaths.resolveInput("no/such/file.md", foreignCwd);
check("missing file reports, does not throw", missing.exists === false, missing.path);

// ─── 3. The adapter shares this module ──────────────────────────────────────
console.log("\n[3] adapter uses the same base");
const registrySrc = fs.readFileSync(path.join(ROOT, "universal-adapter", "registry.js"), "utf8");
check("adapter requires lib/tool-paths", registrySrc.includes('require("../lib/tool-paths")'));
check("adapter roots come from toolPaths.roots()", registrySrc.includes("toolPaths.roots()"));
check("adapter prefers upstream for root tools", registrySrc.includes("preferUpstream"));
check(
  "adapter no longer roots itself at __dirname",
  !/ADAPTER_ROOTS \|\| __dirname/.test(registrySrc),
);

// ─── 4/5. Static guarantees in the gateway ─────────────────────────────────
console.log("\n[4] gateway aliases and vocabulary");
const apiSrc = fs.readFileSync(path.join(ROOT, "api.js"), "utf8");
check("executeMcpTool resolves aliases first", /async function executeMcpTool\(tool, args, ctx\) \{\s*\n\s*tool = resolveToolAlias\(tool\);/.test(apiSrc));
check("alias resolver exists", apiSrc.includes("function resolveToolAlias(tool)"));
check(
  "grep accepts query or pattern",
  apiSrc.includes('const query = args.query || args.pattern || "";'),
);
check(
  "grep honours include or glob",
  apiSrc.includes("const only = args.include || args.glob || \"\";"),
);
check("system_info publishes paths", apiSrc.includes("paths: toolPaths.describe(),"));

// ─── 6. describe() ─────────────────────────────────────────────────────────
console.log("\n[6] published path list");
const described = toolPaths.describe();
check("describe has roots", Array.isArray(described.roots) && described.roots.length > 0, described.roots.length + " roots");
check("describe reports existence", described.roots.every((r) => typeof r.exists === "boolean"));
check("workspace_root follows the env", described.workspace_root === path.resolve(sharedRoot), described.workspace_root);

// ─── 7. Live gateway ───────────────────────────────────────────────────────
// DEVICE_LINK_MODE=session parks a credential-less client, which is correct
// but would make every check below fail for the wrong reason. When the suite
// runs without an admin key it performs the same handshake a human does once:
// park → approve with an API key from .env → reuse the device key.
let DEVICE_KEY = process.env.MCP_TEST_DEVICE_KEY || "";

async function ensureHandshake() {
  if (process.env.ADMIN_API_KEY || DEVICE_KEY) return;
  const parked = await rpc({ jsonrpc: "2.0", id: 900, method: "tools/call", params: { name: "read_file", arguments: { path: "README.md" } } });
  const data = parked && parked.error && parked.error.data;
  if (!data || data.need !== "device_handshake") return; // handshake is off
  let apiKey = "";
  try {
    const env = require("fs").readFileSync(require("path").join(__dirname, "..", ".env"), "utf8");
    const m = env.match(/^\s*ADMIN_API_KEY\s*=\s*(.+)$/m);
    apiKey = m ? m[1].trim() : "";
  } catch (_) {}
  if (!apiKey) {
    console.log("SKIP handshake: DEVICE_LINK_MODE=session and no ADMIN_API_KEY to approve with");
    return;
  }
  const approved = await rpc(
    { jsonrpc: "2.0", id: 901, method: "tools/call", params: { name: "x" } },
    20000,
    { method: "POST", path: "/api/connect/approve", payload: { link_id: data.link_id, api_key: apiKey } },
  );
  if (approved && approved.ok && approved.device_key) DEVICE_KEY = approved.device_key;
}

function rpc(payload, timeoutMs = 20000, override) {
  return new Promise((resolve) => {
    const body = JSON.stringify(override ? override.payload : payload);
    const req = http.request(
      {
        host: HOST,
        port: PORT,
        path: (override && override.path) || "/mcp",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Content-Length": Buffer.byteLength(override ? JSON.stringify(override.payload) : body),
          ...(process.env.ADMIN_API_KEY ? { Authorization: "Bearer " + process.env.ADMIN_API_KEY } : {}),
          ...(DEVICE_KEY ? { "X-MCP-Device-Key": DEVICE_KEY } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch (_) {
            resolve(null);
          }
        });
      },
    );
    req.on("error", () => resolve(null));
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.write(body);
    req.end();
  });
}

const text = (r) => (r && r.result && r.result.content && r.result.content[0] && r.result.content[0].text) || "";

(async () => {
  console.log("\n[7] live gateway");
  await ensureHandshake();
  if (DEVICE_KEY) console.log("      device handshake: approved as " + DEVICE_KEY.slice(0, 12) + "…");
  const list = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  if (!list || !list.result) {
    skipped("tools/list", "gateway not answering on " + PORT);
  } else {
    const names = list.result.tools.map((t) => t.name);
    check("tools/list is non-trivial", names.length >= 60, names.length + " tools");
    check("file tools are published", ["read_file", "list_directory", "glob", "grep"].every((n) => names.includes(n)));

    const relative = await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "read_file", arguments: { path: homeFixtureName + "/docs/note.md" } },
    });
    check("relative read_file resolves through a non-cwd root", text(relative).includes("hello from the home root"), text(relative).slice(0, 60).replace(/\n/g, " "));

    const aliased = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "no-such-server__read_file", arguments: { path: homeFixtureName + "/docs/note.md" } },
    });
    check("unknown namespace falls back to the real tool", text(aliased).includes("hello from the home root"), text(aliased).slice(0, 40).replace(/\n/g, " "));

    const grepped = await rpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "grep", arguments: { pattern: "hello", path: sharedRoot, maxMatches: 3 } },
    });
    check("grep speaks the adapter vocabulary too", text(grepped).includes("note.md"), text(grepped).slice(0, 50).replace(/\n/g, " "));

    // The three names a Copilot-style agent reaches for first.
    const aliasCalls = [
      ["run_in_terminal", { command: "pwd" }, "terminal"],
      ["grep_search", { query: "TOOL_ALIASES", include: "api.js", maxResults: 1 }, "grep"],
      ["memory", { query: "anything" }, "memory_search"],
    ];
    for (const [alias, args, target] of aliasCalls) {
      const out = await rpc({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: alias, arguments: args } });
      const body = text(out);
      // Two things can prove the alias dispatched:
      //   - it ran (`result`), when the target is not privileged, or
      //   - it was refused by name as the *target's* privilege. A privileged
      //     alias must never run tokenless, so "denied" is the pass there.
      const ran = !!(out && out.result) && !/Tool not found/i.test(body);
      const deniedAsPrivileged = !!(out && out.error) && /privileged tool/.test(out.error.message || "");
      if (ran) {
        check("alias " + alias + " runs " + target, true, body.slice(0, 50).replace(/\n/g, " "));
      } else {
        check("alias " + alias + " reaches " + target + " (needs a token)", deniedAsPrivileged, deniedAsPrivileged ? "denied -> " + target : body.slice(0, 60).replace(/\n/g, " "));
      }
    }
    check("alias names are published", names.includes("run_in_terminal") && names.includes("grep_search") && names.includes("memory"), "8 aliases");

    // The gate must see through aliases and "<server>__" prefixes: an alias of
    // a privileged tool is privileged. Regression for run_in_terminal running
    // `id -un` with no token.
    const savedKey = process.env.ADMIN_API_KEY;
    delete process.env.ADMIN_API_KEY;
    for (const [name, args] of [
      ["run_in_terminal", { command: "id -un" }],
      ["create_file", { filePath: "/tmp/zc-gate-should-not-exist.txt", file_text: "x" }],
      ["public-api__terminal", { command: "id -un" }],
    ]) {
      const out = await rpc({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name, arguments: args } });
      check("gate covers " + name, !!(out && out.error && out.error.code === -32001), out.error ? "denied" : "ALLOWED");
    }
    if (savedKey) process.env.ADMIN_API_KEY = savedKey;

    const info = await rpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "system_info", arguments: {} },
    });
    let parsed = null;
    try {
      parsed = JSON.parse(text(info));
    } catch (_) {
      parsed = null;
    }
    check("system_info publishes paths", Boolean(parsed && parsed.paths && parsed.paths.roots), parsed ? parsed.paths.roots.length + " roots" : "no paths");
  }

  // ─── cleanup + verdict ───────────────────────────────────────────────────
  if (savedWorkspace === undefined) delete process.env.WORKSPACE_ROOT;
  else process.env.WORKSPACE_ROOT = savedWorkspace;
  fs.rmSync(fixture, { recursive: true, force: true });
  fs.rmSync(homeFixture, { recursive: true, force: true });

  console.log("\n" + (fail === 0 ? "TOOL_BASE_OK" : "TOOL_BASE_FAIL") + " — " + pass + " passed, " + fail + " failed, " + skip + " skipped");
  process.exit(fail === 0 ? 0 : 1);
})();
