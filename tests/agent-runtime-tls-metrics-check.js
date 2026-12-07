#!/usr/bin/env node
"use strict";

/**
 * tests/agent-runtime-tls-metrics-check.js
 *
 * Contract gc-mxcpl6jm gate. Proves, against the live gateway and real OS
 * commands (no mocks):
 *
 *   R1 any OS path: a session bound to one temp path runs there, and an
 *      unbound MCP call runs terminal/write/read in a second temp path
 *   R2 context budget: the live PROMPT_BUDGET log has budget > 0 and the
 *      reported prompt tokens do not exceed it
 *   R3 end-to-end agent: a real agent_single call executes read_file,
 *      terminal and write_file in a fresh path; the server log records the
 *      agent completion and its elapsed time
 *   R4 provider failure: an unknown model is rejected explicitly (no silent
 *      success); the exhausted-provider 502 path is source-verified
 *   R5 local TLS: Caddy `tls internal` completes an openssl-verified TLS 1.3
 *      handshake and proxies /health over HTTPS
 *   R6 marker path: the built bundle contains the [[TOOL:...]] parser and the
 *      r2t switch is off by default (marker is opt-in, not a provider)
 *   R7 limits: no local model runtime is installed, so local-model execution
 *      is reported NOT_TESTED instead of being claimed
 *
 * Run:  node tests/agent-runtime-tls-metrics-check.js
 *       --only=path|budget|agent|provider|tls|marker|limits
 *       --keep
 *
 * Prints R1=OK ... R7=OK then AGENT_RUNTIME_TLS_METRICS_OK only when all pass.
 */

const fs = require("fs");
const os = require("os");
const net = require("net");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const GATEWAY = process.env.ZC_GATEWAY || "http://127.0.0.1:5050";
const PROTOCOL = process.env.ZC_PROTOCOL || "2025-06-18";

const argv = process.argv.slice(2);
function flag(name) {
  const hit = argv.find((a) => a.startsWith("--" + name + "="));
  return hit ? hit.split("=").slice(1).join("=") : "";
}
const ONLY = flag("only");
const KEEP = argv.includes("--keep");
const failures = [];

/** Same precedence as the gateway: MCP_ADMIN_TOKEN, then ADMIN_API_KEY. */
function adminToken() {
  const live =
    String(process.env.MCP_ADMIN_TOKEN || "").trim() ||
    String(process.env.ADMIN_API_KEY || "").trim();
  if (live) return live;
  const text = readText(path.join(ROOT, ".env"));
  const pick = (key) => {
    const m = text.match(new RegExp("^[ \\t]*" + key + "[ \\t]*=[ \\t]*(.*)$", "m"));
    return m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
  };
  return pick("MCP_ADMIN_TOKEN") || pick("ADMIN_API_KEY") || "";
}
const TOKEN = adminToken();

function fail(id, message) {
  failures.push({ id, message });
  console.error("  " + id + ": " + message);
}

function ok(id, detail) {
  console.log(id + "=OK" + (detail ? " " + detail : ""));
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (_) {
    return "";
  }
}

function makeDir(tag) {
  const base = path.join(os.tmpdir(), "zc-runtime");
  fs.mkdirSync(base, { recursive: true });
  return fs.realpathSync(fs.mkdtempSync(path.join(base, tag + "-")));
}

function cleanup(dir) {
  if (KEEP) {
    console.log("  kept: " + dir);
    return;
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {
    /* best effort */
  }
}

function contentText(reply) {
  const result = reply && reply.json && reply.json.result;
  const content = result && result.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => (c && (c.text || c.value)) || "")
    .join("\n");
}

function checkEnvelope(id, reply, expectedId) {
  if (!reply || !reply.json) {
    fail(id, "no JSON body (HTTP " + (reply && reply.status) + ") " + String((reply && reply.text) || "").slice(0, 160));
    return false;
  }
  if (reply.json.jsonrpc !== "2.0") {
    fail(id, "jsonrpc is not 2.0: " + JSON.stringify(reply.json).slice(0, 160));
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

function waitHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = async () => {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
        if (res.status === 200) return resolve(true);
      } catch (_) {
        /* retry */
      }
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(tick, 400);
    };
    tick();
  });
}

