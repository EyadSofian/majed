/**
 * Widget conversation tokens.
 *
 * Until now any caller who knew (or guessed) a Chatwoot conversation id could read its transcript,
 * subscribe to its stream and post into it. The bridge now issues a per-conversation token from
 * /widget/session and the widget sends it back on every call:
 *
 *   token = base64url(HMAC-SHA256(WIDGET_SESSION_SECRET, "cw:" + conversationId))
 *
 * WIDGET_AUTH controls what happens when the token is missing or wrong:
 *   off      — not checked (tokens are still issued when a secret is set, so browsers migrate)
 *   warn     — logged, request allowed (run this for ~14 days so every widget picks up a token)
 *   enforce  — 401 problem document
 */
const crypto = require('crypto');

const MODES = ['off', 'warn', 'enforce'];

function normalizeMode(value) {
  const mode = String(value || 'off').trim().toLowerCase();
  return MODES.includes(mode) ? mode : 'off';
}

/** Token for one conversation, or '' when no secret is configured. */
function signToken(secret, conversationId) {
  if (!secret || !conversationId) return '';
  return crypto.createHmac('sha256', String(secret)).update(`cw:${conversationId}`).digest('base64url');
}

/** Constant-time check of a token against its conversation id. */
function verifyToken(secret, conversationId, token) {
  if (!secret || !conversationId || !token) return false;
  const expected = Buffer.from(signToken(secret, conversationId));
  const given = Buffer.from(String(token));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/**
 * Resolves the configured mode against the secret. A mode other than `off` without a secret
 * cannot verify anything: it is reported and treated as `off` rather than locking every widget out.
 */
function effectiveMode(mode, secret) {
  const m = normalizeMode(mode);
  return m !== 'off' && !secret ? 'off' : m;
}

/**
 * Decision for one request: { allow, valid, log }. `log` is true when a failure should be logged
 * (warn and enforce). In off mode every request is allowed and nothing is logged.
 */
function decide(mode, secret, conversationId, token) {
  const m = effectiveMode(mode, secret);
  if (m === 'off') return { allow: true, valid: verifyToken(secret, conversationId, token), log: false };
  const valid = verifyToken(secret, conversationId, token);
  if (valid) return { allow: true, valid: true, log: false };
  return { allow: m === 'warn', valid: false, log: true };
}

/** RFC 9457 problem body for a rejected widget call. */
function problem(detail) {
  return {
    type: 'about:blank',
    title: 'Conversation token missing or not valid',
    status: 401,
    code: 'widget_token_invalid',
    detail: detail || 'This conversation needs the token issued by /widget/session.',
    fix: 'Reload the page so the chat widget starts a session and receives a fresh token.',
  };
}

module.exports = { MODES, normalizeMode, signToken, verifyToken, effectiveMode, decide, problem };
