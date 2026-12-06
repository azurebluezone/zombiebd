"use strict";

/**
 * tests/context-budget-20261207.js — per-workspace bounded context proof.
 *
 * Two independent workspaces each carry a distinct syllabus/SSOT marker and a
 * large filler block. The slice for workspace A must contain A's marker, must
 * never contain B's marker, and must stay under the hard character budget.
 *
 * Run: node tests/context-budget-20261207.js
 * Prints CONTEXT_BUDGET_OK only when every assertion passes.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const contextModule = require("../modules/context.js");
const workspace = require("../modules/workspace.js");

const base = fs.existsSync("/tmp/opencode") ? "/tmp/opencode" : os.tmpdir();
const root = fs.mkdtempSync(path.join(base, "zc-context-"));

function writeWorkspace(name, marker) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const paths = workspace.ensureWorkspacePaths(dir);
  fs.mkdirSync(path.dirname(paths.syllabus), { recursive: true });

  const filler = ("filler line for the unrelated bulk section\n").repeat(40000);
  fs.writeFileSync(
    paths.syllabus,
    [
      "# Syllabus " + name,
      "",
      "## Marker " + name,
      marker + " is the only project lesson that matters.",
      "",
      "## Unrelated bulk",
      filler,
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    paths.ssot,
    [
      "# SSOT " + name,
      "",
      "## Identity",
      "SSOT_" + marker + " belongs to " + name + ".",
      "",
      "## Bulk",
      filler,
    ].join("\n"),
    "utf8",
  );
  return { dir, marker, paths };
}

const a = writeWorkspace("alpha", "SYLLABUS_MARKER_A");
const b = writeWorkspace("beta", "SYLLABUS_MARKER_B");

const budget = { ssotChars: 300, syllabusChars: 400, totalChars: 800 };

const sliceA = contextModule.sliceContext({
  dir: a.dir,
  input: "SYLLABUS_MARKER_A",
  budget,
});
const sliceB = contextModule.sliceContext({
  dir: b.dir,
  input: "SYLLABUS_MARKER_B",
  budget,
});

assert.ok(sliceA.chars <= 800, "A slice exceeds totalChars: " + sliceA.chars);
assert.ok(sliceB.chars <= 800, "B slice exceeds totalChars: " + sliceB.chars);
assert.ok(sliceA.estimatedTokens <= 200, "A slice exceeds token guard");
assert.ok(sliceB.estimatedTokens <= 200, "B slice exceeds token guard");

assert.ok(sliceA.text.includes("SYLLABUS_MARKER_A"), "A marker missing");
assert.ok(sliceB.text.includes("SYLLABUS_MARKER_B"), "B marker missing");
assert.ok(!sliceA.text.includes("SYLLABUS_MARKER_B"), "B marker leaked into A");
assert.ok(!sliceB.text.includes("SYLLABUS_MARKER_A"), "A marker leaked into B");
assert.ok(!sliceA.text.includes("SSOT_SYLLABUS_MARKER_B"), "B SSOT leaked into A");
assert.ok(!sliceB.text.includes("SSOT_SYLLABUS_MARKER_A"), "A SSOT leaked into B");

assert.ok(
  sliceA.sections.syllabus_total_sections >= 2,
  "A syllabus sections were not counted",
);

// The default budget is the deployment-wide cap; it must stay small.
assert.ok(
  contextModule.DEFAULT_BUDGET.totalChars <= 2400,
  "default totalChars is not bounded",
);

// buildPromptContext keeps its own hard maxChars.
const prompt = contextModule.buildPromptContext({
  dir: a.dir,
  input: "SYLLABUS_MARKER_A",
  maxChars: 1000,
});
assert.ok(prompt.chars <= 1000, "buildPromptContext exceeded maxChars");
assert.ok(prompt.text.includes("SYLLABUS_MARKER_A"), "prompt lost A marker");
assert.ok(!prompt.text.includes("SYLLABUS_MARKER_B"), "prompt leaked B marker");

console.log(
  "CONTEXT_BUDGET_OK a_chars=" +
    sliceA.chars +
    " b_chars=" +
    sliceB.chars +
    " tokens_a=" +
    sliceA.estimatedTokens,
);