/** Minimal MCP client. Accepts JSON and SSE replies (adapter uses SSE). */
function mcpClient(dir, label, bound) {
  let sessionId = "";
  let nextId = 0;
  async function raw(method, params, options) {
    const opts = options || {};
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-mcp-client-name": label || "JetBrains",
      "x-mcp-client-id": "jetbrains",
      "user-agent": "JetBrains/2024.1",
      "mcp-protocol-version": PROTOCOL,
    };
    if (bound && dir) headers["x-mcp-client-dir"] = dir;
    if (TOKEN) headers.authorization = "Bearer " + TOKEN;
    if (sessionId && !opts.noSession) headers["mcp-session-id"] = sessionId;
    const body = { jsonrpc: "2.0", method, params: params || {} };
    if (!opts.notification) body.id = ++nextId;
    const res = await fetch(GATEWAY + "/mcp", {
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
        const data = text
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .filter(Boolean);
        const payload = data.length ? data[data.length - 1] : "";
        if (payload) {
          try {
            json = JSON.parse(payload);
          } catch (_) {
            /* leave null */
          }
        }
      }
    }
    return { status: res.status, json, text, sessionId };
  }
  return {
    raw,
    get sessionId() {
      return sessionId;
    },
    async initialize() {
      const params = {
        protocolVersion: PROTOCOL,
        clientInfo: { name: label || "JetBrains", version: "2024.1" },
      };
      if (bound && dir) params.roots = [{ uri: "file://" + dir, name: path.basename(dir) }];
      const reply = await raw("initialize", params);
      await raw("notifications/initialized", {}, { notification: true });
      return reply;
    },
    call(name, args, timeout) {
      return raw("tools/call", { name, arguments: args || {} }, { timeout });
    },
  };
}

/** Newest server log file (today's when present). */
function logFile() {
  const dir = path.join(ROOT, "logs");
  const today = new Date().toISOString().slice(0, 10) + ".log";
  const exact = path.join(dir, today);
  if (fs.existsSync(exact)) return exact;
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.log$/.test(f))
      .sort();
    if (files.length) return path.join(dir, files[files.length - 1]);
  } catch (_) {
    /* no logs dir */
  }
  return "";
}

function parsedLogs(file) {
  const text = readText(file);
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\[([^\]]+)\]\s+\[[A-Z]+\]\s+\[([A-Z0-9_]+)\]\s+(.*)$/);
    if (!m) continue;
    let data = null;
    const rest = m[3].trim();
    if (rest.startsWith("{")) {
      try {
        data = JSON.parse(rest);
      } catch (_) {
        data = null;
      }
    }
    out.push({ ts: m[1], tag: m[2], data });
  }
  return out;
}

// ─── R1: any OS path ────────────────────────────────────────────────────────
async function runPath() {
  const sessionDir = makeDir("bound");
  const otherDir = makeDir("unbound");
  const bound = mcpClient(sessionDir, "JetBrains", true);
  const init = await bound.initialize();
  if (!checkEnvelope("R1", init)) return false;
  const boundDir =
    init.json.result && init.json.result.serverInfo && init.json.result.serverInfo.working_dir;
  if (boundDir !== sessionDir) {
    fail("R1", "session bound " + boundDir + " instead of " + sessionDir);
    return false;
  }
  const here = await bound.call("terminal", { command: "pwd" });
  if (!checkEnvelope("R1", here)) return false;
  if (!contentText(here).includes(sessionDir)) {
    fail("R1", "bound session pwd is not " + sessionDir + ": " + contentText(here).slice(0, 160));
    return false;
  }

  // Unbound call: no roots, no X-MCP-Client-Dir. With AGENT_FS_SCOPE=unrestricted
  // the operator opted into any OS path, so absolute cwd and paths must work.
  const loose = mcpClient(otherDir, "OpenCode", false);
  const looseInit = await loose.initialize();
  if (!checkEnvelope("R1", looseInit)) return false;
  const marker = "runtime-" + Date.now().toString(36);
  const target = path.join(otherDir, "abs.txt");
  const write = await loose.call("write_file", { path: target, content: marker });
  if (!checkEnvelope("R1", write)) return false;
  if (!/Written/.test(contentText(write))) {
    fail("R1", "absolute write rejected: " + contentText(write).slice(0, 180));
    return false;
  }
  if (readText(target) !== marker) {
    fail("R1", "absolute write did not land at " + target);
    return false;
  }
  const read = await loose.call("read_file", { path: target });
  if (!checkEnvelope("R1", read)) return false;
  if (contentText(read).trim() !== marker) {
    fail("R1", "absolute read returned " + contentText(read).slice(0, 120));
    return false;
  }
  const shell = await loose.call("terminal", { command: "pwd && cat abs.txt", cwd: otherDir });
  if (!checkEnvelope("R1", shell)) return false;
  const shellText = contentText(shell);
  if (!shellText.includes(otherDir) || !shellText.includes(marker)) {
    fail("R1", "terminal cwd=" + otherDir + " did not run there: " + shellText.slice(0, 200));
    return false;
  }
  cleanup(sessionDir);
  cleanup(otherDir);
  ok("R1", "bound=" + sessionDir + " unbound_cwd=" + otherDir);
  return true;
}

