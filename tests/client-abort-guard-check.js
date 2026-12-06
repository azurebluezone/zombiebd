#!/usr/bin/env node
"use strict";

/*
 * Client-abort guard acceptance check.
 *
 * Contract gc-mxc92i7v. Proves:
 *   unit   — lib/client-abort.js classifies ECONNRESET/EPIPE/ERR_STREAM_DESTROYED
 *            as aborts and leaves real parse errors (HPE_*) alone.
 *   source — both api.js clientError handlers call the guard before the WARN log,
 *            so a client abort cannot reach the CLIENT_ERROR WARN path.
 *   live   — a dist gateway booted on a scratch port, hit with a raw TCP RST,
 *            appends a DEBUG CLIENT_ABORT line and no WARN CLIENT_ERROR line.
 *
 * Run: node tests/client-abort-guard-check.js
 */

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist", "api.js");
const API = path.join(ROOT, "api.js");
const TMP = path.join("/tmp/opencode", "zc-client-abort-" + process.pid);
const DB_PATH = path.join(TMP, "models.db");

let server = null;
let base = "";
let failures = 0;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function check(marker, condition, detail) {
  if (condition) {
    console.log(marker);
    return true;
  }
  failures += 1;
  console.log("FAIL " + marker + (detail ? " :: " + detail : ""));
  return false;
}

function blockAfter(source, marker) {
  const start = source.indexOf(marker);
  if (start < 0) return "";
  const end = source.indexOf("\n});", start);
  return source.slice(start, end < 0 ? source.length : end + 4);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function boot() {
  if (!fs.existsSync(DIST)) {
    throw new Error("dist/api.js missing; run node start.js --rebuild first");
  }
  fs.mkdirSync(TMP, { recursive: true });
  const port = await freePort();
  base = "http://127.0.0.1:" + port;
  const env = Object.assign({}, process.env, {
    PORT: String(port),
    DB_SQLITE_PATH: DB_PATH,
    DATA_DIR: TMP,
    LOG_DIR: TMP,
    CACHE_DIR: path.join(TMP, "cache"),
    LOCK_DIR: path.join(TMP, "locks"),
    SESSION_TTL: "3600000",
    NODE_ENV: "development",
    ADMIN_ALLOW_UNAUTHENTICATED: "false",
    GRPC_PORT: "0",
    BRIDGE_ENABLED: "false",
    OLLAMA_ENABLED: "false",
    DB_BOOTSTRAP: "1",
  });
  server = spawn(process.execPath, [DIST], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  server.stdout.on("data", (chunk) => { out += chunk.toString(); });
  server.stderr.on("data", (chunk) => { out += chunk.toString(); });
  const started = Date.now();
  while (Date.now() - started < 30000) {
    if (server.exitCode !== null) {
      throw new Error("server exited early: " + out.slice(-2000));
    }
    try {
      const res = await fetch(base + "/health", { signal: AbortSignal.timeout(1500) });
      if (res.status === 200) return;
    } catch (_) {
      /* not ready yet */
    }
    await delay(250);
  }
  throw new Error("server did not become healthy: " + out.slice(-2000));
}

function stop() {
  if (!server) return;
  try { server.kill("SIGTERM"); } catch (_) { /* already gone */ }
  server = null;
}

/**
 * Send a partial HTTP request and reset the socket, which is exactly what the
 * OpenCode MCP client does after DELETE /mcp.
 */
function resetProbe(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.write("GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Probe: client-abort\r\n");
      setTimeout(() => {
        try {
          socket.resetAndDestroy();
        } catch (e) {
          reject(e);
          return;
        }
        resolve();
      }, 40);
    });
  });
}

/**
 * Send a request Node's parser rejects (invalid method token). This is the
 * control case: it must still take the WARN CLIENT_ERROR + 400 path.
 */
function malformedProbe(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let data = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch (_) { /* already gone */ }
      resolve(data);
    };
    socket.once("error", (e) => {
      if (data) finish();
      else reject(e);
    });
    socket.once("connect", () => {
      // Invalid header token: a genuine HTTP/1 parse error, not a client abort.
      socket.write("GET / HTTP/1.1\r\nHost: x\r\nBad Header\r\n\r\n");
      setTimeout(finish, 1500);
    });
    socket.on("data", (chunk) => { data += chunk.toString("utf8"); });
    socket.on("close", finish);
  });
}

