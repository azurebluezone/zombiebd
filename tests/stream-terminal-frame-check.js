"use strict";
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const ROOT = path.join(__dirname, "..");
const api = fs.readFileSync(path.join(ROOT, "api.js"), "utf8");
const ti = require(path.join(ROOT, "lib", "text-integrity.js"));

const bengali = "প্রজেক্ট architecture: ১. কোড structure — ভাই, স্ট্রিম ভাঙছে না।";
assert.strictEqual(Buffer.from(bengali, "utf8").toString("utf8"), bengali);
const bytes = Buffer.from(bengali, "utf8");
const chunks = [];
for (let i = 0; i < bytes.length; i += 3) chunks.push(bytes.subarray(i, i + 3));
assert.strictEqual(ti.decodeUtf8Chunks(chunks), bengali);
console.log("BENGALI_OUTPUT_OK=1");

const sse = [
  'data: {"choices":[{"delta":{"content":"প্রজে"}}]}',
  'data: {"choices":[{"delta":{"content":"ক্ট architecture"}}]}',
  "",
  "",
].join("\n\n");
assert.strictEqual(ti.assembleStreamText(sse), "প্রজেক্ট architecture");
console.log("STREAM_FRAME_OK=1");

assert.ok(api.includes('smartRoute: smartGroup ? smartGroup.id : "direct"'));
console.log("ROUTE_LABEL_OK=1");

const normalized = ti.normalizeTools([
  { type: "function", function: { name: "noargs" } },
]);
assert.deepStrictEqual(normalized[0].function.parameters, { type: "object", properties: {} });
assert.ok(api.includes("textIntegrity.normalizeTools("));
console.log("TOOL_SCHEMA_OK=1");

const skip = (id, opts) => ti.shouldSkipModelUsage(id, opts);
assert.strictEqual(skip("auto", { agents: [], isSmartRoute: () => true }), true);
assert.strictEqual(skip("auto:1", { agents: [], isSmartRoute: () => true }), true);
assert.strictEqual(skip("mission", { agents: [], isSmartRoute: () => false }), true);
assert.strictEqual(skip("bug-hunter", { agents: ["bug-hunter"], isSmartRoute: () => false }), true);
assert.strictEqual(skip("deepseek/deepseek-v4.1-flash:free", { agents: [], isSmartRoute: () => false }), false);
console.log("VIRTUAL_STATS_SKIP=1");

assert.ok(!api.includes("error: { message: failure }"), "terminal frame must not carry a top-level error key");
assert.ok(api.includes('delta: { content: "Stream error: " + failure }'));
const terminal = {
  id: "chatcmpl-x",
  object: "chat.completion.chunk",
  created: 1,
  model: "m",
  choices: [{ index: 0, delta: { content: "Stream error: x" }, finish_reason: "stop" }],
};
assert.strictEqual(ti.validateStreamFrame(terminal), true);
const allowed = new Set(["id", "object", "created", "model", "choices", "usage", "system_fingerprint"]);
for (const k of Object.keys(terminal)) assert.ok(allowed.has(k), "non-spec key " + k);
console.log("TERMINAL_FRAME_STRICT=1");

assert.strictEqual(skip("r2t", { agents: [], isSmartRoute: () => false }), true);
console.log("R2T_SKIP=1");
console.log("TEXT_INTEGRITY_STRICT_OK");
