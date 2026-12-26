/**
 * Unit tests for browser-call notes and the contact a visitor leaves after a missed call.
 * Run: node test/calls.test.js
 */
const assert = require('assert');
const { normalizeContact, callNote, contactNote, createLimiter } = require('../calls');

// phones: formatting removed, Arabic digits read, 00 → +
assert.strictEqual(normalizeContact('0501234567'), '0501234567');
assert.strictEqual(normalizeContact(' +966 50-123 4567 '), '+966501234567');
assert.strictEqual(normalizeContact('00966501234567'), '+966501234567');
assert.strictEqual(normalizeContact('٠٥٠١٢٣٤٥٦٧'), '0501234567');
assert.strictEqual(normalizeContact('\u202a+20 100 123 4567\u202c'), '+201001234567');
// e-mail is accepted as another way to be reached
assert.strictEqual(normalizeContact('user@example.com'), 'user@example.com');
// neither
for (const bad of ['', '   ', '12345', 'اتصل بي', 'a@b', '1234567890123456', '0501234567\nhttps://x.test', '[x](http://a)@b.com', null]) {
  assert.strictEqual(normalizeContact(bad), '', `rejected: ${JSON.stringify(bad)}`);
}

// notes
assert.ok(callNote('ringing', { page: { title: 'دورة PMP' } }).includes('الصفحة: دورة PMP'));
assert.ok(callNote('answered').includes('تم الرد'));
assert.ok(callNote('missed', { ringSeconds: 60.2 }).includes('مدة الرنين: 60 ثانية'));
assert.ok(!callNote('missed', { ringSeconds: 'x' }).includes('مدة الرنين'));
assert.ok(!callNote('answered', { ringSeconds: 9 }).includes('مدة الرنين'));
assert.strictEqual(callNote('constructor'), '');
assert.strictEqual(callNote('hello'), '');
assert.ok(contactNote('0501234567').endsWith('\n0501234567'));

// limiter
let t = 0;
const allow = createLimiter({ max: 2, windowMs: 100, now: () => t });
assert.deepStrictEqual([allow('a'), allow('a'), allow('a'), allow('b')], [true, true, false, true]);
t = 101;
assert.strictEqual(allow('a'), true, 'allowed again after the window');

console.log('calls.test.js: all passed');
