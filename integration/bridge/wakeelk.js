/**
 * Wakeelk Bridge API as Majed's "brain" (BRAIN=wakeelk).
 *
 * The bridge keeps Chatwoot as the source of truth and the widget as the customer surface;
 * only the bot behind it changes. This module holds everything Wakeelk-specific that does
 * not need the bridge's Chatwoot plumbing, so it can be unit-tested on its own:
 *
 *   - an SSE frame parser for `POST /conversations/{id}/messages` with `Accept: text/event-stream`
 *   - the HTTP client (send + one recovery phase through `GET /events?after=` + handoff release)
 *   - mapping Wakeelk bot messages into the Botpress-like payloads that index.js already renders
 *   - the `[[buttons: A | B]]` convention, handoff reason parsing, idle follow-up selection
 *   - the Odoo trainee context as `user.attributes` (agents read it as context, ADR-107)
 *
 * Contract: docs/04-contracts/bridge-api.openapi.yaml (Wakeelk repo), api version 2026-11-01.
 * The bridge key is only ever placed in the Authorization header; it is never logged.
 */

// ── SSE parsing ─────────────────────────────────────────────────────

/**
 * Incremental parser for a text/event-stream body. Feed decoded text with push(); it returns the
 * complete frames seen so far as { event, data, id }. Comments (": ping") and frames without data
 * are dropped. CRLF and CR line endings are normalised, multi-line data is joined with "\n".
 */
class SseParser {
  constructor() {
    this.buf = '';
  }

  push(text) {
    this.buf += String(text || '').replace(/\r\n?/g, '\n');
    const frames = [];
    let idx;
    while ((idx = this.buf.indexOf('\n\n')) >= 0) {
      const raw = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 2);
      const frame = parseFrame(raw);
      if (frame) frames.push(frame);
    }
    return frames;
  }

  /** Whatever is left when the stream ends without a trailing blank line. */
  flush() {
    const rest = this.buf;
    this.buf = '';
    const frame = rest.trim() ? parseFrame(rest) : null;
    return frame ? [frame] : [];
  }
}

function parseFrame(raw) {
  let event = '';
  let id = '';
  const data = [];
  for (const line of raw.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
    else if (field === 'id') id = value;
  }
  if (!data.length) return null;
  return { event, id, data: data.join('\n') };
}

/** A parsed frame → BridgeEvent object (or null when the data is not JSON). */
function frameToEvent(frame) {
  if (!frame) return null;
  let ev;
  try {
    ev = JSON.parse(frame.data);
  } catch (_) {
    return null;
  }
  if (!ev || typeof ev !== 'object') return null;
  if (!ev.type && frame.event) ev.type = frame.event;
  return ev;
}

// ── Text conventions ────────────────────────────────────────────────

const BUTTONS_LINE_RE = /^\[\[\s*buttons\s*:\s*([\s\S]*?)\s*\]\]$/i;
const MAX_BUTTONS = 8;

/**
 * The agent asks for quick-reply buttons by ending a text with a line
 * `[[buttons: A | B | C]]`. Returns the text without that line and the button labels
 * (trimmed, non-empty, at most 8). Only the LAST non-blank line counts.
 */
function parseButtonsLine(text) {
  const lines = String(text || '').split('\n');
  let last = lines.length - 1;
  while (last >= 0 && !lines[last].trim()) last--;
  if (last < 0) return { text: String(text || ''), options: [] };
  const m = lines[last].trim().match(BUTTONS_LINE_RE);
  if (!m) return { text: String(text || ''), options: [] };
  const options = m[1]
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, MAX_BUTTONS);
  return { text: lines.slice(0, last).join('\n').trimEnd(), options };
}

