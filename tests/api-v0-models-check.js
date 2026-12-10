#!/usr/bin/env node
"use strict";

/**
 * tests/api-v0-models-check.js — GET /api/v0/models must answer, not 404.
 *
 * Contract gc-mxgk6uj3. The LM Studio dialect endpoint used to exist only as a
 * comment in api.js, so the boot health report recorded
 * "Models v0 /api/v0/models status=404" and provider/llamacpp.js fell back to
 * a dead probe. This check proves the handler is real and behaves.
 *
 * Modes:
 *   --only=contract    static: exactly one GET /api/v0/models handler block,
 *                      list envelope, UDS tag, no 404 path.
 *   --only=http        boots the source api.js on a throwaway port + DATA_DIR,
 *                      calls the endpoint, asserts shape and a seeded model.
 *   --only=live        the running gateway on 127.0.0.1:5050 answers 200.
 *   --only=regression  /v1/models and /api/v1/models still answer, an unknown
 *                      path still 404s.
 *   --only=boot        the captured start-all log has the full boot sequence
 *                      and the newest health-check report marks Models v0 ok.
 *
 * Run: node tests/api-v0-models-check.js
 * Exit 0 + API_V0_MODELS_OK only when every stage is observed.
 */

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const API = path.join(ROOT, "api.js");
const BOOT_LOG = path.join(ROOT, ".zombiecoder", "start-all.log");
const HEALTH_DIR = path.join(ROOT, "data");
const LIVE_BASE = (process.env.ZC_LIVE_BASE || "http://127.0.0.1:5050").replace(/\/$/, "");
const SEED_MODEL = "v0-probe-model";
const ROUTE_RE = /if \(url === "\/api\/v0\/models" && method === "GET"\) \{/g;

const only = (process.argv.find((arg) => arg.startsWith("--only=")) || "").split("=")[1] || "";
let failures = 0;

function check(marker, condition, detail) {
  if (condition) {
    console.log(marker);
    return true;
  }
  failures += 1;
  console.log("FAIL " + marker + (detail ? " :: " + String(detail).slice(0, 900) : ""));
  return false;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function blockAt(source, index) {
  const open = source.indexOf("{", index);
  if (open === -1) return "";
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  return "";
}

// ─── 1. contract ────────────────────────────────────────────────
function contractChecks() {
  const source = fs.readFileSync(API, "utf8");
  const hits = source.match(ROUTE_RE) || [];
  check("V0_ROUTE_DECLARED_ONCE", hits.length === 1, "handler declarations=" + hits.length);
  const block = blockAt(source, source.search(ROUTE_RE));
  check("V0_HANDLER_BLOCK_FOUND", block.length > 200, "block bytes=" + block.length);
  check("V0_HANDLER_LIST_ENVELOPE", /object:\s*"list"/.test(block), "no object list envelope");
  check("V0_HANDLER_DATA_FIELD", /data:\s*v0Models/.test(block), "no data array in response");
  check("V0_HANDLER_PROVIDER_CATALOG", block.includes("PROVIDER_CONFIG") && block.includes("getModelName"), "catalog not read");
  check("V0_HANDLER_UDS_TAG", block.includes("udsModelFields()"), "UDS transport tag missing");
  check("V0_HANDLER_NO_404", !/status\s*\(?404\)?|jsonResponse\(res,\s*404/.test(block), "handler still answers 404");
}

// ─── isolated gateway ───────────────────────────────────────────
async function spawnGateway() {
  const tmp = path.join("/tmp/opencode", "zc-v0-models-" + process.pid);
  fs.rmSync(tmp, { recursive: true, force: true });
  const dataDir = path.join(tmp, "data");
  const logDir = path.join(tmp, "logs");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const emptyMcp = path.join(tmp, "servers.json");
  fs.writeFileSync(emptyMcp, JSON.stringify({ servers: [] }));
  const clientsFile = path.join(tmp, "mcp-clients.json");
  fs.writeFileSync(clientsFile, JSON.stringify({ servers: [] }));

  const port = await freePort();
  const deadPort = await freePort();
  const env = Object.assign({}, process.env);
  for (const key of Object.keys(env)) {
    if (/^(OPENCODE|GROQ|GEMINI|OLLAMA|OLLAMA_CLOUD|BRIDGE|CUSTOM_PROVIDER)_/.test(key)) {
      delete env[key];
    }
  }
  Object.assign(env, {
    PORT: String(port),
    GRPC: "0",
    HTTPS_PORT: "0",
    UDS_PORT: "0",
    APP_ROOT: tmp,
    DATA_DIR: dataDir,
    LOG_DIR: logDir,
    DB_SQLITE_PATH: path.join(dataDir, "models.db"),
    DB_BOOTSTRAP: "1",
    UDS: path.join(tmp, "mcp.sock"),
    UDS_OPENAI: "0",
    ADMIN_TOKEN: "v0-check-token",
    ADMIN_ALLOW_UNAUTHENTICATED: "false",
    OPENCODE_ENABLED: "false",
    GROQ_MODELS: SEED_MODEL,
    GROQ_BASE: "http://127.0.0.1:" + deadPort + "/v1",
    GROQ_API_KEY: "v0-check-key",
    GEMINI_BASE: "http://127.0.0.1:9",
    OLLAMA_BASE: "http://127.0.0.1:9",
    OLLAMA_CLOUD_BASE: "http://127.0.0.1:9",
    BRIDGE_ENABLED: "0",
    NORMALIZER_AUTORUN: "0",
    EXTERNAL_MCP_CONFIG: emptyMcp,
    EXTERNAL_MCP_URLS: "",
    MCP_CLIENTS_FILE: clientsFile,
    PUSHER_ENABLED: "false",
  });

  const child = spawn(process.execPath, [API], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk.toString()));
  child.stderr.on("data", (chunk) => (output += chunk.toString()));
  return { child, port, tmp, output: () => output };
}

async function waitHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch("http://127.0.0.1:" + port + "/health", {
        signal: AbortSignal.timeout(2000),
      });
      if (res.status === 200) return true;
    } catch (_) {
      /* not up yet */
    }
    await delay(250);
  }
  return false;
}

