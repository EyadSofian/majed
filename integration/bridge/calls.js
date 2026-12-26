/**
 * Browser phone calls in Chatwoot.
 *
 * The call itself runs between the visitor's browser and the PBX, so staff reading Chatwoot could not
 * tell that a visitor had called. The widget reports each step here and it becomes a private note.
 * The texts are fixed: the browser picks one of the events below and never writes the note itself.
 */

const EVENTS = {
  ringing: '📞 العميل يتصل بالفريق الآن من الموقع.',
  answered: '✅ مكالمة من الموقع: تم الرد على العميل.',
  missed: '❌ مكالمة من الموقع: لم يرد أحد على العميل.',
  cancelled: '⚠️ مكالمة من الموقع: العميل أنهى الاتصال قبل أن يرد أحد.',
  failed: '⚠️ مكالمة من الموقع: تعذّر إتمام الاتصال بسبب مشكلة تقنية.',
};

const EMAIL_RE = /^[^\s@<>()[\]]+@[^\s@<>()[\]]+\.[^\s@<>()[\]]{2,}$/;

function oneLine(value, max) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Phone or e-mail the visitor typed → clean value, or '' when it is neither. */
function normalizeContact(raw) {
  const text = String(raw || '')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660)) // Arabic digits
    .replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x06f0)) // Persian digits
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '') // direction marks from a pasted number
    .trim();
  if (text.length > 120) return '';
  if (EMAIL_RE.test(text)) return text;
  const phone = text.replace(/[\s().-]/g, '').replace(/^00/, '+');
  return /^\+?\d{8,15}$/.test(phone) ? phone : '';
}

/** The private note for a call event, or '' for an unknown event. `page` is already sanitised. */
function callNote(event, { page, ringSeconds } = {}) {
  if (!Object.prototype.hasOwnProperty.call(EVENTS, event)) return '';
  const lines = [EVENTS[event]];
  const seconds = Math.round(Number(ringSeconds));
  if ((event === 'missed' || event === 'cancelled') && seconds > 0 && seconds <= 600) {
    lines.push(`مدة الرنين: ${seconds} ثانية`);
  }
  const where = page && (oneLine(page.title, 200) || oneLine(page.path, 200));
  if (event === 'ringing' && where) lines.push(`الصفحة: ${where}`);
  return lines.join('\n');
}

function contactNote(contact) {
  return `📱 لم يرد أحد على مكالمة العميل، وترك وسيلة للتواصل معه:\n${contact}`;
}

/** At most `max` hits per key inside `windowMs`. Keeps one page from flooding a conversation. */
function createLimiter({ max, windowMs, now = Date.now }) {
  const hits = new Map();
  return function allow(key) {
    const t = now();
    if (hits.size > 5000) {
      for (const [k, list] of hits) if (list[list.length - 1] <= t - windowMs) hits.delete(k);
    }
    const recent = (hits.get(key) || []).filter((at) => at > t - windowMs);
    const ok = recent.length < max;
    if (ok) recent.push(t);
    hits.set(key, recent);
    return ok;
  };
}

module.exports = { normalizeContact, callNote, contactNote, createLimiter };
