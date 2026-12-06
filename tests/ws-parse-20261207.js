"use strict";

/**
 * tests/ws-parse-20261207.js — unit proof for modules/ws-parse.js.
 *
 * Run: node tests/ws-parse-20261207.js
 * Prints WS_PARSE_OK only when every case behaves.
 */

const assert = require("assert");
const { parseWsMessages } = require("../modules/ws-parse.js");

// 1. One JSON-RPC object.
let result = parseWsMessages('{"jsonrpc":"2.0","id":1,"method":"ping"}');
assert.strictEqual(result.reason, "ok");
assert.strictEqual(result.messages.length, 1);
assert.strictEqual(result.messages[0].method, "ping");

// 2. A JSON-RPC batch array.
result = parseWsMessages('[{"id":1},{"id":2}]');
assert.strictEqual(result.reason, "ok");
assert.strictEqual(result.messages.length, 2);

// 3. Two JSON documents concatenated in one frame (the real WS_PARSE case).
result = parseWsMessages('{"type":"ping"}{"type":"auth","token":"abcdefgh"}');
assert.strictEqual(result.reason, "ok");
assert.strictEqual(result.messages.length, 2);
assert.strictEqual(result.messages[1].type, "auth");

// 4. A stray text frame is not an ERROR: it is reported and ignored.
result = parseWsMessages("2");
assert.strictEqual(result.reason, "non-json");
assert.strictEqual(result.messages.length, 0);

// 5. Incomplete JSON is reported, not thrown.
result = parseWsMessages('{"a":');
assert.strictEqual(result.reason, "incomplete");
assert.strictEqual(result.messages.length, 0);

// 6. Empty frame is a no-op.
result = parseWsMessages("   ");
assert.strictEqual(result.reason, "empty");
assert.strictEqual(result.messages.length, 0);

// 7. A `}` inside a string must not close the object.
result = parseWsMessages('{"text":"a } b"}{"id":2}');
assert.strictEqual(result.reason, "ok");
assert.strictEqual(result.messages.length, 2);
assert.strictEqual(result.messages[0].text, "a } b");

console.log("WS_PARSE_OK cases=7");
