#!/usr/bin/env node
"use strict";

/**
 * tests/start-port-owner-check.js — the launcher must not mistake the per-user
 * manager slice for a gateway unit.
 *
 * 1. cgroup fixtures: `user@<uid>.service` is never a managed unit, a real
 *    unit name still is.
 * 2. real /proc: a project server launched from a terminal is classified as
 *    unmanaged, so the normal kill path owns it.
 * 3. captured boot log from the real `node start.js --start-all -s` run:
 *    every expected section is present, the false "systemd-managed" abort is
 *    absent, and /health answers 200.
 *
 * Run: node tests/start-port-owner-check.js
 *      node tests/start-port-owner-check.js --only=boot
 * Exit 0 + START_PORT_OWNER_OK only when everything is observed.
 */

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
const {
  unitFromCgroup,
  managedUnitFromCgroup,
  isProjectServerCommand,
} = require("../lib/port-owner");

const ROOT = path.resolve(__dirname, "..");
const LOG = path.join(ROOT, ".zombiecoder", "start-all.log");
const BASE = (process.env.ZC_LIVE_BASE || "http://127.0.0.1:5050").replace(/\/$/, "");
const TMP = path.join(ROOT, ".zombiecoder", "port-owner-tmp");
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

function fixtureChecks() {
  check(
    "FIXTURE_USER_MANAGER",
    managedUnitFromCgroup("0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-1.scope") === "",
    "user@1000.service was treated as a managed unit",
  );
  check(
    "FIXTURE_REAL_UNIT",
    managedUnitFromCgroup("0::/system.slice/zombiecoder-gateway.service") ===
      "zombiecoder-gateway.service",
    "a real systemd unit must stay managed",
  );
  check(
    "FIXTURE_NESTED_UNIT",
    managedUnitFromCgroup("0::/user.slice/user-1000.slice/user@1000.service/zombiecoder-gateway.service") ===
      "zombiecoder-gateway.service",
    "the innermost real unit must win",
  );
  check(
    "FIXTURE_UNIT_READER",
    unitFromCgroup("0::/system.slice/zombiecoder-gateway.service") === "zombiecoder-gateway.service",
    "unitFromCgroup did not read the unit name",
  );
}

async function bootChecks() {
  if (!fs.existsSync(LOG)) {
    check("BOOT_LOG_PRESENT", false, LOG + " missing — run node start.js --start-all -s first");
    return;
  }
  const log = fs.readFileSync(LOG, "utf8");
  const expected = [
    ["Mission Barisal v3.2.1", "BOOT_HEADER_VERSION"],
    ["START ALL (Full Bootstrap)", "BOOT_HEADER"],
    ["[ENV] Loaded:", "BOOT_ENV_LOADED"],
    ["[CLEANUP] runtime artifacts (boot)", "BOOT_CLEANUP_COUNTERS"],
    ["removed=", "BOOT_CLEANUP_REMOVED"],
    ["kept_health=", "BOOT_CLEANUP_KEPT_HEALTH"],
    ["kept_corrupt=", "BOOT_CLEANUP_KEPT_CORRUPT"],
    ["[ENV-DETECT] Environment detected:", "BOOT_ENV_DETECT"],
    ["Platform: linux (Linux)", "BOOT_PLATFORM"],
    ["Arch: x64, Node: v", "BOOT_ARCH_NODE"],
    ["CWD: " + ROOT, "BOOT_CWD"],
    ["Data Dir: " + path.join(ROOT, "data"), "BOOT_DATA_DIR"],
    ["Config Dir:", "BOOT_CONFIG_DIR"],
    ["Memory:", "BOOT_MEMORY"],
    ["CPUs:", "BOOT_CPUS"],
    ["[SYSTEM]", "BOOT_SYSTEM_LINE"],
    ["[BOOTSTRAP] existing database kept", "BOOT_DB_KEPT"],
    ["[DB] Ensuring database from environment variables", "BOOT_DB_ENSURE"],
    ["[DB]", "BOOT_DB"],
    ["[STORE]", "BOOT_STORE"],
    ["[ENV] Final conditions", "BOOT_FINAL_CONDITIONS"],
    ["[EDGE]", "BOOT_EDGE"],
    ["[CONFIG] Loaded:", "BOOT_CONFIG"],
    ["[SYSTEM] ports", "BOOT_PORTS"],
    ["[SYSTEMD]", "BOOT_SYSTEMD"],
    ["[START ALL] Cleaning up old server processes", "BOOT_START_ALL"],
    ["[CLEANUP] Scanning for old server processes on port", "BOOT_PORT_SCAN"],
  ];
  for (const [needle, marker] of expected) {
    check(marker, log.includes(needle), "missing in boot log: " + needle);
  }
  check(
    "NO_MANAGED_FALSE_POSITIVE",
    !log.includes("is still held by a systemd-managed") &&
      !log.includes("systemctl --user stop user@"),
    "the launcher still aborted on the user manager slice",
  );

  let health = null;
  try {
    const res = await fetch(BASE + "/health", { signal: AbortSignal.timeout(5000) });
    health = await res.json();
  } catch (_) {
    health = null;
  }
  check(
    "GATEWAY_HEALTHY_ON_5050",
    Boolean(health) && health.healthy === true,
    JSON.stringify(health && { healthy: health.healthy, port: BASE }),
  );
}

async function fallthroughChecks() {
  fs.mkdirSync(TMP, { recursive: true });
  const script = path.join(TMP, "api.js");
  fs.writeFileSync(
    script,
    'const http=require("http");http.createServer((q,s)=>s.end("ok")).listen(Number(process.argv[2]),"127.0.0.1",()=>console.log("LISTENING"));',
  );
  const port = await freePort();
  const child = spawn(process.execPath, [script, String(port)], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await delay(600);
    const cgroup = fs.readFileSync("/proc/" + child.pid + "/cgroup", "utf8");
    const cmdline = fs.readFileSync("/proc/" + child.pid + "/cmdline", "utf8");
    check(
      "DECOY_IS_PROJECT_SERVER",
      isProjectServerCommand(cmdline, ROOT),
      String(cmdline).replace(/\0/g, " "),
    );
    const unit = unitFromCgroup(cgroup);
    if (/^user@\d+\.service$/.test(unit)) {
      check(
        "TERMINAL_OWNER_NOT_MANAGED",
        managedUnitFromCgroup(cgroup) === "",
        "unit=" + unit,
      );
    } else {
      console.log("SKIP TERMINAL_OWNER_NOT_MANAGED cgroup-unit=" + (unit || "(none)"));
    }
  } finally {
    try { child.kill("SIGTERM"); } catch (_) { /* gone */ }
    await delay(150);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  }
}

(async () => {
  try {
    if (only === "boot") {
      await bootChecks();
    } else if (only === "fallthrough") {
      fixtureChecks();
      await fallthroughChecks();
    } else {
      fixtureChecks();
      await bootChecks();
      await fallthroughChecks();
    }
  } catch (error) {
    failures += 1;
    console.log("FAIL EXCEPTION :: " + (error && error.message ? error.message : String(error)));
  }

  if (failures > 0) {
    console.log("START_PORT_OWNER_FAILED " + failures);
    process.exit(1);
  }
  if (only === "boot") console.log("BOOT_OUTPUT_OK");
  else if (only === "fallthrough") console.log("CLEANUP_FALLTHROUGH_OK");
  else console.log("START_PORT_OWNER_OK");
})();
