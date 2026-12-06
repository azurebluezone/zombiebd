"use strict";

/**
 * modules/ws-parse.js — tolerant WebSocket text-frame parsing.
 *
 * A WebSocket text frame is not guaranteed to carry exactly one JSON document.
 * Real clients send:
 *   - one JSON-RPC object,
 *   - a JSON-RPC batch array,
 *   - two JSON documents concatenated in one frame,
 *   - a stray ping/heartbeat text ("2", "ping", "").
 *
 * The old handler called JSON.parse on the whole frame and logged every
 * non-single-object frame as WS_PARSE ERROR. This module splits concatenated
 * JSON values, flattens batch arrays, and reports a reason instead of throwing.
 * Callers decide whether a reason is worth a WARN.
 */

function isJsonStart(ch) {
  return ch === "{" || ch === "[";
}

/**
 * Return the end index (exclusive) of the JSON value that starts at `start`.
 * Strings and escapes are tracked so a `}` inside a string cannot close the
 * object. Returns -1 for an incomplete value.
 */
function findJsonEnd(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth += 1;
    } else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) return i + 1;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

/**
 * Parse a raw WebSocket text frame.
 * @param {string|Buffer} raw
 * @returns {{messages: Array<object>, reason: "ok"|"empty"|"non-json"|"incomplete"|"parse-error"}}
 */
function parseWsMessages(raw) {
  const text = String(raw == null ? "" : raw).trim();
  if (!text) return { messages: [], reason: "empty" };

  const messages = [];
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/.test(text[index])) index += 1;
    if (index >= text.length) break;

    if (!isJsonStart(text[index])) {
      // A primitive or plain text frame is not a JSON-RPC message. Keep the
      // reason so the caller can log it once at WARN instead of ERROR.
      return { messages, reason: messages.length ? "ok" : "non-json" };
    }

    const end = findJsonEnd(text, index);
    if (end < 0) return { messages, reason: "incomplete" };

    let parsed;
    try {
      parsed = JSON.parse(text.slice(index, end));
    } catch (_) {
      return { messages, reason: "parse-error" };
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item === "object") messages.push(item);
      }
    } else if (parsed && typeof parsed === "object") {
      messages.push(parsed);
    }
    index = end;
  }

  return { messages, reason: messages.length ? "ok" : "empty" };
}

module.exports = { parseWsMessages, findJsonEnd };
