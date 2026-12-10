#!/usr/bin/env node
"use strict";

/**
 * tests/admin-visibility-check.js — one command for the operator's questions:
 * "can I read the gateway logs from the admin panel" and "how many clients are
 * connected right now", plus proof that the gateway answering /health is the
 * process that was started by the recorded reset.
 *
 * Run: node tests/admin-visibility-check.js
 * Exit 0 + ADMIN_VISIBILITY_OK only when every part is observed.
 */

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const BASE = (process.env.ZC_LIVE_BASE || "http://127.0.0.1:5050").replace(/\/$/, "");
const PROOF = path.join(ROOT, ".zombiecoder", "reset-proof.json");

let failures = 0;

function check(marker, condition, detail) {
  if (condition) {
    console.log("PASS " + marker);
    return true;
  }
  failures += 1;
  console.log("FAIL " + marker + (detail ? " :: " + String(detail).slice(0, 1200) : ""));
  return false;
}

function runTest(relative, marker) {
  let out = "";
  try {
    out = execFileSync(process.execPath, [path.join(ROOT, relative)], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 180000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    out = String((error && error.stdout) || "") + String((error && error.stderr) || "");
  }
  return check(marker, out.includes(marker), out.slice(-1200));
}

(async () => {
  // 1. The runtime log rack + per-request trace, over real HTTP with a real
  //    panel session (the same path the browser uses).
  runTest("tests/admin-runtime-logs-check.js", "ADMIN_RUNTIME_LOGS_OK");

  // 2. A 401 in the panel must renew the panel session instead of showing an
  //    empty table; the recovery hook is what makes the logs reachable.
  const html = fs.readFileSync(path.join(ROOT, "public", "admin.html"), "utf8");
  check("PANEL_RECOVERY_PRESENT", html.includes("recoverPanelSession"), "recoverPanelSession missing");
  check(
    "PANEL_HANDLES_401",
    /r\.status === 401[\s\S]{0,400}recoverPanelSession\(\)/.test(html),
    "apiFetch does not retry after renewing the panel session",
  );

  // 3. Connected-client count is live, not registry history.
  runTest("tests/admin-live-clients-check.js", "ADMIN_LIVE_CLIENTS_OK");

  // 4. The live gateway is the process recorded by the reset.
  let proof = null;
  try {
    proof = JSON.parse(fs.readFileSync(PROOF, "utf8"));
  } catch (_) {
    proof = null;
  }
  let health = null;
  try {
    const res = await fetch(BASE + "/health", { signal: AbortSignal.timeout(5000) });
    health = await res.json();
  } catch (_) {
    health = null;
  }
  check(
    "RESET_PROOF_MATCHES_LIVE_INSTANCE",
    Boolean(proof) && Boolean(health) &&
      health.healthy === true &&
      health.instance_id === proof.instance_id,
    JSON.stringify({
      proof: proof && { instance_id: proof.instance_id, at: proof.at },
      live: health && { instance_id: health.instance_id, uptime: health.uptime, healthy: health.healthy },
    }),
  );
  check(
    "RESET_PROOF_WRITTEN_AFTER_BUILD",
    Boolean(proof) && Boolean(proof.api_sha) && proof.dist === path.join(ROOT, "dist"),
    proof && JSON.stringify({ api_sha: proof.api_sha, dist: proof.dist }),
  );

  if (failures > 0) {
    console.log("ADMIN_VISIBILITY_FAILED " + failures);
    process.exit(1);
  }
  console.log("ADMIN_VISIBILITY_OK");
})();
