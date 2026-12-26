/**
 * Mock end-to-end test for BRAIN=wakeelk.
 * Spins up a fake Chatwoot + a fake Wakeelk Bridge API (SSE), starts the bridge against them and
 * runs the flow: replies, buttons, cards, a broken stream, handoff, release, idle follow-up and
 * the widget token modes (enforce, then warn). No real secrets, no real services.
 *
 * Run:  node test/e2e-wakeelk.js
 */

const express = require('express');
const axios = require('axios');
const { spawn } = require('child_process');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const MOCK_PORT = 4821;
const BRIDGE_PORT = 4822;
const MOCK = `http://localhost:${MOCK_PORT}`;
const BRIDGE = `http://localhost:${BRIDGE_PORT}`;
const SECRET = 'e2e-widget-secret-not-real';
const BRIDGE_KEY = 'wk_bridge_e2e_not_real';
const tokenFor = (id) => crypto.createHmac('sha256', SECRET).update(`cw:${id}`).digest('base64url');

// ─────────────────────────── mock server ───────────────────────────
const state = {
  cwMessages: [],
  cwStatus: 'pending',
  cwAttrsById: {}, // conversation id -> custom_attributes
  assignments: [],
  cwConversations: 0,
  notifications: [],
  timeouts: [],
  msgSeq: 1000,
  wkSends: [], // { ext, headers, body }
  wkReleases: [],
  wkEvents: {}, // ext -> BridgeEvent[]
  wkHandedOff: {}, // ext -> true
  wkSeq: 0,
};

function bridgeEvent(ext, turnId, type, data, extra = {}) {
  const seq = ++state.wkSeq;
  const ev = {
    id: `evt_${String(seq).padStart(26, '0')}`,
    apiVersion: '2026-11-01',
    type,
    createdAt: new Date().toISOString(),
    connectionId: 'conn_1',
    botId: 'bot_1',
    conversation: { id: `conv_${ext}`, externalId: ext },
    user: { id: 'eu_1', externalId: 'x' },
    turnId,
    seq,
    data,
    ...extra,
  };
  (state.wkEvents[ext] = state.wkEvents[ext] || []).push(ev);
  return ev;
}
function botMessage(ext, turnId, payload) {
  const id = `msg_${crypto.randomBytes(8).toString('hex')}`;
  return bridgeEvent(ext, turnId, 'message.created', {
    message: { id, conversationId: `conv_${ext}`, seq: 0, direction: 'out', payload, createdAt: new Date().toISOString() },
  });
}
function ephemeral(turnId, type, data) {
  return { id: `evt_e${Date.now()}`, type, turnId, ephemeral: true, data, createdAt: new Date().toISOString() };
}

// What the fake agent does with the customer's text.
function runTurn(ext, text) {
  const turnId = `turn_${crypto.randomBytes(6).toString('hex')}`;
  const out = [ephemeral(turnId, 'typing', { state: 'on', activity: 'thinking' })];
  let breakAfter = 0;
  let status = 'completed';
  if (text.includes('أزرار')) {
    out.push(botMessage(ext, turnId, { type: 'text', text: 'تحب تختار أي مسار؟\n[[buttons: مسار هندسي | مسار إداري | ]]' }));
  } else if (text.includes('كارت')) {
    out.push(botMessage(ext, turnId, {
      type: 'card', title: 'دورة التصميم الداخلي', subtitle: 'أونلاين [[src]]', imageUrl: 'https://cdn.example/design.png',
      actions: [
        { type: 'url', label: 'التفاصيل', value: 'https://engosoft.com/shop/interior-design-101' },
        { type: 'postback', label: 'سجلني', value: 'enroll_design' },
      ],
    }));
  } else if (text.includes('انقطاع')) {
    out.push(botMessage(ext, turnId, { type: 'text', text: 'الجزء الأول' }));
    out.push(botMessage(ext, turnId, { type: 'text', text: 'الجزء الثاني' }));
    breakAfter = 2; // typing + first message, then the socket drops
  } else if (text.includes('مبيعات')) {
    // no model-written summary: the bridge falls back to the reason without its prefix
    out.push(bridgeEvent(ext, turnId, 'handoff.requested', { reason: 'مبيعات: يريد عرض شركات لـ 20 موظف', summary: '', variables: {} }));
    out.push(botMessage(ext, turnId, { type: 'text', text: 'سيتم تحويلك الآن لفريق المبيعات 🙏' }));
    state.wkHandedOff[ext] = true;
    status = 'handed_off';
  } else if (text.includes('شكوى')) {
    // ADR-107 §3: the handoff tool carries a model-written summary
    out.push(bridgeEvent(ext, turnId, 'handoff.requested', {
      reason: 'شكوى: الشهادة لم تصل بعد إتمام الدورة',
      summary: 'أنهى العميل دورة التصميم الداخلي منذ أسبوع ولم تصله الشهادة على بريده.',
      variables: {},
    }));
    out.push(botMessage(ext, turnId, { type: 'text', text: 'سيتم تحويلك الآن لفريق خدمة العملاء 🙏' }));
    state.wkHandedOff[ext] = true;
    status = 'handed_off';
  } else if (text.includes('دورة')) {
    out.push(ephemeral(turnId, 'message.delta', { key: 'k1', index: 0, text: 'تفاصيل' }));
    out.push(botMessage(ext, turnId, { type: 'text', text: 'تفاصيل الدورة هنا: https://engosoft.com/shop/interior-design-101' }));
  } else {
    out.push(botMessage(ext, turnId, { type: 'text', text: `رد ماجد: ${text}` }));
  }
  out.push(bridgeEvent(ext, turnId, 'turn.completed', { status, messageCount: out.filter((e) => e.type === 'message.created').length, durationMs: 5 }));
  return { out, breakAfter };
}

