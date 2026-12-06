"use strict";

// OpenCode adapter — one OpenAI-compatible provider among the others.
// There is no client-identity spoofing, no free-tier special case, and no
// OpenCode-only error translation: the shared OpenAI adapter and the shared
// quota/rate-limit handling apply exactly as they do to every provider.

const openai = require("./openai");
const defaults = require("./defaults");

const DIALECT = "openai";

function cfgOf(cfg) {
  return Object.assign({}, cfg, {
    baseUrl: defaults.resolveBaseUrl("opencode", cfg.baseUrl, { env: process.env }),
  });
}

async function chat(cfg, params) {
  return openai.chat(cfgOf(cfg), params);
}

async function chatStream(cfg, params, onDelta) {
  return openai.chatStream(cfgOf(cfg), params, onDelta);
}

// GET {base}/models
async function listModels(cfg) {
  return openai.listModels(cfgOf(cfg));
}

module.exports = {
  id: "opencode",
  dialect: DIALECT,
  chat,
  chatStream,
  listModels,
};
