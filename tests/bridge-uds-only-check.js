#!/usr/bin/env node
"use strict";
// =============================================================================
// TEST: bridge UDS-only + provider neutrality
//
// Rows (each printed as ROWn_OK only when that row passes):
//   R1  lib/env.js has a BRIDGE_SOCKET default under data/run
//   R2  api.js bridge provider connects over UDS via socketPath
//   R3  local-llm-bridge.js listens UDS by default; TCP only behind BRIDGE_TCP
//   R4  local-llm-bridge.js resolveTarget has no fallback-model substitution
//   R5  .env.example documents BRIDGE_SOCKET / BRIDGE_TCP
//   R6  onProxyChunk is provider-neutral and PROVIDER_NEUTRAL_OK still passes
//   R7  start.js probes the bridge over its UDS path
//   R8  a spawned bridge answers /health with 200 over UDS (live)
//
// Run: node tests/bridge-uds-only-check.js
// Exit 0 + BRIDGE_UDS_ONLY_OK only when every row passes.
// =============================================================================

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), "utf8");
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function getJsonOverUds(socketPath, pathName, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get(
      { socketPath, path: pathName, timeout: timeoutMs || 800 },
      (res) => {
        let buf = "";
        res.on("data", (d) => (buf += d));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(buf);
          } catch (_) {}
          resolve({ status: res.statusCode, json, body: buf });
        });
      },
    );
    req.on("error", (e) => resolve({ error: e.message }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ error: "timeout" });
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const ROWS = {
  R1() {
    const env = read("lib/env.js");
    assert(
      env.includes('BRIDGE_SOCKET: path.join("data", "run", "bridge.sock")'),
      "BRIDGE_SOCKET default missing from lib/env.js",
    );
  },

  R2() {
    const api = read("api.js");
    const start = api.indexOf("bridge: {");
    assert(start >= 0, "bridge provider block not found in api.js");
    const block = api.slice(start, start + 1400);
    assert(block.includes("socketPath:"), "bridge provider has no socketPath");
    assert(block.includes("BRIDGE_SOCKET"), "bridge socketPath does not read BRIDGE_SOCKET");
    assert(block.includes("DEFAULTS.BRIDGE_SOCKET"), "bridge socketPath has no default");
  },

  R3() {
    const bridge = read("local-llm-bridge.js");
    assert(
      bridge.includes('process.env.BRIDGE_TCP === "1"'),
      "BRIDGE_TCP opt-in flag missing",
    );
    assert(/if \(CFG\.tcp\)/.test(bridge), "TCP listener is not gated by CFG.tcp");
    assert(/if \(CFG\.socket\)/.test(bridge), "UDS listener is not gated by CFG.socket");
    assert(bridge.includes("UDS_SERVER_LISTENING"), "UDS listener log missing");
  },

  R4() {
    const bridge = read("local-llm-bridge.js");
    const leftovers = [
      "[CFG.preferredModel, CFG.alias]",
      "aliased: want !== fallback",
      "configured-alias",
      "CFG.preferredModel",
      "CFG.alias",
    ].filter((needle) => bridge.includes(needle));
    assert(leftovers.length === 0, "fallback model leftovers: " + leftovers.join(","));
    assert(bridge.includes("missing: true"), "resolveTarget does not report a missing model");
  },

  R5() {
    const env = read(".env.example");
    assert(env.includes("BRIDGE_SOCKET="), ".env.example has no BRIDGE_SOCKET");
    assert(env.includes("BRIDGE_TCP="), ".env.example has no BRIDGE_TCP");
    assert(
      !env.includes("BRIDGE_MODEL (singular) configures the bridge itself"),
      ".env.example still documents an env fallback model",
    );
  },

  R6() {
    const api = read("api.js");
    const start = api.indexOf("const onProxyChunk");
    const end = api.indexOf(": null;", start);
    assert(start >= 0 && end > start, "onProxyChunk block not found");
    const block = api.slice(start, end);
    const special = ['"opencode"', '"gemini"', '"ollama"', '"bridge"', "providerId ==="]
      .filter((needle) => block.includes(needle));
    assert(special.length === 0, "onProxyChunk has provider branch: " + special.join(","));

    const result = spawnSync(
      process.execPath,
      [path.join(ROOT, "tests", "provider-neutrality-check.js")],
      { cwd: ROOT, encoding: "utf8", timeout: 110000 },
    );
    const output = String(result.stdout || "") + String(result.stderr || "");
    assert(
      result.status === 0 && output.includes("PROVIDER_NEUTRAL_OK"),
      "provider-neutrality check failed: " + output.slice(-300),
    );
  },

  R7() {
    const start = read("start.js");
    assert(start.includes("function httpGetJsonUds"), "start.js has no UDS HTTP helper");
    assert(start.includes("function bridgeSocketPath"), "start.js has no socket path resolver");
    assert(
      /const existing = await bridgeHealth\(/.test(start),
      "start.js existing-bridge health probe is not UDS-aware",
    );
    assert(
      /const listening = await waitFor\(async \(\) => \{\s*const r = await bridgeHealth\(/.test(
        start,
      ),
      "start.js spawn wait is not UDS-aware",
    );
    assert(
      start.includes("BRIDGE_SOCKET: socketPath"),
      "start.js does not pass BRIDGE_SOCKET to the bridge child",
    );
  },

  async R8() {
    if (process.platform === "win32") {
      throw new Error("UDS live probe is not supported on win32");
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-uds-"));
    const socketPath = path.join(tmp, "bridge.sock");
    const script = path.join(ROOT, "local-llm-bridge.js");
    const child = spawn(process.execPath, [script], {
      cwd: ROOT,
      env: Object.assign({}, process.env, {
        APP_ROOT: tmp,
        BRIDGE_SOCKET: socketPath,
        BRIDGE_TCP: "0",
        BRIDGE_PORT: "0",
        BRIDGE_INTERNAL_PORT: "0",
        BRIDGE_BACKEND: "auto",
        BRIDGE_UPSTREAMS: "",
        BRIDGE_OLLAMA_URL: "",
        BRIDGE_MODEL: "",
        BRIDGE_UPSTREAM_MODEL: "",
        BRIDGE_REFRESH_MS: "5000",
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (child.stdout) child.stdout.resume();
    if (child.stderr) child.stderr.resume();

    try {
      const deadline = Date.now() + 7000;
      let last = null;
      while (Date.now() < deadline) {
        if (fs.existsSync(socketPath)) {
          last = await getJsonOverUds(socketPath, "/health", 600);
          if (last && last.status === 200) break;
        }
        await sleep(150);
      }
      assert(last && last.status === 200, "no 200 /health over UDS: " + JSON.stringify(last));
      assert(
        last.json && last.json.bridge === "local-llm-bridge",
        "unexpected /health body: " + String(last.body || "").slice(0, 200),
      );
      return "socket=" + path.basename(socketPath);
    } finally {
      try {
        child.kill("SIGTERM");
      } catch (_) {}
      await sleep(300);
      try {
        child.kill("SIGKILL");
      } catch (_) {}
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch (_) {}
    }
  },
};

async function runRow(id) {
  const label = "ROW" + id.replace(/^R/, "");
  const row = ROWS[id];
  if (!row) {
    console.log(label + "_FAIL unknown row");
    return false;
  }
  try {
    await row();
    console.log(label + "_OK");
    return true;
  } catch (err) {
    console.log(label + "_FAIL " + (err && err.message ? err.message : String(err)));
    return false;
  }
}

(async () => {
  const arg = process.argv.find((item) => item.startsWith("--row="));
  if (arg) {
    const id = arg.slice("--row=".length).toUpperCase();
    process.exit((await runRow(id)) ? 0 : 1);
  }

  let ok = true;
  for (const id of Object.keys(ROWS)) {
    const rowOk = await runRow(id);
    if (!rowOk) ok = false;
  }
  if (ok) {
    console.log("BRIDGE_UDS_ONLY_OK");
  } else {
    console.log("BRIDGE_UDS_ONLY_FAIL");
    process.exitCode = 1;
  }
})();
