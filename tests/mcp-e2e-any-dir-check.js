#!/usr/bin/env node
"use strict";

/**
 * tests/mcp-e2e-any-dir-check.js
 *
 * Gate for contract gc-mxcorwvs. Proves, against the real gateway, that:
 *   R1 the universal adapter is live over HTTP (5400) and answers MCP
 *   R2 an MCP session binds to the client's declared folder (roots +
 *      X-MCP-Client-Dir) and file/shell tools run inside that folder
 *   R3 a real agent_single call executes write/read/terminal tools in a
 *      different directory and creates the expected file
 *   R4 every JSON-RPC reply has the right envelope/shape
 *   R5 the local HEAD commit is the pushed origin/main commit
 *
 * Run:  node tests/mcp-e2e-any-dir-check.js
 *   --only=adapter|workspace|agent|format|push
 *   --skip=adapter,workspace,agent,format,push
 *   --keep   keep the temp directory for inspection
 *
 * Prints R1=OK ... R5=OK then MCP_E2E_ANY_DIR_OK only when everything passes.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const GATEWAY = process.env.ZC_E2E_BASE || "http://127.0.0.1:5050";
const ADAPTER = process.env.ZC_E2E_ADAPTER || "http://127.0.0.1:5400";
const PROTOCOL = process.env.ZC_E2E_PROTOCOL || "2025-06-18";

const argv = process.argv.slice(2);
function flag(name) {
  const hit = argv.find((a) => a.startsWith("--" + name + "="));
  return hit ? hit.split("=").slice(1).join("=") : "";
}
const ONLY = flag("only");
const SKIP = new Set(flag("skip").split(",").filter(Boolean));
const KEEP = argv.includes("--keep");
function wants(name) {
  if (ONLY) return ONLY === name;
  return !SKIP.has(name);
}

/** Same precedence as main-sync.js: MCP_ADMIN_TOKEN, then ADMIN_API_KEY. */
function adminToken() {
  const live = (process.env.MCP_ADMIN_TOKEN || "").trim() || (process.env.ADMIN_API_KEY || "").trim();
  if (live) return live;
  try {
    const text = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
    const pick = (key) => {
      const m = text.match(new RegExp("^[ \\t]*" + key + "[ \\t]*=[ \\t]*(.*)$", "m"));
      return m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
    };
    return pick("MCP_ADMIN_TOKEN") || pick("ADMIN_API_KEY") || "";
  } catch (_) {
    return "";
  }
}
const TOKEN = adminToken();

const failures = [];
function fail(id, message) {
  failures.push({ id, message });
  console.error("  " + id + ": " + message);
}

function makeClient(base, dir, label) {
  let sessionId = "";
  let nextId = 0;
  async function raw(method, params, options) {
    const opts = options || {};
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-mcp-client-name": label || "JetBrains",
      "x-mcp-client-id": "jetbrains",
      "x-mcp-client-dir": dir,
      "user-agent": "JetBrains/2024.1",
      "mcp-protocol-version": PROTOCOL,
    };
    if (TOKEN) headers.authorization = "Bearer " + TOKEN;
    if (sessionId && !opts.noSession) headers["mcp-session-id"] = sessionId;
    const body = { jsonrpc: "2.0", method, params: params || {} };
    if (!opts.notification) body.id = ++nextId;
    const res = await fetch(base + "/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeout || 20000),
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) sessionId = sid;
    const text = await res.text();
    let json = null;
    if (text.trim()) {
      try {
        json = JSON.parse(text);
      } catch (_) {
        // The adapter answers a streamable HTTP request with SSE
        // (`event: message` + one or more `data:` lines). The gateway answers
        // plain JSON. Accept both, like a real MCP client does.
        const dataLines = text
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .filter(Boolean);
        const payload = dataLines.length ? dataLines[dataLines.length - 1] : "";
        if (payload) {
          try {
            json = JSON.parse(payload);
          } catch (_) {
            /* keep null; caller reports the raw body */
          }
        }
      }
    }
    return { status: res.status, json, text, body: body, sessionId };
  }
  return {
    raw,
    get sessionId() {
      return sessionId;
    },
    async initialize(params) {
      const reply = await raw("initialize", Object.assign({ protocolVersion: PROTOCOL, clientInfo: { name: label || "JetBrains", version: "2024.1" }, roots: [{ uri: "file://" + dir, name: path.basename(dir) }] }, params || {}));
      await raw("notifications/initialized", {}, { notification: true });
      return reply;
    },
    call(name, args, timeout) {
      return raw("tools/call", { name, arguments: args || {} }, { timeout });
    },
    list(tools) {
      return raw("tools/list", {}, { timeout: tools || 20000 });
    },
  };
}

