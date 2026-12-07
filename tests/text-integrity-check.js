"use strict";

/**
 * tests/text-integrity-check.js — deterministic proof for the fixes:
 * BENGALI_UTF8_ROUNDTRIP=1, STREAM_TEXT_INTACT=1, SMARTROUTE_DIRECT=1,
 * TOOL_PARAMS_NORMALIZED=1, VIRTUAL_MODEL_SKIP=1, SSE_EVENT_VALID=1.
 * No network, no database, no server boot.
 */

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const api = fs.readFileSync(path.join(ROOT, "api.js"), "utf8");
const ti = require(path.join(ROOT, "lib", "text-integrity.js"));

// R1: Bengali UTF-8 round-trip, including split multi-byte chunks.
const bengali = "প্রজেক্ট architecture: ১. কোড structure — ভাই, স্ট্রিম ভাঙছে না।";
assert.strictEqual(Buffer.from(bengali, "utf8").toString("utf8"), bengali);
const bytes = Buffer.from(bengali, "utf8");
const chunks = [];
for (let i = 0; i < bytes.length; i += 3) chunks.push(bytes.subarray(i, i + 3));
assert.strictEqual(ti.decodeUtf8Chunks(chunks), bengali);
console.log("BENGALI_UTF8_ROUNDTRIP=1");

// R2: SSE delta.content reassembles exactly.
const sse = [
  'data: {"choices":[{"delta":{"content":"প্রজে"}}]}',
  'data: {"choices":[{"delta":{"content":"ক্ট architecture"}}]}',
  "",
].join("\n\n");
assert.strictEqual(ti.assembleStreamText(sse), "প্রজেক্ট architecture");
console.log("STREAM_TEXT_INTACT=1");

// R3: PROXY_ROUTE emits a non-null route label.
assert.ok(api.includes('smartRoute: smartGroup ? smartGroup.id : "direct"'));
console.log("SMARTROUTE_DIRECT=1");

// R4: a function tool without parameters gets a valid object schema.
const normalized = ti.normalizeTools([
  { type: "function", function: { name: "noargs" } },
]);
assert.deepStrictEqual(normalized[0].function.parameters, {
  type: "object",
  properties: {},
});
assert.ok(api.includes("textIntegrity.normalizeTools("));
console.log("TOOL_PARAMS_NORMALIZED=1");

// R5: virtual/agent/mission ids skip provider lookup.
const skip = (id, opts) => ti.shouldSkipModelUsage(id, opts);
const noAgents = { agents: [], isSmartRoute: () => false };
assert.strictEqual(skip("auto", { agents: [], isSmartRoute: () => true }), true);
assert.strictEqual(skip("auto:1", { agents: [], isSmartRoute: () => true }), true);
assert.strictEqual(skip("mission", noAgents), true);
assert.strictEqual(skip("bug-hunter", { agents: ["bug-hunter"], isSmartRoute: () => false }), true);
assert.strictEqual(skip("deepseek/deepseek-v4.1-flash:free", noAgents), false);
assert.ok(api.includes("textIntegrity.shouldSkipModelUsage("));
console.log("VIRTUAL_MODEL_SKIP=1");

// R6: a bare {error} frame is invalid; the terminal chunk the proxy emits is valid.
const terminal = {
  id: "chatcmpl-x",
  object: "chat.completion.chunk",
  created: 1,
  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  error: { message: "upstream failed" },
};
assert.strictEqual(ti.validateStreamFrame(terminal), true);
assert.strictEqual(ti.validateStreamFrame({ error: { message: "upstream failed" } }), false);
assert.ok(api.includes('object: "chat.completion.chunk"'));
console.log("SSE_EVENT_VALID=1");

console.log("TEXT_INTEGRITY_OK");