function unitMatrix() {
  const { isClientAbort } = require(path.join(ROOT, "lib", "client-abort.js"));
  const cases = [
    ["ECONNRESET", true],
    ["EPIPE", true],
    ["ERR_STREAM_DESTROYED", true],
    ["HPE_INVALID_METHOD", false],
    ["HPE_HEADER_OVERFLOW", false],
    ["", false],
  ];
  const bad = cases.filter(([code, want]) => isClientAbort({ code }) !== want);
  const nullOk = isClientAbort(null) === false && isClientAbort(undefined) === false;
  check("UNIT_MATRIX_OK", bad.length === 0 && nullOk, JSON.stringify(bad));
}

function sourceWiring() {
  const source = fs.readFileSync(API, "utf8");
  const http = blockAfter(source, 'server.on("clientError"');
  const h2c = blockAfter(source, 'h2cServer.on("clientError"');
  const wired = (block, warnMarker) => {
    const guard = block.indexOf("isClientAbort(err)");
    const debug = block.indexOf('log("DEBUG", "CLIENT_ABORT"');
    const warn = block.indexOf(warnMarker);
    return guard >= 0 && debug >= 0 && warn > guard;
  };
  const ok = wired(http, 'log("WARN", "CLIENT_ERROR"') && wired(h2c, 'log("WARN", "HTTP2_CLIENT_ERROR"');
  check("SOURCE_WIRING_OK", ok, JSON.stringify({ http: http.length, h2c: h2c.length }));
}

async function liveProbe() {
  const logFile = path.join(TMP, new Date().toISOString().slice(0, 10) + ".log");
  const before = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
  const port = Number(new URL(base).port);
  await resetProbe(port);
  await delay(800);
  const appended = fs.existsSync(logFile)
    ? fs.readFileSync(logFile).slice(before).toString("utf8")
    : "";
  const abortLine = /\[DEBUG\] \[CLIENT_ABORT\][^\n]*ECONNRESET/.test(appended);
  const warnLine = /\[WARN\] \[CLIENT_ERROR\]/.test(appended);
  check("LIVE_RST_OK", abortLine && !warnLine, JSON.stringify({
    abortLine,
    warnLine,
    tail: appended.slice(-400),
  }));
}

/**
 * Control slice: a malformed request must still log WARN CLIENT_ERROR and get
 * a 400, with no DEBUG CLIENT_ABORT in its own window.
 */
async function malformedSlice() {
  const logFile = path.join(TMP, new Date().toISOString().slice(0, 10) + ".log");
  const before = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
  const port = Number(new URL(base).port);
  const response = await malformedProbe(port);
  await delay(500);
  const appended = fs.existsSync(logFile)
    ? fs.readFileSync(logFile).slice(before).toString("utf8")
    : "";
  const got400 = /HTTP\/1\.1 400 Bad Request/.test(response);
  const warnLine = /\[WARN\] \[CLIENT_ERROR\]/.test(appended);
  const abortLine = /\[DEBUG\] \[CLIENT_ABORT\]/.test(appended);
  check("MALFORMED_WARN_OK", got400 && warnLine && !abortLine, JSON.stringify({
    got400,
    warnLine,
    abortLine,
    response: response.slice(0, 120),
    tail: appended.slice(-300),
  }));
}

(async () => {
  try {
    unitMatrix();
    sourceWiring();
    await boot();
    await malformedSlice();
    await liveProbe();
  } catch (e) {
    failures += 1;
    console.log("FAIL EXCEPTION :: " + (e && e.message ? e.message : String(e)));
  } finally {
    stop();
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  }
  if (failures > 0) {
    console.log("CLIENT_ABORT_GUARD_FAIL");
    process.exit(1);
  }
  console.log("CLIENT_ABORT_GUARD_OK");
  console.log("ABORT_VS_MALFORMED_OK");
})();
