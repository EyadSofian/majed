/**
 * Majed Bridge — Chatwoot (API Channel) ↔ Botpress (real Chat API)
 * -----------------------------------------------------------------
 *   Custom widget ──POST /widget/message──▶ BRIDGE ──▶ Chatwoot (incoming, source of truth)
 *                                              │
 *                                              ├──▶ Botpress Chat API  (real user/conversation/message)
 *                                              │      POST {base}/{webhookId}/users | /conversations | /messages
 *                                              │      GET  {base}/{webhookId}/conversations/{id}/listen  (SSE)
 *                                              │
 *   Custom widget ◀── SSE /widget/stream ──────┤ ◀── bot replies (Botpress SSE) → written to Chatwoot outgoing
 *                                              │ ◀── human agent replies (Chatwoot inbox Webhook URL)
 *
 * Bot gating: while the Chatwoot conversation status is "open" (human handling),
 * customer messages are NOT forwarded to Botpress. Back to "pending" → bot resumes.
 *
 * Handoff (bot → human), three supported signals:
 *   1. text marker in a bot reply:  [[HANDOFF]] or [[HANDOFF:3]]  (stripped, never shown)
 *   2. Chat API custom event with payload { type|action: "handoff", team_id }
 *   3. legacy POST /botpress/webhook { conversationId, actions:[{type:"handoff",team_id}] }
 *
 * De-dup: per Chatwoot message id (widget pushes) + per Botpress message id (SSE reconnects)
 * + bridge-created incoming ids (so the Chatwoot webhook echo is never re-forwarded to the bot).
 *
 * Secrets: env vars only. Never hardcode tokens.
 */

const express = require('express');
const axios = require('axios');
const { notify } = require('./notify');
const { extractAssignee, isHumanAgentReply, Takeover } = require('./takeover');
const wakeelk = require('./wakeelk');
const widgetAuth = require('./widget-auth');
const calls = require('./calls');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');

const app = express();
app.use(express.json({ limit: '256kb' }));

// ── Uploads (widget attachments) ───────────────────────────────────
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 10);
const uploadMw = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1 },
});

// mime → Botpress payload kind ('' = rejected)
function mimeKind(mime) {
  const m = String(mime || '').toLowerCase();
  if (/^image\/(png|jpe?g|webp|gif)$/.test(m)) return 'image';
  if (/^audio\/(mpeg|mp4|ogg|wav|webm|aac|m4a)/.test(m)) return 'audio';
  if (/^video\/(mp4|webm|quicktime)$/.test(m)) return 'video';
  if (
    [
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'text/plain',
      'text/csv',
      'application/zip',
      'application/x-zip-compressed',
    ].includes(m)
  )
    return 'file';
  return '';
}

