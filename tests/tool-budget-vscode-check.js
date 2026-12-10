#!/usr/bin/env node
"use strict";
// =============================================================================
// TEST: VS Code tool budget
//
// Regression for logs/2026-12-07.log: a remote provider received only 2 of 8
// MCP tools (dropped 5-6, once 0) because MCP_TOOL_BUDGET_MAX_BYTES=12000 and
// the 30 tok/s local prefill guess capped an 18.7KB / 4687-token catalog.
//
// Proves:
//   1. a remote provider keeps all 8 tools (cloud 8/8, dropped 0)
//   2. a local provider keeps the 30 tok/s prefill guard (local 30tps)
//   3. the budget record exposes droppedNames (droppedNames ok)
//   4. .env fits an 8-tool catalog (MCP_TOOL_BUDGET_MAX_BYTES=24000)
//   5. api.js logs dropped_names and wires localProvider at both call sites
//   6. the existing tests/tool-budget-check.js still prints TOOL_BUDGET_OK
//
// Run: node tests/tool-budget-vscode-check.js
// Exit 0 + TOOL_BUDGET_VSCODE_OK only when every assertion passes.
// =============================================================================

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const toolBudget = require(path.join(ROOT, "lib", "tool-budget.js"));

let pass = 0;
let fail = 0;
const failures = [];

function check(name, ok, detail) {
  if (ok) {
    pass += 1;
    console.log("PASS " + name + (detail ? " :: " + detail : ""));
  } else {
    fail += 1;
    failures.push(name + (detail ? " :: " + detail : ""));
    console.log("FAIL " + name + (detail ? " :: " + detail : ""));
  }
}

function withEnv(values, fn) {
  const saved = {};
  for (const key of Object.keys(values)) saved[key] = process.env[key];
  for (const key of Object.keys(values)) {
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

// One tool of about 2.3KB, matching the real MCP catalog size that produced
// the 18.7KB / 4687-token payload in the log.
function catalogTool(name) {
  const tool = {
    type: "function",
    function: {
      name,
      description: "VS Code MCP tool " + name,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "file path" },
          query: { type: "string", description: "search text" },
        },
        required: ["path"],
      },
    },
  };
  while (Buffer.byteLength(JSON.stringify(tool), "utf8") < 2300) {
    tool.function.description += " detail";
  }
  return tool;
}

const CATALOG = [
  "grep_search",
  "read_file",
  "insert_edit_into_file",
  "run_command",
  "list_dir",
  "memory",
  "tts__tts_speak",
  "ocr__ocr_image",
].map(catalogTool);
const CATALOG_BYTES = CATALOG.reduce(
  (total, tool) => total + Buffer.byteLength(JSON.stringify(tool), "utf8"),
  0,
);

const BUDGET_ENV = {
  MCP_TOOL_BUDGET_MAX: "24",
  MCP_TOOL_BUDGET_PIN: "tts__tts_speak,ocr__ocr_image",
  MCP_TOOL_BUDGET_STRATEGY: "intent",
  MCP_TOOL_BUDGET_MAX_BYTES: "24000",
  MCP_TOOL_BUDGET_MAX_PREFILL_MS: "45000",
  MCP_TOOL_PREFILL_TOKENS_PER_SEC: "30",
  MCP_TOOL_PREFILL_TOKENS_PER_SEC_REMOTE: "4000",
};

const cloud = withEnv(BUDGET_ENV, () =>
  toolBudget.resolveToolBudget({
    tools: CATALOG,
    timeoutMs: 60000,
    intent: "list files and grep the workspace",
    localProvider: false,
  }),
);
check(
  "cloud 8/8",
  cloud.tools.length === 8 && cloud.dropped === 0,
  "sent=" + cloud.tools.length + " dropped=" + cloud.dropped + " bytes=" + cloud.bytes,
);
check("catalog fits the 24000 ceiling", CATALOG_BYTES <= 24000, "catalog_bytes=" + CATALOG_BYTES);
check(
  "cloud prefill uses the remote rate",
  cloud.prefillTokensPerSec === 4000,
  "tps=" + cloud.prefillTokensPerSec,
);

const local = withEnv(BUDGET_ENV, () =>
  toolBudget.resolveToolBudget({
    tools: CATALOG,
    timeoutMs: 60000,
    intent: "list files and grep the workspace",
    localProvider: true,
  }),
);
check("local 30tps", local.prefillTokensPerSec === 30, "tps=" + local.prefillTokensPerSec);
check(
  "local guard caps the catalog",
  local.tools.length < 8 && local.tools.length <= 3,
  "sent=" + local.tools.length + " est_ms=" + local.estPrefillMs,
);

check(
  "droppedNames ok",
  Array.isArray(local.droppedNames) &&
    local.droppedNames.length === local.dropped &&
    local.dropped > 0,
  "dropped=" + local.dropped + " names=" + (local.droppedNames || []).join(","),
);

const envSrc = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
const envBytes = /^MCP_TOOL_BUDGET_MAX_BYTES=(\d+)$/m.exec(envSrc);
check(".env 24000", !!envBytes && envBytes[1] === "24000", envBytes ? envBytes[0] : "missing");

const apiSrc = fs.readFileSync(path.join(ROOT, "api.js"), "utf8");
check("api logs dropped_names", /dropped_names:\s*budget\.droppedNames/.test(apiSrc));
const wired = (apiSrc.match(/localProvider:\s*isLoopbackUrl\(config\.baseUrl\)/g) || []).length;
check("api passes localProvider twice", wired === 2, "count=" + wired);

// The legacy gate must stay green. Run it with the budget env cleared so it
// exercises the library defaults, exactly as it did before this fix.
const legacyEnv = Object.assign({}, process.env);
for (const key of Object.keys(BUDGET_ENV)) delete legacyEnv[key];
const legacy = spawnSync(process.execPath, [path.join(ROOT, "tests", "tool-budget-check.js")], {
  cwd: ROOT,
  encoding: "utf8",
  env: legacyEnv,
});
check(
  "legacy gate TOOL_BUDGET_OK",
  legacy.status === 0 && String(legacy.stdout || "").includes("TOOL_BUDGET_OK"),
  "exit=" + legacy.status,
);

console.log("");
console.log("checks: " + (pass + fail) + " pass=" + pass + " fail=" + fail);
if (fail > 0) {
  console.error("TOOL_BUDGET_VSCODE_FAIL");
  for (const item of failures) console.error(" - " + item);
  process.exit(1);
}
console.log("TOOL_BUDGET_VSCODE_OK");
