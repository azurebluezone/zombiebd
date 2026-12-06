"use strict";

/**
 * lib/client-abort.js — separate a client socket abort from a malformed request.
 *
 * When a client sends DELETE /mcp and tears the TCP socket down immediately,
 * Node raises ECONNRESET/EPIPE on the server side and emits it through
 * `server.on("clientError")`. That is an expected close: the peer is already
 * gone, so writing a 400 response is pointless and a WARN line for it buries
 * genuine malformed-request errors. Both the HTTP/1 and h2c handlers use this
 * single classification point.
 */

const ABORT_CODES = new Set(["ECONNRESET", "EPIPE", "ERR_STREAM_DESTROYED"]);

/**
 * @param {{code?: string}|null|undefined} err
 * @returns {boolean} true when the error is a client-side socket abort
 */
function isClientAbort(err) {
  const code = err && err.code ? String(err.code) : "";
  return ABORT_CODES.has(code);
}

module.exports = { isClientAbort, ABORT_CODES };
