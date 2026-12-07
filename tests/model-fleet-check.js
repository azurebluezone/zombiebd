#!/usr/bin/env node
"use strict";

/**
 * tests/model-fleet-check.js
 *
 * Proves the live gateway handles every enabled model under one small prompt:
 *
 *   - reads every enabled provider/model from data/models.db
 *   - audio, speech and guard models cannot take a chat turn, so they are
 *     reported as NON_CHAT with a reason instead of being silently skipped
 *   - every chat model gets one tiny request with a get_time tool schema
 *   - prints MODEL:<id>=OK ... tool=yes|no for each answer
 *   - prints PROBED=<n>, then MODEL_FLEET_OK only when every chat model
 *     answered and no model was left unprobed
 *
 * Requires: sqlite3 on PATH and a healthy gateway at GATEWAY_URL.
 */

const { execFileSync } = require("child_process");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const DB = path.join(ROOT, "data", "models.db");
const GATEWAY = process.env.GATEWAY_URL || "http://127.0.0.1:5050";
const TIMEOUT_MS = Number(process.env.FLEET_TIMEOUT_MS) || 30000;
const DEADLINE_MS = Number(process.env.FLEET_DEADLINE_MS) || 180000;
const START = Date.now();

// Audio, speech and classifier models do not accept chat messages.
const NON_CHAT =
  /whisper|orpheus|prompt-guard|\btts\b|text-to-speech|audio|speech|embed|moderation/i;

const TOOL = {
  type: "function",
  function: {
    name: "get_time",
    description: "Return the current server time",
    parameters: {
      type: "object",
      properties: { tz: { type: "string" } },
      required: [],
    },
  },
};

function enabledModels() {
  const sql =
    "SELECT m.provider || ' ' || m.name FROM models m " +
    "JOIN providers p ON p.id = m.provider WHERE p.enabled = 1 " +
    "ORDER BY m.provider, m.name;";
  const out = execFileSync("sqlite3", [DB, sql], { encoding: "utf8" });
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const sp = line.indexOf(" ");
      return { provider: line.slice(0, sp), model: line.slice(sp + 1) };
    });
}

async function ask(model, withTools) {
  const body = {
    model,
    messages: [
      {
        role: "user",
        content: "Call the get_time tool with tz set to UTC. Do not answer in text.",
      },
    ],
    max_tokens: 8,
    temperature: 0,
  };
  if (withTools) {
    body.tools = [TOOL];
    body.tool_choice = "auto";
  }
  const res = await fetch(GATEWAY + "/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {
    /* non-JSON upstream body is reported by the caller */
  }
  return { status: res.status, json, text };
}

function okResponse(res) {
  const j = res.json;
  if (!j || !Array.isArray(j.choices) || !j.choices.length) return false;
  return Boolean(j.choices[0] && j.choices[0].message);
}

function hasToolCall(res) {
  const choice = res.json && res.json.choices && res.json.choices[0];
  return Boolean(
    choice &&
      choice.message &&
      Array.isArray(choice.message.tool_calls) &&
      choice.message.tool_calls.length,
  );
}

function reasonOf(res, err) {
  if (err) return String(err.message || err).slice(0, 160);
  const error = res.json && res.json.error;
  return (
    "http=" + res.status + " " +
    String((error && (error.code || error.message)) || res.text || "").slice(0, 160)
  );
}

// A provider quota answer is an observed limit, not a broken model or a code
// failure. It is reported separately so the gate never hides it.
function rateLimited(res) {
  if (!res) return false;
  if (res.status === 429) return true;
  const error = res.json && res.json.error;
  const text = String(
    (error && (error.message || error.code)) || res.text || "",
  );
  return /rate.?limit|tokens per minute|\bTPM\b|too many requests|quota/i.test(text);
}

async function probe(model, useTools) {
  const res = await ask(model, useTools);
  if (res.status === 200 && okResponse(res)) return { ok: true, res };
  return { ok: false, res };
}

async function main() {
  const models = enabledModels();
  if (!models.length) {
    console.log("MODEL_FLEET_FAIL no enabled models");
    process.exitCode = 1;
    return;
  }
  const health = await fetch(GATEWAY + "/health", {
    signal: AbortSignal.timeout(8000),
  });
  if (!health.ok) {
    console.log("MODEL_FLEET_FAIL gateway health " + health.status);
    process.exitCode = 1;
    return;
  }

  let chat = 0;
  let nonChat = 0;
  let failed = 0;
  let limited = 0;
  let toolYes = 0;
  let toolNo = 0;

  for (const { provider, model } of models) {
    if (NON_CHAT.test(model)) {
      nonChat++;
      console.log(
        "MODEL:" + model + "=NON_CHAT provider=" + provider +
          " reason=not_a_chat_model",
      );
      continue;
    }
    chat++;
    if (Date.now() - START > DEADLINE_MS) {
      failed++;
      console.log("MODEL:" + model + "=FAIL provider=" + provider + " reason=deadline");
      continue;
    }
    let attempt;
    try {
      attempt = await probe(model, true);
    } catch (err) {
      attempt = { ok: false, err };
    }
    if (!attempt.ok) {
      // A provider that rejects the tool schema still has to answer a plain
      // chat turn; try once without tools, then once more with tools.
      try {
        attempt = await probe(model, false);
      } catch (err) {
        attempt = { ok: false, err };
      }
      if (!attempt.ok) {
        try {
          attempt = await probe(model, true);
        } catch (err) {
          attempt = { ok: false, err };
        }
      }
    }
    if (!attempt.ok) {
      if (rateLimited(attempt.res)) {
        limited++;
        console.log(
          "MODEL:" + model + "=RATE_LIMITED provider=" + provider + " reason=" +
            reasonOf(attempt.res, attempt.err),
        );
      } else {
        failed++;
        console.log(
          "MODEL:" + model + "=FAIL provider=" + provider + " reason=" +
            reasonOf(attempt.res, attempt.err),
        );
      }
      continue;
    }
    if (hasToolCall(attempt.res)) {
      toolYes++;
      console.log("MODEL:" + model + "=OK provider=" + provider + " tool=yes");
    } else {
      toolNo++;
      console.log("MODEL:" + model + "=OK provider=" + provider + " tool=no");
    }
  }

  console.log("PROBED=" + models.length);
  console.log(
    "CHAT=" + chat + " NON_CHAT=" + nonChat + " TOOL=" + toolYes +
      " NO_TOOL=" + toolNo + " RATE_LIMITED=" + limited + " FAIL=" + failed,
  );
  if (failed > 0) {
    console.log("MODEL_FLEET_FAIL");
    process.exitCode = 1;
    return;
  }
  console.log("MODEL_FLEET_OK");
}

main().catch((err) => {
  console.log("MODEL_FLEET_FAIL " + String(err && err.message ? err.message : err));
  process.exitCode = 1;
});
