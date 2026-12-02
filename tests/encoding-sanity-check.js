#!/usr/bin/env node
"use strict";

/*
 * Encoding sanity gate.
 *
 * Rejects invisible or direction-changing codepoints in source, tests, docs
 * and env files: NUL/C0/C1 controls, zero-width characters, BOMs, bidi
 * overrides, line/paragraph separators and Unicode tag characters.
 *
 * The scanner is written with numeric codepoints. It must never contain a
 * literal zero-width character itself, or it would fail its own check.
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "data", "logs", "coverage", "tmp", ".cache", "vendor"]);
const TEXT_EXT = new Set([".js", ".cjs", ".mjs", ".json", ".md", ".sh", ".html", ".css", ".txt", ".template", ".yml", ".yaml", ".toml", ".conf"]);
const TEXT_NAMES = new Set([".env", ".env.example", "Dockerfile", "Caddyfile", "PROCESS.md"]);

function isText(file) {
  const base = path.basename(file);
  if (TEXT_NAMES.has(base)) return true;
  return TEXT_EXT.has(path.extname(base).toLowerCase());
}

function badCodepoint(cp) {
  if (cp === 0x0000) return "NUL";
  if (cp >= 0x0001 && cp <= 0x0008) return "C0_CONTROL";
  if (cp === 0x000b || cp === 0x000c) return "C0_CONTROL";
  if (cp >= 0x000e && cp <= 0x001f) return "C0_CONTROL";
  if (cp >= 0x007f && cp <= 0x009f) return "CTRL_OR_C1";
  if (cp === 0x00ad) return "SOFT_HYPHEN";
  if (cp === 0x180e) return "MONGOLIAN_VOWEL_SEPARATOR";
  if (cp === 0x200b) return "ZERO_WIDTH_SPACE";
  if (cp === 0x200c) return "ZERO_WIDTH_NON_JOINER";
  if (cp === 0x200d) return "ZERO_WIDTH_JOINER";
  if (cp === 0x2060) return "WORD_JOINER";
  if (cp === 0xfeff) return "BOM_OR_ZERO_WIDTH_NO_BREAK";
  if (cp === 0x2028) return "LINE_SEPARATOR";
  if (cp === 0x2029) return "PARAGRAPH_SEPARATOR";
  if (cp >= 0x202a && cp <= 0x202e) return "BIDI_OVERRIDE";
  if (cp >= 0x2066 && cp <= 0x2069) return "BIDI_ISOLATE";
  if (cp >= 0xe0000 && cp <= 0xe007f) return "UNICODE_TAG";
  return "";
}

function isBengali(cp) {
  return cp >= 0x0980 && cp <= 0x09ff;
}

function scanText(text, rel) {
  const hits = [];
  const chars = Array.from(text);
  let line = 1;
  let column = 1;
  for (let i = 0; i < chars.length; i++) {
    const cp = chars[i].codePointAt(0);
    if (cp === 0x000a) { line++; column = 1; continue; }
    if (cp === 0x000d) { column++; continue; }
    let label = badCodepoint(cp);
    // Bengali orthography legitimately uses ZWJ/ZWNJ between Bengali letters
    // (for example the ya-phala form). Those are visible writing, not a hidden
    // marker. Anywhere else, including next to ASCII, they remain a finding.
    if ((cp === 0x200c || cp === 0x200d) && i > 0 && i + 1 < chars.length &&
        isBengali(chars[i - 1].codePointAt(0)) && isBengali(chars[i + 1].codePointAt(0))) {
      label = "";
    }
    if (label) {
      hits.push({ file: rel, line, column, cp, label });
      if (hits.length >= 100) break;
    }
    column++;
  }
  return hits;
}

function walk(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (_) { return; }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      // .env is checked explicitly at the root; hidden directories are not source.
      if (entry.isFile() && (entry.name === ".env" || entry.name === ".env.example")) {
        out.push(path.join(dir, entry.name));
      }
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, out);
      continue;
    }
    if (entry.isFile() && isText(full)) out.push(full);
  }
}

const files = [];
walk(ROOT, files);
for (const name of [".env", ".env.example"]) {
  const full = path.join(ROOT, name);
  if (fs.existsSync(full) && !files.includes(full)) files.push(full);
}

const hits = [];
let scanned = 0;
for (const file of files) {
  let stat;
  try { stat = fs.statSync(file); } catch (_) { continue; }
  if (!stat.isFile() || stat.size > 5 * 1024 * 1024) continue;
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (_) { continue; }
  scanned++;
  hits.push(...scanText(text, path.relative(ROOT, file)));
}

if (hits.length) {
  for (const hit of hits.slice(0, 50)) {
    console.log("HIDDEN " + hit.file + ":" + hit.line + ":" + hit.column + " U+" + hit.cp.toString(16).toUpperCase().padStart(4, "0") + " " + hit.label);
  }
  console.log("");
  console.log("ENCODING_SANITY_FAIL files=" + scanned + " hits=" + hits.length);
  process.exit(1);
}

console.log("ENCODING_SANITY_OK files=" + scanned + " hits=0");
process.exit(0);