// ─── R2: context budget from the live log ───────────────────────────────────
function runBudget() {
  const file = logFile();
  if (!file) {
    fail("R2", "no server log file under logs/");
    return false;
  }
  const rows = parsedLogs(file).filter((r) => r.tag === "PROMPT_BUDGET" && r.data);
  if (!rows.length) {
    fail("R2", "no PROMPT_BUDGET row in " + path.relative(ROOT, file));
    return false;
  }
  const last = rows[rows.length - 1];
  const tokens = Number(last.data.tokens) || 0;
  const budget = Number(last.data.budget) || 0;
  if (!(budget > 0)) {
    fail("R2", "budget is not positive: " + JSON.stringify(last.data).slice(0, 200));
    return false;
  }
  if (tokens > budget) {
    fail("R2", "prompt tokens " + tokens + " exceed budget " + budget);
    return false;
  }
  ok(
    "R2",
    "model=" + last.data.model +
      " tokens=" + tokens +
      " budget=" + budget +
      " messages=" + last.data.messages +
      " tools=" + last.data.tools +
      " log=" + path.relative(ROOT, file),
  );
  return true;
}

// ─── R3: real agent executes three tools in a fresh path ────────────────────
async function runAgent() {
  const dir = makeDir("agent");
  const secret = "READ-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  fs.writeFileSync(path.join(dir, "read-target.txt"), secret, "utf8");
  const client = mcpClient(dir, "JetBrains", true);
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
  const agents = process.env.ZC_AGENT_ID
    ? [process.env.ZC_AGENT_ID]
    : ["bug-hunter", "code-guru", "qa-tyrant"];
  const startMs = Date.now() - 1000;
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
        {
          agent_id: agentId,
          input: prompt,
          session_id: client.sessionId,
          tools: ["read_file", "write_file", "terminal"],
        },
        75000,
      );
    } catch (err) {
      lastText = "agent call failed: " + String(err.message || err);
      continue;
    }
    if (!checkEnvelope("R3", reply)) continue;
    const result = reply.json.result || {};
    lastText = contentText(reply);
    const fileText = readText(path.join(dir, "agent-probe.txt"));
    const readProved = lastText.includes(secret);
    const shellProved = lastText.includes(dir);
    const writeProved = fileText.trim() === "agent-ok";
    if (readProved && shellProved && writeProved && result.working_dir === dir) {
      const file = logFile();
      const rows = file ? parsedLogs(file) : [];
      const completed = rows.filter(
        (r) =>
          (r.tag === "SINGLE_AGENT_COMPLETE" || r.tag === "SINGLE_AGENT_STREAM_COMPLETE") &&
          r.data &&
          r.data.agent === agentId &&
          Date.parse(r.ts) >= startMs,
      );
      const budgets = rows.filter(
        (r) => r.tag === "PROMPT_BUDGET" && r.data && Date.parse(r.ts) >= startMs,
      );
      if (!completed.length) {
        fail("R3", "no SINGLE_AGENT_COMPLETE log row for " + agentId + " in " + path.relative(ROOT, file || ""));
        return false;
      }
      if (!budgets.length) {
        fail("R3", "no PROMPT_BUDGET row written during the agent run");
        return false;
      }
      const elapsed = Number(completed[completed.length - 1].data.elapsed) || 0;
      const b = budgets[budgets.length - 1].data;
      cleanup(dir);
      ok(
        "R3",
        "agent=" + agentId +
          " elapsed_ms=" + elapsed +
          " tokens=" + b.tokens +
          " budget=" + b.budget +
          " tools=" + b.tools +
          " log=" + path.relative(ROOT, file),
      );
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

// ─── R4: provider failure is explicit ───────────────────────────────────────
async function runProvider() {
  const model = "zc-missing-" + Date.now().toString(36);
  let res;
  let body = null;
  try {
    res = await fetch(GATEWAY + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], stream: false }),
      signal: AbortSignal.timeout(20000),
    });
    body = await res.json().catch(() => null);
  } catch (err) {
    fail("R4", "request failed: " + String(err.message || err));
    return false;
  }
  if (!body || !body.error) {
    fail("R4", "unknown model did not return a JSON error (HTTP " + res.status + "): " + JSON.stringify(body).slice(0, 200));
    return false;
  }
  if (body.choices) {
    fail("R4", "unknown model returned choices instead of an explicit error");
    return false;
  }
  const explicit =
    res.status === 400 && body.error.code === "model_not_found"
      ? "400/model_not_found"
      : res.status + "/" + (body.error.code || body.error.type || "error");
  if (res.status === 502 && Array.isArray(body.error.attempts)) {
    fail("R4", "502 still exposes a provider attempt list: " + JSON.stringify(body.error).slice(0, 200));
    return false;
  }
  const api = readText(path.join(ROOT, "api.js"));
  if (!api.includes("No provider that serves this model succeeded") ||
      api.includes("attempts.map((a) => a.providerId)")) {
    fail("R4", "api.js lost the exhausted-provider 502 path or still exposes the attempt list");
    return false;
  }
  ok(
    "R4",
    "unknown_model=" + explicit +
      " exhausted_502=message_only(source_verified)",
  );
  return true;
}