function contentText(reply) {
  const result = reply && reply.json && reply.json.result;
  const content = result && result.content;
  if (!Array.isArray(content)) return "";
  return content.map((c) => (c && (c.text || c.value)) || "").join("\n");
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (_) {
    return "";
  }
}

function checkEnvelope(id, reply, expectedId) {
  if (!reply || !reply.json) {
    fail(id, "no JSON body (HTTP " + (reply && reply.status) + ") " + String((reply && reply.text) || "").slice(0, 120));
    return false;
  }
  if (reply.json.jsonrpc !== "2.0") {
    fail(id, "jsonrpc is not 2.0: " + JSON.stringify(reply.json).slice(0, 120));
    return false;
  }
  if (expectedId !== undefined && reply.json.id !== expectedId) {
    fail(id, "id mismatch: expected " + expectedId + " got " + reply.json.id);
    return false;
  }
  if (reply.json.error) {
    fail(id, "JSON-RPC error: " + JSON.stringify(reply.json.error).slice(0, 200));
    return false;
  }
  return true;
}

async function waitFor(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (res.status === 200) return true;
      last = "HTTP " + res.status;
    } catch (err) {
      last = String(err.message || err);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  fail("WAIT", url + " not ready: " + last);
  return false;
}

function makeTempDir(tag) {
  const base = path.join(os.tmpdir(), "zc-e2e");
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, tag + "-"));
  return fs.realpathSync(dir);
}

function assertCode(id, file, pattern, message) {
  const text = readText(path.join(ROOT, file));
  const ok = pattern instanceof RegExp ? pattern.test(text) : text.includes(pattern);
  if (!ok) fail(id, message + " (" + file + ")");
  return ok;
}

