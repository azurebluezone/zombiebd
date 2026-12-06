"use strict";

/**
 * lib/request-context.js — per-request correlation id.
 *
 * One AsyncLocalStorage store carries the request id through every async hop
 * of a request. api.js enters the store once per HTTP request; log() and
 * lib/zc-log.js read it, so a line in logs/zc.jsonl, a request_log row and the
 * admin trace view all share the same req_id without threading a parameter
 * through hundreds of call sites.
 *
 * Node's AsyncLocalStorage is context-local, so two concurrent requests never
 * see each other's id.
 */

const { AsyncLocalStorage } = require("node:async_hooks");

const storage = new AsyncLocalStorage();

/** Adopt a store for the rest of the current async execution (no wrapper). */
function enter(store) {
  if (store && typeof store === "object") storage.enterWith(store);
}

/** Run fn inside a fresh store (used by tests). */
function run(store, fn) {
  return storage.run(store, fn);
}

function current() {
  return storage.getStore() || null;
}

function currentId() {
  const store = storage.getStore();
  return store && store.reqId ? String(store.reqId) : undefined;
}

module.exports = { storage, enter, run, current, currentId };
