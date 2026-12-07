"use strict";

const { StringDecoder } = require("node:string_decoder");

/*
 * Bengali-safe text cleanup.
 *
 * Canonical normalization plus the invisible-character rules that used to
 * live inline in api.js. Kept as a module so the byte behaviour is testable:
 *   - NFC puts canonically equivalent spellings on one byte sequence.
 *     Bengali nukta letters are Unicode composition exclusions, so NFC does
 *     NOT return U+09DC/09DD/09DF: rra stays U+09A1 U+09BC, rha stays
 *     U+09A2 U+09BC and yya stays U+09AF U+09BC. Forcing the precomposed
 *     character would change bytes away from the canonical form.
 *   - ZWNJ (U+200C) is preserved for Bengali/Devanagari conjuncts.
 *   - ZWJ (U+200D) is preserved between Indic characters and stripped when it
 *     is used as a watermark after Latin text.
 *   - Zero-width space, BOM, soft hyphen, bidi marks and U+FFFD are removed.
 */

// Unambiguous invisible characters: watermarks, BOM, bidi controls,
// non-characters and tag characters. ZWNJ/ZWJ are NOT here because Bengali
// and Devanagari conjuncts legitimately need them.
const INVISIBLE_RE =
  /[\u00AD\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\uFFFD\uFDD0-\uFDEF\uFFFE\uFFFF]|[\u{E0000}-\u{E007F}]/gu;

function stripInvisible(text) {
  if (typeof text !== "string") return text;
  return text.replace(INVISIBLE_RE, "");
}

function scanInvisible(text) {
  const counts = {};
  if (typeof text !== "string") return counts;
  const re = new RegExp(INVISIBLE_RE.source, "gu");
  let match;
  while ((match = re.exec(text))) {
    const cp = match[0].codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
    counts[cp] = (counts[cp] || 0) + 1;
  }
  return counts;
}

function normalizeText(text) {
  if (typeof text !== "string") return text;

  const hasBengali = /[\u0980-\u09FF]/.test(text);
  const hasDevanagari = /[\u0900-\u097F]/.test(text);
  const isIndicScript = hasBengali || hasDevanagari;

  let cleaned = text
    .normalize("NFC")
    .replace(/\uFFFD/g, "")
    .replace(/\u200B/g, "")
    .replace(/\uFEFF/g, "")
    .replace(/\u2060/g, "")
    .replace(/\u2061/g, "")
    .replace(/\u2062/g, "")
    .replace(/\u2063/g, "")
    .replace(/\u2064/g, "")
    .replace(/\u180E/g, "")
    .replace(/\u00AD/g, "")
    .replace(/\u200E/g, "")
    .replace(/\u200F/g, "");

  if (!isIndicScript) {
    cleaned = cleaned.replace(/\u200C/g, "").replace(/\u200D/g, "");
  } else {
    cleaned = cleaned.replace(/(\u200D)(?![\u0980-\u09FF])/g, "");
  }

  return cleaned;
}

// Strict model-bound sanitizer. normalizeText keeps ZWNJ/ZWJ for Indic
// conjuncts; this function is for bytes that must never reach a provider:
// zero-width space/joiners, BOM, bidi controls and C0/C1 control characters
// (tab, newline and carriage return stay). The caller logs the counts so a
// hidden character is visible in the request trail instead of silently
// consuming tokens.
const MODEL_INVISIBLE_RE =
  /[\u200B\u200C\u200D\uFEFF\u202A-\u202E\u2066-\u2069]/g;
const MODEL_CONTROL_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

function sanitizeForModel(text) {
  if (typeof text !== "string") {
    return { text: "", removed: {}, total: 0 };
  }
  const removed = {};
  const count = (ch) => {
    const cp = ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
    removed[cp] = (removed[cp] || 0) + 1;
  };
  let out = text.replace(MODEL_INVISIBLE_RE, (ch) => {
    count(ch);
    return "";
  });
  out = out.replace(MODEL_CONTROL_RE, (ch) => {
    count(ch);
    return "";
  });
  const total = Object.values(removed).reduce((sum, n) => sum + n, 0);
  return { text: out, removed, total };
}