function mockApp() {
  const m = express();
  m.use(express.json());

  // — Chatwoot —
  m.get('/api/v1/accounts/2/inboxes', (_q, r) =>
    r.json({ payload: [{ id: 29, inbox_identifier: 'IDENT', channel_type: 'Channel::Api', name: 'Majed ai' }] }));
  m.post('/api/v1/accounts/2/contacts', (_q, r) =>
    r.json({ payload: { contact: { id: 1, contact_inboxes: [{ source_id: 'src-1' }] }, contact_inbox: { source_id: 'src-1' } } }));
  m.get('/api/v1/accounts/2/contacts/search', (_q, r) =>
    r.json({ payload: { contacts: [{ id: 1, email: 'eyad@example.com' }] } }));
  m.get('/api/v1/accounts/2/contacts/1/conversations', (_q, r) =>
    r.json({ payload: [{ id: 9001, inbox_id: 29, status: state.cwStatus, created_at: 1760000000 }] }));
  m.post('/api/v1/accounts/2/conversations', (_q, r) => {
    state.cwConversations++;
    r.json({ id: 9000 + state.cwConversations });
  });
  m.post('/api/v1/accounts/2/conversations/:id/messages', (q, r) => {
    if (String(q.headers['content-type'] || '').startsWith('multipart/')) {
      q.resume();
      q.on('end', () => {
        const id = ++state.msgSeq;
        state.cwMessages.push({ convId: q.params.id, id, body: { message_type: 'incoming', content: '', attachment: true } });
        r.json({ id, content: '', attachments: [{ id: 1, file_type: 'image', data_url: `${MOCK}/up/${id}.png`, thumb_url: '', file_size: 9 }] });
      });
      return;
    }
    const id = ++state.msgSeq;
    state.cwMessages.push({ convId: q.params.id, id, body: q.body });
    if (q.body.message_type === 'incoming') {
      setTimeout(() => {
        axios.post(`${BRIDGE}/chatwoot/webhook`, {
          event: 'message_created', id, message_type: 'incoming', content: q.body.content,
          conversation: { id: Number(q.params.id), status: state.cwStatus }, sender: { name: 'Echo' },
        }).catch(() => {});
      }, 0);
    }
    r.json({ id, content: q.body.content, message_type: q.body.message_type, content_type: q.body.content_type, content_attributes: q.body.content_attributes });
  });
  m.get('/api/v1/accounts/2/conversations/:id/messages', (q, r) => {
    const msgs = state.cwMessages
      .filter((x) => String(x.convId) === String(q.params.id))
      .map((x) => ({
        id: x.id,
        content: x.body.content || '',
        message_type: x.body.message_type === 'outgoing' ? 1 : 0,
        content_type: x.body.content_type || 'text',
        content_attributes: x.body.content_attributes || {},
        created_at: 1760000000,
        private: !!x.body.private,
        attachments: [],
      }));
    r.json({ payload: msgs.slice(-20) });
  });
  m.get('/api/v1/accounts/2/conversations/:id', (q, r) => {
    r.json({ id: Number(q.params.id), status: state.cwStatus, custom_attributes: state.cwAttrsById[q.params.id] || {}, last_non_activity_message: null, last_activity_at: 1760000001 });
  });
  m.post('/api/v1/accounts/2/conversations/:id/custom_attributes', (q, r) => {
    state.cwAttrsById[q.params.id] = { ...(q.body.custom_attributes || {}) };
    r.json({ ok: true });
  });
  m.post('/api/v1/accounts/2/conversations/:id/toggle_status', (q, r) => {
    state.cwStatus = q.body.status;
    r.json({ ok: true });
  });
  m.post('/api/v1/accounts/2/conversations/:id/assignments', (q, r) => {
    state.assignments.push(q.body);
    r.json({ ok: true });
  });
  m.post('/notify', (q, r) => { state.notifications.push(q.body); r.json({ ok: true }); });
  m.post('/timeout-hook', (q, r) => { state.timeouts.push(q.body); r.json({ ok: true }); });

  // — Wakeelk Bridge API —
  m.post('/wk/v1/bridge/conversations/:ext/messages', (q, r) => {
    const ext = q.params.ext;
    state.wkSends.push({ ext, headers: q.headers, body: q.body });
    if (q.headers.authorization !== `Bearer ${BRIDGE_KEY}`) {
      return r.status(401).type('application/problem+json').json({ status: 401, code: 'unauthorized', title: 'No', fix: 'Key', requestId: 'req_1' });
    }
    if (state.wkHandedOff[ext]) {
      // the contract's JSON shape for a stored-but-not-answered message
      return r.status(202).json({ conversationId: `conv_${ext}`, turnId: 'turn_ho', status: 'handed_off' });
    }
    const text = q.body?.message?.type === 'text' ? String(q.body.message.text).split('\n\n').pop() : `[${q.body?.message?.type}]`;
    const { out, breakAfter } = runTurn(ext, text);
    r.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    let i = 0;
    const tick = () => {
      if (breakAfter && i === breakAfter) { r.socket.destroy(); return; }
      if (i >= out.length) { r.end(); return; }
      const ev = out[i++];
      r.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      setTimeout(tick, 15);
    };
    setTimeout(tick, 30);
  });
  m.get('/wk/v1/bridge/conversations/:ext/events', (q, r) => {
    const after = Number(q.query.after || 0);
    r.json({ data: (state.wkEvents[q.params.ext] || []).filter((e) => e.seq > after) });
  });
  m.post('/wk/v1/bridge/conversations/:ext/handoff/release', (q, r) => {
    state.wkReleases.push({ ext: q.params.ext, body: q.body });
    delete state.wkHandedOff[q.params.ext];
    r.json({ id: `conv_${q.params.ext}`, externalId: q.params.ext, status: 'idle' });
  });

  m.get('/__state', (_q, r) => r.json({ ...state, cwAttrs: state.cwAttrsById['9001'] || {} }));
  return m;
}