function safeFileName(name) {
  let s = String(name || 'file');
  // Some clients (busboy latin1 default) deliver UTF-8 filenames as mojibake where every
  // char is ≤ 0xFF — restore those. Names that already contain real unicode are kept as-is.
  if (/[\u0080-\u00ff]/.test(s) && !/[\u0100-\uffff]/.test(s)) {
    try {
      const utf8 = Buffer.from(s, 'latin1').toString('utf8');
      if (!utf8.includes('�')) s = utf8;
    } catch (_) {}
  }
  const base = s.split(/[\\/]/).pop();
  return base.replace(/[\x00-\x1f"'<>]/g, '').slice(0, 80) || 'file';
}

// ── Config ─────────────────────────────────────────────────────────
const config = {
  chatwootBaseUrl: (process.env.CHATWOOT_BASE_URL || '').replace(/\/$/, ''),
  chatwootAccountId: process.env.CHATWOOT_ACCOUNT_ID || '',
  chatwootApiToken: process.env.CHATWOOT_API_TOKEN || '',
  inboxIdentifier: process.env.CHATWOOT_INBOX_IDENTIFIER || '',
  inboxId: process.env.CHATWOOT_INBOX_ID || '',

  // Botpress Chat API (the REAL messaging path — requires the "Chat" integration
  // installed on the bot; its webhook id is the last segment of the integration's
  // Webhook URL: https://chat.botpress.cloud/<id>).
  botpressChatBase: (process.env.BOTPRESS_CHAT_API_BASE || 'https://chat.botpress.cloud').replace(/\/$/, ''),
  botpressChatWebhookId: process.env.BOTPRESS_CHAT_WEBHOOK_ID || '',

  // CORS — one origin or a comma-separated allowlist. A configured parent
  // domain also allows its HTTPS subdomains (e.g. engosoft.com →
  // demo.engosoft.com), which keeps staging/production Odoo hosts working.
  widgetOrigins: String(process.env.WIDGET_ORIGINS || process.env.WIDGET_ORIGIN || '*')
    .split(',').map((s) => s.trim()).filter(Boolean),

  // «نور» welcome
  welcomeEnabled: (process.env.WELCOME_ENABLED || 'true').toLowerCase() !== 'false',
  welcomeCardEnabled: (process.env.WELCOME_CARD_ENABLED || 'false').toLowerCase() === 'true',
  welcomeText:
    process.env.WELCOME_TEXT ||
    'مرحبًا 👋 أنا ماجد، مستشارك التعليمي في Engosoft. اسألني عن أي دورة أو عن تقدّمك في التعلّم.',
  // choice buttons sent right after the welcome text (values go to the bot as the user's message)
  welcomeChoicesText: process.env.WELCOME_CHOICES_TEXT || 'اختر ما يناسبك:',
  welcomeChoices: (process.env.WELCOME_CHOICES ||
    'أبحث عن دورة مناسبة لي|أسعار الدورات|مجالات التدريب المتاحة|تواصل مع فريق المبيعات')
    .split('|').map((s) => s.trim()).filter(Boolean),
  waNumber: (process.env.WA_NUMBER || '966920016295').replace(/[^\d]/g, ''),
  supportEmail: process.env.SUPPORT_EMAIL || 'aibot@engosoft.com',
  welcomeCardTitle: process.env.WELCOME_CARD_TITLE || 'تواصل مع Engosoft',

  // Auto-return-to-bot: after a handoff to a human team, if NO human agent
  // replies within autoReturnMs, the conversation is flipped back to "pending"
  // so Majed resumes. The handoff time is persisted in Chatwoot
  // custom_attributes, so a bridge restart never loses a pending return.
  autoReturnEnabled: (process.env.HANDOFF_AUTO_RETURN || 'true').toLowerCase() !== 'false',
  autoReturnMs: Math.max(1, Number(process.env.HANDOFF_TIMEOUT_MINUTES || 180)) * 60 * 1000,
  // grace window that covers Majed's own handoff-confirmation message so it is
  // never mistaken for a human agent reply.
  autoReturnGraceMs: Math.max(0, Number(process.env.HANDOFF_REPLY_GRACE_SECONDS || 120)) * 1000,
  autoReturnMessage:
    process.env.HANDOFF_RETURN_MESSAGE ||
    'آسفين على التأخير 🙏 خدمة العملاء مشغولة دلوقتي، وأنا ماجد رجعت معاك. تحب أساعدك في إيه؟',

  // Optional newsletter capture for the custom widget. The bridge stores a small
  // append-only JSONL file for phase 1, and can also forward each signup to Odoo,
  // Botpress, Zapier, or any automation endpoint later.
  subscribeEnabled: (process.env.SUBSCRIBE_ENABLED || 'true').toLowerCase() !== 'false',
  subscribeStoreFile: process.env.SUBSCRIBE_STORE_FILE || path.join(__dirname, 'data', 'subscribers.jsonl'),
  subscribeWebhookUrl: process.env.SUBSCRIBE_WEBHOOK_URL || '',
  phoneLeadWebhookUrl: process.env.PHONE_LEAD_WEBHOOK_URL || '',
  subscribeAdminToken: process.env.SUBSCRIBE_ADMIN_TOKEN || '',

  // Voice input («تسجيل صوتي»): the widget records audio, the bridge sends it to
  // Deepgram (Nova-3, Arabic) for transcription, then forwards the text to the bot
  // exactly like a typed message. The API key stays server-side only.
  deepgramApiKey: process.env.DEEPGRAM_API_KEY || '',
  deepgramModel: process.env.DEEPGRAM_MODEL || 'nova-3',
  deepgramLanguage: process.env.DEEPGRAM_LANGUAGE || 'ar',

  // Agent takeover: assigning a conversation pauses Majed even when Chatwoot
  // leaves its status as pending.
  assignPausesBot: (process.env.ASSIGN_PAUSES_BOT || 'true').toLowerCase() !== 'false',

  // Notifications are delivered by the existing n8n workflow.
  notifyWebhookUrl: process.env.NOTIFY_WEBHOOK_URL || '',
  notifyWebhookToken: process.env.NOTIFY_WEBHOOK_TOKEN || '',
  notifyOnLiveChat: (process.env.NOTIFY_ON_LIVE_CHAT || 'true').toLowerCase() !== 'false',
  notifyOnHandoff: (process.env.NOTIFY_ON_HANDOFF || 'true').toLowerCase() !== 'false',

  // Which bot answers: "botpress" (default, Chat API) or "wakeelk" (Wakeelk Bridge API).
  // Switching back is BRAIN=botpress + restart; Chatwoot and the widget do not change.
  brain: String(process.env.BRAIN || 'botpress').trim().toLowerCase() === 'wakeelk' ? 'wakeelk' : 'botpress',
  wakeelkApiUrl: (process.env.WAKEELK_API_URL || '').trim().replace(/\/+$/, ''), // includes /v1/bridge
  wakeelkBridgeKey: (process.env.WAKEELK_BRIDGE_KEY || '').trim(), // wk_bridge_… — never logged
  wakeelkHandoffTeamId: Number(process.env.WAKEELK_HANDOFF_TEAM_ID || 2) || 2,
  // Idle follow-up after the bot's last reply (Wakeelk only; Botpress runs its own Timeout flow).
  // 0 turns it off.
  wakeelkIdleMs: minutesToMs(process.env.WAKEELK_TIMEOUT_MINUTES, 3),
  // No default: the n8n webhook is unauthenticated, so its address is a secret kept in env only.
  // Empty = the idle follow-up is still sent to the customer, but no lead is posted.
  timeoutWebhookUrl: (process.env.MAJED_TIMEOUT_WEBHOOK_URL || '').trim(),
  // Complaint handoffs also go to these mailboxes through the n8n notification (`to`).
  complaintNotifyEmails: splitList(process.env.COMPLAINT_NOTIFY_EMAILS),
  callbackNotifyEmails: splitList(process.env.CALLBACK_NOTIFY_EMAILS),

  // Widget conversation tokens (see widget-auth.js). off | warn | enforce; default off.
  widgetAuthMode: widgetAuth.normalizeMode(process.env.WIDGET_AUTH),
  widgetSessionSecret: process.env.WIDGET_SESSION_SECRET || '',
};

function minutesToMs(raw, fallback) {
  const n = raw === undefined || String(raw).trim() === '' ? fallback : Number(raw);
  return Math.max(0, Number.isFinite(n) ? n : fallback) * 60 * 1000;
}

if (String(process.env.BRAIN || '').trim() && !['botpress', 'wakeelk'].includes(String(process.env.BRAIN).trim().toLowerCase())) {
  console.warn(`⚠ BRAIN="${process.env.BRAIN}" is not botpress or wakeelk — using botpress.`);
}

// Legacy var: if someone still sets BOTPRESS_WEBHOOK_URL, try to salvage a chat id
// from a chat.botpress.cloud URL — and warn loudly if it points at the wrong product.
if (!config.botpressChatWebhookId && process.env.BOTPRESS_WEBHOOK_URL) {
  const legacy = process.env.BOTPRESS_WEBHOOK_URL;
  const m = legacy.match(/chat\.botpress\.cloud\/([\w-]+)/);
  if (m) {
    config.botpressChatWebhookId = m[1];
    console.warn('Using BOTPRESS_CHAT_WEBHOOK_ID extracted from legacy BOTPRESS_WEBHOOK_URL.');
  } else if (/webhook\.botpress\.cloud/.test(legacy)) {
    console.warn(
      '⚠ BOTPRESS_WEBHOOK_URL points to webhook.botpress.cloud (Webhook integration). ' +
        'That is NOT the Chat API. Install the "Chat" integration on the bot and set ' +
        'BOTPRESS_CHAT_WEBHOOK_ID to the id from https://chat.botpress.cloud/<id>.'
    );
  }
}

let resolvedInboxId = config.inboxId ? String(config.inboxId) : '';

// ── tiny LRU set (bounded de-dup memory) ───────────────────────────
function lruSet(max) {
  const set = new Set();
  return {
    has: (k) => set.has(k),
    add(k) {
      if (set.has(k)) return;
      set.add(k);
      if (set.size > max) set.delete(set.values().next().value);
    },
  };
}

// ── CORS ───────────────────────────────────────────────────────────
function allowedWidgetOrigin(origin) {
  if (!origin) return '';
  if (config.widgetOrigins.includes('*')) return '*';
  let requested;
  try { requested = new URL(origin); } catch (_) { return ''; }
  for (const value of config.widgetOrigins) {
    let allowed;
    try { allowed = new URL(value); } catch (_) { continue; }
    if (requested.origin === allowed.origin) return origin;
    const isHttpsSubdomain = requested.protocol === allowed.protocol &&
      allowed.protocol === 'https:' &&
      requested.hostname.endsWith(`.${allowed.hostname}`);
    if (isHttpsSubdomain) return origin;
  }
  return '';
}
app.use((req, res, next) => {
  const origin = allowedWidgetOrigin(req.headers.origin);
  if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Majed-Token');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── Widget conversation tokens ─────────────────────────────────────
// The widget sends its token as X-Majed-Token (fetch) or ?token= (EventSource).
const WIDGET_AUTH_EFFECTIVE = widgetAuth.effectiveMode(config.widgetAuthMode, config.widgetSessionSecret);
if (WIDGET_AUTH_EFFECTIVE !== config.widgetAuthMode) {
  console.warn(`⚠ WIDGET_AUTH=${config.widgetAuthMode} needs WIDGET_SESSION_SECRET — widget tokens are NOT checked.`);
}

function widgetTokenOf(req) {
  return String(req.get('x-majed-token') || req.query?.token || '').trim();
}

// Token to hand back to the widget; empty object when no secret is set (response unchanged).
function widgetTokenField(conversationId) {
  const token = widgetAuth.signToken(config.widgetSessionSecret, cleanId(conversationId));
  return token ? { token } : {};
}

// true = go on; false = a 401 problem document was sent (enforce mode only).
function widgetAuthorized(req, res, conversationId, route) {
  const id = cleanId(conversationId);
  const token = widgetTokenOf(req);
  const d = widgetAuth.decide(config.widgetAuthMode, config.widgetSessionSecret, id, token);
  if (d.log) {
    console.warn(`WIDGET-AUTH ${d.allow ? 'warn' : 'reject'} ${route} conv ${id || '?'}: ${token ? 'invalid' : 'missing'} token`);
  }
  if (d.allow) return true;
  res.status(401).type('application/problem+json').json(widgetAuth.problem());
  return false;
}

// «نور» widget static files: GET /majed-widget.js , /majed-avatar.png
// Content hashes (computed once at boot) drive cache busting: the widget requests
// /majed-avatar.png?v=<hash> which is safe to cache for a year, while the bare
// URLs always revalidate so a redeploy is picked up immediately.
const PUBLIC_DIR = path.join(__dirname, 'public');
function fileSha256(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch (_) {
    return '';
  }
}
const AVATAR_SHA = fileSha256(path.join(PUBLIC_DIR, 'majed-avatar.png'));
const WIDGET_SHA = fileSha256(path.join(PUBLIC_DIR, 'majed-widget.js'));

// ── «نور» widget server-side config (env-controlled) ───────────────
// Injected as `window.MajedServerConfig = {...}` at the top of the served
// majed-widget.js, so teaser text / promo code / targeting can be changed
// from Railway env vars WITHOUT editing code or touching Odoo.
// Priority in the widget: MajedConfig (Odoo page) > MajedServerConfig (here) > built-in defaults.
function splitList(v) {
  return String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
}
function buildWidgetServerConfig() {
  const cfg = {};
  // full teasers override (advanced): a JSON array, same shape as MajedConfig.teasers
  if (process.env.MAJED_TEASERS_JSON) {
    try {
      const arr = JSON.parse(process.env.MAJED_TEASERS_JSON);
      if (Array.isArray(arr) && arr.length) cfg.teasers = arr;
    } catch (_) {
      console.warn('⚠ MAJED_TEASERS_JSON is not valid JSON — ignored.');
    }
  }
  if (process.env.MAJED_PROMO_CODE) cfg.promoCode = process.env.MAJED_PROMO_CODE;
  if (process.env.MAJED_COURSE_URL) cfg.courseUrl = process.env.MAJED_COURSE_URL;
  if (process.env.MAJED_SHOP_URL) cfg.shopUrl = process.env.MAJED_SHOP_URL;
  // contact buttons in the widget (WhatsApp + email) — Railway wins over the Odoo page values
  if (process.env.WA_NUMBER) cfg.waNumber = process.env.WA_NUMBER;
  if (process.env.SUPPORT_EMAIL) cfg.supportEmail = process.env.SUPPORT_EMAIL;
  // from where to read the course name for {{course}} (CSS selector)
  if (process.env.MAJED_COURSE_NAME_SELECTOR) cfg.courseNameSelector = process.env.MAJED_COURSE_NAME_SELECTOR;
  // granular knobs for the course-page teaser (used when MAJED_TEASERS_JSON is not set)
  const course = {};
  if (process.env.MAJED_COURSE_TEASER_HTML) course.html = process.env.MAJED_COURSE_TEASER_HTML;
  if (process.env.MAJED_COURSE_TEASER_MSG) course.botMessage = process.env.MAJED_COURSE_TEASER_MSG;
  if (process.env.MAJED_COURSE_TEASER_LABEL) course.botMessageLabel = process.env.MAJED_COURSE_TEASER_LABEL;
  if (process.env.MAJED_COURSE_CODE_LABEL) course.codeLabel = process.env.MAJED_COURSE_CODE_LABEL;
  // per-teaser code vars are passed even when empty: an empty value hides that teaser's code button
  if (process.env.MAJED_COURSE_CODE !== undefined) course.code = process.env.MAJED_COURSE_CODE;
  if (process.env.MAJED_COURSE_SHOWON) course.showOn = splitList(process.env.MAJED_COURSE_SHOWON);
  if (process.env.MAJED_COURSE_SHOWON_SELECTOR) course.showOnSelector = process.env.MAJED_COURSE_SHOWON_SELECTOR;
  if (process.env.MAJED_COURSE_EXCLUDE_ON) course.excludeOn = splitList(process.env.MAJED_COURSE_EXCLUDE_ON);
  if (Object.keys(course).length) cfg.courseTeaser = course;
  // granular knobs for the catalog (/shop listing) teaser — the general «help me choose» message
  const shop = {};
  if (process.env.MAJED_SHOP_TEASER_HTML) shop.html = process.env.MAJED_SHOP_TEASER_HTML;
  if (process.env.MAJED_SHOP_TEASER_MSG) shop.botMessage = process.env.MAJED_SHOP_TEASER_MSG;
  if (process.env.MAJED_SHOP_TEASER_LABEL) shop.botMessageLabel = process.env.MAJED_SHOP_TEASER_LABEL;
  if (process.env.MAJED_SHOP_CODE_LABEL) shop.codeLabel = process.env.MAJED_SHOP_CODE_LABEL;
  if (process.env.MAJED_SHOP_CODE !== undefined) shop.code = process.env.MAJED_SHOP_CODE;
  if (process.env.MAJED_SHOP_SHOWON) shop.showOn = splitList(process.env.MAJED_SHOP_SHOWON);
  if (process.env.MAJED_SHOP_EXCLUDE_SELECTOR) shop.excludeOnSelector = process.env.MAJED_SHOP_EXCLUDE_SELECTOR;
  if (process.env.MAJED_SHOP_EXCLUDE_ON) shop.excludeOn = splitList(process.env.MAJED_SHOP_EXCLUDE_ON);
  if (Object.keys(shop).length) cfg.shopTeaser = shop;
  // per-page contextual teasers (signup / login / cart / payment / company-requests).
  // Each can be tuned from Railway env without editing code; same shape as courseTeaser.
  function pageTeaser(prefix) {
    const t = {};
    if (process.env[`${prefix}_HTML`]) t.html = process.env[`${prefix}_HTML`];
    if (process.env[`${prefix}_MSG`]) t.botMessage = process.env[`${prefix}_MSG`];
    if (process.env[`${prefix}_LABEL`]) t.botMessageLabel = process.env[`${prefix}_LABEL`];
    if (process.env[`${prefix}_SHOWON`]) t.showOn = splitList(process.env[`${prefix}_SHOWON`]);
    if (process.env[`${prefix}_CODE`] !== undefined) t.code = process.env[`${prefix}_CODE`];
    if (process.env[`${prefix}_CODE_LABEL`]) t.codeLabel = process.env[`${prefix}_CODE_LABEL`];
    return Object.keys(t).length ? t : null;
  }
  const signup = pageTeaser('MAJED_SIGNUP_TEASER');
  if (signup) cfg.signupTeaser = signup;
  const login = pageTeaser('MAJED_LOGIN_TEASER');
  if (login) cfg.loginTeaser = login;
  const cart = pageTeaser('MAJED_CART_TEASER');
  if (cart) cfg.cartTeaser = cart;
  const payment = pageTeaser('MAJED_PAYMENT_TEASER');
  if (payment) cfg.paymentTeaser = payment;
  const company = pageTeaser('MAJED_COMPANY_TEASER');
  if (company) cfg.companyTeaser = company;
  const about = pageTeaser('MAJED_ABOUT_TEASER');
  if (about) cfg.aboutTeaser = about;
  // browser phone call (Yeastar web trunk): the popup, the header button and the contact button.
  // No MAJED_CALL_CODE → no call UI at all. The code reaches every visitor's browser (it is the id in
  // the web-trunk link, not an API key), but this repo is public, so it lives in the environment only.
  // MAJED_CALL_ENABLED=false hides everything; MAJED_CALL_POPUP=false keeps the in-chat buttons only.
  const callCode = (process.env.MAJED_CALL_CODE || '').trim();
  if (callCode && (process.env.MAJED_CALL_ENABLED || 'true').toLowerCase() !== 'false') {
    cfg.call = {
      pbx: (process.env.MAJED_CALL_PBX_URL || 'https://engosoft-pbx.ras.yeastar.com').trim().replace(/\/+$/, ''),
      code: callCode,
      popup: (process.env.MAJED_CALL_POPUP || 'true').toLowerCase() !== 'false',
    };
  }
  // voice input toggle — only advertise the mic button when a Deepgram key is set.
  if (config.deepgramApiKey) cfg.voice = true;
  return cfg;
}
const WIDGET_SERVER_CONFIG = buildWidgetServerConfig();
const WIDGET_CONFIG_PREFIX = 'window.MajedServerConfig=' + JSON.stringify(WIDGET_SERVER_CONFIG) + ';\n';

app.get('/majed-avatar.png', (req, res) => {
  // versioned URL → immutable; bare URL → always revalidate (304 when unchanged)
  res.setHeader('Cache-Control', req.query.v ? 'public, max-age=31536000, immutable' : 'no-cache');
  if (AVATAR_SHA) res.setHeader('X-Majed-Avatar-Sha', AVATAR_SHA.slice(0, 16));
  res.sendFile(path.join(PUBLIC_DIR, 'majed-avatar.png'));
});
app.get('/majed-cutout.webp', (req, res) => {
  res.setHeader('Cache-Control', req.query.v ? 'public, max-age=31536000, immutable' : 'no-cache');
  res.sendFile(path.join(PUBLIC_DIR, 'majed-cutout.webp'));
});
app.get('/majed-widget.js', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache'); // always revalidate so a redeploy is picked up immediately
  if (WIDGET_SHA) res.setHeader('X-Majed-Widget-Sha', WIDGET_SHA.slice(0, 16));
  res.type('application/javascript');
  let src = '';
  try { src = fs.readFileSync(path.join(PUBLIC_DIR, 'majed-widget.js'), 'utf8'); } catch (_) {}
  res.send(WIDGET_CONFIG_PREFIX + src);
});
app.use(express.static(PUBLIC_DIR));

// ── Chatwoot Application API ───────────────────────────────────────
function cwHeaders() {
  return { 'Content-Type': 'application/json', api_access_token: config.chatwootApiToken };
}
function cwUrl(suffix) {
  return `${config.chatwootBaseUrl}/api/v1/accounts/${config.chatwootAccountId}/${suffix}`;
}

function cleanId(value) {
  const m = String(value || '').match(/\d+/);
  return m ? m[0] : '';
}

async function resolveInboxId() {
  if (resolvedInboxId) return resolvedInboxId;
  const { data } = await axios.get(cwUrl('inboxes'), { headers: cwHeaders(), timeout: 15000 });
  const list = data?.payload || [];
  const match =
    list.find((i) => config.inboxIdentifier && i.inbox_identifier === config.inboxIdentifier) ||
    list.find((i) => i.channel_type === 'Channel::Api');
  if (!match) throw new Error('Could not resolve API inbox id — check CHATWOOT_INBOX_IDENTIFIER');
  resolvedInboxId = String(match.id);
  console.log(`Resolved inbox id = ${resolvedInboxId} (${match.name})`);
  return resolvedInboxId;
}

// Chatwoot enforces unique email per account → retry without the email field on failure
// (email stays visible inside custom_attributes). Guarantees sessions never 500 on duplicates.
async function cwCreateContact({ name, email, customAttributes }) {
  const inboxId = await resolveInboxId();

  async function create(withEmailField) {
    const attrs = Object.assign({}, customAttributes || {});
    if (email) attrs.email = email;
    const body = { inbox_id: Number(inboxId), name: name || 'زائر', custom_attributes: attrs };
    if (withEmailField && email) body.email = email;
    const { data } = await axios.post(cwUrl('contacts'), body, { headers: cwHeaders(), timeout: 15000 });
    return data;
  }

  let data;
  try {
    data = await create(true);
  } catch (err) {
    console.warn('contact create with email failed (', err.response?.status, ') — retry without email');
    data = await create(false);
  }

  const payload = data?.payload || data;
  const contact = payload?.contact || payload;
  const sourceId =
    payload?.contact_inbox?.source_id ||
    contact?.contact_inboxes?.[0]?.source_id ||
    contact?.contact_inbox?.source_id;
  if (!sourceId) throw new Error('No source_id returned from contact creation');
  return { contactId: contact.id, sourceId };
}

async function cwCreateConversation(sourceId) {
  const inboxId = await resolveInboxId();
  const { data } = await axios.post(
    cwUrl('conversations'),
    { source_id: sourceId, inbox_id: Number(inboxId) },
    { headers: cwHeaders(), timeout: 15000 }
  );
  return String(data.id);
}

async function tryReuseConversation(convId) {
  const id = cleanId(convId);
  if (!id) return null;
  try {
    const conv = await cwGetConversation(id);
    const status = conv?.status || conv?.payload?.status || 'pending';
    if (status === 'resolved') {
      // Reopen so the bot can respond again (user picked this from history)
      await cwSetStatus(id, 'pending');
      convStatus.set(id, 'pending');
      return { conversationId: id, status: 'pending' };
    }
    convStatus.set(id, status);
    return { conversationId: id, status };
  } catch (e) {
    console.warn('conversation reuse failed:', e.response?.status || e.message);
    return null;
  }
}

// Find the most-recent Chatwoot conversation for a contact identified by email.
// Used by /widget/session to reuse the same Chatwoot thread when the user starts
// a "new conversation" in the widget (so agents see one unified thread per trainee).
async function findContactConversation(email) {
  if (!email) return null;
  try {
    const inboxId = await resolveInboxId();
    const { data } = await axios.get(
      `${config.chatwootBaseUrl}/api/v1/accounts/${config.chatwootAccountId}/contacts/search`,
      {
        params: { q: email, include_contacts: true, page: 1 },
        headers: cwHeaders(),
        timeout: 10000
      }
    );
    const contacts = data?.payload?.contacts || [];
    // Exact match only: Chatwoot's search is partial, and another person's contact would hand over
    // their conversation.
    const wanted = String(email).trim().toLowerCase();
    const contact = contacts.find((c) => String(c.email || '').trim().toLowerCase() === wanted);
    if (!contact) return null;

    const { data: cd } = await axios.get(
      cwUrl(`contacts/${contact.id}/conversations`),
      { headers: cwHeaders(), timeout: 10000 }
    );
    const conversations = (cd?.payload || [])
      .filter((c) => String(c.inbox_id) === String(inboxId))
      .sort((a, b) => (b.created_at || 0) - (a.created_at || 0));

    if (!conversations.length) return null;
    const latest = conversations[0];
    return { conversationId: String(latest.id), status: latest.status };
  } catch (e) {
    console.warn('findContactConversation failed:', e.response?.status || e.message);
    return null;
  }
}

async function cwSendMessage(convId, { content, messageType, contentType, contentAttributes, isPrivate }) {
  const body = { content: content || '', message_type: messageType || 'outgoing', private: !!isPrivate };
  if (contentType && contentType !== 'text') body.content_type = contentType;
  // Plain-text messages carry attributes too (bp_id / mjd_src), so the webhook echo can be
  // recognised as bridge-authored instead of a human agent reply.
  if (body.content_type || (contentAttributes && Object.keys(contentAttributes).length)) {
    body.content_attributes = contentAttributes || {};
  }
  const { data } = await axios.post(cwUrl(`conversations/${convId}/messages`), body, {
    headers: cwHeaders(),
    timeout: 15000,
  });
  return data; // { id, content, ... }
}

// Multipart message with attachment (native fetch/FormData — axios JSON path can't do files).
async function cwSendAttachmentMessage(convId, { buffer, mime, filename, caption }) {
  const fd = new FormData();
  fd.append('message_type', 'incoming');
  if (caption) fd.append('content', caption);
  fd.append('attachments[]', new Blob([buffer], { type: mime }), filename);
  const resp = await fetch(cwUrl(`conversations/${convId}/messages`), {
    method: 'POST',
    headers: { api_access_token: config.chatwootApiToken },
    body: fd,
  });
  if (!resp.ok) throw new Error(`chatwoot attachment upload failed: ${resp.status}`);
  return resp.json(); // { id, content, attachments: [{ file_type, data_url, thumb_url, file_size }] }
}

async function cwGetConversation(convId) {
  const { data } = await axios.get(cwUrl(`conversations/${convId}`), { headers: cwHeaders(), timeout: 15000 });
  return data;
}

async function cwListMessages(convId, before) {
  const url = cwUrl(`conversations/${convId}/messages`) + (before ? `?before=${before}` : '');
  const { data } = await axios.get(url, { headers: cwHeaders(), timeout: 15000 });
  return data?.payload || [];
}

async function cwSetConversationAttrs(convId, attrs) {
  let current = {};
  try {
    const conv = await cwGetConversation(convId);
    current = conv?.custom_attributes || conv?.payload?.custom_attributes || {};
  } catch (_) {}
  await axios.post(
    cwUrl(`conversations/${convId}/custom_attributes`),
    { custom_attributes: { ...current, ...(attrs || {}) } },
    { headers: cwHeaders(), timeout: 15000 }
  );
}

async function cwSetStatus(convId, status) {
  await axios.post(cwUrl(`conversations/${convId}/toggle_status`), { status }, { headers: cwHeaders(), timeout: 15000 });
}
async function cwAssign(convId, { team_id, assignee_id }) {
  const body = {};
  if (assignee_id) body.assignee_id = assignee_id;
  if (team_id) body.team_id = team_id;
  if (!Object.keys(body).length) return;
  await axios.post(cwUrl(`conversations/${convId}/assignments`), body, { headers: cwHeaders(), timeout: 15000 });
}
async function cwUnassignAgent(convId) {
  await axios.post(cwUrl(`conversations/${convId}/assignments`), { assignee_id: null }, { headers: cwHeaders(), timeout: 15000 });
}

// ── «نور» welcome card ─────────────────────────────────────────────
function welcomeCard() {
  return {
    content: 'طرق التواصل المباشر:',
    contentType: 'cards',
    contentAttributes: {
      mjd_src: 'welcome',
      items: [
        {
          title: config.welcomeCardTitle,
          description: 'اختر الوسيلة اللي تناسبك',
          actions: [
            { type: 'link', text: '💬 واتساب', uri: `https://wa.me/${config.waNumber}` },
            { type: 'link', text: '✉️ إيميل', uri: `mailto:${config.supportEmail}` },
            { type: 'postback', text: '🎙️ ماجد فويس (قريبًا)', payload: 'voice_soon' },
          ],
        },
      ],
    },
    messageType: 'outgoing',
  };
}

// ── Newsletter subscribers (soft opt-in from the widget) ─────────────────────
function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/i.test(String(email || '').trim());
}

// «أضف رقمك» on the ringing call screen: a phone number only, not an e-mail.
function cleanPhone(phone) {
  const contact = calls.normalizeContact(phone);
  return contact.includes('@') ? '' : contact;
}

function subscriberStoreReady() {
  const dir = path.dirname(config.subscribeStoreFile);
  fs.mkdirSync(dir, { recursive: true });
}

function normalizeSubscriber(row) {
  const email = String(row.email || '').trim().toLowerCase();
  return {
    email,
    phone: cleanPhone(row.phone),
    name: String(row.name || '').trim(),
    source: String(row.source || 'widget').trim(),
    conversationId: cleanId(row.conversationId),
    createdAt: row.createdAt || new Date().toISOString(),
    userAgent: String(row.userAgent || '').slice(0, 200),
    ip: String(row.ip || '').slice(0, 80),
  };
}

function readSubscribers() {
  try {
    if (!fs.existsSync(config.subscribeStoreFile)) return [];
    const latest = new Map();
    const lines = fs.readFileSync(config.subscribeStoreFile, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      try {
        const row = normalizeSubscriber(JSON.parse(line));
        if (row.email || row.phone) latest.set(row.email || row.phone, row);
      } catch (_) {}
    }
    return [...latest.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  } catch (e) {
    console.warn('readSubscribers failed:', e.message);
    return [];
  }
}

function saveSubscriber(row) {
  const normalized = normalizeSubscriber(row);
  subscriberStoreReady();
  fs.appendFileSync(config.subscribeStoreFile, JSON.stringify(normalized) + '\n', 'utf8');
  return normalized;
}

async function forwardSubscriber(row) {
  // Phone rows have no email, so they never go to the e-mail list's workflow.
  const url = row.email ? config.subscribeWebhookUrl : config.phoneLeadWebhookUrl;
  if (!url) return;
  try {
    await axios.post(url, row, { timeout: 10000 });
  } catch (e) {
    console.warn('subscriber webhook failed:', e.response?.status || e.message);
  }
}

function subscriberAdminAllowed(req) {
  if (!config.subscribeAdminToken) return false;
  const token = req.get('x-admin-token') || req.query.token;
  if (!token) return false;
  const a = Buffer.from(String(token));
  const b = Buffer.from(String(config.subscribeAdminToken));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function csvCell(value) {
  const s = String(value == null ? '' : value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function subscribersCsv(rows) {
  const head = ['email', 'phone', 'name', 'source', 'conversationId', 'createdAt'];
  return [head.join(',')]
    .concat(rows.map((r) => head.map((k) => csvCell(r[k])).join(',')))
    .join('\n');
}

function widgetSubscribeConfig() {
  return { enabled: config.subscribeEnabled };
}

function subscribersHtml(rows, token) {
  const escHtml = (v) => String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const trs = rows.map((r) => `
    <tr>
      <td>${escHtml(r.email)}</td>
      <td dir="ltr">${escHtml(r.phone)}</td>
      <td>${escHtml(r.name || 'زائر')}</td>
      <td>${escHtml(r.source)}</td>
      <td>${escHtml(r.conversationId)}</td>
      <td>${escHtml(r.createdAt)}</td>
    </tr>`).join('');
  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>مشتركو ماجد</title>
  <style>
    body{font-family:system-ui,"Segoe UI",Tahoma,sans-serif;margin:0;background:#f7f8fc;color:#171b2e}
    main{max-width:1040px;margin:40px auto;padding:0 18px}
    h1{font-size:24px;margin:0 0 8px}
    p{color:#667085;margin:0 0 22px;line-height:1.6}
    a{color:#6847ff;font-weight:700}
    table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e6e8f0;border-radius:12px;overflow:hidden}
    th,td{padding:12px 14px;border-bottom:1px solid #edf0f5;text-align:right;font-size:14px}
    th{background:#f1f3f8;color:#344054}
    tr:last-child td{border-bottom:0}
    .empty{background:#fff;border:1px solid #e6e8f0;border-radius:12px;padding:28px;text-align:center;color:#667085}
  </style>
</head>
<body>
  <main>
    <h1>مشتركو تحديثات ماجد</h1>
    <p>${rows.length} مشترك. للتصدير افتح <a href="./subscribers.csv?token=${encodeURIComponent(token || '')}">CSV</a>.</p>
    ${rows.length ? `<table><thead><tr><th>الإيميل</th><th>الجوال</th><th>الاسم</th><th>المصدر</th><th>المحادثة</th><th>وقت الاشتراك</th></tr></thead><tbody>${trs}</tbody></table>` : '<div class="empty">لا توجد اشتراكات بعد.</div>'}
  </main>
</body>
</html>`;
}

// ── widget SSE registry + de-dup ───────────────────────────────────
const sseClients = new Map(); // cwConvId -> Set<res>
const pushedIds = lruSet(5000); // chatwoot message ids already delivered to widget
const bridgeIncomingIds = lruSet(5000); // incoming cw msg ids the bridge itself created (skip webhook echo)
const bridgeIncomingEchoes = new Map(); // short-lived conv+content keys for Chatwoot echo skip
const welcomedConvs = new Set();

function echoKey(convId, content) {
  return `${convId}:${String(content || '').trim()}`;
}

function markBridgeIncoming(convId, msg, content) {
  if (msg?.id != null) bridgeIncomingIds.add(`cw-${msg.id}`);
  bridgeIncomingEchoes.set(echoKey(convId, content), Date.now() + 30000);
}

function isBridgeIncomingEcho(convId, msg) {
  if (msg?.id != null && bridgeIncomingIds.has(`cw-${msg.id}`)) return true;
  const key = echoKey(convId, msg?.content);
  const until = bridgeIncomingEchoes.get(key);
  if (!until) return false;
  if (until < Date.now()) {
    bridgeIncomingEchoes.delete(key);
    return false;
  }
  bridgeIncomingEchoes.delete(key);
  return true;
}

// Bot replies the bridge already pushed LIVE to the widget (before the Chatwoot write).
// The Chatwoot message_created webhook will echo the same outgoing message back; we skip
// that echo so the widget doesn't render the bot reply twice. Consume-on-match (one echo
// per live push) so a genuinely repeated bot line still shows.
const bridgeOutgoingEchoes = new Map(); // key -> expiry
function outgoingEchoKey(convId, content, attrs) {
  const c = String(content || '').trim();
  if (c) return `${convId}:t:${c}`;
  const a = attrs || {};
  return `${convId}:m:${a.url || a.image_url || ''}`;
}
function markBridgeOutgoing(convId, content, attrs) {
  bridgeOutgoingEchoes.set(outgoingEchoKey(convId, content, attrs), Date.now() + 30000);
}
function isBridgeOutgoingEcho(convId, content, attrs) {
  const key = outgoingEchoKey(convId, content, attrs);
  const until = bridgeOutgoingEchoes.get(key);
  if (until == null) return false;
  bridgeOutgoingEchoes.delete(key); // consume — one echo per live push
  return until >= Date.now();
}

function mapAttachments(list) {
  return (Array.isArray(list) ? list : []).map((a) => ({
    file_type: a.file_type || 'file',
    data_url: a.data_url || '',
    thumb_url: a.thumb_url || '',
    file_size: a.file_size || 0,
  }));
}

function parseObject(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  return {};
}

function cleanUrl(raw) {
  let url = String(raw || '').trim();
  while (/[)\]}>.,;!?،؛]/.test(url.slice(-1))) url = url.slice(0, -1);
  return url;
}

// «#mjd-media=image» is the bridge's own marker: appended to media URLs stored in
// Chatwoot text so the kind survives transcript reloads (fragments never reach servers).
const MJD_MEDIA_TAG = /#mjd-media=(image|video|audio|voice|file)\b/i;

function stripMediaTag(url) {
  return String(url || '').replace(MJD_MEDIA_TAG, '').replace(/#$/, '');
}

function mediaKindFromUrl(url) {
  const tagged = String(url || '').match(MJD_MEDIA_TAG);
  if (tagged) {
    const kind = tagged[1].toLowerCase();
    return kind === 'voice' ? 'audio' : kind;
  }
  const base = String(url || '').split(/[?#]/)[0].toLowerCase();
  if (/\.(png|jpe?g|webp|gif|svg)$/.test(base)) return 'image';
  if (/\.(mp4|webm|mov|m4v)$/.test(base)) return 'video';
  if (/\.(mp3|m4a|aac|ogg|oga|wav|webm)$/.test(base)) return 'audio';
  if (/\.(pdf|docx?|xlsx?|pptx?|txt|csv|zip)$/.test(base)) return 'file';
  // Botpress CDN uploads are often extension-less — assume image (the widget
  // degrades to a link chip on load error, so a wrong guess never breaks).
  if (/^https?:\/\/[^/]*\bbpcontent\.cloud\//i.test(base) || /^https?:\/\/files\.botpress\.cloud\//i.test(base)) return 'image';
  return '';
}

function mediaTitleFromUrl(url, kind) {
  try {
    const name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    return name || (kind === 'image' ? 'image' : kind || 'file');
  } catch (_) {
    return kind === 'image' ? 'image' : kind || 'file';
  }
}

function detectMediaInText(text) {
  const body = String(text || '');
  const urls = body.match(/https?:\/\/[^\s<>"']+/g) || [];
  for (const raw of urls) {
    const url = cleanUrl(raw);
    const kind = mediaKindFromUrl(url);
    if (!kind) continue;
    let caption = body.replace(raw, '').replace(url, '').trim();
    caption = caption
      .replace(/!\[[^\]]*]\(\s*\)/g, '')
      .replace(/\[[^\]]*]\(\s*\)/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    const captionAsTitle = caption && caption.length <= 80 && !caption.includes('\n');
    const cleanedUrl = stripMediaTag(url);
    return {
      kind,
      url: cleanedUrl,
      caption: captionAsTitle ? '' : caption,
      title: captionAsTitle ? caption : mediaTitleFromUrl(cleanedUrl, kind),
    };
  }
  return null;
}

function stripMediaUrlFromText(text, url) {
  let body = String(text || '').replace(MJD_MEDIA_TAG, '');
  if (!url) return body.trim();
  body = body.replace(url, '').trim();
  body = body.replace(/\n{3,}/g, '\n\n').trim();
  return body;
}

function shapeWidgetMessage(msg) {
  const attrs = parseObject(msg.content_attributes);
  let contentType = msg.content_type || 'text';
  let content = msg.content || '';
  let contentAttributes = attrs;

  if (contentType === 'media' && attrs.url) {
    const cleanedUrl = stripMediaTag(attrs.url);
    content = stripMediaUrlFromText(content, cleanedUrl);
    if (content === attrs.title) content = '';
    contentAttributes = {
      ...attrs,
      url: cleanedUrl,
      media_type: attrs.media_type || mediaKindFromUrl(attrs.url) || 'file',
      title: attrs.title || mediaTitleFromUrl(cleanedUrl, attrs.media_type || 'file'),
    };
  } else if (!contentType || contentType === 'text') {
    const media = detectMediaInText(content);
    if (media) {
      contentType = 'media';
      content = media.caption;
      contentAttributes = {
        media_type: media.kind,
        url: media.url,
        title: media.title,
        mime_type: attrs.mime_type || '',
      };
    }
  }

  return {
    id: attrs.bp_id || msg.id,
    content,
    content_type: contentType || 'text',
    content_attributes: contentAttributes || {},
    sender: msg.sender?.type || (msg.message_type === 1 || msg.message_type === 'outgoing' ? 'agent' : 'contact'),
    attachments: mapAttachments(msg.attachments),
    created_at: msg.created_at || null,
  };
}

function writeSseMessage(res, msg) {
  const shaped = shapeWidgetMessage(msg);
  const data = JSON.stringify(shaped);
  res.write(`event: message\ndata: ${data}\n\n`);
}

function addClient(convId, res) {
  if (!sseClients.has(convId)) sseClients.set(convId, new Set());
  sseClients.get(convId).add(res);
}
function removeClient(convId, res) {
  const set = sseClients.get(convId);
  if (set) {
    set.delete(res);
    if (!set.size) sseClients.delete(convId);
  }
}
function pushToWidget(convId, msg) {
  if (!msg) return;
  const set = sseClients.get(String(convId));
  if (!set || !set.size) return;
  if (msg.id != null) {
    const key = `cw-${msg.id}`;
    if (pushedIds.has(key)) return;
    pushedIds.add(key);
  }
  for (const res of set) {
    try {
      writeSseMessage(res, msg);
    } catch (_) {}
  }
}

async function sendRecentOutgoingToClient(convId, res) {
  try {
    const recent = (await cwListMessages(convId))
      .filter((m) => !m.private && (m.message_type === 1 || m.message_type === 'outgoing'))
      .slice(-12);
    for (const msg of recent) {
      try {
        writeSseMessage(res, msg);
      } catch (_) {
        break;
      }
    }
  } catch (e) {
    console.warn('stream catchup failed:', e.response?.status || e.message);
  }
}

// ── Conversation status cache (bot gating) ─────────────────────────
const convStatus = new Map(); // cwConvId -> 'pending' | 'open' | 'resolved' | 'snoozed'

const takeover = new Takeover(config.assignPausesBot);

function applyAssignment(convId, assigneeId) {
  if (!takeover.apply(convId, assigneeId)) return false;
  console.log(assigneeId
    ? `ASSIGN conv ${convId} → agent ${assigneeId} (Majed paused)`
    : `UNASSIGN conv ${convId} (Majed resumes)`);
  return true;
}

function botPausedFor(convId, status) {
  return status === 'open' || takeover.isAssigned(convId);
}

function convUrl(convId) {
  if (!config.chatwootBaseUrl || !config.chatwootAccountId) return String(convId);
  return `${config.chatwootBaseUrl}/app/accounts/${config.chatwootAccountId}/conversations/${convId}`;
}

const notifiedLive = new Set();

async function getConvStatus(cwConvId) {
  if (convStatus.has(cwConvId)) return convStatus.get(cwConvId);
  try {
    const conv = await cwGetConversation(cwConvId);
    const st = conv?.status || conv?.payload?.status || 'pending';
    convStatus.set(cwConvId, st);
    return st;
  } catch (e) {
    console.warn('status fetch failed for', cwConvId, '-', e.message);
    return 'pending'; // fail open for the bot rather than dropping the message
  }
}

// Writing into a resolved conversation (picked from the widget history) revives it
// as "pending" so the bot answers again instead of staying muted.
async function reviveIfResolved(convId) {
  const status = await getConvStatus(convId);
  if (status !== 'resolved') return;
  try {
    await cwSetStatus(convId, 'pending');
    convStatus.set(convId, 'pending');
    console.log(`REVIVE conv ${convId}: resolved → pending`);
  } catch (e) {
    console.warn('revive failed:', e.response?.status || e.message);
  }
}

// ── Botpress Chat API ──────────────────────────────────────────────
const BP_IDLE_MS = 30 * 60 * 1000; // stop SSE listeners after 30 min inactivity
const bpMap = new Map(); // cwConvId -> { userId, userKey, bpConvId, lastActivity, stream, seen }
const bpEnsureInFlight = new Map(); // cwConvId -> Promise<mapping>; prevents duplicate prewarm races

function bpConfigured() {
  return Boolean(config.botpressChatWebhookId);
}
function bpUrl(suffix) {
  return `${config.botpressChatBase}/${config.botpressChatWebhookId}${suffix}`;
}

function compactProfile(userData) {
  const data = userData || {};
  const compact = {
    isLoggedIn: data.isLoggedIn,
    name: data.name || data.userFullName || data.fullName,
    email: data.email || data.userEmail,
    phone: data.phone || data.userPhone,
    course: data.extractedCourseName || data.course_name || data.current_course,
    progress: data.progress_percent || data.progress_percentage,
    remainingLessons: data.remaining_lessons || data.remainingLessons,
  };
  for (const key of Object.keys(compact)) {
    if (compact[key] == null || compact[key] === '') delete compact[key];
  }
  return JSON.stringify(compact).slice(0, 450);
}

async function bpCreateUser({ name, userData, cwConvId }) {
  // Botpress stores this under tags.profile and currently enforces a 500-char cap.
  // We embed _cw (chatwoot conversation id) so Execute Code cards can call Chatwoot API directly.
  let profile = '';
  try {
    let compact = {};
    try { compact = JSON.parse(compactProfile(userData) || '{}'); } catch (_) {}
    if (cwConvId) compact._cw = String(cwConvId);
    profile = JSON.stringify(compact).slice(0, 490);
  } catch (_) {
    if (cwConvId) profile = JSON.stringify({ _cw: String(cwConvId) });
  }
  const { data } = await axios.post(
    bpUrl('/users'),
    { name: (name || 'زائر').slice(0, 100), profile },
    { headers: { 'Content-Type': 'application/json' }, timeout: 15000 }
  );
  return { userId: data.user.id, userKey: data.key };
}

async function bpCreateConversation(userKey) {
  const { data } = await axios.post(
    bpUrl('/conversations'),
    {},
    { headers: { 'Content-Type': 'application/json', 'x-user-key': userKey }, timeout: 15000 }
  );
  return data.conversation.id;
}

async function bpSendPayload(mapping, payload) {
  await axios.post(
    bpUrl('/messages'),
    { conversationId: mapping.bpConvId, payload },
    { headers: { 'Content-Type': 'application/json', 'x-user-key': mapping.userKey }, timeout: 20000 }
  );
}

async function bpSendText(mapping, text) {
  await bpSendPayload(mapping, { type: 'text', text });
}

// Handoff marker in bot replies: [[HANDOFF]] or [[HANDOFF:3]], optionally followed by a
// staff-only summary on the same line: [[HANDOFF:2]] ملخص: <one sentence>
const HANDOFF_RE = /\[\[\s*HANDOFF(?::(\d+))?\s*\]\]/i;
const HANDOFF_SUMMARY_RE = /\[\[\s*HANDOFF(?::\d+)?\s*\]\][ \t]*(?:ملخص|summary)[ \t]*:[ \t]*([^\n]*)/i;

// `category` (complaint | sales | callback) comes from the Wakeelk agent's handoff reason; Botpress handoffs
// leave it out, so their notification is unchanged.
async function performHandoff(cwConvId, teamId, { summary, category } = {}) {
  await cwSetStatus(cwConvId, 'open');
  convStatus.set(cwConvId, 'open');
  if (teamId) await cwAssign(cwConvId, { team_id: Number(teamId) });
  console.log(`HANDOFF conv ${cwConvId}${teamId ? ` → team ${teamId}` : ''} (status: open)`);
  armHandoffReturn(cwConvId, teamId);
  if (summary) {
    cwSendMessage(cwConvId, { content: `📝 ملخص ماجد للتحويل:\n${summary}`, messageType: 'outgoing', isPrivate: true })
      .catch((e) => console.warn('handoff summary note failed:', e.response?.status || e.message));
  }
  const routing = {};
  if (category) routing.category = category;
  // n8n emails complaints and missed calls to these mailboxes as well as the usual staff alert.
  if (category === 'complaint' && config.complaintNotifyEmails.length) routing.to = config.complaintNotifyEmails;
  if (category === 'callback' && config.callbackNotifyEmails.length) routing.to = config.callbackNotifyEmails;
  notify(config, 'handoff', {
    convId: cwConvId,
    convUrl: convUrl(cwConvId),
    reason: teamId ? `تحويل لتيم ${teamId}` : '',
    summary,
    ...routing,
  }).catch((error) => console.warn('handoff notify failed:', error.message));
}

// ── Auto-return-to-bot after an unanswered handoff ─────────────────
// When a conversation is handed to a human team we record the moment in
// Chatwoot custom_attributes (survives a bridge restart) and watch it in
// memory. A periodic sweep flips it back to "pending" — so Majed resumes —
// if no human agent has replied within config.autoReturnMs.
const HANDOFF_AT_ATTR = 'mjd_handoff_at';     // epoch ms of the handoff
const HANDOFF_TEAM_ATTR = 'mjd_handoff_team';  // team the conversation was handed to
const handoffWatch = new Map(); // cwConvId -> handoffAtMs

function armHandoffReturn(cwConvId, teamId) {
  if (!config.autoReturnEnabled) return;
  const id = String(cwConvId);
  const at = Date.now();
  handoffWatch.set(id, at);
  // Persist so a restart can recover the pending return.
  cwSetConversationAttrs(id, {
    [HANDOFF_AT_ATTR]: at,
    [HANDOFF_TEAM_ATTR]: teamId ? Number(teamId) : '',
  }).catch((e) => console.warn(`handoff attr persist failed (conv ${id}):`, e.response?.status || e.message));
}

function disarmHandoffReturn(cwConvId) {
  const id = String(cwConvId);
  handoffWatch.delete(id);
  cwSetConversationAttrs(id, { [HANDOFF_AT_ATTR]: '', [HANDOFF_TEAM_ATTR]: '' }).catch(() => {});
}

// Did a human agent reply after the handoff? The grace window excludes Majed's
// own handoff-confirmation message (written ~instantly at handoff time).
async function agentRepliedSince(cwConvId, handoffAtMs) {
  const cutoffSec = (handoffAtMs + config.autoReturnGraceMs) / 1000;
  let msgs;
  try {
    msgs = await cwListMessages(cwConvId);
  } catch (_) {
    return true; // can't verify → assume handled, never yank a live chat from an agent
  }
  return msgs.some(
    (m) =>
      !m.private &&
      (m.message_type === 1 || m.message_type === 'outgoing') &&
      Number(m.created_at || 0) > cutoffSec
  );
}

async function returnConversationToBot(cwConvId, { agentAssigned } = {}) {
  const id = String(cwConvId);
  // An agent assigned (e.g. by team auto-assignment) who never replied would keep Majed
  // paused through the takeover guard even after the status flips back to pending.
  if (agentAssigned || takeover.isAssigned(id)) {
    try {
      await cwUnassignAgent(id);
    } catch (e) {
      console.warn(`auto-return unassign failed (conv ${id}):`, e.response?.status || e.message);
    }
    takeover.clear(id);
  }
  await cwSetStatus(id, 'pending');
  convStatus.set(id, 'pending');
  disarmHandoffReturn(id);
  // Wakeelk keeps its own handed-off state: give the conversation back to the agent as well.
  if (useWakeelk()) await wkRelease(id, 'auto_return');
  console.log(`AUTO-RETURN conv ${id}: no agent reply within ${Math.round(config.autoReturnMs / 60000)}m → pending (bot resumes)`);
  if (config.autoReturnMessage) {
    try {
      const created = await cwSendMessage(id, {
        content: config.autoReturnMessage,
        messageType: 'outgoing',
        contentAttributes: { mjd_src: 'auto_return' },
      });
      pushToWidget(id, { ...created, message_type: 'outgoing' });
    } catch (e) {
      console.warn(`auto-return message failed (conv ${id}):`, e.response?.status || e.message);
    }
  }
}

async function sweepHandoffReturns() {
  if (!config.autoReturnEnabled || !handoffWatch.size) return;
  const now = Date.now();
  for (const [id, at] of [...handoffWatch]) {
    if (now - at < config.autoReturnMs) continue;
    try {
      const conv = await cwGetConversation(id);
      const status = conv?.status || conv?.payload?.status;
      const attrs = conv?.custom_attributes || conv?.payload?.custom_attributes || {};
      // Agent moved it off "open" (resolved/snoozed) → they handled it; stop watching.
      if (status && status !== 'open') {
        disarmHandoffReturn(id);
        continue;
      }
      // Trust the persisted time (survives restart); re-check the window against it.
      const persistedAt = Number(attrs[HANDOFF_AT_ATTR]) || at;
      if (!persistedAt) {
        disarmHandoffReturn(id);
        continue;
      }
      handoffWatch.set(id, persistedAt);
      if (now - persistedAt < config.autoReturnMs) continue;
      if (await agentRepliedSince(id, persistedAt)) {
        disarmHandoffReturn(id);
        continue;
      }
      const assignee = conv?.meta?.assignee ?? conv?.payload?.meta?.assignee;
      await returnConversationToBot(id, { agentAssigned: Boolean(assignee && assignee.id) });
    } catch (e) {
      console.warn(`handoff sweep failed (conv ${id}):`, e.response?.status || e.message);
    }
  }
}

// On startup, re-seed the watch from Chatwoot so a redeploy in the middle of a
// 3h window still returns the conversation to the bot on time.
async function recoverHandoffWatches() {
  if (!config.autoReturnEnabled) return;
  try {
    const inboxId = await resolveInboxId();
    let page = 1;
    let seeded = 0;
    while (page <= 8) {
      const { data } = await axios.get(cwUrl('conversations'), {
        params: { status: 'open', inbox_id: Number(inboxId), page },
        headers: cwHeaders(),
        timeout: 15000,
      });
      const list = data?.data?.payload || data?.payload || [];
      if (!list.length) break;
      for (const c of list) {
        const at = Number((c.custom_attributes || {})[HANDOFF_AT_ATTR]) || 0;
        if (at > 0) {
          handoffWatch.set(String(c.id), at);
          seeded++;
        }
      }
      if (list.length < 25) break;
      page++;
    }
    if (seeded) console.log(`Recovered ${seeded} handoff watch(es) from Chatwoot`);
  } catch (e) {
    console.warn('handoff watch recovery failed:', e.response?.status || e.message);
  }
}

function pickText(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function normalizeAction(action) {
  const label = pickText(action?.label, action?.title, action?.text, action?.name, action?.value, action?.payload, 'اختيار');
  const url = pickText(action?.url, action?.uri, action?.href, action?.link);
  if (url) return { type: 'link', text: label, uri: url };
  return { type: 'postback', text: label, payload: pickText(action?.value, action?.payload, action?.id, label) };
}

function normalizeOptions(options) {
  return (Array.isArray(options) ? options : [])
    .map((o) => ({
      title: pickText(o?.label, o?.title, o?.text, o?.name, o?.value),
      value: pickText(o?.value, o?.payload, o?.id, o?.label, o?.title, o?.text),
    }))
    .filter((o) => o.title && o.value);
}

function mediaUrl(payload) {
  return pickText(
    payload?.url,
    payload?.fileUrl,
    payload?.imageUrl,
    payload?.audioUrl,
    payload?.videoUrl,
    payload?.mediaUrl,
    payload?.file?.url,
    payload?.image?.url,
    payload?.audio?.url,
    payload?.video?.url
  );
}

function normalizeCardItem(item) {
  const actions = item?.actions || item?.buttons || [];
  return {
    title: pickText(item?.title, item?.name, item?.text, 'عنصر'),
    description: pickText(item?.description, item?.subtitle, item?.body),
    media_url: mediaUrl(item),
    actions: (Array.isArray(actions) ? actions : []).map(normalizeAction),
  };
}

function normalizeBotMessages(payload) {
  const p = payload || {};
  const type = (p.type || 'text').toString().toLowerCase();
  const out = [];

  const options = normalizeOptions(p.options || p.choices || p.buttons);
  if (options.length) {
    out.push({
      content: pickText(p.text, p.title, 'اختار اللي يناسبك:'),
      contentType: 'input_select',
      contentAttributes: { items: options },
    });
    return out;
  }

  if (type === 'card') {
    out.push({
      content: pickText(p.text, p.prompt),
      contentType: 'cards',
      contentAttributes: { items: [normalizeCardItem(p)] },
    });
    return out;
  }

  if (type === 'carousel' || type === 'cards') {
    const rawItems = p.items || p.cards || p.elements || [];
    const items = (Array.isArray(rawItems) ? rawItems : []).map(normalizeCardItem).filter((it) => it.title || it.media_url);
    if (items.length) {
      out.push({ content: pickText(p.text, p.title), contentType: 'cards', contentAttributes: { items } });
      return out;
    }
  }

  const url = mediaUrl(p);
  if (url || ['image', 'audio', 'voice', 'video', 'file', 'document', 'attachment'].includes(type)) {
    const mediaType = type === 'voice' ? 'audio' : type === 'document' || type === 'attachment' ? 'file' : type === 'text' ? mediaKindFromUrl(url) || 'file' : type;
    const title = pickText(p.title, p.name, p.fileName, p.text, p.caption, mediaType);
    // Chatwoot keeps the URL as plain text — tag it so the kind survives transcript
    // reloads even for extension-less CDN links (fragment is invisible to the server).
    const storedUrl = url && !url.includes('#') ? `${url}#mjd-media=${mediaType}` : url;
    const content = [title, storedUrl].filter(Boolean).join('\n');
    out.push({
      content,
      widgetContentType: 'media',
      widgetContentAttributes: { media_type: mediaType, url: stripMediaTag(url), title, mime_type: p.mimeType || p.mime_type || '' },
    });
    return out;
  }

  const text = pickText(p.text, p.markdown, p.title, p.content);
  if (text) out.push({ content: text });
  return out;
}

// A bot reply arrived from Botpress (via SSE). We push it to the widget IMMEDIATELY,
// then persist to Chatwoot off the critical path — so the customer sees the reply without
// waiting on the Chatwoot round-trip. A stable `bp_id` (Botpress message id) is carried in
// content_attributes so the reconnect/catchup replay (which reads Chatwoot) reproduces the
// same widget id and de-dups correctly against the live push.
//
// `force` delivers even though Chatwoot is now open: a Wakeelk turn that hands off still sends its
// own closing message ("سيتم تحويلك الآن…") after the handoff event. Later turns stay gated.
async function handleBotReply(cwConvId, payload, bpMsgId, { force = false } = {}) {
  const status = await getConvStatus(cwConvId);
  if (!force && botPausedFor(cwConvId, status)) {
    console.log(`SKIP queued bot reply (human handling) conv ${cwConvId}`);
    return;
  }
  const messages = normalizeBotMessages(payload);
  let idx = 0;
  for (const msg of messages) {
    let content = msg.content || '';
    const hm = content.match(HANDOFF_RE);
    if (hm) {
      // the «ملخص: …» after the marker is for staff only — never shown to the customer
      const sm = content.match(HANDOFF_SUMMARY_RE);
      const summary = sm ? sm[1].trim() : '';
      content = content.replace(sm ? sm[0] : HANDOFF_RE, '').trim();
      try {
        await performHandoff(cwConvId, hm[1], { summary });
      } catch (e) {
        console.error('handoff failed:', e.response?.data || e.message);
      }
    }
    if (!content && !msg.contentType) continue;

    const wid = 'bp-' + (bpMsgId || Date.now()) + '-' + idx++;

    // Remember this reply so its Chatwoot webhook echo is skipped (we push it live below).
    markBridgeOutgoing(cwConvId, content, msg.contentAttributes);

    // 1) Widget first — no Chatwoot wait on the path the customer feels.
    pushToWidget(cwConvId, {
      id: wid,
      content,
      content_type: msg.widgetContentType || msg.contentType || 'text',
      content_attributes: { ...(msg.widgetContentAttributes || msg.contentAttributes || {}), bp_id: wid },
    });

    // 2) Chatwoot (source of truth) in the background; carries bp_id for catchup de-dup.
    const t0 = Date.now();
    cwSendMessage(cwConvId, {
      content,
      messageType: 'outgoing',
      contentType: msg.contentType,
      contentAttributes: { ...(msg.contentAttributes || {}), bp_id: wid },
    }).then(() => {
      console.log(`OUT Chatwoot conv ${cwConvId} (bot, ${Date.now() - t0}ms): ${content.slice(0, 60) || msg.contentType || msg.widgetContentType}`);
    }).catch((e) => console.error('cw outgoing write failed:', e.response?.data || e.message));
  }
}

// SSE listener on the Botpress conversation (bot replies arrive here).
function bpStartListener(cwConvId, mapping) {
  if (mapping.stream) return;
  let retry = 0;

  async function connect() {
    if (Date.now() - mapping.lastActivity > BP_IDLE_MS) {
      mapping.stream = null;
      return; // idle — let it die; recreated on next customer message
    }
    try {
      const resp = await axios.get(bpUrl(`/conversations/${mapping.bpConvId}/listen`), {
        headers: { 'x-user-key': mapping.userKey, Accept: 'text/event-stream' },
        responseType: 'stream',
        timeout: 0,
      });
      retry = 0;
      mapping.stream = resp.data;
      console.log(`BOTPRESS listen open (cw ${cwConvId} ↔ bp ${mapping.bpConvId})`);

      let buf = '';
      resp.data.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = frame
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trim())
            .join('');
          if (!dataLine) continue;
          let ev;
          try {
            ev = JSON.parse(dataLine);
          } catch (_) {
            continue;
          }
          handleSseEvent(cwConvId, mapping, ev).catch((e) =>
            console.error('sse handle error:', e.response?.data || e.message)
          );
        }
      });
      const reconnect = () => {
        mapping.stream = null;
        const delay = Math.min(30000, 1000 * Math.pow(2, retry++));
        setTimeout(connect, delay);
      };
      resp.data.on('end', reconnect);
      resp.data.on('error', reconnect);
    } catch (e) {
      mapping.stream = null;
      const delay = Math.min(30000, 1000 * Math.pow(2, retry++));
      console.warn(`BOTPRESS listen failed (cw ${cwConvId}): ${e.response?.status || e.message} — retry in ${delay}ms`);
      setTimeout(connect, delay);
    }
  }
  connect();
}

async function handleSseEvent(cwConvId, mapping, ev) {
  // Tolerant parsing: {type,data} envelope or bare object.
  const type = ev?.type || ev?.event || '';
  const data = ev?.data || ev;

  if (type === 'message_created' || (data && data.payload && data.conversationId)) {
    const msg = data;
    if (!msg || !msg.id) return;
    if (msg.userId && msg.userId === mapping.userId) return; // our own echo
    if (mapping.seen.has(msg.id)) return; // SSE reconnect duplicates
    mapping.seen.add(msg.id);
    mapping.lastActivity = Date.now();
    console.log(`BOTPRESS reply (cw ${cwConvId}): ${(msg.payload?.text || msg.payload?.type || '').toString().slice(0, 60)}`);
    await handleBotReply(cwConvId, msg.payload || {}, msg.id);
    return;
  }

  if (type === 'event_created') {
    const p = data?.payload || {};
    const action = (p.action || p.type || '').toString().toLowerCase();
    if (action === 'handoff') {
      await performHandoff(cwConvId, p.team_id || p.teamId, { summary: pickText(p.summary, p.reason) });
    }
    return;
  }
}

// Ensure a Botpress user+conversation exists for this Chatwoot conversation.
// Persistence: mapping is stored in the Chatwoot conversation's custom_attributes
// (bp_user_id / bp_user_key / bp_conv_id) so it survives bridge restarts.
async function ensureBotpress(cwConvId, { name, userData }) {
  if (!bpConfigured()) return null;

  let mapping = bpMap.get(cwConvId);
  if (mapping) {
    mapping.lastActivity = Date.now();
    if (!mapping.stream) bpStartListener(cwConvId, mapping);
    return mapping;
  }

  const pending = bpEnsureInFlight.get(cwConvId);
  if (pending) return pending;

  const created = ensureBotpressUncached(cwConvId, { name, userData })
    .finally(() => bpEnsureInFlight.delete(cwConvId));
  bpEnsureInFlight.set(cwConvId, created);
  return created;
}

async function ensureBotpressUncached(cwConvId, { name, userData }) {
  let mapping = bpMap.get(cwConvId);
  if (mapping) {
    mapping.lastActivity = Date.now();
    if (!mapping.stream) bpStartListener(cwConvId, mapping);
    return mapping;
  }

  // recovery after restart: read mapping back from Chatwoot
  try {
    const conv = await cwGetConversation(cwConvId);
    const attrs = conv?.custom_attributes || conv?.payload?.custom_attributes || {};
    if (attrs.bp_user_key && attrs.bp_conv_id) {
      mapping = {
        userId: attrs.bp_user_id || '',
        userKey: attrs.bp_user_key,
        bpConvId: attrs.bp_conv_id,
        ctxSig: attrs.bp_ctx_sig || '',
        welcomeNoted: true, // recovered mid-conversation → past the opening turn, don't re-note
        lastActivity: Date.now(),
        stream: null,
        seen: lruSet(500),
      };
      bpMap.set(cwConvId, mapping);
      bpStartListener(cwConvId, mapping);
      console.log(`BOTPRESS mapping recovered for cw ${cwConvId} (bp ${mapping.bpConvId})`);
      return mapping;
    }
  } catch (e) {
    console.warn('mapping recovery failed:', e.message);
  }

  // fresh: create real Botpress user + conversation (Chat API)
  const { userId, userKey } = await bpCreateUser({ name, userData, cwConvId });
  const bpConvId = await bpCreateConversation(userKey);
  mapping = { userId, userKey, bpConvId, ctxSig: '', welcomeNoted: false, lastActivity: Date.now(), stream: null, seen: lruSet(500) };
  bpMap.set(cwConvId, mapping);
  bpStartListener(cwConvId, mapping);
  console.log(`BOTPRESS created user ${userId} + conv ${bpConvId} (cw ${cwConvId})`);

  // persist (best-effort; messaging continues even if this fails)
  cwSetConversationAttrs(cwConvId, {
    bp_user_id: userId,
    bp_user_key: userKey,
    bp_conv_id: bpConvId,
  }).catch((e) => console.warn('mapping persist failed:', e.response?.status || e.message));

  return mapping;
}

// Pre-warm the Botpress side for a freshly-established session, in the background.
// Creating the BP user + conversation and opening the SSE listener is the bulk of the
// FIRST customer message's latency; doing it now (right after /widget/session) means the
// plumbing is ready by the time the trainee actually types. Fire-and-forget — a Botpress
// outage must never delay or fail opening the widget. No message or context is sent here
// (that still happens on the first real message via forwardToBot), so bot behaviour is
// unchanged. Skipped while an agent is handling (status=open) since the bot is muted then.
function prewarmBotpress(cwConvId, status, ctx) {
  // Wakeelk creates its conversation on the first message; only load the generation/flags early.
  if (useWakeelk()) {
    if (wkConfigured() && status !== 'open') wkState(cwConvId).catch(() => {});
    return;
  }
  if (!bpConfigured() || status === 'open') return;
  ensureBotpress(cwConvId, ctx).catch((e) =>
    console.warn(`prewarm botpress failed (cw ${cwConvId}):`, e.response?.status || e.message)
  );
}

// Rich-but-compact trainee context. Injected ONCE into the first message of a
// Botpress conversation (and again only if the data changes) so the Autonomous
// Node LLM actually sees the name/courses — the chat `profile` tag alone is NOT
// read by the LLM. Sent to Botpress only: never written to Chatwoot or the widget.
function contextSummary(userData) {
  const d = userData || {};
  const out = {};
  const name = pickText(d.name, d.fullName, d.userFullName);
  const email = pickText(d.email, d.userEmail);
  if (name) out.name = name;
  if (email) out.email = email;
  if (d.enrolled_courses && String(d.enrolled_courses) !== '0') out.enrolled_courses = String(d.enrolled_courses);
  if (d.remaining_lessons && String(d.remaining_lessons) !== '0') out.remaining_lessons = String(d.remaining_lessons);
  if (d.progress_percent && String(d.progress_percent) !== '0') out.progress_percent = String(d.progress_percent);
  try {
    const courses = typeof d.courses_json === 'string' ? JSON.parse(d.courses_json) : d.courses_json;
    if (Array.isArray(courses) && courses.length) {
      out.courses = courses.slice(0, 3).map((c) => {
        const item = {
          name: pickText(c.course_name, c.name),
          progress: c.progress_percentage != null ? c.progress_percentage : c.progress,
        };
        if (c.remaining_lessons != null) item.remaining_lessons = c.remaining_lessons;
        const next = pickText(c.next_lesson && c.next_lesson.next_lesson_title, c.next_lesson_title);
        if (next) item.next_lesson = next;
        return item;
      });
    }
  } catch (_) {}
  if (!Object.keys(out).length) return '';
  return JSON.stringify(out).slice(0, 700);
}

// Trainee-context block, returned once per conversation (again only if the data changed).
function ctxBlockIfChanged(mapping, cwConvId, userData) {
  const ctx = contextSummary(userData);
  if (!ctx) {
    if (!mapping.ctxSig) console.log(`CTX empty (cw ${cwConvId}) — guest, or Odoo /ai_webhook/user_context returned no data`);
    return '';
  }
  const sig = crypto.createHash('md5').update(ctx).digest('hex').slice(0, 12);
  if (mapping.ctxSig === sig) return '';
  mapping.ctxSig = sig;
  cwSetConversationAttrs(cwConvId, { bp_ctx_sig: sig }).catch(() => {});
  console.log(`CTX → bot (cw ${cwConvId}): ${ctx.slice(0, 100)}`);
  return (
    'معلومات المتدرب (سياق داخلي من نظام Engosoft — استخدمه للترحيب بالاسم ومتابعة الكورسات، ولا تعرضه كنص خام):\n' + ctx
  );
}

// One-time hidden note: the WIDGET already greeted the customer and showed the quick-choices
// menu (config.welcomeText + welcomeChoices in /widget/stream) — Botpress never saw that, so
// without this note the Autonomous Node greets again and re-shows its own menu. We tell it the
// opening already happened and the next message is the customer's actual choice. Sent to
// Botpress only (never shown to the customer). Skipped when the bridge welcome is disabled, and
// after a restart-recovery (welcomeNoted=true) since the conversation is past its opening turn.
function welcomeNoteIfNeeded(mapping, cwConvId) {
  if (!config.welcomeEnabled || mapping.welcomeNoted) return '';
  mapping.welcomeNoted = true;
  console.log(`WELCOME-NOTE → bot (cw ${cwConvId}): suppress duplicate greeting/menu`);
  return (
    'ملاحظة تنسيق داخلية (لا تعرضها للعميل ولا تشر إليها): واجهة المحادثة رحّبت بالعميل بالفعل ' +
    'وعرضت له قائمة خيارات سريعة عند فتح المحادثة. لا تُرحّب من جديد ولا تُعِد عرض القائمة؛ ' +
    'رسالة العميل التالية هي اختياره أو طلبه، فتعامل معها مباشرة.'
  );
}

// Forward one customer message to Botpress (status-gated).
// `page` (from the widget) is only read by the Wakeelk path; Botpress ignores it.
async function forwardToBot(cwConvId, text, { name, userData, cwMessageId, page }) {
  const id = String(cwConvId);
  if (config.notifyOnLiveChat && !notifiedLive.has(id)) {
    notifiedLive.add(id);
    notify(config, 'live_chat', {
      name,
      email: userData?.email || userData?.userEmail,
      message: text,
      page: userData?.page || userData?.currentUrl,
      convId: cwConvId,
      convUrl: convUrl(cwConvId),
    }).catch((error) => console.warn('live chat notify failed:', error.message));
  }
  if (useWakeelk()) return wkForward(cwConvId, { type: 'text', text }, { name, userData, cwMessageId, page });
  if (!bpConfigured()) {
    console.warn('SKIP Botpress (not configured) — set BOTPRESS_CHAT_WEBHOOK_ID');
    return;
  }
  const status = await getConvStatus(cwConvId);
  if (botPausedFor(cwConvId, status)) {
    const reason = status === 'open' ? 'status=open' : 'agent assigned';
    console.log(`SKIP bot (${reason}) conv ${cwConvId}`);
    return;
  }
  const mapping = await ensureBotpress(cwConvId, { name, userData });
  if (!mapping) return;

  // Prepend, on the first forwarded message only: a note that the widget already greeted
  // (so the bot doesn't re-greet) + the trainee context (re-sent only when the data changes).
  const welcomeNote = welcomeNoteIfNeeded(mapping, cwConvId);
  const ctxBlock = ctxBlockIfChanged(mapping, cwConvId, userData);
  const prefix = [welcomeNote, ctxBlock].filter(Boolean).join('\n\n');
  const outText = prefix ? prefix + '\n\n' + text : text;

  await bpSendText(mapping, outText);
  console.log(`SEND Botpress (cw ${cwConvId} → bp ${mapping.bpConvId}): ${text.slice(0, 60)}`);
}

// Forward a customer attachment to Botpress as a real media payload (status-gated).
async function forwardMediaToBot(cwConvId, media, { name, userData, cwMessageId, page }) {
  if (useWakeelk()) return wkForwardMedia(cwConvId, media, { name, userData, cwMessageId, page });
  if (!bpConfigured()) {
    console.warn('SKIP Botpress (not configured) — set BOTPRESS_CHAT_WEBHOOK_ID');
    return;
  }
  const status = await getConvStatus(cwConvId);
  if (status === 'open') {
    console.log(`SKIP bot (agent handling, status=open) conv ${cwConvId}`);
    return;
  }
  const mapping = await ensureBotpress(cwConvId, { name, userData });
  if (!mapping) return;

  const welcomeNote = welcomeNoteIfNeeded(mapping, cwConvId);
  if (welcomeNote) await bpSendText(mapping, welcomeNote);
  const ctxBlock = ctxBlockIfChanged(mapping, cwConvId, userData);
  if (ctxBlock) await bpSendText(mapping, ctxBlock);

  const url = media.url || '';
  const title = safeFileName(media.name);
  let payload;
  if (!url) payload = { type: 'text', text: `(أرسل العميل ملف: ${title})` };
  else if (media.kind === 'image') payload = { type: 'image', imageUrl: url };
  else if (media.kind === 'audio') payload = { type: 'audio', audioUrl: url };
  else if (media.kind === 'video') payload = { type: 'video', videoUrl: url };
  else payload = { type: 'file', fileUrl: url, title };

  await bpSendPayload(mapping, payload);
  if (media.caption) await bpSendText(mapping, media.caption);
  console.log(`SEND Botpress media (cw ${cwConvId} → bp ${mapping.bpConvId}): ${media.kind} ${title}`);
}

// ── Wakeelk Bridge API (BRAIN=wakeelk) ─────────────────────────────
// Same Chatwoot + widget plumbing as Botpress; only the bot behind it changes.
//   externalConversationId = cw-<cwConvId>-g<gen>, userId = cw-conv-<cwConvId>
// `gen` is the AI-context generation, kept in the Chatwoot custom attribute wk_gen. Reusing a
// Chatwoot thread for a "new conversation" bumps it (fresh Wakeelk conversation, same agent thread).
// Each send streams the turn (SSE) and is processed in order: message.created → the reply path,
// handoff.requested → performHandoff. Turns run off the request path, like Botpress replies.
const WK_SEND_TIMEOUT_MS = 90 * 1000;
const wkClient = wakeelk.createClient({
  apiUrl: config.wakeelkApiUrl,
  bridgeKey: config.wakeelkBridgeKey,
  timeoutMs: WK_SEND_TIMEOUT_MS,
});
const wkStates = new Map(); // cwConvId -> state (see wkNewState)
const wkLoading = new Map(); // cwConvId -> Promise<state>
const wkResetting = new Map(); // cwConvId -> Promise while a context reset is written

function useWakeelk() {
  return config.brain === 'wakeelk';
}
function wkConfigured() {
  return Boolean(config.wakeelkApiUrl && config.wakeelkBridgeKey);
}

function wkNewState(gen, attrs = {}) {
  return {
    gen,
    // the widget welcome was already shown in this Chatwoot thread (before a restart, too)
    welcomeSent: String(attrs.majed_welcome_sent || '') === 'true',
    lastSeq: 0,
    seenEvents: lruSet(500),
    seenMsgs: lruSet(500),
    inflight: 0,
    sendGate: Promise.resolve(),
    idleTimer: null,
    lastBotText: '',
    contact: {},
    lastActivity: Date.now(),
    transient: false,
  };
}

// Per-conversation state, recovered from Chatwoot custom attributes after a restart.
async function wkState(cwConvId) {
  const id = String(cwConvId);
  const have = wkStates.get(id);
  if (have) return have;
  const pending = wkLoading.get(id);
  if (pending) return pending;
  const load = (async () => {
    try {
      const conv = await cwGetConversation(id);
      const attrs = conv?.custom_attributes || conv?.payload?.custom_attributes || {};
      const st = wkNewState(Number(attrs.wk_gen) || 0, attrs);
      wkStates.set(id, st);
      return st;
    } catch (e) {
      // Not cached: the next message retries the read instead of keeping a guessed generation.
      console.warn(`wakeelk state read failed (cw ${id}):`, e.response?.status || e.message);
      const st = wkNewState(0);
      st.transient = true;
      return st;
    }
  })().finally(() => wkLoading.delete(id));
  wkLoading.set(id, load);
  return load;
}

// New AI context on the same Chatwoot thread: wk_gen + 1 (the agent reads the context afresh).
async function wkResetContext(cwConvId) {
  const id = String(cwConvId);
  const run = (async () => {
    const st = await wkState(id);
    wkCancelIdle(st);
    const next = wkNewState(st.gen + 1);
    next.contact = st.contact;
    next.welcomeSent = st.welcomeSent;
    wkStates.set(id, next);
    await cwSetConversationAttrs(id, { wk_gen: next.gen }).catch((e) =>
      console.warn(`wakeelk gen persist failed (cw ${id}):`, e.response?.status || e.message)
    );
    console.log(`WAKEELK context reset cw ${id} → ${wakeelk.externalConversationId(id, next.gen)}`);
    return next;
  })().finally(() => wkResetting.delete(id));
  wkResetting.set(id, run);
  return run;
}

// Status-gated entry point for one customer message (text, image, file).
async function wkForward(cwConvId, message, ctx = {}) {
  if (!wkConfigured()) {
    console.warn('SKIP Wakeelk (not configured) — set WAKEELK_API_URL and WAKEELK_BRIDGE_KEY');
    return;
  }
  const status = await getConvStatus(cwConvId);
  if (botPausedFor(cwConvId, status)) {
    const reason = status === 'open' ? 'status=open' : 'agent assigned';
    console.log(`SKIP bot (${reason}) conv ${cwConvId}`);
    return;
  }
  // Like Botpress replies (SSE listener), the turn runs off the request path: the widget's POST is
  // acknowledged now and replies are pushed as they arrive. Never fails the customer's message.
  wkSend(cwConvId, message, ctx).catch((e) =>
    console.error(`wakeelk send failed (cw ${cwConvId}):`, e.problem?.code || e.message)
  );
}

async function wkForwardMedia(cwConvId, media, ctx = {}) {
  const url = media.url || '';
  const title = safeFileName(media.name);
  const caption = String(media.caption || '').trim();
  let message;
  if (!url) message = { type: 'text', text: caption ? `${caption}\n(أرسل العميل ملف: ${title})` : `(أرسل العميل ملف: ${title})` };
  else if (media.kind === 'image') message = caption ? { type: 'image', url, caption: caption.slice(0, 8000) } : { type: 'image', url };
  else message = { type: 'file', url, name: title };
  await wkForward(cwConvId, message, ctx);
  // a file message has no caption field — the caption follows as the customer's text
  if (url && message.type === 'file' && caption) {
    await wkForward(cwConvId, { type: 'text', text: caption }, { name: ctx.name, userData: ctx.userData, page: ctx.page });
  }
}

// One turn: send, stream, deliver; release + resend once if Wakeelk still holds a handoff that
// Chatwoot has already given back to the bot.
async function wkSend(cwConvId, message, { name, userData, cwMessageId, page } = {}) {
  const id = String(cwConvId);
  const resetting = wkResetting.get(id);
  if (resetting) await resetting.catch(() => {});
  const st = await wkState(id);
  st.lastActivity = Date.now();
  wkCancelIdle(st);

  const user = wakeelk.buildUser(name, userData);
  st.contact = {
    name: user.name,
    email: pickText(userData?.email, userData?.userEmail),
    phone: user.phone || '',
  };

  // ADR-107: the agent reads user.attributes (trainee context) and this message's metadata as a
  // <user_context> block, re-sent only when it changes — nothing is hidden in the message text.
  const ext = wakeelk.externalConversationId(id, st.gen);
  const body = { userId: wakeelk.externalUserId(id), user, message };
  // welcomeShown: the widget already greeted and showed its quick choices in this thread, so the
  // agent should answer the customer's choice instead of greeting again.
  const metadata = wakeelk.buildMetadata({ welcomeShown: welcomedConvs.has(id) || st.welcomeSent, page, conversationUrl: convUrl(id) });
  if (Object.keys(metadata).length) body.metadata = metadata;
  if (cwMessageId) body.externalMessageId = `cw-msg-${cwMessageId}`;
  const idempotencyKey = cwMessageId ? `cw-${id}-m${cwMessageId}` : '';
  const turn = { handoff: false, delivered: 0, firstReply: true };
  const onEvent = (ev) => wkOnEvent(id, st, turn, ev);

  // Keep this conversation's messages in order: the next send starts once this one is recorded.
  const previous = st.sendGate;
  let recorded;
  st.sendGate = new Promise((resolve) => { recorded = resolve; });
  st.inflight++;
  try {
    await previous;
    const t0 = Date.now();
    let result = await wkClient.sendMessage(ext, body, { idempotencyKey, afterSeq: st.lastSeq, onEvent, onResponse: recorded });
    if (result.handedOff && !turn.handoff) {
      const status = await getConvStatus(id);
      if (!botPausedFor(id, status)) {
        console.log(`WAKEELK ${ext} still handed off while Chatwoot is ${status} — release + resend`);
        await wkClient.release(ext, 'Returned to Majed in Chatwoot');
        result = await wkClient.sendMessage(ext, body, {
          idempotencyKey: idempotencyKey ? `${idempotencyKey}-r1` : '',
          afterSeq: st.lastSeq,
          onEvent,
        });
      } else {
        console.log(`WAKEELK ${ext} handed off and Chatwoot is ${status} — message stored, no reply`);
      }
    }
    if (result.lastSeq > st.lastSeq) st.lastSeq = result.lastSeq;
    if (result.timedOut) console.warn(`WAKEELK turn timed out after ${WK_SEND_TIMEOUT_MS / 1000}s (cw ${id})`);
    console.log(`WAKEELK turn cw ${id} → ${ext}: ${result.status || (result.completed ? 'completed' : 'incomplete')}, ${turn.delivered} message(s), ${Date.now() - t0}ms`);
  } finally {
    recorded();
    st.inflight--;
    st.lastActivity = Date.now();
  }
  if (turn.delivered && !turn.handoff && st.inflight === 0 && !st.transient) wkArmIdle(id, st);
}

// One BridgeEvent of a turn. De-duplicated per conversation by event id and message id, so the
// recovery poll and an idempotent replay never deliver a reply twice.
async function wkOnEvent(cwConvId, st, turn, ev) {
  if (typeof ev.seq === 'number' && ev.seq > st.lastSeq) st.lastSeq = ev.seq;
  if (ev.id) {
    if (st.seenEvents.has(ev.id)) return;
    st.seenEvents.add(ev.id);
  }
  if (ev.type === 'message.created') {
    const m = ev.data?.message || {};
    if (m.direction && m.direction !== 'out') return;
    if (m.id) {
      if (st.seenMsgs.has(m.id)) return;
      st.seenMsgs.add(m.id);
    }
    if (turn.firstReply) {
      st.lastBotText = '';
      turn.firstReply = false;
    }
    st.lastBotText = [st.lastBotText, wakeelk.messageText(m.payload)].filter(Boolean).join('\n');
    const payload = wakeelk.toBotPayload(m.payload);
    if (!payload) return;
    console.log(`WAKEELK reply (cw ${cwConvId}): ${String(payload.text || payload.title || payload.type).slice(0, 60)}`);
    await handleBotReply(cwConvId, payload, m.id || ev.id, { force: turn.handoff });
    turn.delivered++;
    return;
  }
  if (ev.type === 'handoff.requested') {
    turn.handoff = true;
    wkCancelIdle(st);
    await wkHandoff(cwConvId, ev.data || {});
    return;
  }
  if (ev.type === 'error') {
    console.warn(`WAKEELK error (cw ${cwConvId}): ${ev.data?.code || ''} ${ev.data?.message || ''}`.trim());
  }
  // message.delta, typing (activity), turn.completed: nothing to show
}

// The agent's handoff tool reason is `شكوى: …`, `مبيعات: …` or `مكالمة: …`; its summary (ADR-107 §3) goes to
// the private note and the n8n alert.
async function wkHandoff(cwConvId, data) {
  const { category, summary } = wakeelk.handoffDetails(data);
  try {
    await performHandoff(cwConvId, config.wakeelkHandoffTeamId, { summary, category });
  } catch (e) {
    console.error('handoff failed:', e.response?.data || e.message);
  }
}

// Give the conversation back to the Wakeelk agent (auto-return, or an agent moved it off open).
async function wkRelease(cwConvId, note) {
  if (!useWakeelk() || !wkConfigured()) return false;
  const id = String(cwConvId);
  const st = await wkState(id);
  const ext = wakeelk.externalConversationId(id, st.gen);
  const ok = await wkClient.release(ext, note);
  console.log(`WAKEELK release ${ext} (${note}): ${ok ? 'released' : 'not released'}`);
  return ok;
}

// ── Idle follow-up (Wakeelk only; Botpress runs its own Timeout flow) ─
// After the bot's last reply of a turn, wait WAKEELK_TIMEOUT_MINUTES. A customer message cancels
// the wait (it is armed again after the next reply), so it fires at most once per idle period.
// Timers live in memory: a bridge restart drops the pending ones.
function wkCancelIdle(st) {
  if (st && st.idleTimer) {
    clearTimeout(st.idleTimer);
    st.idleTimer = null;
  }
}

function wkArmIdle(cwConvId, st) {
  wkCancelIdle(st);
  if (!config.wakeelkIdleMs) return;
  st.idleTimer = setTimeout(() => {
    st.idleTimer = null;
    wkFireIdle(cwConvId, st).catch((e) => console.warn(`idle follow-up failed (cw ${cwConvId}):`, e.message));
  }, config.wakeelkIdleMs);
  if (st.idleTimer.unref) st.idleTimer.unref();
}

async function wkFireIdle(cwConvId, st) {
  const id = String(cwConvId);
  if (wkStates.get(id) !== st || st.inflight) return; // context reset, or a new turn is running
  const status = await getConvStatus(id);
  if (botPausedFor(id, status) || status === 'resolved') {
    console.log(`IDLE skip conv ${id} (status=${status}${takeover.isAssigned(id) ? ', agent assigned' : ''})`);
    return;
  }
  const { text, lastAction } = wakeelk.idleFollowUp(st.lastBotText);

  // Transcript before the nudge is written: what the customer actually saw.
  let transcript = '';
  try {
    transcript = wakeelk.transcriptLines(await cwListMessages(id));
  } catch (e) {
    console.warn(`idle transcript read failed (cw ${id}):`, e.response?.status || e.message);
  }

  const wid = `mjd-timeout-${id}-${Date.now()}`;
  const attrs = { mjd_src: 'timeout', bp_id: wid };
  markBridgeOutgoing(id, text, attrs);
  pushToWidget(id, { id: wid, content: text, content_type: 'text', content_attributes: attrs });
  cwSendMessage(id, { content: text, messageType: 'outgoing', contentAttributes: attrs }).catch((e) =>
    console.warn(`idle message write failed (cw ${id}):`, e.response?.status || e.message)
  );
  console.log(`IDLE follow-up conv ${id} (${lastAction}): ${text}`);

  if (!config.timeoutWebhookUrl) return;
  axios
    .post(
      config.timeoutWebhookUrl,
      {
        name: st.contact.name || '',
        email: st.contact.email || '',
        phone: st.contact.phone || '',
        transcript,
        lastAction,
        source: 'Majed Timeout',
      },
      { timeout: 10000 }
    )
    .catch((e) => console.warn(`timeout webhook failed (cw ${id}):`, e.response?.status || e.message));
}

// Reap idle Botpress listeners.
setInterval(() => {
  const now = Date.now();
  for (const [key, until] of bridgeIncomingEchoes) {
    if (until < now) bridgeIncomingEchoes.delete(key);
  }
  for (const [key, until] of bridgeOutgoingEchoes) {
    if (until < now) bridgeOutgoingEchoes.delete(key);
  }
  for (const [cwConvId, m] of bpMap) {
    if (now - m.lastActivity > BP_IDLE_MS && m.stream) {
      try { m.stream.destroy(); } catch (_) {}
      m.stream = null;
      console.log(`BOTPRESS listen idle-closed (cw ${cwConvId})`);
    }
  }
  // Wakeelk state is re-read from Chatwoot when needed; drop long-idle entries.
  for (const [cwConvId, st] of wkStates) {
    if (!st.inflight && !st.idleTimer && now - st.lastActivity > 6 * 60 * 60 * 1000) wkStates.delete(cwConvId);
  }
}, 5 * 60 * 1000).unref();

// Flip unanswered handoffs back to the bot once their window elapses.
setInterval(() => {
  sweepHandoffReturns().catch((e) => console.error('handoff sweep error:', e.message));
}, 5 * 60 * 1000).unref();

// ════════════════════════════ ROUTES ════════════════════════════

app.get('/', (_req, res) => {
  res.json({
    status: 'running',
    mode: useWakeelk() ? 'chatwoot-wakeelk-bridge-api' : 'chatwoot-botpress-chat-api',
    brain: config.brain,
    inboxId: resolvedInboxId || 'unresolved',
    botpress: bpConfigured() ? 'chat-api' : 'NOT CONFIGURED',
    ...(useWakeelk() ? { wakeelk: wkConfigured() ? 'bridge-api' : 'NOT CONFIGURED' } : {}),
  });
});

// Safe config visibility — booleans only, never secrets.
app.get('/debug/config', (_req, res) => {
  res.json({
    chatwoot: {
      baseUrl: Boolean(config.chatwootBaseUrl),
      accountId: Boolean(config.chatwootAccountId),
      apiToken: Boolean(config.chatwootApiToken),
      inboxId: resolvedInboxId || null,
      inboxIdentifier: Boolean(config.inboxIdentifier),
    },
    botpress: {
      chatApiBase: config.botpressChatBase,
      chatWebhookId: bpConfigured(),
      activeMappings: bpMap.size,
    },
    brain: config.brain,
    wakeelk: {
      selected: useWakeelk(),
      apiUrl: Boolean(config.wakeelkApiUrl),
      bridgeKey: Boolean(config.wakeelkBridgeKey),
      handoffTeamId: config.wakeelkHandoffTeamId,
      idleMinutes: config.wakeelkIdleMs / 60000,
      timeoutWebhook: Boolean(config.timeoutWebhookUrl),
      complaintEmails: config.complaintNotifyEmails.length,
      activeConversations: wkStates.size,
    },
    takeover: { enabled: config.assignPausesBot },
    notifications: {
      webhook: Boolean(config.notifyWebhookUrl),
      liveChat: config.notifyOnLiveChat,
      handoff: config.notifyOnHandoff,
    },
    widgetOrigins: config.widgetOrigins,
    widgetAuth: { mode: config.widgetAuthMode, effective: WIDGET_AUTH_EFFECTIVE, secret: Boolean(config.widgetSessionSecret) },
    welcome: { enabled: config.welcomeEnabled, card: config.welcomeCardEnabled },
    subscribe: {
      enabled: config.subscribeEnabled,
      webhook: Boolean(config.subscribeWebhookUrl),
      dashboard: Boolean(config.subscribeAdminToken),
    },
    assets: { avatarSha: AVATAR_SHA.slice(0, 16) || null, widgetSha: WIDGET_SHA.slice(0, 16) || null },
  });
});

// Soft newsletter opt-in from the widget. This is intentionally not tied to the
// chat flow: failure to subscribe never blocks the conversation.
// What the customer was told the number is for (the widget rotates these texts).
const PHONE_PURPOSE = { call_contact: 'التواصل', call_offers: 'أحدث العروض', call_courses: 'الدورات الجديدة' };
app.post('/widget/subscribe', async (req, res) => {
  try {
    const phone = req.body?.phone ? cleanPhone(req.body.phone) : '';
    if (req.body?.phone && !phone) return res.status(400).json({ error: 'invalid_phone' });
    if (!phone && !config.subscribeEnabled) return res.status(404).json({ error: 'subscribe_disabled' });
    const email = phone ? '' : String(req.body?.email || '').trim().toLowerCase();
    if (!phone && !isValidEmail(email)) return res.status(400).json({ error: 'invalid_email' });

    if (req.body?.conversationId && !widgetAuthorized(req, res, req.body.conversationId, 'subscribe')) return;
    const userData = req.body?.userData || {};
    const row = saveSubscriber({
      email,
      phone,
      name: req.body?.name || userData.name || userData.fullName || '',
      source: req.body?.source || 'widget',
      conversationId: req.body?.conversationId,
      userAgent: req.get('user-agent') || '',
      ip: req.ip || req.socket?.remoteAddress || '',
    });

    if (row.conversationId) {
      cwSendMessage(row.conversationId, {
        content: row.phone
          ? `📞 العميل ترك رقمه أثناء الاتصال من الموقع\nالجوال: ${row.phone}\nالغرض: ${PHONE_PURPOSE[row.source] || row.source}`
          : `📬 اشترك العميل في تحديثات ماجد\nالإيميل: ${row.email}\nالمصدر: ${row.source}`,
        messageType: 'outgoing',
        isPrivate: true,
      }).catch((e) => console.warn('subscriber private note failed:', e.response?.status || e.message));
    }

    forwardSubscriber(row);
    return res.json({ status: 'ok' });
  } catch (err) {
    console.error('subscribe error:', err.message);
    return res.status(500).json({ error: 'subscribe_failed' });
  }
});

app.get('/admin/subscribers', (req, res) => {
  if (!subscriberAdminAllowed(req)) return res.status(404).send('Not found');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(subscribersHtml(readSubscribers(), req.query.token || ''));
});

app.get('/admin/subscribers.csv', (req, res) => {
  if (!subscriberAdminAllowed(req)) return res.status(404).send('Not found');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="majed-subscribers.csv"');
  res.send(subscribersCsv(readSubscribers()));
});

// 1) Widget opens → Chatwoot contact + conversation (Botpress side is created lazily
//    on first message, so sessions stay fast and Botpress outages can't block opening).
//
// One Chatwoot thread per trainee: when the user taps "new conversation" in the widget,
// we reuse their existing Chatwoot conversation (searching by email) so agents always
// see a single continuous thread, while the bot context starts fresh in Botpress.
app.post('/widget/session', async (req, res) => {
  try {
    const { name, email, userData, existingConversationId } = req.body || {};

    // A conversation is resumed only with its token in enforce mode; without one a new
    // conversation starts and the old id is never confirmed. off/warn resume as before and
    // issue the token, so widgets from before tokens migrate.
    let mayResume = true;
    const resumeId = cleanId(existingConversationId);
    if (resumeId) {
      const token = widgetTokenOf(req);
      const d = widgetAuth.decide(config.widgetAuthMode, config.widgetSessionSecret, resumeId, token);
      if (d.log) console.warn(`WIDGET-AUTH ${d.allow ? 'warn' : 'reject'} session resume conv ${resumeId}: ${token ? 'invalid' : 'missing'} token`);
      mayResume = d.allow;
    }

    // ── Case 1: widget supplied an existing Chatwoot conv ID (resume or history open)
    const reusable = mayResume ? await tryReuseConversation(existingConversationId) : null;
    if (reusable) {
      console.log(`Widget session reuse: conv ${reusable.conversationId} (${reusable.status})`);
      prewarmBotpress(reusable.conversationId, reusable.status, { name, userData });
      return res.json({ conversationId: reusable.conversationId, reused: true, status: reusable.status, subscribe: widgetSubscribeConfig(), ...widgetTokenField(reusable.conversationId) });
    }

    // ── Case 2: no conv ID (new conversation button) — search for existing contact
    //    by email so we keep one Chatwoot thread per trainee.
    //    Not in enforce mode: the email comes from the browser and is not proof of identity,
    //    so it must not hand out another conversation's token.
    if (email && WIDGET_AUTH_EFFECTIVE !== 'enforce') {
      const existing = await findContactConversation(email);
      if (existing) {
        const cvId = existing.conversationId;
        // Reopen if resolved so the bot can respond
        if (existing.status === 'resolved') {
          try { await cwSetStatus(cvId, 'pending'); } catch (_) {}
          convStatus.set(cvId, 'pending');
        }
        if (useWakeelk()) {
          // Same idea for Wakeelk: bump the context generation (cw-<id>-g<gen+1>).
          wkResetContext(cvId).catch((e) => console.warn('wakeelk context reset failed:', e.message));
        } else {
          // Clear the Botpress mapping so the AI starts a fresh context while the
          // Chatwoot thread continues (new bot conversation, same agent thread).
          bpMap.delete(cvId);
          const cleared = cwSetConversationAttrs(cvId, {
            bp_user_id: '', bp_user_key: '', bp_conv_id: '', bp_ctx_sig: ''
          }).catch(() => {});
          // Pre-warm a FRESH Botpress context, but only after the stale mapping is cleared,
          // so ensureBotpress doesn't recover the bp_* attributes we just wiped.
          cleared.then(() => prewarmBotpress(cvId, 'pending', { name, userData }));
        }
        console.log(`Widget session reuse-by-email (${email}): conv ${cvId} — bot context reset`);
        return res.json({ conversationId: cvId, reused: true, status: 'pending', subscribe: widgetSubscribeConfig(), ...widgetTokenField(cvId) });
      }
    }

    // ── Case 3: truly new user — create contact + conversation
    const { contactId, sourceId } = await cwCreateContact({ name, email, customAttributes: userData || {} });
    const convId = await cwCreateConversation(sourceId);
    try {
      await cwSetStatus(convId, 'pending');
    } catch (e) {
      console.warn('set pending failed:', e.response?.status || e.message);
    }
    convStatus.set(convId, 'pending');
    console.log(`Widget session new: contact ${contactId} → conv ${convId}`);
    prewarmBotpress(convId, 'pending', { name, userData });
    return res.json({ conversationId: convId, reused: false, status: 'pending', subscribe: widgetSubscribeConfig(), ...widgetTokenField(convId) });
  } catch (err) {
    console.error('session error:', err.response?.data || err.message);
    return res.status(500).json({ error: 'session_failed' });
  }
});

// 2) Widget SSE stream (bot + human replies, real-time).
app.get('/widget/stream', async (req, res) => {
  const convId = String(req.query.conversationId || '');
  if (!convId) return res.status(400).end();
  if (!widgetAuthorized(req, res, convId, 'stream')) return;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  res.write('retry: 3000\n\n');
  addClient(convId, res);
  sendRecentOutgoingToClient(convId, res);

  const ping = setInterval(() => {
    try { res.write(': ping\n\n'); } catch (_) {}
  }, 25000);
  req.on('close', () => { clearInterval(ping); removeClient(convId, res); });

  if (config.welcomeEnabled && !welcomedConvs.has(convId)) {
    welcomedConvs.add(convId);
    try {
      const conv = await cwGetConversation(convId).catch(() => null);
      const attrs = conv?.custom_attributes || conv?.payload?.custom_attributes || {};
      if (!attrs.majed_welcome_sent) {
        const m1 = await cwSendMessage(convId, {
          content: config.welcomeText,
          messageType: 'outgoing',
          contentAttributes: { mjd_src: 'welcome' },
        });
        pushToWidget(convId, m1);
        if (config.welcomeChoices.length) {
          const choiceAttrs = { items: config.welcomeChoices.map((t) => ({ title: t, value: t })), mjd_src: 'welcome' };
          const m1b = await cwSendMessage(convId, {
            content: config.welcomeChoicesText,
            messageType: 'outgoing',
            contentType: 'input_select',
            contentAttributes: choiceAttrs,
          });
          pushToWidget(convId, {
            ...m1b,
            content: config.welcomeChoicesText,
            content_type: 'input_select',
            content_attributes: m1b.content_attributes || choiceAttrs,
          });
        }
        if (config.welcomeCardEnabled) {
          const c = welcomeCard();
          const m2 = await cwSendMessage(convId, {
            content: c.content, messageType: 'outgoing', contentType: c.contentType, contentAttributes: c.contentAttributes,
          });
          pushToWidget(convId, m2);
        }
        cwSetConversationAttrs(convId, { majed_welcome_sent: 'true' }).catch((e) =>
          console.warn('welcome persist failed:', e.response?.status || e.message)
        );
      }
    } catch (err) {
      console.error('welcome error:', err.response?.data || err.message);
    }
  }
});

// 3) Customer message from the widget.
app.post('/widget/message', async (req, res) => {
  try {
    const convId = String(req.body?.conversationId || '');
    let text = String(req.body?.text || '').trim();
    const userData = req.body?.userData || {};
    if (!convId || !text) return res.status(400).json({ error: 'missing_conversation_or_text' });
    if (!widgetAuthorized(req, res, convId, 'message')) return;

    // Reply-to-message: prepend the quoted message so the bot (and the agent in
    // Chatwoot) see what the customer is replying to. Botpress' text payload has
    // no native "quote" field, so we embed it as a short context line.
    const replyTo = req.body?.replyTo;
    if (replyTo && replyTo.text) {
      const snippet = String(replyTo.text).replace(/\s+/g, ' ').trim().slice(0, 240);
      if (snippet) {
        const who = replyTo.role === 'me' ? 'رسالة العميل السابقة' : 'رسالة ماجد السابقة';
        text = `↩️ ردًّا على ${who}: «${snippet}»\n${text}`;
      }
    }

    console.log(`IN widget conv ${convId}: ${text.slice(0, 60)}`);

    // a) Record in Chatwoot (source of truth) and forward to the bot CONCURRENTLY, so the
    //    bot starts thinking without waiting on the Chatwoot round-trip. The content-based
    //    echo key (set before the write) already stops the webhook from re-forwarding this
    //    same message, so the id registered in .then is just belt-and-suspenders.
    markBridgeIncoming(convId, null, text);
    const cwWrite = cwSendMessage(convId, { content: text, messageType: 'incoming' })
      .then((created) => { markBridgeIncoming(convId, created, text); })
      .catch((e) => console.error('cw incoming write failed:', e.response?.data || e.message));

    await reviveIfResolved(convId);

    // b) Botpress Chat API (status-gated). Bot replies return via SSE listener.
    try {
      await forwardToBot(convId, text, { name: userData.name, userData, page: req.body?.page });
    } catch (e) {
      // Never fail the customer's message because the bot is down.
      console.error('forwardToBot failed:', e.response?.data || e.message);
    }

    await cwWrite; // ensure the Chatwoot record settled before acking the widget
    return res.json({ status: 'ok' });
  } catch (err) {
    console.error('message error:', err.response?.data || err.message);
    return res.status(500).json({ error: 'message_failed' });
  }
});

// 3a) Browser phone call. The widget reports each step, and it becomes a private note so staff see
//     that this visitor called and whether anyone answered. The note's text is chosen here.
const callNotesSeen = lruSet(5000); // conv + call + event: a retry or the page-close beacon adds no second note
const allowCallNote = calls.createLimiter({ max: 20, windowMs: 60 * 60 * 1000 });
const allowCallContact = calls.createLimiter({ max: 5, windowMs: 60 * 60 * 1000 });

function cwPrivateNote(convId, content) {
  return cwSendMessage(convId, { content, messageType: 'outgoing', isPrivate: true });
}

// text/plain: navigator.sendBeacon (the page is closing) cannot send JSON across origins.
app.post('/widget/call', express.text({ type: 'text/plain', limit: '8kb' }), async (req, res) => {
  try {
    const body = typeof req.body === 'string' ? parseObject(req.body) : req.body || {};
    const convId = cleanId(body.conversationId);
    const callId = String(body.callId || '').slice(0, 40);
    const note = calls.callNote(String(body.event || ''), {
      page: wakeelk.sanitizePage(body.page),
      ringSeconds: body.ringSeconds,
    });
    if (!convId || !callId || !note) return res.status(400).json({ error: 'invalid_call_event' });
    if (!widgetAuthorized(req, res, convId, 'call')) return;

    const key = `${convId}|${callId}|${body.event}`;
    if (callNotesSeen.has(key)) return res.json({ status: 'ok' });
    if (!allowCallNote(convId)) return res.status(429).json({ error: 'too_many_calls' });
    callNotesSeen.add(key);
    console.log(`CALL conv ${convId}: ${body.event}`);
    await cwPrivateNote(convId, note);
    return res.json({ status: 'ok' });
  } catch (err) {
    console.error('call note error:', err.response?.data || err.message);
    return res.status(502).json({ error: 'call_note_failed' });
  }
});

// The phone (or e-mail) a visitor leaves when no one answered. The widget only confirms it after the
// note is stored, so a failed write is shown to the visitor instead of losing the number.
app.post('/widget/call-contact', async (req, res) => {
  try {
    const convId = cleanId(req.body?.conversationId);
    const contact = calls.normalizeContact(req.body?.contact);
    if (!convId) return res.status(400).json({ error: 'missing_conversation' });
    if (!contact) return res.status(400).json({ error: 'invalid_contact' });
    if (!widgetAuthorized(req, res, convId, 'call-contact')) return;
    if (!allowCallContact(convId)) return res.status(429).json({ error: 'too_many_contacts' });
    await cwPrivateNote(convId, calls.contactNote(contact));
    console.log(`CALL conv ${convId}: contact left`);
    return res.json({ status: 'ok', contact });
  } catch (err) {
    console.error('call contact error:', err.response?.data || err.message);
    return res.status(502).json({ error: 'call_contact_failed' });
  }
});

// 3b) Customer attachment from the widget («اضافة ملفات»).
//     multipart: file + conversationId (+ caption + userData JSON)
app.post('/widget/upload', uploadMw.single('file'), async (req, res) => {
  try {
    const convId = cleanId(req.body?.conversationId);
    const caption = String(req.body?.caption || '').trim().slice(0, 2000);
    let userData = {};
    try { userData = JSON.parse(req.body?.userData || '{}') || {}; } catch (_) {}
    if (!convId) return res.status(400).json({ error: 'missing_conversation' });
    if (!widgetAuthorized(req, res, convId, 'upload')) return;
    if (!req.file) return res.status(400).json({ error: 'missing_file' });

    const kind = mimeKind(req.file.mimetype);
    if (!kind) return res.status(415).json({ error: 'unsupported_type' });

    const filename = safeFileName(req.file.originalname);
    console.log(`IN widget conv ${convId}: 📎 ${filename} (${req.file.mimetype}, ${req.file.size}b)`);

    // a) Chatwoot first (source of truth) — attachment + optional caption.
    markBridgeIncoming(convId, null, caption);
    const created = await cwSendAttachmentMessage(convId, {
      buffer: req.file.buffer,
      mime: req.file.mimetype,
      filename,
      caption,
    });
    markBridgeIncoming(convId, created, caption);
    await reviveIfResolved(convId);

    const att = (created.attachments || [])[0] || {};
    const url = att.data_url || '';

    // b) Botpress gets the hosted URL as a real media payload (vision-ready for images).
    try {
      await forwardMediaToBot(convId, { kind, url, name: filename, caption }, { name: userData.name, userData, cwMessageId: created.id, page: req.body?.page });
    } catch (e) {
      console.error('forwardMediaToBot failed:', e.response?.data || e.message);
    }

    return res.json({
      status: 'ok',
      message: {
        id: created.id,
        url,
        thumb_url: att.thumb_url || '',
        file_type: att.file_type || kind,
        name: filename,
        size: req.file.size,
      },
    });
  } catch (err) {
    console.error('upload error:', err.response?.data || err.message);
    return res.status(500).json({ error: 'upload_failed' });
  }
});

// ── Deepgram speech-to-text (Nova-3, Arabic) ───────────────────────
// Sends raw audio bytes to Deepgram's pre-recorded endpoint and returns the transcript.
async function deepgramTranscribe(buffer, mimetype) {
  if (!config.deepgramApiKey) throw new Error('deepgram_not_configured');
  const params = new URLSearchParams({
    model: config.deepgramModel,
    language: config.deepgramLanguage,
    smart_format: 'true',
    punctuate: 'true',
  });
  const { data } = await axios.post(
    `https://api.deepgram.com/v1/listen?${params.toString()}`,
    buffer,
    {
      headers: {
        Authorization: `Token ${config.deepgramApiKey}`,
        'Content-Type': mimetype || 'audio/webm',
      },
      timeout: 30000,
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
    }
  );
  const alt = data?.results?.channels?.[0]?.alternatives?.[0];
  return String(alt?.transcript || '').trim();
}

// 3b-voice) Customer voice note from the widget («تسجيل صوتي»).
//     multipart: file (audio) + conversationId (+ userData JSON).
//     Transcribe with Deepgram → store the AUDIO in Chatwoot as the customer's incoming
//     message (source of truth, replays on reopen) + a PRIVATE note with the transcript for
//     the agent + forward the transcript text to the bot. The customer sees only the
//     recording — the transcribed text is never shown to them.
app.post('/widget/voice', uploadMw.single('file'), async (req, res) => {
  try {
    if (!config.deepgramApiKey) return res.status(503).json({ error: 'voice_not_configured' });
    const convId = cleanId(req.body?.conversationId);
    let userData = {};
    try { userData = JSON.parse(req.body?.userData || '{}') || {}; } catch (_) {}
    if (!convId) return res.status(400).json({ error: 'missing_conversation' });
    if (!widgetAuthorized(req, res, convId, 'voice')) return;
    if (!req.file) return res.status(400).json({ error: 'missing_file' });

    let text = '';
    try {
      text = await deepgramTranscribe(req.file.buffer, req.file.mimetype);
    } catch (e) {
      console.error('deepgram transcribe failed:', e.response?.data || e.message);
      return res.status(502).json({ error: 'transcribe_failed' });
    }
    if (!text) return res.json({ status: 'ok', transcript: '' }); // silence / no speech detected

    console.log(`IN widget conv ${convId}: 🎙️ ${text.slice(0, 60)}`);

    // Store the RECORDING itself in Chatwoot as the customer's incoming message — it's the
    // source of truth and it replays when the conversation is reopened. The audio (not the
    // transcript) is the visible message, so the customer never sees the transcribed text.
    const filename = safeFileName(req.file.originalname || 'voice.webm');
    const audioMime = String(req.file.mimetype || 'audio/webm').split(';')[0]; // drop ;codecs=…
    markBridgeIncoming(convId, null, '');
    let created = null;
    try {
      created = await cwSendAttachmentMessage(convId, {
        buffer: req.file.buffer,
        mime: audioMime,
        filename,
        caption: '', // no caption → the transcript is never written as visible text
      });
      markBridgeIncoming(convId, created, '');
    } catch (e) {
      console.error('cw voice attachment write failed:', e.response?.data || e.message);
    }

    // Give the human agent the transcript as a PRIVATE note (agent-only — never sent to the
    // widget on live push, SSE catch-up, or restore), so they can read what the customer said.
    cwSendMessage(convId, {
      content: `🎙️ تفريغ الرسالة الصوتية: ${text}`,
      messageType: 'outgoing',
      isPrivate: true,
    }).catch((e) => console.error('cw voice transcript note failed:', e.response?.data || e.message));

    await reviveIfResolved(convId);
    try {
      await forwardToBot(convId, text, { name: userData.name, userData, cwMessageId: created?.id, page: req.body?.page });
    } catch (e) {
      console.error('forwardToBot (voice) failed:', e.response?.data || e.message);
    }
    return res.json({ status: 'ok', transcript: text });
  } catch (err) {
    console.error('voice error:', err.response?.data || err.message);
    return res.status(500).json({ error: 'voice_failed' });
  }
});

// 3c) Conversation transcript for the widget (restore on reopen / history switch).
app.get('/widget/messages', async (req, res) => {
  try {
    const convId = cleanId(req.query.conversationId);
    if (!convId) return res.status(400).json({ error: 'missing_conversation' });
    if (!widgetAuthorized(req, res, convId, 'messages')) return;

    // up to 3 pages (~60 messages), oldest → newest
    let all = [];
    let before = null;
    for (let page = 0; page < 3; page++) {
      const batch = await cwListMessages(convId, before);
      if (!batch.length) break;
      all = batch.concat(all);
      before = batch[0]?.id;
      if (batch.length < 20) break;
    }

    const messages = all
      .filter((m) => {
        if (m.private) return false;
        const t = m.message_type;
        return t === 0 || t === 1 || t === 'incoming' || t === 'outgoing';
      })
      .map((m) => shapeWidgetMessage(m));

    return res.json({ conversationId: convId, messages });
  } catch (err) {
    console.error('messages error:', err.response?.status || err.message);
    return res.status(500).json({ error: 'messages_failed' });
  }
});

// 3d) Conversation summaries for the widget history list.
//     GET /widget/conversations?ids=12,15,18&tokens=t12,t15,t18 (the widget remembers its own ids
//     and tokens locally; tokens is a parallel list). In enforce mode only verified ids are returned.
app.get('/widget/conversations', async (req, res) => {
  try {
    const rawIds = String(req.query.ids || '').split(',');
    const rawTokens = String(req.query.tokens || '').split(',');
    const verified = new Set();
    const asked = [];
    rawIds.forEach((raw, i) => {
      const id = cleanId(raw);
      if (!id) return;
      asked.push(id);
      if (widgetAuth.verifyToken(config.widgetSessionSecret, id, String(rawTokens[i] || '').trim())) verified.add(id);
    });
    let ids = [...new Set(asked)];
    if (WIDGET_AUTH_EFFECTIVE !== 'off') {
      const failed = ids.filter((id) => !verified.has(id));
      if (failed.length) {
        console.warn(`WIDGET-AUTH ${WIDGET_AUTH_EFFECTIVE === 'enforce' ? 'reject' : 'warn'} conversations: no valid token for ${failed.join(',')}`);
      }
      if (WIDGET_AUTH_EFFECTIVE === 'enforce') ids = ids.filter((id) => verified.has(id));
    }
    ids = ids.slice(0, 15);
    if (!ids.length) return res.json({ conversations: [] });

    const results = await Promise.allSettled(
      ids.map(async (id) => {
        const conv = await cwGetConversation(id);
        const c = conv?.payload || conv || {};
        const last = c.last_non_activity_message || {};
        const preview = String(last.content || ((last.attachments || []).length ? '📎 مرفق' : '')).slice(0, 140);
        return {
          id,
          status: c.status || 'pending',
          last_message: preview,
          last_at: c.last_activity_at || last.created_at || c.timestamp || null,
        };
      })
    );

    return res.json({
      conversations: results.filter((r) => r.status === 'fulfilled').map((r) => r.value),
    });
  } catch (err) {
    console.error('conversations error:', err.message);
    return res.status(500).json({ error: 'conversations_failed' });
  }
});

// 4) Legacy/compat endpoint: flows can still push replies or actions here
//    (e.g. Execute Code handoff: { conversationId, actions:[{type:"handoff",team_id}] }).
app.get('/botpress/webhook', (_req, res) => res.status(200).json({ status: 'ok' }));

app.post('/botpress/webhook', async (req, res) => {
  try {
    const body = req.body || {};
    const c = body.conversationId || body.metadata?.chatwootConvId || body.chatwootConvId;
    const m = c ? String(c).match(/(?:chatwoot-conv-)?(\d+)/) : null;
    const convId = m ? m[1] : null;
    if (!convId) return res.status(200).json({ status: 'skipped', reason: 'no_conversation_id' });

    const items = [];
    if (Array.isArray(body.messages)) items.push(...body.messages);
    if (Array.isArray(body.responses)) items.push(...body.responses);
    if (!items.length && (body.text || body.content)) items.push(body);

    for (const it of items) {
      const text = it.text || it.content || it.payload?.text || '';
      const contentType = it.content_type || it.payload?.content_type;
      const contentAttributes = it.content_attributes || it.payload?.content_attributes;
      if (!text && !contentType) continue;
      const created = await cwSendMessage(convId, {
        content: typeof text === 'string' ? text : '',
        messageType: 'outgoing',
        contentType,
        contentAttributes: { ...(contentAttributes || {}), mjd_src: 'flow' },
      });
      console.log(`OUT Chatwoot conv ${convId} (flow): ${(text || '').toString().slice(0, 60)}`);
      pushToWidget(convId, created);
    }

    const actions = [];
    if (Array.isArray(body.actions)) actions.push(...body.actions);
    if (body.handoff) actions.push(typeof body.handoff === 'object' ? { type: 'handoff', ...body.handoff } : { type: 'handoff' });
    for (const a of actions.filter((x) => x && x.type)) {
      const type = String(a.type).toLowerCase();
      if (type === 'handoff') {
        await performHandoff(convId, a.team_id);
        if (a.assignee_id) await cwAssign(convId, { assignee_id: a.assignee_id });
      } else if (type === 'assign') {
        await cwAssign(convId, { team_id: a.team_id, assignee_id: a.assignee_id });
      } else if (type === 'status') {
        await cwSetStatus(convId, a.status || 'open');
        convStatus.set(convId, a.status || 'open');
      }
    }

    return res.json({ status: 'ok', messages: items.length, actions: actions.length });
  } catch (err) {
    console.error('botpress webhook error:', err.response?.data || err.message);
    return res.status(500).json({ error: 'botpress_failed' });
  }
});

// 5) Chatwoot inbox Webhook URL → agent replies to widget + status changes + external incoming.
app.post('/chatwoot/webhook', async (req, res) => {
  try {
    const p = req.body || {};

    if (p.event === 'conversation_status_changed') {
      const convId = String(p.id || p.conversation?.id || '');
      const status = p.status || p.conversation?.status;
      if (convId && status) {
        const previous = convStatus.get(convId);
        convStatus.set(convId, status);
        if (status === 'resolved') takeover.clear(convId);
        // An agent gave the conversation back (open → pending/resolved): Wakeelk must stop holding
        // its handoff too. After a restart the previous status is unknown; the recovered handoff
        // watch tells us it was handed off.
        const wasHandedOff = previous === 'open' || (previous === undefined && handoffWatch.has(convId));
        if (useWakeelk() && (status === 'pending' || status === 'resolved') && wasHandedOff) {
          wkRelease(convId, `chatwoot_${status}`).catch((e) => console.warn('wakeelk release failed:', e.message));
        }
        console.log(`STATUS conv ${convId} → ${status}${status === 'open' ? ' (bot paused)' : status === 'pending' ? ' (bot resumed)' : ''}`);
      }
      return res.status(200).json({ status: 'ok' });
    }

    // Chatwoot may emit either assignee_changed or conversation_updated when
    // an employee self-assigns. Assignment pauses Majed even if status stays
    // pending; explicit unassignment lets the bot resume.
    if (p.event === 'assignee_changed' || p.event === 'conversation_updated') {
      const convId = String(p.id || p.conversation?.id || p.conversation_id || '');
      const assignee = extractAssignee(p);
      if (convId && assignee.present) applyAssignment(convId, assignee.id);
      if (p.event === 'assignee_changed') return res.status(200).json({ status: 'ok' });
    }

    if (p.event !== 'message_created') return res.status(200).json({ status: 'skipped' });

    const convId = String(p.conversation?.id || p.conversation_id || '');
    if (!convId) return res.status(200).json({ status: 'skipped' });

    const isOutgoing = p.message_type === 'outgoing' || p.message_type === 1;
    const isIncoming = p.message_type === 'incoming' || p.message_type === 0;

    if (p.private) {
      console.log(`SKIP private note conv ${convId}`);
      return res.status(200).json({ status: 'skipped', reason: 'private' });
    }

    if (isOutgoing) {
      if (p.conversation?.status) convStatus.set(convId, p.conversation.status);
      const outAttrs = parseObject(p.content_attributes);
      // Bot reply the bridge already pushed live carries bp_id == the widget id we used
      // for the live push. Skip by id (robust against any Chatwoot content normalization
      // that would defeat the content-based echo key below).
      if (outAttrs && outAttrs.bp_id && pushedIds.has(`cw-${outAttrs.bp_id}`)) {
        return res.status(200).json({ status: 'skipped', reason: 'bridge_bot_echo_id' });
      }
      // Bot reply the bridge already pushed live → skip this echo (avoid a doubled bubble).
      if (isBridgeOutgoingEcho(convId, p.content, outAttrs)) {
        return res.status(200).json({ status: 'skipped', reason: 'bridge_bot_echo' });
      }
      // A real agent reply is also a takeover signal. This covers inboxes that
      // do not send assignee_changed webhooks. Bridge-written messages (welcome,
      // auto-return, bot replies) also arrive with the token user as sender, so
      // only an unmarked user message counts.
      if (isHumanAgentReply(p, outAttrs)) applyAssignment(convId, p.sender.id);
      // Human agent (or flow) reply → widget. Never re-forwarded to Botpress.
      pushToWidget(convId, {
        id: p.id,
        content: p.content,
        content_type: p.content_type,
        content_attributes: p.content_attributes,
        attachments: p.attachments,
        message_type: 'outgoing',
        sender: p.sender,
      });
      return res.status(200).json({ status: 'ok' });
    }

    if (isIncoming) {
      // Echo of a message the bridge itself wrote → already forwarded. Skip.
      if (isBridgeIncomingEcho(convId, p)) {
        return res.status(200).json({ status: 'skipped', reason: 'bridge_echo' });
      }
      if (p.conversation?.status) convStatus.set(convId, p.conversation.status);
      // Genuinely external incoming message (created by some other client) → forward to bot.
      if (p.content) {
        console.log(`IN Chatwoot(external) conv ${convId}: ${String(p.content).slice(0, 60)}`);
        try {
          await forwardToBot(convId, String(p.content), {
            name: p.sender?.name,
            userData: p.sender?.custom_attributes || {},
            cwMessageId: p.id,
          });
        } catch (e) {
          console.error('external forward failed:', e.response?.data || e.message);
        }
      }
      return res.status(200).json({ status: 'ok' });
    }

    return res.status(200).json({ status: 'skipped' });
  } catch (err) {
    console.error('chatwoot webhook error:', err.message);
    return res.status(500).json({ error: 'webhook_failed' });
  }
});

// Multer/body errors → clean JSON (413 for oversize uploads instead of an HTML stack).
app.use((err, _req, res, _next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'file_too_large', maxMb: MAX_UPLOAD_MB });
  }
  console.error('unhandled error:', err.message);
  return res.status(500).json({ error: 'internal_error' });
});

// ── Startup ────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(`Majed bridge (${useWakeelk() ? 'Wakeelk Bridge API' : 'Chat API'} mode) on port ${PORT}`);
  const missing = [];
  if (!config.chatwootBaseUrl) missing.push('CHATWOOT_BASE_URL');
  if (!config.chatwootAccountId) missing.push('CHATWOOT_ACCOUNT_ID');
  if (!config.chatwootApiToken) missing.push('CHATWOOT_API_TOKEN');
  if (!config.inboxIdentifier && !config.inboxId) missing.push('CHATWOOT_INBOX_IDENTIFIER or CHATWOOT_INBOX_ID');
  if (useWakeelk()) {
    if (!config.wakeelkApiUrl) missing.push('WAKEELK_API_URL (base URL including /v1/bridge)');
    if (!config.wakeelkBridgeKey) missing.push('WAKEELK_BRIDGE_KEY');
  } else if (!config.botpressChatWebhookId) {
    missing.push('BOTPRESS_CHAT_WEBHOOK_ID (Chat integration webhook id)');
  }
  if (useWakeelk() && config.wakeelkIdleMs && !config.timeoutWebhookUrl) {
    console.warn('⚠ MAJED_TIMEOUT_WEBHOOK_URL is not set — idle follow-ups are sent to customers, but no lead is posted.');
  }
  if (missing.length) {
    console.warn('⚠ Missing config:', missing.join(', '));
  } else {
    try {
      await resolveInboxId();
      await recoverHandoffWatches();
    } catch (e) {
      console.warn('⚠ Inbox not resolved yet:', e.message);
    }
  }
});

module.exports = app;