/** Removes any leftover `[[...]]` tag so internal markers never reach a customer. */
function stripTags(text) {
  return String(text || '')
    .replace(/\[\[[^\[\]\n]*\]\]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ── Wakeelk BotMessage → payload understood by index.js normalizeBotMessages ──

// Wakeelk page cards (ADR-093) label their link with the site's name ("engosoft.com"). On a course
// or track card the visitor should read what the button opens.
const HOST_LABEL_RE = /^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
function linkLabel(label, url) {
  const clean = stripTags(label);
  if (clean && !HOST_LABEL_RE.test(clean)) return clean;
  if (/\/training_package\//.test(url || '')) return 'تفاصيل المسار والتسجيل';
  if (/\/shop\//.test(url || '')) return 'تفاصيل الدورة والتسجيل';
  return clean || 'فتح الصفحة';
}

function cardBody(c) {
  const body = c || {};
  return {
    title: stripTags(body.title) || 'عنصر',
    subtitle: stripTags(body.subtitle),
    imageUrl: body.imageUrl || '',
    actions: (Array.isArray(body.actions) ? body.actions : [])
      .filter((a) => a && a.label && a.value)
      .map((a) => (a.type === 'url'
        ? { label: linkLabel(a.label, a.value), url: a.value }
        : { label: stripTags(a.label) || a.value, value: a.value })),
  };
}

function mapOptions(options) {
  return (Array.isArray(options) ? options : [])
    .filter((o) => o && o.label && o.value)
    .map((o) => ({ label: stripTags(o.label) || o.value, value: o.value }));
}

/**
 * Maps one Wakeelk BotMessage (TextMessage, ChoiceMessage, CardMessage, …) to the Botpress-like
 * payload the bridge already renders (input_select, cards, media, text). Returns null for
 * messages with nothing to show (empty text, custom payloads).
 */
function toBotPayload(message) {
  const p = message || {};
  switch (p.type) {
    case 'text': {
      const { text, options } = parseButtonsLine(p.text);
      const clean = stripTags(text);
      if (options.length) {
        return {
          type: 'choice',
          text: clean || 'اختار اللي يناسبك:',
          options: options.map((o) => ({ label: o, value: o })),
        };
      }
      return clean ? { type: 'text', text: clean } : null;
    }
    case 'choice':
    case 'dropdown': {
      const options = mapOptions(p.options);
      const text = stripTags(p.text);
      if (!options.length) return text ? { type: 'text', text } : null;
      return { type: 'choice', text: text || 'اختار اللي يناسبك:', options };
    }
    case 'card':
      return { type: 'card', ...cardBody(p) };
    case 'carousel': {
      const items = (Array.isArray(p.items) ? p.items : []).map(cardBody);
      return items.length ? { type: 'carousel', items } : null;
    }
    case 'image': {
      if (!p.url) return null;
      const title = stripTags(p.caption || p.alt || '');
      return title ? { type: 'image', imageUrl: p.url, title } : { type: 'image', imageUrl: p.url };
    }
    case 'file':
      if (!p.url) return null;
      return { type: 'file', fileUrl: p.url, title: p.name || 'file', mimeType: p.mime || '' };
    case 'location': {
      if (typeof p.latitude !== 'number' || typeof p.longitude !== 'number') return null;
      const label = [stripTags(p.title), stripTags(p.address)].filter(Boolean).join('\n');
      const link = `https://maps.google.com/?q=${p.latitude},${p.longitude}`;
      return { type: 'text', text: label ? `${label}\n${link}` : link };
    }
    default:
      return null; // custom and unknown payloads are bridge-specific; nothing to show
  }
}

/** Plain text of a bot message (links included) — used to choose the idle follow-up. */
function messageText(message) {
  const p = message || {};
  const parts = [];
  const add = (v) => { if (typeof v === 'string' && v.trim()) parts.push(v.trim()); };
  add(p.text);
  add(p.caption);
  add(p.title);
  add(p.subtitle);
  add(p.url);
  for (const o of Array.isArray(p.options) ? p.options : []) add(o && o.label);
  const cards = p.type === 'carousel' ? p.items : p.type === 'card' ? [p] : [];
  for (const c of Array.isArray(cards) ? cards : []) {
    if (c !== p) { add(c.title); add(c.subtitle); }
    for (const a of Array.isArray(c.actions) ? c.actions : []) { add(a && a.label); add(a && a.value); }
  }
  return parts.join('\n');
}

// ── Handoff ─────────────────────────────────────────────────────────

const HANDOFF_PREFIX_RE = /^\s*(شكوى|شكوي|complaint|مبيعات|sales|مكالمة|مكالمه|callback)\s*[:：]\s*([\s\S]*)$/i;

/**
 * The agent's handoff tool reason is shaped `شكوى: <summary>`, `مبيعات: <summary>` or
 * `مكالمة: <summary>` (the customer called from the site and no one answered).
 * Returns { category: 'complaint' | 'sales' | 'callback' | '', summary } (summary = text after the prefix,
 * or the whole reason when there is no known prefix).
 */
function parseHandoffReason(reason) {
  const text = String(reason || '').trim();
  const m = text.match(HANDOFF_PREFIX_RE);
  if (!m) return { category: '', summary: text };
  const word = m[1].toLowerCase();
  const category = word === 'مبيعات' || word === 'sales' ? 'sales'
    : /^(مكالم|callback)/.test(word) ? 'callback' : 'complaint';
  return { category, summary: m[2].trim() };
}

/**
 * What performHandoff gets from `handoff.requested.data`: the model-written `summary` when present
 * (ADR-107 §3), else the reason without its `شكوى:` / `مبيعات:` prefix. The category always comes
 * from the reason prefix.
 */
function handoffDetails(data) {
  const d = data || {};
  const { category, summary: fromReason } = parseHandoffReason(d.reason);
  const written = typeof d.summary === 'string' ? d.summary.trim() : '';
  return { category, summary: written || fromReason };
}

// ── Idle follow-up (mirrors the live Botpress Timeout flow) ─────────

const IDLE_MESSAGES = {
  course: 'شفت تفاصيل الدورة؟ تحب أكمل معك أو عندك أي سؤال؟ 😊',
  quiz: 'جاهز نكمّل موضوع جديد أو نراجع المذاكرة؟ ممكن نعمل Quiz تاني 💪',
  idle: 'هل لا تزال تحتاج مساعدة؟ أنا هنا 😊',
};

/** Picks the idle nudge from the bot's last text: { text, lastAction }. */
function idleFollowUp(lastBotText) {
  const t = String(lastBotText || '');
  if (t.includes('engosoft.com/shop/') || t.includes('engosoft.com/training_package/')) {
    return { text: IDLE_MESSAGES.course, lastAction: 'sent_course_link' };
  }
  if (t.includes('ماذا تريد بعد ذلك')) return { text: IDLE_MESSAGES.quiz, lastAction: 'quiz_done' };
  return { text: IDLE_MESSAGES.idle, lastAction: 'idle' };
}

/** Chatwoot messages → `Client: …` / `Bot: …` lines, last 10 non-private, oldest first. */
function transcriptLines(messages, max = 10) {
  return (Array.isArray(messages) ? messages : [])
    .filter((m) => m && !m.private)
    .filter((m) => [0, 1, 'incoming', 'outgoing'].includes(m.message_type))
    .map((m) => {
      const who = m.message_type === 0 || m.message_type === 'incoming' ? 'Client' : 'Bot';
      const body = String(m.content || '').replace(/#mjd-media=\w+/g, '').trim() ||
        ((m.attachments || []).length ? '[مرفق]' : '');
      return body ? `${who}: ${body}` : '';
    })
    .filter(Boolean)
    .slice(-max)
    .join('\n');
}

// ── Trainee context (Odoo) ──────────────────────────────────────────

function parseCourses(value) {
  try {
    const v = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(v) ? v : [];
  } catch (_) {
    return [];
  }
}

function firstText(...values) {
  for (const v of values) if (typeof v === 'string' && v.trim()) return v.trim();
  return '';
}

function numberOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * `user.attributes` for Wakeelk: { isEnrolled, name, email, enrolledCourses, progressPercent,
 * courses: top 3 { name, progress, remainingLessons, nextLesson } }. isEnrolled is true when the
 * trainee has enrolled_courses > 0 or a non-empty courses_json. Guests get { isEnrolled: false }.
 */
function buildAttributes(userData) {
  const d = userData || {};
  const courses = parseCourses(d.courses_json);
  const enrolled = numberOrNull(d.enrolled_courses) || 0;
  const attrs = { isEnrolled: enrolled > 0 || courses.length > 0 };
  const name = firstText(d.name, d.fullName, d.userFullName);
  const email = firstText(d.email, d.userEmail);
  if (name) attrs.name = name;
  if (email) attrs.email = email;
  if (enrolled > 0) attrs.enrolledCourses = enrolled;
  const progress = numberOrNull(d.progress_percent);
  if (progress !== null && (attrs.isEnrolled || progress > 0)) attrs.progressPercent = progress;
  if (courses.length) {
    // Only three fit: courses still being studied come before the finished ones.
    const finished = (c) => Number(c && (c.progress_percentage != null ? c.progress_percentage : c.progress)) >= 100;
    const ordered = [...courses.filter((c) => !finished(c)), ...courses.filter(finished)];
    attrs.courses = ordered.slice(0, 3).map((c) => {
      const item = { name: firstText(c && c.course_name, c && c.name) };
      const p = numberOrNull(c && (c.progress_percentage != null ? c.progress_percentage : c.progress));
      if (p !== null) item.progress = p;
      const left = numberOrNull(c && c.remaining_lessons);
      if (left !== null) item.remainingLessons = left;
      // Odoo (ai_user_context_webhook) puts it under current_position_in_course.
      const next = firstText(
        c && c.current_position_in_course && c.current_position_in_course.next_lesson_title,
        c && c.next_lesson && c.next_lesson.next_lesson_title,
        c && c.next_lesson_title
      );
      if (next) item.nextLesson = next;
      return item;
    });
  }
  return attrs;
}

// ── Message metadata (ADR-107) ──────────────────────────────────────

const PAGE_LIMITS = { path: 300, title: 200, course: 200 };

function cleanString(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * The page the customer is on, as sent by the widget: { path, title, course }, strings only,
 * length-capped, empty keys left out. `path` keeps the pathname only (anything after ? or # is
 * dropped), so no query-string token can reach the model. Accepts an object or its JSON (multipart).
 */
function sanitizePage(raw) {
  let page = raw;
  if (typeof page === 'string') {
    if (page.length > 4096) return {};
    try { page = JSON.parse(page); } catch (_) { return {}; }
  }
  if (!page || typeof page !== 'object' || Array.isArray(page)) return {};
  const out = {};
  let path = cleanString(page.path, 2048).split(/[?#]/)[0];
  if (path && !path.startsWith('/')) path = '';
  path = path.slice(0, PAGE_LIMITS.path);
  if (path) out.path = path;
  const title = cleanString(page.title, PAGE_LIMITS.title);
  if (title) out.title = title;
  const course = cleanString(page.course, PAGE_LIMITS.course);
  if (course) out.course = course;
  return out;
}

/**
 * sendMessage `metadata`: { welcomeShown: true } when the widget already greeted the customer
 * (key left out otherwise) and the current `page`. The agent reads it as context and re-reads it
 * only when it changes, so it holds no timestamps or ids — the same page gives the same object.
 * Never put a token here: the model reads everything in metadata.
 */
function buildMetadata({ welcomeShown, page, conversationUrl } = {}) {
  const meta = {};
  if (welcomeShown) meta.welcomeShown = true;
  const p = sanitizePage(page);
  if (Object.keys(p).length) meta.page = p;
  // Wakeelk's staff e-mail links here; it is kept from the model (ADR-130 §3).
  if (/^https:\/\//.test(conversationUrl || '')) meta.conversationUrl = conversationUrl;
  return meta;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** UserData for SendMessageRequest.user (invalid email/phone are left out, never sent malformed). */
function buildUser(name, userData) {
  const d = userData || {};
  const user = { name: (firstText(name, d.name, d.fullName, d.userFullName) || 'زائر').slice(0, 200) };
  const email = firstText(d.email, d.userEmail);
  if (email && EMAIL_RE.test(email)) user.email = email;
  const phone = firstText(d.phone, d.userPhone, d.mobile);
  if (phone) user.phone = phone.slice(0, 40);
  user.attributes = buildAttributes(d);
  return user;
}

// ── Ids ─────────────────────────────────────────────────────────────

/** externalConversationId for a Chatwoot conversation and its AI-context generation. */
function externalConversationId(cwConvId, gen) {
  return `cw-${cwConvId}-g${Number(gen) || 0}`;
}
function externalUserId(cwConvId) {
  return `cw-conv-${cwConvId}`;
}

// ── HTTP client ─────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Creates the Bridge API client. `fetch` is injectable for tests; production uses Node's fetch.
 * timeoutMs bounds one whole send (stream + recovery); pollMs paces the recovery polls.
 */
function createClient({ apiUrl, bridgeKey, fetch: fetchImpl, timeoutMs = 90000, pollMs = 2000, log = console } = {}) {
  const base = String(apiUrl || '').replace(/\/+$/, '');
  const doFetch = fetchImpl || ((...args) => globalThis.fetch(...args));
  const auth = () => ({ Authorization: `Bearer ${bridgeKey}` });
  const convUrl = (ext, suffix) => `${base}/conversations/${encodeURIComponent(ext)}${suffix}`;

  async function problemOf(resp) {
    try {
      const text = await resp.text();
      try {
        const j = JSON.parse(text);
        return j && typeof j === 'object' ? j : { detail: text.slice(0, 200) };
      } catch (_) {
        return { detail: text.slice(0, 200) };
      }
    } catch (_) {
      return {};
    }
  }

  /** GET /conversations/{ext}/events?after= — ordered, non-ephemeral events. */
  async function listEvents(ext, after = 0, { limit = 200, signal } = {}) {
    const resp = await doFetch(`${convUrl(ext, '/events')}?after=${Number(after) || 0}&limit=${limit}`, {
      headers: { ...auth(), Accept: 'application/json' },
      signal,
    });
    if (!resp.ok) {
      const p = await problemOf(resp);
      throw Object.assign(new Error(`wakeelk events ${resp.status} ${p.code || ''}`.trim()), { status: resp.status, problem: p });
    }
    const j = await resp.json();
    return Array.isArray(j && j.data) ? j.data : [];
  }

  /** POST /conversations/{ext}/handoff/release. Returns true when released; never throws. */
  async function release(ext, note) {
    try {
      const resp = await doFetch(convUrl(ext, '/handoff/release'), {
        method: 'POST',
        headers: { ...auth(), 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(note ? { note: String(note).slice(0, 2000) } : {}),
      });
      if (resp.ok) {
        try { await resp.arrayBuffer(); } catch (_) {}
        return true;
      }
      const p = await problemOf(resp);
      log.warn(`wakeelk release ${ext}: ${resp.status} ${p.code || ''}`.trim());
      return false;
    } catch (e) {
      log.warn(`wakeelk release ${ext} failed: ${e.message}`);
      return false;
    }
  }

  /**
   * POST /conversations/{ext}/messages with Accept: text/event-stream. Every BridgeEvent is passed
   * to `onEvent` (awaited, in order, once per event id). If the stream ends before `turn.completed`,
   * one recovery phase polls GET /events?after=<last seq> until the turn completes or the overall
   * timeout runs out. `onResponse` fires once the HTTP response headers arrive (message recorded).
   *
   * Resolves to { completed, status, handedOff, sawHandoff, timedOut, lastSeq, turnId }. handedOff
   * means the conversation was ALREADY handed off (JSON `handed_off`, a 409, or a turn that ended
   * `handed_off` without a handoff of its own) — the caller decides whether to release and resend.
   */
  async function sendMessage(ext, body, { idempotencyKey, onEvent, onResponse, afterSeq = 0 } = {}) {
    const sentAt = Date.now();
    const deadline = sentAt + timeoutMs;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const seen = new Set();
    const st = {
      completed: false, status: '', handedOff: false, sawHandoff: false, timedOut: false,
      lastSeq: Number(afterSeq) || 0, turnId: '', messages: 0,
    };
    let responded = false;
    const responseOnce = () => {
      if (responded) return;
      responded = true;
      try { if (onResponse) onResponse(); } catch (_) {}
    };

    async function handle(ev) {
      if (!ev || !ev.type) return;
      if (ev.id) {
        if (seen.has(ev.id)) return;
        seen.add(ev.id);
      }
      if (typeof ev.seq === 'number' && ev.seq > st.lastSeq) st.lastSeq = ev.seq;
      if (ev.turnId && !st.turnId) st.turnId = ev.turnId;
      if (ev.type === 'handoff.requested') st.sawHandoff = true;
      if (ev.type === 'message.created') st.messages++;
      if (ev.type === 'turn.completed') {
        st.completed = true;
        st.status = (ev.data && ev.data.status) || '';
      }
      if (onEvent) {
        try {
          await onEvent(ev);
        } catch (e) {
          log.error(`wakeelk event ${ev.type} handler failed: ${e.message}`);
        }
      }
    }

    const headers = {
      ...auth(),
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    };
    if (idempotencyKey) headers['Idempotency-Key'] = String(idempotencyKey).slice(0, 255);

    try {
      let resp;
      try {
        resp = await doFetch(convUrl(ext, '/messages'), {
          method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal,
        });
      } finally {
        responseOnce();
      }

      if (resp.status === 409) {
        const p = await problemOf(resp);
        log.warn(`wakeelk send ${ext}: 409 ${p.code || ''}`.trim());
        st.handedOff = true;
        return st;
      }
      if (!resp.ok) {
        const p = await problemOf(resp);
        throw Object.assign(new Error(`wakeelk send ${resp.status} ${p.code || ''}`.trim()), { status: resp.status, problem: p });
      }

      const type = String(resp.headers.get('content-type') || '');
      if (type.includes('application/json')) {
        const j = await resp.json();
        if (j && j.status === 'handed_off') {
          st.handedOff = true;
          return st;
        }
        for (const ev of Array.isArray(j && j.events) ? j.events : []) await handle(ev);
        if (j && j.turnId && !st.turnId) st.turnId = j.turnId;
      } else {
        const parser = new SseParser();
        const decoder = new TextDecoder();
        try {
          for await (const chunk of resp.body) {
            const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
            for (const frame of parser.push(text)) {
              await handle(frameToEvent(frame));
              if (st.completed) break;
            }
            if (st.completed) break;
          }
          if (!st.completed) for (const frame of parser.flush()) await handle(frameToEvent(frame));
        } catch (e) {
          if (ctrl.signal.aborted) st.timedOut = true;
          else log.warn(`wakeelk stream ${ext} broke: ${e.message}`);
        } finally {
          // Stop reading as soon as the turn is complete (the server ends the stream too).
          if (st.completed) ctrl.abort();
        }
      }

      // Recovery: the stream ended (or was cut) before turn.completed.
      if (!st.completed && !st.handedOff && Date.now() < deadline) {
        log.warn(`wakeelk stream ${ext} ended before turn.completed — recovering from seq ${st.lastSeq}`);
        await recover(ext, st, handle, deadline, sentAt);
      }
      if (!st.completed && Date.now() >= deadline) st.timedOut = true;
      if (st.completed && st.status === 'handed_off' && !st.sawHandoff && st.messages === 0) st.handedOff = true;
      return st;
    } finally {
      clearTimeout(timer);
    }
  }

  async function recover(ext, st, handle, deadline, sentAt) {
    // With no seq and no turn id known (e.g. right after a bridge restart) only events written
    // since this send are ours; older ones are skipped so the transcript is never replayed.
    const knewNothing = !st.lastSeq && !st.turnId;
    const notBefore = sentAt - 10000;
    while (!st.completed && Date.now() < deadline) {
      let cursor = st.lastSeq;
      try {
        for (let page = 0; page < 10 && !st.completed; page++) {
          const events = await listEvents(ext, cursor);
          for (const ev of events) {
            if (typeof ev.seq === 'number' && ev.seq > cursor) cursor = ev.seq;
            if (st.turnId && ev.turnId && ev.turnId !== st.turnId) continue; // another turn's stream delivers it
            if (knewNothing && !st.turnId && Date.parse(ev.createdAt) < notBefore) continue;
            await handle(ev);
            if (st.completed) break;
          }
          if (events.length < 200) break;
        }
      } catch (e) {
        log.warn(`wakeelk recovery ${ext}: ${e.message}`);
      }
      if (cursor > st.lastSeq) st.lastSeq = cursor;
      if (st.completed) break;
      const wait = Math.min(pollMs, deadline - Date.now());
      if (wait <= 0) break;
      await sleep(wait);
    }
  }

  return { sendMessage, listEvents, release };
}

module.exports = {
  SseParser,
  frameToEvent,
  parseButtonsLine,
  stripTags,
  toBotPayload,
  messageText,
  parseHandoffReason,
  handoffDetails,
  idleFollowUp,
  IDLE_MESSAGES,
  transcriptLines,
  buildAttributes,
  buildUser,
  sanitizePage,
  buildMetadata,
  externalConversationId,
  externalUserId,
  createClient,
};