// ─────────────────────────── helpers ───────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const snap = async () => (await axios.get(`${MOCK}/__state`)).data;

function widgetStream(convId, token) {
  const events = [];
  let status = 0;
  const q = `conversationId=${convId}${token ? `&token=${encodeURIComponent(token)}` : ''}`;
  // agent:false — Node's global keep-alive agent times sockets out after 5 s of silence,
  // which would cut this long-lived stream during the idle-timer wait.
  const req = http.get(`${BRIDGE}/widget/stream?${q}`, { agent: false }, (res) => {
    status = res.statusCode;
    let buf = '';
    res.on('data', (c) => {
      buf += c.toString();
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
        if (data) { try { events.push(JSON.parse(data)); } catch (_) {} }
      }
    });
  });
  req.on('error', () => {});
  return { events, status: () => status, close: () => req.destroy() };
}

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
}

const logs = [];
function startBridge(extraEnv) {
  const bridge = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: {
      ...process.env,
      PORT: String(BRIDGE_PORT),
      CHATWOOT_BASE_URL: MOCK,
      CHATWOOT_ACCOUNT_ID: '2',
      CHATWOOT_API_TOKEN: 'test-token',
      CHATWOOT_INBOX_ID: '29',
      BRAIN: 'wakeelk',
      WAKEELK_API_URL: `${MOCK}/wk/v1/bridge`,
      WAKEELK_BRIDGE_KEY: BRIDGE_KEY,
      WAKEELK_HANDOFF_TEAM_ID: '2',
      WAKEELK_TIMEOUT_MINUTES: '0.04', // 2.4 s
      MAJED_TIMEOUT_WEBHOOK_URL: `${MOCK}/timeout-hook`,
      COMPLAINT_NOTIFY_EMAILS: 'complaints@example.com, quality@example.com',
      WIDGET_ORIGIN: 'https://demo.engosoft.com',
      WELCOME_ENABLED: 'true',
      WELCOME_CHOICES: '',
      NOTIFY_WEBHOOK_URL: `${MOCK}/notify`,
      SUBSCRIBE_ENABLED: 'false',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tag = extraEnv.WIDGET_AUTH || 'off';
  bridge.stdout.on('data', (d) => { logs.push(String(d)); if (process.env.E2E_VERBOSE) process.stdout.write(`  [bridge:${tag}] ` + d); });
  bridge.stderr.on('data', (d) => { logs.push(String(d)); process.stdout.write(`  [bridge:${tag}!] ` + d); });
  return bridge;
}

async function waitForBridge() {
  for (let i = 0; i < 100; i++) {
    try { await axios.get(`${BRIDGE}/`); return; } catch (_) { await sleep(100); }
  }
  throw new Error('bridge did not start');
}

const customerText = (s) => String(s.body?.message?.text || '').split('\n\n').pop();

// ─────────────────────────── run ───────────────────────────
(async () => {
  const mock = mockApp().listen(MOCK_PORT);
  let bridge = startBridge({ WIDGET_AUTH: 'enforce', WIDGET_SESSION_SECRET: SECRET });
  await waitForBridge();
  const userData = {
    name: 'إياد', email: 'eyad@example.com', enrolled_courses: '2', remaining_lessons: '7', progress_percent: '64',
    courses_json: JSON.stringify([{ course_name: 'التصميم الداخلي', progress_percentage: 64, remaining_lessons: 7, next_lesson: { next_lesson_title: 'الإضاءة' } }]),
  };
  // what the widget sends as `page`; the query string must never reach the model
  const page = { path: '/shop/interior-design-101?access_token=leak#top', title: 'التصميم الداخلي | Engosoft', course: 'التصميم الداخلي', extra: 'x' };
  const cleanPage = { path: '/shop/interior-design-101', title: 'التصميم الداخلي | Engosoft', course: 'التصميم الداخلي' };
  const send = (text, token, extra = { page }) => axios.post(`${BRIDGE}/widget/message`, { conversationId: '9001', text, userData, ...extra },
    { headers: token ? { 'X-Majed-Token': token } : {}, validateStatus: () => true });

  try {
    console.log('W1 — health + debug report the brain, never the key');
    const h = (await axios.get(`${BRIDGE}/`)).data;
    check('health mode/brain = wakeelk', h.mode === 'chatwoot-wakeelk-bridge-api' && h.brain === 'wakeelk' && h.wakeelk === 'bridge-api', JSON.stringify(h));
    const dbg = (await axios.get(`${BRIDGE}/debug/config`)).data;
    check('debug: booleans only, no key, no secret',
      dbg.wakeelk.bridgeKey === true && dbg.wakeelk.apiUrl === true && dbg.widgetAuth.effective === 'enforce' &&
      !JSON.stringify(dbg).includes(BRIDGE_KEY) && !JSON.stringify(dbg).includes(SECRET) && !JSON.stringify(h).includes(BRIDGE_KEY));
    const cors = await axios.options(`${BRIDGE}/widget/message`, { headers: { Origin: 'https://demo.engosoft.com' } });
    check('CORS preflight allows X-Majed-Token', /X-Majed-Token/i.test(cors.headers['access-control-allow-headers']));

    console.log('W2 — session issues a token; stream and message need it (enforce)');
    const s = (await axios.post(`${BRIDGE}/widget/session`, { name: 'إياد', userData })).data;
    const token = s.token;
    check('session returns conversationId + token', s.conversationId === '9001' && token === tokenFor('9001'), JSON.stringify(s));
    const noTok = widgetStream('9001');
    await sleep(200);
    check('stream without token → 401', noTok.status() === 401, `status=${noTok.status()}`);
    noTok.close();
    const ws = widgetStream('9001', token);
    await sleep(400);
    check('stream with token → 200', ws.status() === 200);
    const rejected = await send('بدون توكن', '');
    check('message without token → 401 problem document',
      rejected.status === 401 && rejected.data.code === 'widget_token_invalid' && /problem\+json/.test(rejected.headers['content-type']));
    let st = await snap();
    check('rejected message never reached Chatwoot or Wakeelk',
      !st.cwMessages.some((m) => m.body.content === 'بدون توكن') && !st.wkSends.some((x) => customerText(x) === 'بدون توكن'));

    console.log('W3 — message → Wakeelk (SSE) → widget + Chatwoot');
    const ok = await send('مرحبا', token);
    check('message with token → 200', ok.status === 200 && ok.data.status === 'ok');
    await sleep(800);
    st = await snap();
    const first = st.wkSends[0] || {};
    check('POST /conversations/cw-9001-g0/messages', first.ext === 'cw-9001-g0', first.ext);
    check('Bearer key + Accept: text/event-stream', first.headers?.authorization === `Bearer ${BRIDGE_KEY}` && /text\/event-stream/.test(first.headers?.accept));
    check('userId cw-conv-9001 + user name/email', first.body?.userId === 'cw-conv-9001' && first.body?.user?.name === 'إياد' && first.body?.user?.email === 'eyad@example.com');
    const attrs = first.body?.user?.attributes || {};
    check('attributes: isEnrolled + courses top 3 shape',
      attrs.isEnrolled === true && attrs.enrolledCourses === 2 && attrs.progressPercent === 64 &&
      attrs.courses?.[0]?.name === 'التصميم الداخلي' && attrs.courses[0].nextLesson === 'الإضاءة', JSON.stringify(attrs));
    const firstText = String(first.body?.message?.text || '');
    check('first message text is exactly the customer text (no hidden prefix)', firstText === 'مرحبا', firstText.slice(0, 200));
    check('message sent once despite the Chatwoot echo', st.wkSends.filter((x) => customerText(x) === 'مرحبا').length === 1);
    check('reply reached the widget', ws.events.some((e) => e.content === 'رد ماجد: مرحبا'));
    check('reply written to Chatwoot as outgoing with bp_id',
      st.cwMessages.some((m) => m.body.message_type === 'outgoing' && m.body.content === 'رد ماجد: مرحبا' && m.body.content_attributes?.bp_id));
    check('context never written to Chatwoot', !st.cwMessages.some((m) => String(m.body.content || '').includes('isEnrolled')));
    check('no prefix flags persisted', !('wk_noted_gen' in st.cwAttrs) && !('wk_ctx_sig' in st.cwAttrs), JSON.stringify(st.cwAttrs));

    await send('سؤال تاني', token);
    await sleep(600);
    st = await snap();
    const second = st.wkSends.find((x) => customerText(x) === 'سؤال تاني');
    check('second message: no prefix, attributes still sent',
      second && second.body.message.text === 'سؤال تاني' && second.body.user.attributes.isEnrolled === true);
    check('metadata: welcomeShown + validated page (no query, no extra keys)',
      JSON.stringify(first.body?.metadata) === JSON.stringify({ welcomeShown: true, page: cleanPage }), JSON.stringify(first.body?.metadata));
    check('metadata is stable for the same page (no time, no ids)',
      second && JSON.stringify(second.body.metadata) === JSON.stringify(first.body.metadata));
    check('no widget token, bridge key or query string in anything sent to Wakeelk',
      !JSON.stringify(st.wkSends.map((x) => x.body)).includes(token) && !JSON.stringify(st.wkSends.map((x) => x.body)).includes(BRIDGE_KEY) &&
      !JSON.stringify(st.wkSends.map((x) => x.body)).includes('access_token'));

    console.log('W4 — [[buttons: …]] → input_select; tags never shown');
    await send('أزرار', token);
    await sleep(600);
    const btn = ws.events.find((e) => e.content_type === 'input_select' && e.content === 'تحب تختار أي مسار؟');
    check('buttons line → widget input_select with label=value items',
      btn && btn.content === 'تحب تختار أي مسار؟' && JSON.stringify(btn.content_attributes.items.map((i) => [i.title, i.value])) ===
        JSON.stringify([['مسار هندسي', 'مسار هندسي'], ['مسار إداري', 'مسار إداري']]), JSON.stringify(btn));
    st = await snap();
    check('Chatwoot got input_select', st.cwMessages.some((m) => m.body.content_type === 'input_select' && m.body.content === 'تحب تختار أي مسار؟'));

    console.log('W5 — card → cards with link + postback buttons');
    await send('كارت', token);
    await sleep(600);
    const card = ws.events.find((e) => e.content_type === 'cards');
    const item = card?.content_attributes?.items?.[0] || {};
    check('card mapped (title, subtitle without tag, image, url + postback)',
      item.title === 'دورة التصميم الداخلي' && item.description === 'أونلاين' && item.media_url === 'https://cdn.example/design.png' &&
      item.actions?.[0]?.type === 'link' && item.actions[0].uri === 'https://engosoft.com/shop/interior-design-101' &&
      item.actions?.[1]?.type === 'postback' && item.actions[1].payload === 'enroll_design', JSON.stringify(item));
    check('no [[…]] tag reached the widget', ws.events.every((e) => !JSON.stringify(e).includes('[[')));

    console.log('W6 — stream breaks mid-turn → recovered once via GET /events');
    await send('انقطاع', token);
    await sleep(1200);
    check('both messages delivered after the break',
      ws.events.filter((e) => e.content === 'الجزء الأول').length === 1 && ws.events.filter((e) => e.content === 'الجزء الثاني').length === 1);
    st = await snap();
    check('Chatwoot has each part once',
      st.cwMessages.filter((m) => m.body.content === 'الجزء الأول').length === 1 && st.cwMessages.filter((m) => m.body.content === 'الجزء الثاني').length === 1);

    console.log('W7 — idle follow-up after a course link');
    await send('عايز تفاصيل دورة', token);
    await sleep(3400);
    st = await snap();
    const nudge = 'شفت تفاصيل الدورة؟ تحب أكمل معك أو عندك أي سؤال؟ 😊';
    check('idle message reached the widget', ws.events.filter((e) => e.content === nudge).length === 1);
    check('idle message written to Chatwoot with mjd_src timeout',
      st.cwMessages.some((m) => m.body.content === nudge && m.body.message_type === 'outgoing' && m.body.content_attributes?.mjd_src === 'timeout'));
    const hook = st.timeouts.find((t) => t.lastAction === 'sent_course_link');
    check('timeout webhook body', hook && hook.source === 'Majed Timeout' && hook.name === 'إياد' && hook.email === 'eyad@example.com' &&
      'phone' in hook && /^Client: /m.test(hook.transcript) && /^Bot: /m.test(hook.transcript) && hook.transcript.split('\n').length <= 10, JSON.stringify(hook));
    check('transcript has no hidden context', hook && !hook.transcript.includes('isEnrolled'));
    await sleep(2800);
    st = await snap();
    check('fires once per idle period', st.timeouts.filter((t) => t.lastAction === 'sent_course_link').length === 1 && ws.events.filter((e) => e.content === nudge).length === 1);

    console.log('W8 — handoff (شكوى) → team, note, notify; same-turn message still delivered');
    await send('عندي شكوى', token);
    await sleep(900);
    st = await snap();
    check('status open + team 2', st.cwStatus === 'open' && st.assignments.some((a) => a.team_id === 2), JSON.stringify(st.assignments));
    const modelSummary = 'أنهى العميل دورة التصميم الداخلي منذ أسبوع ولم تصله الشهادة على بريده.';
    check('private note carries the model-written summary',
      st.cwMessages.some((m) => m.body.private && String(m.body.content).includes(modelSummary)));
    const n = st.notifications.find((x) => x.kind === 'handoff');
    check('notify: category complaint + to list + model summary', n && n.category === 'complaint' &&
      JSON.stringify(n.to) === JSON.stringify(['complaints@example.com', 'quality@example.com']) && n.summary === modelSummary, JSON.stringify(n));
    check('handoff turn message delivered to widget although Chatwoot is open',
      ws.events.some((e) => e.content === 'سيتم تحويلك الآن لفريق خدمة العملاء 🙏'));
    check('…and written to Chatwoot', st.cwMessages.some((m) => !m.body.private && m.body.content === 'سيتم تحويلك الآن لفريق خدمة العملاء 🙏'));
    check('auto-return armed', !!st.cwAttrs.mjd_handoff_at);
    const sendsBefore = st.wkSends.length;
    await send('رسالة أثناء الموظف', token);
    await sleep(500);
    st = await snap();
    check('later turns stay gated while open', st.wkSends.length === sendsBefore);

    console.log('W9 — agent gives it back (open → pending) → release');
    await axios.post(`${BRIDGE}/chatwoot/webhook`, { event: 'conversation_status_changed', id: 9001, status: 'pending' });
    state.cwStatus = 'pending';
    await sleep(400);
    st = await snap();
    check('release called for cw-9001-g0', st.wkReleases.some((x) => x.ext === 'cw-9001-g0'), JSON.stringify(st.wkReleases));
    await send('رجعت للبوت', token);
    await sleep(700);
    check('bot answers after release', ws.events.some((e) => e.content === 'رد ماجد: رجعت للبوت'));

    console.log('W9b — sales handoff without a model summary → reason without its prefix');
    await send('عايز عرض مبيعات للشركة', token);
    await sleep(900);
    st = await snap();
    const salesNote = st.cwMessages.filter((m) => m.body.private).pop();
    check('private note = reason without «مبيعات:»',
      salesNote && String(salesNote.body.content).endsWith('\nيريد عرض شركات لـ 20 موظف'), salesNote && salesNote.body.content);
    const ns = st.notifications.filter((x) => x.kind === 'handoff').pop();
    check('notify: category sales, summary without prefix, no complaint mailboxes',
      ns && ns.category === 'sales' && ns.summary === 'يريد عرض شركات لـ 20 موظف' && !('to' in ns), JSON.stringify(ns));
    await axios.post(`${BRIDGE}/chatwoot/webhook`, { event: 'conversation_status_changed', id: 9001, status: 'pending' });
    state.cwStatus = 'pending';
    await sleep(300);

    console.log('W10 — Wakeelk still handed off while Chatwoot is pending → release + resend once');
    state.wkHandedOff['cw-9001-g0'] = true;
    const releasesBefore = (await snap()).wkReleases.length;
    await send('هل أنت هنا', token);
    await sleep(900);
    st = await snap();
    check('released and resent', st.wkReleases.length === releasesBefore + 1 && st.wkSends.filter((x) => customerText(x) === 'هل أنت هنا').length === 2);
    check('reply delivered once', ws.events.filter((e) => e.content === 'رد ماجد: هل أنت هنا').length === 1);

    console.log('W11 — attachment → Wakeelk image message');
    const fd = new FormData();
    fd.append('file', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }), 'shot.png');
    fd.append('conversationId', '9001');
    fd.append('caption', 'شوف الصورة');
    fd.append('userData', '{}');
    fd.append('page', JSON.stringify({ path: '/my/courses', title: 'دوراتي' }));
    const upNo = await fetch(`${BRIDGE}/widget/upload`, { method: 'POST', body: fd });
    check('upload without token → 401', upNo.status === 401);
    const up = await fetch(`${BRIDGE}/widget/upload`, { method: 'POST', body: fd, headers: { 'X-Majed-Token': token } });
    check('upload with token → 200', up.status === 200);
    await sleep(600);
    st = await snap();
    const img = st.wkSends.find((x) => x.body?.message?.type === 'image');
    check('image message with url + caption + externalMessageId + Idempotency-Key',
      img && /\/up\/\d+\.png$/.test(img.body.message.url) && img.body.message.caption === 'شوف الصورة' &&
      /^cw-msg-\d+$/.test(img.body.externalMessageId) && /^cw-9001-m\d+$/.test(img.headers['idempotency-key']), JSON.stringify(img && img.body));
    check('upload carries the page from the multipart form as metadata',
      img && JSON.stringify(img.body.metadata) === JSON.stringify({ welcomeShown: true, page: { path: '/my/courses', title: 'دوراتي' } }), JSON.stringify(img && img.body.metadata));

    console.log('W12 — enforce: resume, history and transcript need the token');
    const created = (await snap()).cwConversations;
    const s2 = (await axios.post(`${BRIDGE}/widget/session`, { existingConversationId: '9001', name: 'x', email: 'eyad@example.com' })).data;
    check('resume without token → a NEW conversation (old one not revealed)',
      s2.conversationId !== '9001' && s2.reused === false && (await snap()).cwConversations === created + 1, JSON.stringify(s2));
    const s3 = (await axios.post(`${BRIDGE}/widget/session`, { existingConversationId: '9001' }, { headers: { 'X-Majed-Token': token } })).data;
    check('resume with token → same conversation', s3.conversationId === '9001' && s3.reused === true && s3.token === token);
    const list = (await axios.get(`${BRIDGE}/widget/conversations?ids=9001,${s2.conversationId},9003&tokens=${token},,bad`)).data;
    check('history lists only verified ids', list.conversations.length === 1 && list.conversations[0].id === '9001', JSON.stringify(list));
    const tr401 = await axios.get(`${BRIDGE}/widget/messages?conversationId=9001`, { validateStatus: () => true });
    check('transcript without token → 401', tr401.status === 401);
    const tr = await axios.get(`${BRIDGE}/widget/messages?conversationId=9001&token=${encodeURIComponent(token)}`);
    check('transcript with token (query) → 200', tr.status === 200 && tr.data.messages.length > 0);

    ws.close();
    const exited = new Promise((r) => bridge.once('exit', r));
    bridge.kill();
    await exited;

    console.log('W13 — warn mode: logs, allows; reuse-by-email bumps the Wakeelk generation');
    logs.length = 0;
    state.cwStatus = 'pending';
    bridge = startBridge({ WIDGET_AUTH: 'warn', WIDGET_SESSION_SECRET: SECRET });
    await waitForBridge();
    const w = await send('بدون توكن في وضع التحذير', '');
    await sleep(700);
    st = await snap();
    check('warn: message without token accepted', w.status === 200 && st.wkSends.some((x) => customerText(x) === 'بدون توكن في وضع التحذير'));
    check('warn: failure logged', logs.join('').includes('WIDGET-AUTH warn message conv 9001: missing token'));
    const s4 = (await axios.post(`${BRIDGE}/widget/session`, { name: 'إياد', email: 'eyad@example.com', userData })).data;
    check('reuse-by-email returns the thread + its token (migration)', s4.conversationId === '9001' && s4.reused === true && s4.token === token);
    await sleep(300);
    st = await snap();
    check('wk_gen bumped to 1', Number(st.cwAttrs.wk_gen) === 1, JSON.stringify(st.cwAttrs));
    const other = (await axios.post(`${BRIDGE}/widget/session`, { name: 'يوسف', email: 'yad@example.com', userData: {} })).data;
    check('a partly matching email never opens another person\'s conversation', other.conversationId !== '9001' && other.reused === false, JSON.stringify({ id: other.conversationId, reused: other.reused }));
    await send('بداية جديدة', token);
    await sleep(700);
    st = await snap();
    const fresh = st.wkSends.find((x) => customerText(x) === 'بداية جديدة');
    check('next message goes to cw-9001-g1 with no prefix, attributes still sent',
      fresh && fresh.ext === 'cw-9001-g1' && fresh.body.message.text === 'بداية جديدة' && fresh.body.user.attributes.isEnrolled === true);

    console.log('W14 — a status event that does not leave open does not release');
    const rel = st.wkReleases.length;
    await axios.post(`${BRIDGE}/chatwoot/webhook`, { event: 'conversation_status_changed', id: 9001, status: 'pending' });
    await sleep(200);
    check('pending → pending does not release', (await snap()).wkReleases.length === rel);

    console.log('W15 — guest: isEnrolled false once');
    const guestConv = (await axios.post(`${BRIDGE}/widget/session`, { name: '' })).data.conversationId;
    await axios.post(`${BRIDGE}/widget/message`, { conversationId: guestConv, text: 'زائر أول', userData: {} });
    await sleep(600);
    await axios.post(`${BRIDGE}/widget/message`, { conversationId: guestConv, text: 'زائر ثاني', userData: {} });
    await sleep(600);
    st = await snap();
    const g1 = st.wkSends.find((x) => customerText(x) === 'زائر أول');
    const g2 = st.wkSends.find((x) => customerText(x) === 'زائر ثاني');
    check('guest: attributes { isEnrolled: false } only, no prefix',
      g1 && g1.body.message.text === 'زائر أول' && JSON.stringify(g1.body.user.attributes) === '{"isEnrolled":false}', g1 && JSON.stringify(g1.body));
    check('guest second message: same attributes, no prefix', g2 && g2.body.message.text === 'زائر ثاني' && g2.body.user.attributes.isEnrolled === false);
    check('no welcome shown and no page → no metadata at all', g1 && !('metadata' in g1.body), g1 && JSON.stringify(g1.body.metadata));
    console.log('W16 — browser calls: private notes, one per step; the number left after a missed call');
    const notes = async () => (await snap()).cwMessages.filter((x) => x.convId === guestConv && x.body.private).map((x) => x.body.content);
    const callPost = (body, opts) => axios.post(`${BRIDGE}/widget/call`, body, { validateStatus: () => true, ...opts });
    const page = { title: 'دورة PMP', path: '/shop/pmp' };
    const before = (await snap()).wkSends.length;
    await callPost({ conversationId: guestConv, callId: 'c1', event: 'ringing', page });
    await callPost({ conversationId: guestConv, callId: 'c1', event: 'answered', ringSeconds: 4 });
    await callPost({ conversationId: guestConv, callId: 'c1', event: 'answered', ringSeconds: 4 });
    let callNotes = await notes();
    check('answered call: two private notes, a repeat adds none', callNotes.length === 2 && callNotes[0].includes('يتصل') && callNotes[0].includes('دورة PMP') && callNotes[1].includes('تم الرد'), JSON.stringify(callNotes));
    // what navigator.sendBeacon sends when the page closes
    const beacon = await callPost(JSON.stringify({ conversationId: guestConv, callId: 'c2', event: 'missed', ringSeconds: 60 }), { headers: { 'Content-Type': 'text/plain;charset=UTF-8' } });
    callNotes = await notes();
    check('missed call by beacon is recorded', beacon.status === 200 && callNotes.length === 3 && callNotes[2].includes('لم يرد أحد') && callNotes[2].includes('60 ثانية'), JSON.stringify(callNotes));
    const badEvent = await callPost({ conversationId: guestConv, callId: 'c3', event: 'رسالة من عندي' });
    check('the browser cannot write its own note text', badEvent.status === 400 && (await notes()).length === 3);
    const badContact = await axios.post(`${BRIDGE}/widget/call-contact`, { conversationId: guestConv, contact: '123' }, { validateStatus: () => true });
    check('a wrong number is refused with a code', badContact.status === 400 && badContact.data.error === 'invalid_contact');
    const left = await axios.post(`${BRIDGE}/widget/call-contact`, { conversationId: guestConv, contact: '٠٥٠١٢٣٤٥٦٧' });
    callNotes = await notes();
    check('the number is a private note', left.data.contact === '0501234567' && callNotes.length === 4 && callNotes[3].includes('0501234567'), JSON.stringify(callNotes));
    const transcript = (await axios.get(`${BRIDGE}/widget/messages?conversationId=${guestConv}`)).data;
    check('call notes never reach the visitor', !JSON.stringify(transcript).includes('0501234567') && !JSON.stringify(transcript).includes('مكالمة من الموقع'));
    check('call notes do not start an agent turn', (await snap()).wkSends.length === before);
    for (let i = 0; i < 6; i++) await axios.post(`${BRIDGE}/widget/call-contact`, { conversationId: guestConv, contact: '0501234567' }, { validateStatus: () => true });
    check('contact notes are limited per conversation', (await notes()).length === 8, String((await notes()).length));
  } catch (e) {
    fail++;
    console.error('FATAL test error:', e.response ? `${e.response.status} ${JSON.stringify(e.response.data)}` : e.stack || e.message);
  } finally {
    bridge.kill();
    mock.close();
    const leaked = logs.join('').includes(BRIDGE_KEY) || logs.join('').includes(SECRET);
    if (leaked) { fail++; console.log('  ❌ a secret appeared in the bridge logs'); } else { pass++; console.log('  ✅ no key or secret in the bridge logs'); }
    console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
