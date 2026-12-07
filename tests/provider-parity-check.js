#!/usr/bin/env node
"use strict";
// =============================================================================
// TEST: provider parity and no private provider path
//
// This is the comparison check the neutrality claim needs. It compares every
// built-in adapter instead of inspecting one vendor in isolation:
//   R1  six adapters expose the same core interface
//       { id, dialect, chat, chatStream, listModels }
//   R2  api.js has exactly one onProxyChunk writer and one call site, and the
//       block contains no provider id or providerId branch
//   R3  every adapter's stream passes the same boundaryDelta validator; api.js
//       and provider/index.js never call an adapter-specific helper; opencode
//       reuses the shared OpenAI adapter with no private identity header
//   R4  tests/provider-neutrality-check.js still prints PROVIDER_NEUTRAL_OK
//
// Run: node tests/provider-parity-check.js
// Exit 0 + PROVIDER_PARITY_OK only when every row passes.
// =============================================================================

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const CORE = ["id", "dialect", "chat", "chatStream", "listModels"];
const ADAPTER_NAMES = ["openai", "groq", "gemini", "ollama", "opencode", "llamacpp"];
const EXTRA_HELPERS = [
  "buildBody",
  "toOllamaMessages",
  "toGeminiTools",
  "nativeBase",
  "fallbackPrompt",
  "authHeaders",
  "toContents",
];

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), "utf8");
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function loadProvider() {
  return require(path.join(ROOT, "provider"));
}

// R1: every adapter exposes the same core contract.
function checkAdapterParity() {
  const provider = loadProvider();
  const adapters = provider.adapters || {};
  const missing = ADAPTER_NAMES.filter((name) => !adapters[name]);
  assert(missing.length === 0, "missing adapters: " + missing.join(","));

  const dialects = [];
  for (const name of ADAPTER_NAMES) {
    const adapter = adapters[name];
    for (const key of CORE) {
      assert(
        Object.prototype.hasOwnProperty.call(adapter, key),
        name + " missing core key " + key,
      );
    }
    assert(typeof adapter.id === "string" && adapter.id.length > 0, name + ".id invalid");
    assert(
      typeof adapter.dialect === "string" && adapter.dialect.length > 0,
      name + ".dialect invalid",
    );
    for (const fn of ["chat", "chatStream", "listModels"]) {
      assert(typeof adapter[fn] === "function", name + "." + fn + " is not a function");
    }
    dialects.push(name + ":" + adapter.dialect);
  }
  return "adapters=" + ADAPTER_NAMES.length + " dialects=" + dialects.join("|");
}

// R2: one writer, no provider branch inside it.
function checkSharedChunkWriter() {
  const api = read("api.js");
  const definitions = (api.match(/const onProxyChunk/g) || []).length;
  const callSites = (api.match(/^[ \t]+onProxyChunk,[ \t]*$/gm) || []).length;
  assert(definitions === 1, "onProxyChunk definitions=" + definitions);
  assert(callSites === 1, "onProxyChunk call sites=" + callSites);

  const start = api.indexOf("const onProxyChunk");
  const end = api.indexOf(": null;", start);
  assert(start >= 0 && end > start, "onProxyChunk block not found");
  const block = api.slice(start, end);
  const special = ['"opencode"', '"gemini"', '"ollama"', '"bridge"', "providerId ==="]
    .filter((needle) => block.includes(needle));
  assert(special.length === 0, "provider branch in onProxyChunk: " + special.join(","));
  return "definitions=1 callSites=1 special=0";
}

// R3: one stream-frame validator for every adapter; no adapter-private path.
function checkStreamBoundary() {
  const index = read("provider/index.js");
  const definitions = (index.match(/const boundaryDelta = function/g) || []).length;
  const validations = (index.match(/validator\.validateDelta\(chunk\)/g) || []).length;
  assert(definitions === 1, "boundaryDelta definitions=" + definitions);
  assert(validations === 1, "validateDelta calls=" + validations);
  assert(
    /adapter\.chatStream\(cfg,\s*\{[\s\S]*?\},\s*boundaryDelta\)/.test(index),
    "adapter.chatStream is not wired to boundaryDelta",
  );

  for (const file of ["api.js", "provider/index.js"]) {
    const src = read(file);
    const leaked = EXTRA_HELPERS.filter((name) => src.includes("adapter." + name));
    assert(leaked.length === 0, file + " calls adapter-specific helper: " + leaked.join(","));
  }

  const opencode = read("provider/opencode.js");
  assert(opencode.includes('require("./openai")'), "opencode does not share the openai adapter");
  assert(!opencode.includes("x-opencode-client"), "opencode keeps a private identity header");
  return "boundaryDelta=1 validateDelta=1 shared=opencode";
}

// R4: the existing neutrality gate still passes.
function checkNeutrality() {
  const result = spawnSync(
    process.execPath,
    [path.join(ROOT, "tests", "provider-neutrality-check.js")],
    { cwd: ROOT, encoding: "utf8", timeout: 110000 },
  );
  const output = String(result.stdout || "") + String(result.stderr || "");
  assert(
    result.status === 0 && output.includes("PROVIDER_NEUTRAL_OK"),
    "provider-neutrality failed: " + output.slice(-300),
  );
  const match = output.match(/checks=(\d+) pass=(\d+) fail=(\d+)/);
  return match ? match[2] + "/" + match[1] : "PROVIDER_NEUTRAL_OK";
}

const ROWS = {
  R1: checkAdapterParity,
  R2: checkSharedChunkWriter,
  R3: checkStreamBoundary,
  R4: checkNeutrality,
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
  const passed = [];
  for (const id of Object.keys(ROWS)) {
    if (await runRow(id)) passed.push(id);
    else ok = false;
  }
  if (ok) {
    console.log(
      "PROVIDER_PARITY_OK adapters=" + ADAPTER_NAMES.length +
      " rows=" + passed.join(",") + " neutrality=PROVIDER_NEUTRAL_OK",
    );
  } else {
    console.log("PROVIDER_PARITY_FAIL");
    process.exitCode = 1;
  }
})();
