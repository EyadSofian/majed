/**
 * Unit tests for widget conversation tokens and the three WIDGET_AUTH modes.
 * Run: node test/widget-auth.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const auth = require('../widget-auth');

const SECRET = 'test-secret-not-real';

// sign: base64url(HMAC-SHA256(secret, "cw:" + id))
const expected = crypto.createHmac('sha256', SECRET).update('cw:9001').digest('base64url');
assert.strictEqual(auth.signToken(SECRET, '9001'), expected);
assert.ok(/^[A-Za-z0-9_-]+$/.test(expected), 'base64url alphabet only');
assert.strictEqual(auth.signToken('', '9001'), '');
assert.strictEqual(auth.signToken(SECRET, ''), '');

// verify
assert.strictEqual(auth.verifyToken(SECRET, '9001', expected), true);
assert.strictEqual(auth.verifyToken(SECRET, '9002', expected), false, 'token is bound to its conversation');
assert.strictEqual(auth.verifyToken('other-secret', '9001', expected), false);
assert.strictEqual(auth.verifyToken(SECRET, '9001', expected.slice(0, -1)), false, 'length mismatch is false, not a throw');
assert.strictEqual(auth.verifyToken(SECRET, '9001', ''), false);
assert.strictEqual(auth.verifyToken(SECRET, '9001', undefined), false);
assert.strictEqual(auth.verifyToken('', '9001', expected), false);

// modes
assert.strictEqual(auth.normalizeMode(undefined), 'off');
assert.strictEqual(auth.normalizeMode(' ENFORCE '), 'enforce');
assert.strictEqual(auth.normalizeMode('strict'), 'off');
assert.strictEqual(auth.effectiveMode('enforce', ''), 'off', 'no secret cannot enforce');
assert.strictEqual(auth.effectiveMode('warn', SECRET), 'warn');

// off: always allowed, never logged
assert.deepStrictEqual(auth.decide('off', SECRET, '9001', 'bad'), { allow: true, valid: false, log: false });
assert.deepStrictEqual(auth.decide('off', '', '9001', ''), { allow: true, valid: false, log: false });
// warn: allowed, failure logged
assert.deepStrictEqual(auth.decide('warn', SECRET, '9001', 'bad'), { allow: true, valid: false, log: true });
assert.deepStrictEqual(auth.decide('warn', SECRET, '9001', expected), { allow: true, valid: true, log: false });
// enforce: refused unless valid
assert.deepStrictEqual(auth.decide('enforce', SECRET, '9001', 'bad'), { allow: false, valid: false, log: true });
assert.deepStrictEqual(auth.decide('enforce', SECRET, '9001', undefined), { allow: false, valid: false, log: true });
assert.deepStrictEqual(auth.decide('enforce', SECRET, '9001', expected), { allow: true, valid: true, log: false });
// enforce without a secret degrades to off (reported at startup) instead of locking widgets out
assert.strictEqual(auth.decide('enforce', '', '9001', '').allow, true);

const p = auth.problem();
assert.strictEqual(p.status, 401);
assert.strictEqual(p.code, 'widget_token_invalid');
assert.ok(p.title && p.fix);

console.log('✅ widget auth tests passed');
