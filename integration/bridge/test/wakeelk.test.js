/**
 * Unit tests for the Wakeelk brain helpers and client (no network: fetch is faked).
 * Run: node test/wakeelk.test.js
 */
const assert = require('assert');
const wk = require('../wakeelk');

const quiet = { warn() {}, error() {}, log() {} };

function ev(type, data, extra = {}) {
  return { id: `evt_${type}_${extra.seq || Math.random().toString(36).slice(2)}`, type, data, turnId: 'turn_1', ...extra };
}
function frame(e) {
  return `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
}
function sseResponse(chunks, { breakAfter = false } = {}) {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      // error on a later tick: an immediate error() would discard the queued chunks
      if (breakAfter) setTimeout(() => controller.error(new Error('socket hang up')), 20);
      else controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

// ── SSE frame parsing ──
{
  const p = new wk.SseParser();
  assert.deepStrictEqual(p.push('event: message.created\ndata: {"a"'), []);
  const frames = p.push(':1}\n\n: ping\n\nevent: turn.completed\r\ndata: {"b":2}\r\n\r\n');
  assert.strictEqual(frames.length, 2);
  assert.strictEqual(frames[0].event, 'message.created');
  assert.deepStrictEqual(JSON.parse(frames[0].data), { a: 1 });
  assert.strictEqual(frames[1].event, 'turn.completed');
  // multi-line data joins with \n; the frame without data is dropped
  const p2 = new wk.SseParser();
  const f2 = p2.push('data: line1\ndata: line2\n\nevent: only\n\n');
  assert.deepStrictEqual(f2.map((f) => f.data), ['line1\nline2']);
  // type comes from `event:` when the JSON lacks it
  const e = wk.frameToEvent({ event: 'typing', data: '{"id":"evt_1"}' });
  assert.strictEqual(e.type, 'typing');
  assert.strictEqual(wk.frameToEvent({ event: 'x', data: 'not json' }), null);
  // trailing frame without blank line is recovered by flush()
  const p3 = new wk.SseParser();
  p3.push('event: turn.completed\ndata: {"type":"turn.completed"}');
  assert.strictEqual(p3.flush().length, 1);
}

// ── buttons line ──
{
  const r = wk.parseButtonsLine('اختار المسار المناسب:\n[[buttons: هندسي | إداري |  | تقني ]]');
  assert.strictEqual(r.text, 'اختار المسار المناسب:');
  assert.deepStrictEqual(r.options, ['هندسي', 'إداري', 'تقني']);
  const many = wk.parseButtonsLine('x\n[[buttons: 1|2|3|4|5|6|7|8|9|10]]\n  \n');
  assert.strictEqual(many.options.length, 8);
  // only the LAST line counts
  const mid = wk.parseButtonsLine('[[buttons: a | b]]\nبعدها نص');
  assert.deepStrictEqual(mid.options, []);
  assert.strictEqual(mid.text, '[[buttons: a | b]]\nبعدها نص');
  assert.deepStrictEqual(wk.parseButtonsLine('').options, []);
  assert.strictEqual(wk.stripTags('مرحبا [[HANDOFF:2]] بك\n\n\n\n[[x]]'), 'مرحبا  بك');
}

// ── Wakeelk → widget payload mapping ──
{
  assert.deepStrictEqual(wk.toBotPayload({ type: 'text', text: 'أهلاً [[note]]' }), { type: 'text', text: 'أهلاً' });
  assert.strictEqual(wk.toBotPayload({ type: 'text', text: '[[only-a-tag]]' }), null);
  const choice = wk.toBotPayload({ type: 'text', text: 'تحب أساعدك في إيه؟\n[[buttons: الأسعار | الدورات]]' });
  assert.strictEqual(choice.type, 'choice');
  assert.strictEqual(choice.text, 'تحب أساعدك في إيه؟');
  assert.deepStrictEqual(choice.options, [{ label: 'الأسعار', value: 'الأسعار' }, { label: 'الدورات', value: 'الدورات' }]);
  const native = wk.toBotPayload({ type: 'choice', text: 'اختار', options: [{ label: 'أ', value: 'a' }, { label: '', value: 'x' }] });
  assert.deepStrictEqual(native.options, [{ label: 'أ', value: 'a' }]);
  assert.strictEqual(wk.toBotPayload({ type: 'dropdown', text: 'اختر', options: [{ label: 'ب', value: 'b' }] }).type, 'choice');
  const card = wk.toBotPayload({
    type: 'card', title: 'دورة التصميم', subtitle: 'أونلاين', imageUrl: 'https://cdn.example/c.png',
    actions: [
      { type: 'url', label: 'التفاصيل', value: 'https://engosoft.com/shop/design-1' },
      { type: 'postback', label: 'سجلني', value: 'enroll_design' },
      { type: 'say', label: 'السعر؟', value: 'كم السعر؟' },
    ],
  });
  assert.strictEqual(card.type, 'card');
  assert.strictEqual(card.subtitle, 'أونلاين');
  assert.strictEqual(card.imageUrl, 'https://cdn.example/c.png');
  assert.deepStrictEqual(card.actions[0], { label: 'التفاصيل', url: 'https://engosoft.com/shop/design-1' });
  assert.deepStrictEqual(card.actions[1], { label: 'سجلني', value: 'enroll_design' });
  assert.deepStrictEqual(card.actions[2], { label: 'السعر؟', value: 'كم السعر؟' });
  // A page card from Wakeelk (ADR-093) labels its link with the site's name; the widget says what it opens.
  const page = wk.toBotPayload({
    type: 'card', title: 'دورة تكييف وتبريد شاملة', imageUrl: 'https://engosoft.com/web/image/product.template/1223/image_1024',
    actions: [{ type: 'url', label: 'engosoft.com', value: 'https://engosoft.com/shop/hvac-system-design-1223' }],
  });
  assert.deepStrictEqual(page.actions[0], { label: 'تفاصيل الدورة والتسجيل', url: 'https://engosoft.com/shop/hvac-system-design-1223' });
  const pack = wk.toBotPayload({
    type: 'carousel',
    items: [{ title: 'مسار BIM', imageUrl: 'https://engosoft.com/i.png', actions: [{ type: 'url', label: 'www.engosoft.com', value: 'https://engosoft.com/training_package/bim-mep-professional-track-12' }] }],
  });
  assert.strictEqual(pack.items[0].actions[0].label, 'تفاصيل المسار والتسجيل');
  const carousel = wk.toBotPayload({ type: 'carousel', items: [{ title: 'أ' }, { title: 'ب', actions: [] }] });
  assert.strictEqual(carousel.items.length, 2);
  assert.deepStrictEqual(wk.toBotPayload({ type: 'image', url: 'https://x/a.png', caption: 'صورة' }),
    { type: 'image', imageUrl: 'https://x/a.png', title: 'صورة' });
  assert.deepStrictEqual(wk.toBotPayload({ type: 'file', url: 'https://x/a.pdf', name: 'a.pdf', mime: 'application/pdf' }),
    { type: 'file', fileUrl: 'https://x/a.pdf', title: 'a.pdf', mimeType: 'application/pdf' });
  assert.ok(wk.toBotPayload({ type: 'location', latitude: 30, longitude: 31, title: 'المقر' }).text.includes('maps.google.com/?q=30,31'));
  assert.strictEqual(wk.toBotPayload({ type: 'custom', name: 'x', data: {} }), null);
  assert.ok(wk.messageText({ type: 'card', title: 't', actions: [{ type: 'url', label: 'l', value: 'https://engosoft.com/shop/x' }] })
    .includes('engosoft.com/shop/x'));
}

// ── handoff reason / category ──
{
  assert.deepStrictEqual(wk.parseHandoffReason('شكوى: لم يصله رابط الشهادة'), { category: 'complaint', summary: 'لم يصله رابط الشهادة' });
  assert.deepStrictEqual(wk.parseHandoffReason('مبيعات : يريد عرض شركات لـ 20 موظف'), { category: 'sales', summary: 'يريد عرض شركات لـ 20 موظف' });
  assert.strictEqual(wk.parseHandoffReason('Complaint: refund').category, 'complaint');
  assert.strictEqual(wk.parseHandoffReason('sales: b2b').category, 'sales');
  assert.deepStrictEqual(wk.parseHandoffReason('مكالمة: أحمد، 0500000000'), { category: 'callback', summary: 'أحمد، 0500000000' });
  assert.strictEqual(wk.parseHandoffReason('callback: x').category, 'callback');
  assert.deepStrictEqual(wk.parseHandoffReason('طلب موظف'), { category: '', summary: 'طلب موظف' });
  assert.deepStrictEqual(wk.parseHandoffReason(undefined), { category: '', summary: '' });
}

// ── handoff summary: model-written summary first, else the reason without its prefix ──
{
  assert.deepStrictEqual(wk.handoffDetails({ reason: 'شكوى: الشهادة لم تصل', summary: 'أنهى العميل الدورة منذ أسبوع ولم تصله الشهادة.' }),
    { category: 'complaint', summary: 'أنهى العميل الدورة منذ أسبوع ولم تصله الشهادة.' });
  assert.deepStrictEqual(wk.handoffDetails({ reason: 'مبيعات: عرض شركات لـ 20 موظف', summary: '' }),
    { category: 'sales', summary: 'عرض شركات لـ 20 موظف' });
  assert.deepStrictEqual(wk.handoffDetails({ reason: 'شكوى: x', summary: '   ' }), { category: 'complaint', summary: 'x' });
  assert.deepStrictEqual(wk.handoffDetails({ reason: 'طلب موظف' }), { category: '', summary: 'طلب موظف' });
  assert.deepStrictEqual(wk.handoffDetails(undefined), { category: '', summary: '' });
}

// ── idle message selection ──
{
  assert.deepStrictEqual(wk.idleFollowUp('تفاصيل الدورة هنا https://engosoft.com/shop/design-101'),
    { text: wk.IDLE_MESSAGES.course, lastAction: 'sent_course_link' });
  assert.strictEqual(wk.idleFollowUp('https://www.engosoft.com/training_package/pm').lastAction, 'sent_course_link');
  assert.deepStrictEqual(wk.idleFollowUp('أحسنت! خلصنا الكويز. ماذا تريد بعد ذلك؟'),
    { text: wk.IDLE_MESSAGES.quiz, lastAction: 'quiz_done' });
  assert.deepStrictEqual(wk.idleFollowUp('أي سؤال تاني؟'), { text: wk.IDLE_MESSAGES.idle, lastAction: 'idle' });
  assert.strictEqual(wk.idleFollowUp('').lastAction, 'idle');
  assert.strictEqual(wk.IDLE_MESSAGES.course, 'شفت تفاصيل الدورة؟ تحب أكمل معك أو عندك أي سؤال؟ 😊');
  assert.strictEqual(wk.IDLE_MESSAGES.quiz, 'جاهز نكمّل موضوع جديد أو نراجع المذاكرة؟ ممكن نعمل Quiz تاني 💪');
  assert.strictEqual(wk.IDLE_MESSAGES.idle, 'هل لا تزال تحتاج مساعدة؟ أنا هنا 😊');
  const lines = wk.transcriptLines([
    { message_type: 0, content: 'q0' },
    ...Array.from({ length: 11 }, (_, i) => ({ message_type: i % 2 ? 1 : 0, content: `m${i}` })),
    { message_type: 1, content: 'note', private: true },
    { message_type: 2, content: 'activity' },
    { message_type: 1, content: 'https://x/a.png#mjd-media=image' },
  ]).split('\n');
  assert.strictEqual(lines.length, 10);
  assert.strictEqual(lines[0], 'Client: m2');
  assert.strictEqual(lines[9], 'Bot: https://x/a.png');
  assert.ok(!lines.some((l) => l.includes('note') || l.includes('activity')));
}

// ── attributes / isEnrolled / context block ──
{
  const enrolled = wk.buildAttributes({
    name: 'إياد', email: 'e@example.com', enrolled_courses: '2', progress_percent: '64',
    courses_json: JSON.stringify([
      { course_name: 'التصميم الداخلي', progress_percentage: 64, remaining_lessons: 7, next_lesson: { next_lesson_title: 'الإضاءة' } },
      { course_name: 'ب', progress_percentage: 10 }, { course_name: 'ج' }, { course_name: 'د' },
    ]),
  });
  assert.strictEqual(enrolled.isEnrolled, true);
  assert.strictEqual(enrolled.enrolledCourses, 2);
  assert.strictEqual(enrolled.progressPercent, 64);
  assert.strictEqual(enrolled.courses.length, 3);
  assert.deepStrictEqual(enrolled.courses[0], { name: 'التصميم الداخلي', progress: 64, remainingLessons: 7, nextLesson: 'الإضاءة' });
  // courses_json alone makes the trainee enrolled
  assert.strictEqual(wk.buildAttributes({ enrolled_courses: '0', courses_json: '[{"course_name":"x"}]' }).isEnrolled, true);
  // logged-in but not enrolled
  const notEnrolled = wk.buildAttributes({ name: 'سارة', enrolled_courses: '0', progress_percent: '0', courses_json: '[]' });
  assert.deepStrictEqual(notEnrolled, { isEnrolled: false, name: 'سارة' });
  assert.deepStrictEqual(wk.buildAttributes({}), { isEnrolled: false });

  // The shape Odoo's ai_user_context_webhook really sends, with a finished course first.
  const odoo = (name, progress, next) => ({
    course_name: name, progress_percentage: progress, remaining_lessons: progress >= 100 ? 0 : 4,
    current_position_in_course: { next_lesson_id: next ? 5 : null, next_lesson_title: next },
  });
  const real = wk.buildAttributes({
    enrolled_courses: '4',
    courses_json: JSON.stringify([odoo('منتهية', 100, null), odoo('PMP', 20, 'إدارة النطاق'), odoo('Revit', 0, 'المقدمة'), odoo('HVAC', 55, 'الأحمال')]),
  });
  assert.deepStrictEqual(real.courses.map((c) => c.name), ['PMP', 'Revit', 'HVAC']);
  assert.deepStrictEqual(real.courses.map((c) => c.nextLesson), ['إدارة النطاق', 'المقدمة', 'الأحمال']);
  assert.deepStrictEqual(wk.buildAttributes({ courses_json: 'not json' }), { isEnrolled: false });
  assert.strictEqual(wk.contextBlock, undefined, 'no hidden text prefix since ADR-107');
  const user = wk.buildUser('', { name: 'إياد', email: 'bad-email', phone: '+966500000000' });
  assert.strictEqual(user.name, 'إياد');
  assert.strictEqual(user.email, undefined);
  assert.strictEqual(user.phone, '+966500000000');
  assert.deepStrictEqual(user.attributes, { isEnrolled: false, name: 'إياد', email: 'bad-email' });
  assert.strictEqual(wk.buildUser('', {}).name, 'زائر');
  assert.strictEqual(wk.externalConversationId('9001', 3), 'cw-9001-g3');
  assert.strictEqual(wk.externalConversationId('9001', undefined), 'cw-9001-g0');
  assert.strictEqual(wk.externalUserId('9001'), 'cw-conv-9001');
}

// ── metadata: welcomeShown + page ──
{
  assert.deepStrictEqual(wk.buildMetadata({}), {});
  assert.deepStrictEqual(wk.buildMetadata({ welcomeShown: false, page: {} }), {});
  assert.deepStrictEqual(wk.buildMetadata({ welcomeShown: true }), { welcomeShown: true });
  const page = { path: '/shop/interior-design-101', title: 'التصميم الداخلي | Engosoft', course: 'التصميم الداخلي' };
  assert.deepStrictEqual(wk.buildMetadata({ welcomeShown: true, page }), { welcomeShown: true, page });
  // the same page gives the same object (no time, no ids) — the agent re-reads context only on change
  assert.deepStrictEqual(wk.buildMetadata({ page }), wk.buildMetadata({ page: JSON.stringify(page) }));
  // query strings and fragments never reach the model; unknown keys and non-strings are dropped
  assert.deepStrictEqual(wk.sanitizePage({ path: '/shop/x?access_token=secret#y', title: 7, course: ['a'], token: 'abc' }), { path: '/shop/x' });
  assert.deepStrictEqual(wk.sanitizePage({ path: 'https://evil.example/x', title: ' a\n\tb ' }), { title: 'a b' });
  assert.strictEqual(wk.sanitizePage({ title: 'ع'.repeat(500) }).title.length, 200);
  assert.strictEqual(wk.sanitizePage({ path: '/' + 'p'.repeat(500) }).path.length, 300);
  assert.strictEqual(wk.sanitizePage({ course: 'c'.repeat(500) }).course.length, 200);
  assert.deepStrictEqual(wk.sanitizePage('not json'), {});
  assert.deepStrictEqual(wk.sanitizePage('x'.repeat(5000)), {});
  assert.deepStrictEqual(wk.sanitizePage(null), {});
  assert.deepStrictEqual(wk.sanitizePage([1]), {});
}

// ── client: stream, recovery, handed-off detection, release ──
(async () => {
  const calls = [];
  const msg = (id, text, seq) => ev('message.created', { message: { id, conversationId: 'conv_1', seq, direction: 'out', payload: { type: 'text', text }, createdAt: new Date().toISOString() } }, { seq });

  // 1) Happy path: frames split across chunks, ephemeral delta/typing passed through, ends on turn.completed.
  {
    const events = [
      ev('typing', { state: 'on', activity: 'thinking' }, { ephemeral: true }),
      ev('message.delta', { key: 'k', index: 0, text: 'مر' }, { ephemeral: true }),
      msg('msg_1', 'مرحبا', 5),
      ev('turn.completed', { status: 'completed', messageCount: 1, durationMs: 10 }, { seq: 6 }),
    ];
    const body = events.map(frame).join('');
    const fetch = async (url, init) => {
      calls.push({ url, init });
      return sseResponse([body.slice(0, 37), body.slice(37, 300), body.slice(300)]);
    };
    const client = wk.createClient({ apiUrl: 'https://wk.example/v1/bridge/', bridgeKey: 'wk_bridge_test', fetch, log: quiet });
    const seen = [];
    let responded = 0;
    const r = await client.sendMessage('cw-9001-g0', { userId: 'cw-conv-9001', message: { type: 'text', text: 'hi' } }, {
      idempotencyKey: 'cw-9001-m77', onEvent: async (e) => { seen.push(e.type); }, onResponse: () => responded++,
    });
    assert.deepStrictEqual(seen, ['typing', 'message.delta', 'message.created', 'turn.completed']);
    assert.strictEqual(r.completed, true);
    assert.strictEqual(r.lastSeq, 6);
    assert.strictEqual(r.handedOff, false);
    assert.strictEqual(responded, 1);
    assert.strictEqual(calls[0].url, 'https://wk.example/v1/bridge/conversations/cw-9001-g0/messages');
    assert.strictEqual(calls[0].init.headers.Authorization, 'Bearer wk_bridge_test');
    assert.strictEqual(calls[0].init.headers.Accept, 'text/event-stream');
    assert.strictEqual(calls[0].init.headers['Idempotency-Key'], 'cw-9001-m77');
  }

  // 2) Stream breaks after the first message → one recovery phase via GET /events?after=<lastSeq>, de-duplicated.
  {
    const urls = [];
    const first = msg('msg_a', 'أولاً', 10);
    const second = msg('msg_b', 'ثانياً', 11);
    const done = ev('turn.completed', { status: 'completed', messageCount: 2, durationMs: 10 }, { seq: 12 });
    const other = { ...msg('msg_other', 'دور آخر', 13), turnId: 'turn_other' };
    let polls = 0;
    const fetch = async (url) => {
      urls.push(url);
      if (url.endsWith('/messages')) return sseResponse([frame(first)], { breakAfter: true });
      polls++;
      // first poll: the turn is still running; second poll: it finished
      if (polls === 1) return json(200, { data: [first] });
      return json(200, { data: [first, second, other, done] });
    };
    const client = wk.createClient({ apiUrl: 'https://wk.example/v1/bridge', bridgeKey: 'k', fetch, pollMs: 5, log: quiet });
    const texts = [];
    const r = await client.sendMessage('cw-1-g0', {}, {
      onEvent: async (e) => { if (e.type === 'message.created') texts.push(e.data.message.payload.text); },
    });
    assert.deepStrictEqual(texts, ['أولاً', 'ثانياً']);
    assert.strictEqual(r.completed, true);
    assert.ok(urls[1].includes('/conversations/cw-1-g0/events?after=10'), urls[1]);
  }

  // 3) Already handed off: JSON status, 409, or a handed_off turn with no handoff of its own.
  {
    const mk = (resp) => wk.createClient({ apiUrl: 'https://wk.example', bridgeKey: 'k', fetch: async () => resp(), log: quiet });
    assert.strictEqual((await mk(() => json(202, { conversationId: 'c', turnId: 't', status: 'handed_off' })).sendMessage('x', {})).handedOff, true);
    assert.strictEqual((await mk(() => json(409, { code: 'conversation_handed_off' })).sendMessage('x', {})).handedOff, true);
    const silent = mk(() => sseResponse([frame(ev('turn.completed', { status: 'handed_off', messageCount: 0, durationMs: 1 }, { seq: 2 }))]));
    assert.strictEqual((await silent.sendMessage('x', {})).handedOff, true);
    // a turn that hands off by itself is NOT "already handed off"
    const own = mk(() => sseResponse([
      frame(ev('handoff.requested', { reason: 'شكوى: x', summary: '' }, { seq: 3 })),
      frame(msg('msg_h', 'سيتم تحويلك الآن', 4)),
      frame(ev('turn.completed', { status: 'handed_off', messageCount: 1, durationMs: 1 }, { seq: 5 })),
    ]));
    const r = await own.sendMessage('x', {});
    assert.strictEqual(r.handedOff, false);
    assert.strictEqual(r.sawHandoff, true);
    let threw = false;
    try { await mk(() => json(401, { code: 'unauthorized' })).sendMessage('x', {}); } catch (e) { threw = e.status === 401; }
    assert.ok(threw, '401 throws');
  }

  // 4) Total timeout: a stream that never completes and recovery that never finds turn.completed.
  {
    const fetch = async (url, init) => {
      if (url.endsWith('/messages')) {
        const body = new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(': ping\n\n'));
            init.signal.addEventListener('abort', () => c.error(new Error('aborted')));
          },
        });
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      }
      return json(200, { data: [] });
    };
    const client = wk.createClient({ apiUrl: 'https://wk.example', bridgeKey: 'k', fetch, timeoutMs: 120, pollMs: 10, log: quiet });
    const t0 = Date.now();
    const r = await client.sendMessage('x', {});
    assert.strictEqual(r.completed, false);
    assert.strictEqual(r.timedOut, true);
    assert.ok(Date.now() - t0 < 1500);
  }

  // 5) Recovery right after a restart (nothing known) skips events older than the send.
  {
    const old = { ...msg('msg_old', 'قديم', 1), turnId: 'turn_old', createdAt: new Date(Date.now() - 3600e3).toISOString() };
    const fresh = { ...msg('msg_new', 'جديد', 2), turnId: 'turn_new', createdAt: new Date().toISOString() };
    const done = { ...ev('turn.completed', { status: 'completed', messageCount: 1, durationMs: 1 }, { seq: 3 }), turnId: 'turn_new', createdAt: new Date().toISOString() };
    const fetch = async (url) => (url.endsWith('/messages') ? sseResponse([], { breakAfter: true }) : json(200, { data: [old, fresh, done] }));
    const client = wk.createClient({ apiUrl: 'https://wk.example', bridgeKey: 'k', fetch, pollMs: 5, log: quiet });
    const texts = [];
    await client.sendMessage('x', {}, { onEvent: async (e) => { if (e.type === 'message.created') texts.push(e.data.message.payload.text); } });
    assert.deepStrictEqual(texts, ['جديد']);
  }

  // 6) Release.
  {
    const seen = [];
    const ok = wk.createClient({ apiUrl: 'https://wk.example/v1/bridge', bridgeKey: 'k', log: quiet, fetch: async (url, init) => { seen.push({ url, init }); return json(200, { id: 'conv_1', status: 'idle' }); } });
    assert.strictEqual(await ok.release('cw-9-g1', 'auto_return'), true);
    assert.strictEqual(seen[0].url, 'https://wk.example/v1/bridge/conversations/cw-9-g1/handoff/release');
    assert.strictEqual(seen[0].init.method, 'POST');
    const no = wk.createClient({ apiUrl: 'https://wk.example', bridgeKey: 'k', log: quiet, fetch: async () => json(409, { code: 'not_handed_off' }) });
    assert.strictEqual(await no.release('x'), false);
    const down = wk.createClient({ apiUrl: 'https://wk.example', bridgeKey: 'k', log: quiet, fetch: async () => { throw new Error('ECONNREFUSED'); } });
    assert.strictEqual(await down.release('x'), false);
  }

  console.log('✅ wakeelk brain tests passed');
})().catch((error) => {
  console.error('❌', error && error.stack ? error.stack : error);
  process.exit(1);
});
