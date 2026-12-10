"use strict";

/**
 * lib/media-routing.js — media-aware provider attempt ordering.
 *
 * A browser sends image/audio attachments as OpenAI multipart content:
 *   content: [{ type: "text" }, { type: "image_url" }, ...]
 * A text-only provider cannot read those parts; provider/index.js flattens
 * them to an explicit omission marker. To make an attachment actually reach a
 * model, the routing layer must try a media-capable attempt first. This module
 * owns only that decision — provider capabilities stay in provider/index.js.
 */

function contentHasMedia(content) {
  if (!Array.isArray(content)) return false;
  return content.some(function (part) {
    return part && (part.type === "image_url" || part.type === "input_audio");
  });
}

function messagesHaveMedia(messages) {
  if (!Array.isArray(messages)) return false;
  return messages.some(function (message) {
    return message && contentHasMedia(message.content);
  });
}

function attemptSupportsMedia(attempt, capabilitiesFor) {
  if (!attempt || typeof capabilitiesFor !== "function") return false;
  try {
    const caps = capabilitiesFor(
      attempt.candidate && attempt.candidate.config,
      attempt.providerId,
      attempt.model,
    );
    return !!(caps && caps.media === true);
  } catch (_) {
    return false;
  }
}

/**
 * Keep the original order, but move media-capable attempts to the front when
 * the request carries an image/audio part. If no attempt is media-capable the
 * original order is returned unchanged, so a text-only route still gets the
 * existing flattened-with-marker behavior instead of a hard failure.
 */
function orderAttemptsForMedia(attempts, messages, capabilitiesFor) {
  const list = Array.isArray(attempts) ? attempts.slice() : [];
  if (!messagesHaveMedia(messages) || list.length < 2) return list;
  const capable = [];
  const rest = [];
  for (const attempt of list) {
    (attemptSupportsMedia(attempt, capabilitiesFor) ? capable : rest).push(
      attempt,
    );
  }
  return capable.length ? capable.concat(rest) : list;
}

module.exports = {
  contentHasMedia,
  messagesHaveMedia,
  attemptSupportsMedia,
  orderAttemptsForMedia,
};
