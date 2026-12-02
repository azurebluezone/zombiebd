#!/usr/bin/env node
"use strict";

/*
 * LIVE_HTTPS_OK — live edge smoke test for the current architecture.
 *
 * The gateway binds loopback; Caddy owns TLS at https://localhost. The old
 * direct 5444 listener and its cert env vars are gone, so this test checks
 * the two public entry points instead of stale .env internals:
 *
 *   1. .env keeps BIND_HOST on loopback.
 *   2. http://127.0.0.1:5050/health answers 200 (gateway).
 *   3. https://localhost/health answers 200 with normal certificate
 *      verification (Caddy internal CA, no rejectUnauthorized override).
 *
 * Run: node tests/live-https-check.js
 */

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const https = require("node:https");

const ROOT = path.resolve(__dirname, "..");
const HTTP_PORT = Number(process.env.LIVE_HTTP_PORT || 5050);
const EDGE_HOST = process.env.LIVE_EDGE_HOST || "localhost";
const EDGE_PORT = Number(process.env.LIVE_EDGE_PORT || 443);

let pass = 0;
let fail = 0;

function check(name, cond, detail) {
  if (cond) { pass++; console.log("PASS " + name + (detail ? "  [" + detail + "]" : "")); }
  else { fail++; console.log("FAIL " + name + (detail ? "  [" + detail + "]" : "")); }
}

function envValue(text, key) {
  const match = String(text).match(new RegExp("^" + key + "=(.*)$", "m"));
  return match ? match[1].trim().replace(/^["']|["']$/g, "") : "";
}

function getJson(host, port, useTls) {
  return new Promise((resolve) => {
    const client = useTls ? https : http;
    const req = client.request({
      host, port, path: "/health", method: "GET", timeout: 5000,
      servername: useTls ? host : undefined,
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", (error) => resolve({ status: 0, body: String(error.message || error) }));
    req.on("timeout", () => { req.destroy(); resolve({ status: 0, body: "timeout" }); });
    req.end();
  });
}

async function main() {
  const envText = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
  check("live .env BIND_HOST is loopback",
    envValue(envText, "BIND_HOST") === "127.0.0.1",
    "BIND_HOST=" + (envValue(envText, "BIND_HOST") || "missing"));

  const direct = await getJson("127.0.0.1", HTTP_PORT, false);
  check("http://127.0.0.1:" + HTTP_PORT + "/health answers 200",
    direct.status === 200, "status=" + direct.status);

  const edge = await getJson(EDGE_HOST, EDGE_PORT, true);
  let edgeJson = null;
  try { edgeJson = JSON.parse(edge.body); } catch (_) {}
  check("https://" + EDGE_HOST + "/health answers 200 with verified TLS",
    edge.status === 200, "status=" + edge.status + (edge.status === 0 ? " " + edge.body : ""));
  check("Caddy edge reaches the gateway health body",
    !!edgeJson && (edgeJson.status === "ok" || edgeJson.ok === true || !!edgeJson.version),
    edge.status === 200 ? "keys=" + Object.keys(edgeJson || {}).slice(0, 6).join(",") : "no body");

  console.log("\n" + pass + " passed, " + fail + " failed");
  if (fail > 0) process.exit(1);
  console.log("LIVE_HTTPS_OK");
}

main().catch((error) => {
  console.error("FAIL " + (error && error.stack ? error.stack : String(error)));
  process.exit(1);
});