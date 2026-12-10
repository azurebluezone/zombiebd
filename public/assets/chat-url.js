/*
 * public/assets/chat-url.js — provider base URL normalization for the chat UI.
 *
 * The settings form used to accept a loopback provider URL such as
 * https://127.0.0.1/v1 or https://127.0.0.1:5050/v1 and then probe it from the
 * browser. That is either a scheme mismatch (the gateway speaks http) or a
 * cross-origin request, so the probe fails with CORS/TLS before it reaches the
 * server. A loopback host is this same machine: normalize it onto the page
 * origin and probe it once.
 *
 * Exposed as window.ZCUrl (and module.exports for tests).
 */
(function (root) {
  "use strict";

  var LOOPBACK_HOSTS = {
    "127.0.0.1": true,
    "0.0.0.0": true,
    "::1": true,
    localhost: true,
  };

  function pageOrigin() {
    if (typeof location !== "undefined" && location && location.origin) {
      return String(location.origin);
    }
    return "";
  }

  function trimSlash(value) {
    return String(value || "").replace(/\/+$/, "");
  }

  function isLoopbackHost(hostname) {
    var host = String(hostname || "").trim().toLowerCase();
    if (!host) return false;
    if (LOOPBACK_HOSTS[host]) return true;
    if (host.charAt(0) === "[" && host.charAt(host.length - 1) === "]") {
      host = host.slice(1, -1);
    }
    if (LOOPBACK_HOSTS[host]) return true;
    return host.slice(-10) === ".localhost";
  }

  function parse(raw, origin) {
    var text = trimSlash(String(raw || "").trim());
    if (!text) return null;
    try {
      return new URL(text, origin || pageOrigin() || undefined);
    } catch (_) {
      return null;
    }
  }

  function normalizeChatBaseUrl(raw, origin) {
    var text = trimSlash(String(raw || "").trim());
    if (!text) return "";
    var base = origin || pageOrigin();
    var parsed = parse(text, base);
    if (!parsed) return text;
    var path = trimSlash(parsed.pathname || "");
    var search = parsed.search || "";
    if (isLoopbackHost(parsed.hostname)) {
      // Same machine, so the page origin wins over the typed protocol/host.
      var sameOrigin = base || parsed.protocol + "//" + parsed.host;
      return trimSlash(sameOrigin) + path + search;
    }
    return trimSlash(parsed.origin + path) + search;
  }

  function isSameOrigin(raw, origin) {
    var base = origin || pageOrigin();
    if (!raw || !base) return false;
    var normalized = normalizeChatBaseUrl(raw, base);
    try {
      return new URL(normalized).origin === new URL(base).origin;
    } catch (_) {
      return false;
    }
  }

  function probePlan(raw, extra, origin) {
    var base = origin || pageOrigin();
    var normalizedBase = normalizeChatBaseUrl(raw, base);
    var endpoints = [];

    if (normalizedBase) {
      if (/\/openai$/i.test(normalizedBase) || /\/v1$/i.test(normalizedBase)) {
        endpoints.push(normalizedBase + "/models");
      } else {
        endpoints.push(normalizedBase + "/v1/models");
        endpoints.push(normalizedBase + "/models");
      }
    }

    (Array.isArray(extra) ? extra : []).forEach(function (candidate) {
      var value = normalizeChatBaseUrl(candidate, base);
      if (value) endpoints.push(value);
    });

    var seen = {};
    var unique = [];
    endpoints.forEach(function (endpoint) {
      if (!seen[endpoint]) {
        seen[endpoint] = true;
        unique.push(endpoint);
      }
    });

    return {
      base: trimSlash(String(raw || "")),
      normalizedBase: normalizedBase,
      sameOrigin: isSameOrigin(normalizedBase, base),
      endpoints: unique,
    };
  }

  var api = {
    isLoopbackHost: isLoopbackHost,
    normalizeChatBaseUrl: normalizeChatBaseUrl,
    isSameOrigin: isSameOrigin,
    probePlan: probePlan,
  };

  root.ZCUrl = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