// File-write sanitizer. A string about to be persisted must not carry a
// watermark: zero-width space/joiners, BOM, soft hyphen, bidi controls, word
// joiners, noncharacters or C0/C1 controls. This is stricter than
// normalizeText (which keeps ZWNJ/ZWJ for Indic conjuncts) and is used by
// every write path, so a hidden character cannot enter a source file.
const WRITE_INVISIBLE_RE =
  /[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\uFFFD\uFDD0-\uFDEF\uFFFE\uFFFF]|[\u{E0000}-\u{E007F}]/gu;

function sanitizeForWrite(text) {
  if (typeof text !== "string") {
    return { text: "", removed: {}, total: 0 };
  }
  const removed = {};
  const count = (ch) => {
    const cp = ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
    removed[cp] = (removed[cp] || 0) + 1;
  };
  let out = text.replace(WRITE_INVISIBLE_RE, (ch) => {
    count(ch);
    return "";
  });
  out = out.replace(MODEL_CONTROL_RE, (ch) => {
    count(ch);
    return "";
  });
  const total = Object.values(removed).reduce((sum, n) => sum + n, 0);
  return { text: out, removed, total };
}

// ─── Model-routing and tool-schema integrity (2026-12-07) ─────────────
// Kept in this module (it already owns the text invariants) so api.js can
// require one dependency and tests can exercise the logic without booting.

function normalizeTool(tool) {
  if (!tool || typeof tool !== "object") return tool;
  if (tool.type !== "function" || !tool.function || typeof tool.function !== "object") {
    return tool;
  }
  const fn = { ...tool.function };
  const p = fn.parameters;
  if (!p || typeof p !== "object" || typeof p.properties !== "object" || p.properties === null) {
    fn.parameters = { type: "object", properties: {} };
  }
  return { ...tool, function: fn };
}

function normalizeTools(tools) {
  return Array.isArray(tools) ? tools.map(normalizeTool) : tools;
}

/**
 * True when a model id must not be resolved through the provider catalog:
 * mission passthrough, agent ids and Smart Route virtual models. Resolving
 * them logged a false MODEL_NOT_FOUND before the router ran.
 */
function shouldSkipModelUsage(modelId, opts) {
  const o = opts || {};
  if (!modelId) return true;
  if (modelId === "mission") return true;
  // "r2t" is the rebuild script's probe engine name, not a provider model.
  if (modelId === "r2t") return true;
  if (Array.isArray(o.agents) && o.agents.includes(modelId)) return true;
  if (typeof o.isSmartRoute === "function" && o.isSmartRoute(modelId)) return true;
  return false;
}

/**
 * Decode byte chunks with one stateful UTF-8 decoder, so a multi-byte
 * character split across chunks never becomes U+FFFD.
 */
function decodeUtf8Chunks(chunks) {
  const decoder = new StringDecoder("utf8");
  let out = "";
  for (const chunk of chunks || []) {
    out += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  out += decoder.end();
  return out;
}

/** Join the `delta.content` of every valid SSE frame in a text buffer. */
function assembleStreamText(sse) {
  let text = "";
  for (const line of String(sse || "").split("\n")) {
    const l = line.trim();
    if (!l.startsWith("data:")) continue;
    const payload = l.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const obj = JSON.parse(payload);
      const delta = obj && obj.choices && obj.choices[0] && obj.choices[0].delta;
      if (delta && typeof delta.content === "string") text += delta.content;
    } catch (_) {
      /* one malformed frame must not drop the rest */
    }
  }
  return text;
}

/**
 * A strict OpenAI-compatible client rejects any stream event that is not a
 * chat.completion.chunk. A bare {error} frame is the classic offender.
 */
function validateStreamFrame(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (obj.object !== "chat.completion.chunk") return false;
  if (!Array.isArray(obj.choices) || obj.choices.length === 0) return false;
  const choice = obj.choices[0];
  if (!choice || typeof choice !== "object") return false;
  if (typeof choice.index !== "number") return false;
  if (!choice.delta || typeof choice.delta !== "object") return false;
  return true;
}

module.exports = {
  normalizeText,
  stripInvisible,
  scanInvisible,
  sanitizeForModel,
  sanitizeForWrite,
  INVISIBLE_RE,
  normalizeTool,
  normalizeTools,
  shouldSkipModelUsage,
  decodeUtf8Chunks,
  assembleStreamText,
  validateStreamFrame,
};