// ─── R5: Caddy local TLS handshake ──────────────────────────────────────────
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function waitPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      const sock = net.connect({ port, host: "127.0.0.1" });
      sock.once("connect", () => {
        sock.destroy();
        resolve(true);
      });
      sock.once("error", () => {
        sock.destroy();
        if (Date.now() >= deadline) return resolve(false);
        setTimeout(tick, 300);
      });
    };
    tick();
  });
}

function waitFile(file, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      if (fs.existsSync(file)) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(tick, 250);
    };
    tick();
  });
}

async function runTls() {
  const caddy = spawnSync("sh", ["-c", "command -v caddy"], { encoding: "utf8" }).stdout.trim();
  if (!caddy) {
    fail("R5", "caddy binary not found");
    return false;
  }
  const dir = makeDir("caddy");
  const port = await freePort();
  const conf = path.join(dir, "Caddyfile");
  fs.writeFileSync(
    conf,
    [
      "{",
      "  admin off",
      "  auto_https disable_redirects",
      "}",
      "https://127.0.0.1:" + port + " {",
      "  tls internal",
      "  reverse_proxy 127.0.0.1:5050",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  const child = spawn(caddy, ["run", "--config", conf, "--adapter", "caddyfile"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let childOut = "";
  child.stdout.on("data", (c) => (childOut += c.toString()));
  child.stderr.on("data", (c) => (childOut += c.toString()));
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    try {
      child.kill("SIGTERM");
    } catch (_) {
      /* already gone */
    }
  };
  try {
    if (!(await waitPort(port, 20000))) {
      fail("R5", "caddy did not listen on " + port + ": " + childOut.slice(-300));
      return false;
    }
    // First request triggers issuance of the leaf certificate.
    spawnSync("curl", ["-sk", "-o", "/dev/null", "https://127.0.0.1:" + port + "/health"], {
      timeout: 15000,
    });
    const ca = path.join(
      os.homedir(),
      ".local",
      "share",
      "caddy",
      "pki",
      "authorities",
      "local",
      "root.crt",
    );
    if (!(await waitFile(ca, 15000))) {
      fail("R5", "Caddy local root CA not found at " + ca);
      return false;
    }
    const hs = spawnSync(
      "openssl",
      [
        "s_client",
        "-connect",
        "127.0.0.1:" + port,
        "-servername",
        "127.0.0.1",
        "-CAfile",
        ca,
        "-verify_return_error",
        "-brief",
      ],
      { input: "", encoding: "utf8", timeout: 20000 },
    );
    const hsText = (hs.stdout || "") + (hs.stderr || "");
    if (hs.status !== 0 || !/Verification: OK/.test(hsText) || !/Protocol version: TLSv1\.3/.test(hsText)) {
      fail("R5", "handshake not verified: " + hsText.replace(/\s+/g, " ").slice(0, 300));
      return false;
    }
    const health = spawnSync(
      "curl",
      [
        "--cacert",
        ca,
        "-s",
        "-o",
        "/dev/null",
        "-w",
        "%{http_code}",
        "https://127.0.0.1:" + port + "/health",
      ],
      { encoding: "utf8", timeout: 15000 },
    );
    if (health.status !== 0 || health.stdout.trim() !== "200") {
      fail("R5", "HTTPS /health through Caddy returned " + health.stdout + " " + (health.stderr || "").slice(0, 160));
      return false;
    }
    stop();
    cleanup(dir);
    ok("R5", "server=Caddy port=" + port + " verify=0 protocol=TLSv1.3 https_health=200");
    return true;
  } finally {
    stop();
  }
}

// ─── R6: marker parser in the built bundle, opt-in by default ───────────────
function runMarker() {
  const bundleFile = path.join(ROOT, "dist", "api.js");
  const bundle = readText(bundleFile);
  if (!bundle) {
    fail("R6", "dist/api.js is missing (run node start.js --rebuild first)");
    return false;
  }
  if (!bundle.includes("basicR2tExecutor") || !bundle.includes("TOOL:")) {
    fail("R6", "built bundle has no r2t marker parser");
    return false;
  }
  const source = readText(path.join(ROOT, "api.js"));
  if (!source.includes("executeR2tRequest") || !source.includes("basicR2tExecutor")) {
    fail("R6", "api.js has no r2t entry point");
    return false;
  }
  const env = readText(path.join(ROOT, ".env"));
  if (!/^R2T_ENABLED=false$/m.test(env)) {
    fail("R6", ".env does not keep R2T_ENABLED=false by default");
    return false;
  }
  const external = path.join(ROOT, "external tools", "r2t-response-to-tool.mjs");
  ok(
    "R6",
    "bundle=" + path.relative(ROOT, bundleFile) +
      " parser=present r2t_enabled=false external_module=" +
      (fs.existsSync(external) ? "present" : "absent"),
  );
  return true;
}

// ─── R7: local model runtime is honestly NOT_TESTED ─────────────────────────
function runLimits() {
  const found = spawnSync(
    "sh",
    ["-c", "command -v ollama || command -v llama-server || command -v llama-cli"],
    { encoding: "utf8" },
  );
  const binary = (found.stdout || "").trim();
  const env = readText(path.join(ROOT, ".env"));
  const ollama = /^OLLAMA_ENABLED=(.*)$/m.exec(env);
  const bridge = /^BRIDGE_ENABLED=(.*)$/m.exec(env);
  if (binary) {
    ok(
      "R7",
      "local_model=available binary=" + binary +
        " ollama_enabled=" + (ollama ? ollama[1] : "?") +
        " bridge_enabled=" + (bridge ? bridge[1] : "?"),
    );
  } else {
    ok(
      "R7",
      "local_model=NOT_TESTED reason=no_ollama_no_llama_server" +
        " ollama_enabled=" + (ollama ? ollama[1] : "?") +
        " bridge_enabled=" + (bridge ? bridge[1] : "?"),
    );
  }
  return true;
}

// ─── syntax gate ────────────────────────────────────────────────────────────
function runSyntax() {
  const files = ["api.js", "tests/agent-runtime-tls-metrics-check.js"];
  let good = true;
  for (const file of files) {
    const r = spawnSync(process.execPath, ["--check", path.join(ROOT, file)], { encoding: "utf8" });
    if (r.status === 0) {
      console.log("SYNTAX:" + file + "=OK");
    } else {
      good = false;
      console.log("SYNTAX:" + file + "=FAIL");
      fail("SYNTAX", file + ": " + String(r.stderr || "").slice(0, 200));
    }
  }
  return good;
}

// ─── main ───────────────────────────────────────────────────────────────────
(async () => {
  const sections = [
    ["path", "R1", runPath],
    ["budget", "R2", runBudget],
    ["agent", "R3", runAgent],
    ["provider", "R4", runProvider],
    ["tls", "R5", runTls],
    ["marker", "R6", runMarker],
    ["limits", "R7", runLimits],
  ];
  const onlyKey = ONLY ? String(ONLY).toLowerCase() : "";
  const selected = onlyKey
    ? sections.filter(
        ([key, marker]) => key === onlyKey || marker.toLowerCase() === onlyKey,
      )
    : sections;
  if (onlyKey && selected.length === 0) {
    console.error(
      "unknown --only=" + ONLY +
        " (path|budget|agent|provider|tls|marker|limits or R1..R7)",
    );
    process.exit(2);
  }
  if (!(await waitHttp(GATEWAY + "/health", 15000))) {
    fail("GATE", "gateway is not healthy at " + GATEWAY);
  } else {
    for (const [, marker, fn] of selected) {
      let good = false;
      try {
        good = await fn();
      } catch (err) {
        fail(marker, "unexpected error: " + String((err && err.message) || err).slice(0, 220));
      }
      if (!good) {
        console.log(marker + "=FAIL");
        process.exitCode = 1;
      }
    }
  }
  if (!ONLY && !process.exitCode) {
    if (!runSyntax()) process.exitCode = 1;
  }
  if (ONLY) {
    if (!process.exitCode) console.log(selected[0][1] + "=OK");
    return;
  }
  if (process.exitCode) {
    console.error("AGENT_RUNTIME_TLS_METRICS_FAILED");
    return;
  }
  console.log("AGENT_RUNTIME_TLS_METRICS_OK");
})().catch((err) => {
  console.error("AGENT_RUNTIME_TLS_METRICS_FAILED");
  console.error(String((err && err.stack) || err));
  process.exit(1);
});
