#!/usr/bin/env node
"use strict";

/*
 * Provider acceptance suite.
 *
 * A provider is just a remote/local HTTP endpoint that returns a response.
 * No provider is privileged, and OpenCode is not a special case: it is
 * required to be either a normal catalog provider or absent because it was
 * not configured. "OpenCode must be disabled" is not a product rule.
 *
 * What this file proves:
 *   1. api.js parses and has no duplicate top-level functions/routes.
 *   2. /api/v1/models is a coherent catalog: stable ids, provider ids and
 *      boolean free flags; OpenCode rows, when present, are ordinary rows.
 *   3. Every configured acceptance provider that is actually visible returns
 *      a real OpenAI-shaped completion through provider/index.js.
 *   4. The live gateway still serves a real agent completion end to end.
 *
 * Optional providers whose model is not in the current catalog are SKIPPED
 * with the reason printed. A skip is not a pass; it is an explicit, visible
 * statement that this deployment does not currently advertise that case.
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { readEnvFile } = require("../lib/env.js");
const { expandEnv } = require("../lib/expand-env.js");

const ROOT = path.resolve(__dirname, "..");
const ENV = Object.assign({}, readEnvFile(path.join(ROOT, ".env")), process.env);
const BASE = (process.env.BASE_URL || "http://localhost:5050").replace(/\/+$/, "");

const MODELS = {
  gemini: ENV.GEMINI_TEST_MODEL || "gemini-3.5-flash",
  groq: ENV.GROQ_TEST_MODEL || "openai/gpt-oss-20b",
  ollama: ENV.OLLAMA_TEST_MODEL || "qwen2.5:1.5b",
  llamacpp: ENV.LLAMA_CPP_TEST_MODEL || ENV.LLAMA_CPP_MODEL || "deepseek-v4-pro",
};
const LLAMA_OPENAI_BASE = expandEnv(
  ENV.LLAMA_CPP_URL || ENV.LLAMA_CPP_BASE || "http://localhost:9932/v1",
);

let passed = 0;
let failed = 0;
let skipped = 0;

function pass(name, detail) {
  passed++;
  console.log("PASS " + name + (detail ? " — " + detail : ""));
}
function fail(name, detail) {
  failed++;
  console.log("FAIL " + name + (detail ? " — " + detail : ""));
}
function skip(name, reason) {
  skipped++;
  console.log("SKIP " + name + " — " + reason);
}
function expect(name, ok, detail) {
  if (ok) pass(name, detail);
  else fail(name, detail);
}

function scanDuplicates(source) {
  function countAll(re, keyOf) {
    const out = new Map();
    let m;
    while ((m = re.exec(source))) {
      const key = keyOf(m);
      out.set(key, (out.get(key) || 0) + 1);
    }
    return out;
  }
  const functions = countAll(
    /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm,
    (m) => m[1],
  );
  const fnConsts = countAll(
    /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\()/gm,
    (m) => m[1],
  );
  const urlFirst = countAll(
    /if\s*\(\s*(?:url|pathname)\s*===\s*"([^"]+)"\s*&&\s*method\s*===\s*"([A-Z]+)"/g,
    (m) => m[2] + " " + m[1],
  );
  const methodFirst = countAll(
    /if\s*\(\s*method\s*===\s*"([A-Z]+)"\s*&&\s*(?:url|pathname)\s*===\s*"([^"]+)"/g,
    (m) => m[1] + " " + m[2],
  );
  const routes = new Map();
  for (const [key, n] of urlFirst) routes.set(key, (routes.get(key) || 0) + n);
  for (const [key, n] of methodFirst) routes.set(key, (routes.get(key) || 0) + n);
  const duplicates = (map) => [...map].filter(([, n]) => n > 1);
  return {
    functions: duplicates(functions),
    fnConsts: duplicates(fnConsts),
    routes: duplicates(routes),
    functionCount: functions.size,
    routeCount: routes.size,
  };
}

async function getJson(requestPath, options) {
  const res = await fetch(BASE + requestPath, Object.assign({ signal: AbortSignal.timeout(20000) }, options || {}));
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, json, text };
}

async function catalog() {
  const res = await getJson("/api/v1/models");
  const rows = (res.json && (res.json.data || res.json.models)) || [];
  expect("live catalog responds", res.status === 200 && Array.isArray(rows), "status=" + res.status + " rows=" + rows.length);
  return rows.filter((row) => row && typeof row === "object");
}

function validateCatalog(rows) {
  const malformed = rows.filter((row) => typeof row.id !== "string" || !row.id || typeof row.provider !== "string" || !row.provider);
  expect("every catalog row has a provider and id", malformed.length === 0, "malformed=" + malformed.length);
  const seen = new Set();
  const duplicates = [];
  for (const row of rows) {
    const key = row.provider + "\\u0000" + row.id;
    if (seen.has(key)) duplicates.push(row.provider + "/" + row.id);
    seen.add(key);
  }
  expect("catalog has no duplicate provider/model rows", duplicates.length === 0, duplicates.slice(0, 4).join(","));
  const badFree = rows.filter((row) => typeof row.free !== "boolean");
  expect("free is an explicit boolean on every row", badFree.length === 0, "bad=" + badFree.length);
  expect("free is not applied as a blanket default", rows.some((row) => row.free === false), "rows=" + rows.length);

  const opencode = rows.filter((row) => row.provider === "opencode");
  expect(
    "opencode is an ordinary catalog provider",
    opencode.every((row) => typeof row.id === "string" && row.provider === "opencode" && typeof row.free === "boolean"),
    "rows=" + opencode.length,
  );
  if (opencode.length === 0) {
    skip("opencode catalog rows", "not configured or not advertised by this deployment");
  }
}

async function directProviders(registry, rows) {
  const has = (provider, model) => rows.some((row) => row.provider === provider && row.id === model);
  const cases = [
    { name: "gemini", providerId: "gemini", model: MODELS.gemini, marker: "GEMINI_OK", maxTokens: 128, dialect: "gemini" },
    { name: "groq", providerId: "groq", model: MODELS.groq, marker: "GROQ_OK", maxTokens: 128, dialect: "groq" },
    { name: "ollama-local", providerId: "ollama", model: MODELS.ollama, marker: "OLLAMA_OK", maxTokens: 64, dialect: "ollama" },
    {
      name: "llama-cpu",
      config: { id: "llamacpp", type: "llamacpp", baseUrl: LLAMA_OPENAI_BASE, key: "", timeout: 180000 },
      model: MODELS.llamacpp,
      marker: "LLAMA_OK",
      maxTokens: 32,
      dialect: "llamacpp",
      requireCatalog: false,
    },
  ];

  for (const c of cases) {
    if (c.requireCatalog !== false && !has(c.providerId, c.model)) {
      skip(c.name + " direct completion", "model not in current catalog: " + c.model);
      continue;
    }
    const cfg = c.config || registry.configForId(c.providerId);
    if (!cfg) {
      skip(c.name + " direct completion", "provider is not configured");
      continue;
    }
    const started = Date.now();
    try {
      const res = await registry.chat({
        config: Object.assign({}, cfg, { timeout: 120000 }),
        model: c.model,
        messages: [{ role: "user", content: "Reply with exactly: " + c.marker }],
        temperature: 0,
        max_tokens: c.maxTokens,
      });
      const content = String(res.content || "").trim();
      const envelope = res.normalized || {};
      const choice = envelope.choices && envelope.choices[0];
      const ok = res.ok === true && content.includes(c.marker) && envelope.object === "chat.completion" && choice && choice.message && choice.message.role === "assistant";
      // An exhausted free-tier quota is an operational state, not a code
      // failure. Print it as SKIP so the summary never claims that provider
      // answered; the same case becomes PASS again after the quota resets.
      const limited = /quota exceeded|rate limit|429|resource_exhausted|temporarily unavailable/i.test(String(res.error || ""));
      if (!ok && limited) {
        skip(
          c.name + " direct OpenAI completion",
          "provider quota/rate limit: " + String(res.error || "").replace(/\s+/g, " ").slice(0, 140),
        );
        continue;
      }
      expect(
        c.name + " direct OpenAI completion",
        ok,
        ok
          ? "model=" + c.model + " ms=" + (Date.now() - started) + " dialect=" + (res.dialect || "?") + " content=" + JSON.stringify(content.slice(0, 40))
          : "model=" + c.model + " ok=" + res.ok + " object=" + envelope.object + " content=" + JSON.stringify(content.slice(0, 60)) + " error=" + (res.error || ""),
      );
    } catch (e) {
      fail(c.name + " direct OpenAI completion", "threw: " + (e && e.message));
    }
  }
}

async function gatewayCheck() {
  const started = Date.now();
  const res = await getJson("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "code-guru",
      messages: [{ role: "user", content: "Reply with exactly: GATEWAY_OK" }],
      max_tokens: 64,
      temperature: 0,
    }),
  });
  const json = res.json || {};
  const choice = (json.choices && json.choices[0]) || {};
  const content = String((choice.message && choice.message.content) || "").trim();
  const ok = res.status === 200 && json.object === "chat.completion" && content.includes("GATEWAY_OK") && json.agent && json.agent.id === "code-guru";
  expect(
    "live gateway code-guru completion",
    ok,
    ok
      ? "ms=" + (Date.now() - started) + " agent=" + json.agent.id + " content=" + JSON.stringify(content.slice(0, 40))
      : "status=" + res.status + " object=" + json.object + " content=" + JSON.stringify(content.slice(0, 60)) + " body=" + String(res.text || "").slice(0, 160),
  );
}

(async () => {
  Object.assign(process.env, ENV);

  const apiPath = path.join(ROOT, "api.js");
  const syntax = spawnSync(process.execPath, ["--check", apiPath], { cwd: ROOT, encoding: "utf8" });
  expect("api.js syntax", syntax.status === 0, syntax.status === 0 ? "node --check ok" : String(syntax.stderr || "").slice(0, 200));

  const source = fs.readFileSync(apiPath, "utf8");
  const duplicates = scanDuplicates(source);
  expect("no duplicate top-level function names", duplicates.functions.length === 0 && duplicates.fnConsts.length === 0, "functions=" + duplicates.functionCount + " duplicate_functions=" + JSON.stringify(duplicates.functions) + " duplicate_fn_consts=" + JSON.stringify(duplicates.fnConsts));
  expect("no duplicate route + method handlers", duplicates.routes.length === 0, "routes=" + duplicates.routeCount + " duplicates=" + JSON.stringify(duplicates.routes));
  expect("opencode has no hardcoded closed branch", !/PROVIDER_CONFIG\.opencode\.enabled\s*=\s*false/.test(source), "identity disable absent");

  const rows = await catalog();
  validateCatalog(rows);

  const registry = require("../provider");
  await directProviders(registry, rows);
  await gatewayCheck();

  console.log("");
  if (failed === 0) {
    console.log("PROVIDER_SUITE_OK provider_cases=gemini,groq,ollama,llamacpp,gateway opencode=normal skipped=" + skipped + " passed=" + passed);
    process.exit(0);
  }
  console.log("PROVIDER_SUITE_FAIL failed=" + failed + " passed=" + passed + " skipped=" + skipped);
  process.exit(1);
})().catch((e) => {
  console.error("PROVIDER_SUITE_ERROR " + (e && e.stack || e));
  process.exit(1);
});