function stopGateway(gateway) {
  try {
    gateway.child.kill("SIGTERM");
  } catch (_) {
    /* already gone */
  }
  const timer = setTimeout(() => {
    try {
      gateway.child.kill("SIGKILL");
    } catch (_) {
      /* already gone */
    }
  }, 3000);
  timer.unref();
}

// ─── 2. http ────────────────────────────────────────────────────
async function httpChecks() {
  const gateway = await spawnGateway();
  try {
    const healthy = await waitHealth(gateway.port, 60000);
    if (!check("V0_ISOLATED_GATEWAY_HEALTHY", healthy, gateway.output().slice(-800))) return;

    const res = await fetch("http://127.0.0.1:" + gateway.port + "/api/v0/models", {
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch (_) {
      body = null;
    }
    check("V0_STATUS_200", res.status === 200, "status=" + res.status + " body=" + text.slice(0, 200));
    check("V0_OBJECT_LIST", Boolean(body) && body.object === "list", text.slice(0, 200));
    const rows = (body && body.data) || [];
    check("V0_DATA_NON_EMPTY", Array.isArray(rows) && rows.length > 0, "rows=" + rows.length);
    check(
      "V0_EVERY_ROW_HAS_ID",
      rows.length > 0 && rows.every((row) => row && typeof row.id === "string" && row.id.length > 0),
      "bad rows=" + JSON.stringify(rows.filter((r) => !r || !r.id).slice(0, 2)),
    );
    check(
      "V0_EVERY_ROW_IS_MODEL",
      rows.length > 0 && rows.every((row) => row && row.object === "model"),
      "bad rows=" + JSON.stringify(rows.filter((r) => !r || r.object !== "model").slice(0, 2)),
    );
    check(
      "V0_SEEDED_MODEL_LISTED",
      rows.some((row) => row && row.id === SEED_MODEL),
      "ids=" + rows.map((row) => row && row.id).slice(0, 10).join(","),
    );
    // The exact predicate start.js uses for the "Models v0" health entry.
    const healthPredicate = (data) =>
      data && (data.data || data.models) && Array.isArray(data.data || data.models);
    check("V0_MATCHES_HEALTH_EXPECTATION", healthPredicate(body), "start.js:158 predicate false");
  } finally {
    stopGateway(gateway);
    await delay(400);
    try {
      fs.rmSync(gateway.tmp, { recursive: true, force: true });
    } catch (_) {
      /* best effort */
    }
  }
}

// ─── 3. live ────────────────────────────────────────────────────
async function liveChecks() {
  let res = null;
  let text = "";
  let body = null;
  try {
    res = await fetch(LIVE_BASE + "/api/v0/models", { signal: AbortSignal.timeout(8000) });
    text = await res.text();
    try {
      body = JSON.parse(text);
    } catch (_) {
      body = null;
    }
  } catch (error) {
    check("V0_LIVE_REACHABLE", false, LIVE_BASE + " " + error.message);
    return;
  }
  check("V0_LIVE_REACHABLE", true, LIVE_BASE);
  check("V0_LIVE_STATUS_200", res.status === 200, "status=" + res.status + " body=" + text.slice(0, 200));
  check(
    "V0_LIVE_LIST_ENVELOPE",
    Boolean(body) && body.object === "list" && Array.isArray(body.data),
    text.slice(0, 200),
  );
  const liveRows = (body && body.data) || [];
  check("V0_LIVE_DATA_NON_EMPTY", liveRows.length > 0, "rows=" + liveRows.length);
  check(
    "V0_LIVE_ROW_IDS",
    liveRows.length > 0 && liveRows.every((row) => row && typeof row.id === "string" && row.id),
    "bad rows=" + liveRows.filter((r) => !r || !r.id).length,
  );
}

// ─── 4. regression ──────────────────────────────────────────────
async function regressionChecks() {
  for (const endpoint of ["/v1/models", "/api/v1/models"]) {
    const marker = "V0_REGRESSION_" + endpoint.replace(/[^a-z0-9]+/gi, "_").toUpperCase();
    try {
      const res = await fetch(LIVE_BASE + endpoint, { signal: AbortSignal.timeout(8000) });
      check(marker, res.status === 200, "status=" + res.status);
    } catch (error) {
      check(marker, false, error.message);
    }
  }
  try {
    const res = await fetch(LIVE_BASE + "/api/definitely-not-a-route-v0-check", {
      signal: AbortSignal.timeout(8000),
    });
    check("V0_UNKNOWN_ROUTE_STILL_404", res.status === 404, "status=" + res.status);
  } catch (error) {
    check("V0_UNKNOWN_ROUTE_STILL_404", false, error.message);
  }
}

// ─── 5. boot ────────────────────────────────────────────────────
function newestHealthReport() {
  let files = [];
  try {
    files = fs
      .readdirSync(HEALTH_DIR)
      .filter((name) => /^health-check-.*\.json$/.test(name))
      .map((name) => path.join(HEALTH_DIR, name));
  } catch (_) {
    return null;
  }
  if (files.length === 0) return null;
  files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  try {
    return { file: files[0], data: JSON.parse(fs.readFileSync(files[0], "utf8")) };
  } catch (_) {
    return null;
  }
}

function bootChecks() {
  if (!fs.existsSync(BOOT_LOG)) {
    check("V0_BOOT_LOG_PRESENT", false, BOOT_LOG + " missing — run node start.js --start-all -s");
    return;
  }
  const logText = fs.readFileSync(BOOT_LOG, "utf8");
  const needles = [
    "Mission Barisal v3.2.1",
    "START ALL (Full Bootstrap)",
    "[ENV] Loaded:",
    "[CLEANUP] runtime artifacts (boot)",
    "removed=",
    "kept_health=",
    "kept_corrupt=",
    "[ENV-DETECT] Environment detected:",
    "CWD: " + ROOT,
    "Data Dir: " + path.join(ROOT, "data"),
    "Config Dir:",
    "Memory:",
    "CPUs:",
    "[SYSTEM]",
    "[BOOTSTRAP] existing database kept",
    "[DB] Ensuring database from environment variables",
    "[DB]",
    "[STORE]",
    "[ENV] Final conditions",
    "[EDGE]",
    "[CONFIG] Loaded:",
    "[SYSTEM] ports",
    "[SYSTEMD]",
    "[START ALL] Cleaning up old server processes",
    "[CLEANUP] Scanning for old server processes on port",
  ];
  const missing = needles.filter((needle) => !logText.includes(needle));
  check("V0_BOOT_SEQUENCE_PRESENT", missing.length === 0, "missing=" + missing.slice(0, 6).join(" | "));
  check(
    "V0_BOOT_NO_MANAGED_FALSE_POSITIVE",
    !logText.includes("is still held by a systemd-managed") && !logText.includes("systemctl --user stop user@"),
    "launcher still aborts on the user manager slice",
  );

  const report = newestHealthReport();
  if (!check("V0_HEALTH_REPORT_PRESENT", Boolean(report), "no data/health-check-*.json")) return;
  const results = (report.data && report.data.results) || [];
  const entry = results.find((row) => row && row.path === "/api/v0/models");
  check("V0_HEALTH_HAS_MODELS_V0_ENTRY", Boolean(entry), "file=" + report.file + " paths=" + results.map((r) => r.path).join(","));
  check(
    "V0_HEALTH_MODELS_V0_OK",
    Boolean(entry) && entry.ok === true && entry.status === 200,
    "file=" + report.file + " entry=" + JSON.stringify(entry && { status: entry.status, ok: entry.ok }).slice(0, 300),
  );
}

(async () => {
  try {
    if (only === "contract") {
      contractChecks();
    } else if (only === "http") {
      await httpChecks();
    } else if (only === "live") {
      await liveChecks();
    } else if (only === "regression") {
      await regressionChecks();
    } else if (only === "boot") {
      bootChecks();
    } else {
      contractChecks();
      await httpChecks();
      await liveChecks();
      await regressionChecks();
      bootChecks();
    }
  } catch (error) {
    failures += 1;
    console.log("FAIL EXCEPTION :: " + (error && error.message ? error.message : String(error)));
  }

  if (failures > 0) {
    console.log("API_V0_MODELS_FAILED " + failures);
    process.exit(1);
  }
  if (only === "contract") console.log("V0_ROUTE_CONTRACT_OK");
  else if (only === "http") console.log("V0_HTTP_OK");
  else if (only === "live") console.log("V0_LIVE_OK");
  else if (only === "regression") console.log("V0_NO_REGRESSION_OK");
  else if (only === "boot") console.log("V0_BOOT_OK");
  else console.log("API_V0_MODELS_OK");
})();