// ─── R1: adapter HTTP endpoint is live and speaks MCP ───────────────────────
async function runAdapter() {
  if (!assertCode("R1", "start.js", /startAdapterService\s*\(/, "start.js does not boot the adapter HTTP service")) return false;
  if (!assertCode("R1", "start.js", "ADAPTER_HTTP_PORT", "start.js does not read ADAPTER_HTTP_PORT")) return false;
  if (!assertCode("R1", "universal-adapter/index.js", "startHTTP", "adapter has no HTTP transport")) return false;
  if (!(await waitFor(ADAPTER + "/health", 25000))) return false;
  const client = makeClient(ADAPTER, process.env.ZC_E2E_WORKDIR || ROOT, "JetBrains");
  const init = await client.raw("initialize", { protocolVersion: PROTOCOL, clientInfo: { name: "JetBrains", version: "2024.1" } });
  if (!checkEnvelope("R1", init, 1)) return false;
  const serverInfo = init.json.result && init.json.result.serverInfo;
  if (!serverInfo || serverInfo.name !== "zombie-universal-adapter") {
    fail("R1", "adapter initialize returned unexpected serverInfo: " + JSON.stringify(serverInfo).slice(0, 160));
    return false;
  }
  const list = await client.list(30000);
  if (!checkEnvelope("R1", list, 2)) return false;
  const tools = (list.json.result && list.json.result.tools) || [];
  if (tools.length < 8) {
    fail("R1", "adapter tools/list returned only " + tools.length + " tools");
    return false;
  }
  return true;
}

// ─── R2: workspace binding + read/write/shell in a different folder ─────────
async function runWorkspace() {
  if (!assertCode("R2", "api.js", /singleSessionId\s*=\s*String\(\s*\n?\s*args\.session_id \|\| args\.sessionId \|\| ctxSessionId/, "agent_single ignores the transport session")) return false;
  if (!assertCode("R2", "api.js", /missionSessionId\s*=\s*String\(\s*\n?\s*args\.session_id \|\| args\.sessionId \|\| ctxSessionId/, "agent_mission ignores the transport session")) return false;
  if (!assertCode("R2", "universal-adapter/registry.js", "resolveWorkspace", "adapter does not resolve the client workspace")) return false;
  if (!assertCode("R2", "universal-adapter/registry.js", "x-mcp-client-dir", "adapter does not read X-MCP-Client-Dir")) return false;
  if (!assertCode("R2", "universal-adapter/main-sync.js", "X-MCP-Client-Dir", "adapter does not forward X-MCP-Client-Dir")) return false;
  if (!assertCode("R2", "universal-adapter/main-sync.js", "params.roots", "adapter does not forward roots at initialize")) return false;

  const dir = makeTempDir("workspace");
  const client = makeClient(GATEWAY, dir, "JetBrains");
  const init = await client.initialize();
  if (!checkEnvelope("R2", init)) return false;
  const working = init.json.result && init.json.result.serverInfo && init.json.result.serverInfo.working_dir;
  if (working !== dir) {
    fail("R2", "initialize bound " + working + " instead of " + dir);
    return false;
  }
  if (!client.sessionId) {
    fail("R2", "initialize did not return Mcp-Session-Id");
    return false;
  }
  const wd = await client.call("get_working_dir", {});
  if (!checkEnvelope("R2", wd)) return false;
  if (wd.json.result.working_dir !== dir) {
    fail("R2", "get_working_dir returned " + wd.json.result.working_dir + " instead of " + dir);
    return false;
  }
  const probe = "probe-" + Date.now().toString(36);
  const write = await client.call("write_file", { path: "probe.txt", content: probe });
  if (!checkEnvelope("R2", write)) return false;
  if (!/Written/.test(contentText(write))) {
    fail("R2", "write_file did not confirm the write: " + contentText(write).slice(0, 120));
    return false;
  }
  if (readText(path.join(dir, "probe.txt")) !== probe) {
    fail("R2", "probe.txt missing or wrong in " + dir);
    return false;
  }
  const read = await client.call("read_file", { path: "probe.txt" });
  if (!checkEnvelope("R2", read)) return false;
  if (contentText(read).trim() !== probe) {
    fail("R2", "read_file returned wrong content: " + contentText(read).slice(0, 100));
    return false;
  }
  const shell = await client.call("terminal", { command: "pwd && ls" });
  if (!checkEnvelope("R2", shell)) return false;
  const shellText = contentText(shell);
  if (!shellText.includes(dir)) {
    fail("R2", "terminal did not run in " + dir + ": " + shellText.slice(0, 200));
    return false;
  }
  if (!shellText.includes("probe.txt")) {
    fail("R2", "terminal did not list probe.txt: " + shellText.slice(0, 200));
    return false;
  }
  if (!KEEP) fs.rmSync(dir, { recursive: true, force: true });
  else console.log("  kept: " + dir);
  return true;
}

// ─── R3: a real agent executes write/read/terminal in a different folder ────
async function runAgent() {
  const dir = makeTempDir("agent");
  const secret = "READ-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  fs.writeFileSync(path.join(dir, "read-target.txt"), secret, "utf8");
  const client = makeClient(GATEWAY, dir, "JetBrains");
  const init = await client.initialize();
  if (!checkEnvelope("R3", init)) return false;
  if (!client.sessionId) {
    fail("R3", "initialize did not return Mcp-Session-Id");
    return false;
  }

  const prompt =
    "You are a tool-execution check. Do not explain anything. " +
    "First call the read_file tool with path read-target.txt and keep its exact content. " +
    "Then call the terminal tool with command: pwd and keep the printed path. " +
    "Then call the write_file tool with path agent-probe.txt and content agent-ok. " +
    "When all three tools have returned, reply with the file content, the printed path, and DONE.";

  const agents = ["bug-hunter", "code-guru", "qa-tyrant"];
  let lastText = "";
  for (const agentId of agents) {
    try {
      fs.rmSync(path.join(dir, "agent-probe.txt"), { force: true });
    } catch (_) {
      /* nothing to remove */
    }
    let reply;
    try {
      reply = await client.call(
        "agent_single",
        { agent_id: agentId, input: prompt, session_id: client.sessionId, tools: ["read_file", "write_file", "terminal"] },
        120000,
      );
    } catch (err) {
      lastText = "agent call failed: " + String(err.message || err);
      continue;
    }
    if (!checkEnvelope("R3", reply)) {
      // A provider error is retried with the next agent, not a hard stop yet.
      continue;
    }
    const result = reply.json.result || {};
    lastText = contentText(reply);
    if (result.working_dir !== dir) {
      lastText += " | working_dir=" + result.working_dir;
    }
    const fileText = readText(path.join(dir, "agent-probe.txt"));
    const readProved = lastText.includes(secret);
    const shellProved = lastText.includes(dir);
    const writeProved = fileText.trim() === "agent-ok";
    if (readProved && shellProved && writeProved && result.working_dir === dir) {
      if (!KEEP) fs.rmSync(dir, { recursive: true, force: true });
      else console.log("  kept: " + dir);
      return true;
    }
    console.error(
      "  R3 attempt " + agentId + " incomplete: read=" + readProved +
        " shell=" + shellProved + " write=" + writeProved +
        " dir=" + (result.working_dir === dir),
    );
  }
  fail("R3", "no agent executed all three tools in " + dir + ": " + String(lastText).slice(0, 300));
  return false;
}

// ─── R4: JSON-RPC envelope and result shapes ────────────────────────────────
async function runFormat() {
  const dir = makeTempDir("format");
  const client = makeClient(GATEWAY, dir, "OpenCode");
  const init = await client.initialize();
  if (!checkEnvelope("R4", init, 1)) return false;
  if (!init.json.result || !init.json.result.serverInfo) {
    fail("R4", "initialize has no result.serverInfo");
    return false;
  }
  if (init.json.result.serverInfo.working_dir !== dir) {
    fail("R4", "initialize serverInfo.working_dir is " + init.json.result.serverInfo.working_dir);
    return false;
  }
  if (!init.json.result.serverInfo.roots_detected) {
    fail("R4", "initialize did not report roots_detected");
    return false;
  }
  const list = await client.list(30000);
  if (!checkEnvelope("R4", list, 2)) return false;
  if (!Array.isArray(list.json.result.tools) || list.json.result.tools.length < 1) {
    fail("R4", "tools/list result.tools is not a non-empty array");
    return false;
  }
  const wd = await client.call("get_working_dir", {});
  if (!checkEnvelope("R4", wd, 3)) return false;
  if (!Array.isArray(wd.json.result.content) || wd.json.result.content[0].type !== "text") {
    fail("R4", "tools/call result.content is not [{type:'text'}]");
    return false;
  }
  if (!("working_dir" in wd.json.result) || !("session_id" in wd.json.result)) {
    fail("R4", "tools/call result is missing session_id/working_dir");
    return false;
  }
  if (!KEEP) fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

// ─── R5: the local commit is the pushed origin/main commit ──────────────────
function runPush() {
  const git = (args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
  let head = "";
  let remote = "";
  try {
    head = git(["rev-parse", "HEAD"]);
    remote = git(["ls-remote", "origin", "refs/heads/main"]).split(/\s+/)[0] || "";
  } catch (err) {
    fail("R5", "git command failed: " + String(err.message || err).slice(0, 160));
    return false;
  }
  if (!head || head !== remote) {
    fail("R5", "HEAD " + head.slice(0, 12) + " != origin/main " + remote.slice(0, 12));
    return false;
  }
  try {
    execFileSync("git", ["cat-file", "-e", "HEAD:tests/mcp-e2e-any-dir-check.js"], { cwd: ROOT, stdio: "ignore" });
  } catch (_) {
    fail("R5", "pushed commit does not contain tests/mcp-e2e-any-dir-check.js");
    return false;
  }
  return true;
}

// ─── Syntax gate for every touched runtime file ─────────────────────────────
function runSyntax() {
  const files = [
    "api.js",
    "start.js",
    "lib/mcp-ledger.js",
    "universal-adapter/registry.js",
    "universal-adapter/main-sync.js",
    "universal-adapter/transport-http.js",
    "universal-adapter/transport-stdio.js",
  ];
  let ok = true;
  for (const file of files) {
    try {
      execFileSync(process.execPath, ["--check", path.join(ROOT, file)], { stdio: "pipe" });
      console.log("SYNTAX:" + file + "=OK");
    } catch (err) {
      ok = false;
      console.log("SYNTAX:" + file + "=FAIL");
      fail("SYNTAX", file + ": " + String((err && err.message) || err).slice(0, 160));
    }
  }
  return ok;
}

// ─── Main ───────────────────────────────────────────────────────────────────
(async () => {
  const checks = [
    ["format", "R4", runFormat],
    ["workspace", "R2", runWorkspace],
    ["agent", "R3", runAgent],
    ["adapter", "R1", runAdapter],
    ["push", "R5", runPush],
  ];
  for (const [key, marker, fn] of checks) {
    if (!wants(key)) continue;
    let ok = false;
    try {
      ok = await fn();
    } catch (err) {
      fail(marker, "unexpected error: " + String((err && err.message) || err).slice(0, 200));
    }
    if (ok) console.log(marker + "=OK");
    else {
      console.log(marker + "=FAIL");
      process.exitCode = 1;
    }
  }
  if (!ONLY && !process.exitCode && !SKIP.size) {
    if (!runSyntax()) process.exitCode = 1;
  }
  if (process.exitCode) {
    console.error("MCP_E2E_ANY_DIR_FAILED");
    return;
  }
  if (ONLY) {
    // A subset run prints its own marker only; no aggregate marker.
    return;
  }
  console.log("MCP_E2E_ANY_DIR_OK");
})().catch((err) => {
  console.error("MCP_E2E_ANY_DIR_FAILED");
  console.error(String((err && err.stack) || err));
  process.exit(1);
});
