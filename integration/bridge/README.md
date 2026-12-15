# Chatwoot-Botpress Bridge

Bridge server to connect Chatwoot with Botpress Messaging API.

## Setup on Railway

1. Go to [Railway.app](https://railway.app)
2. Sign up / Login with GitHub
3. Click "New Project" → "Deploy from GitHub repo"
4. Upload this code or connect your repo
5. Railway will auto-detect Node.js and deploy

## Environment Variables (Optional)

You can set these in Railway dashboard instead of hardcoding:

```
CHATWOOT_BASE_URL=https://your-chatwoot.example.com
CHATWOOT_ACCOUNT_ID=your_account_id
CHATWOOT_API_TOKEN=your_token
BOTPRESS_WEBHOOK_URL=https://webhook.botpress.cloud/your-webhook-id
BOTPRESS_PAT=optional_botpress_pat
```

## Endpoints

- `POST /chatwoot/webhook` - Receives messages from Chatwoot
- `POST /botpress/webhook` - Receives responses from Botpress
- `GET /` - Health check

## Configuration

After deploying on Railway, you'll get a URL like:
`https://your-app.railway.app`

### In Chatwoot:
- Go to Settings → Integrations → Webhooks
- Add webhook: `https://your-app.railway.app/chatwoot/webhook`
- Select events: `message_created`

### In Botpress:
- Go to Messaging API integration settings
- Set Response Endpoint URL: `https://your-app.railway.app/botpress/webhook`

---

## Botpress → Bridge payload (what Botpress should send)

The bridge forwards trainee context to Botpress on each incoming message
(`userData` + `metadata`: `courses_json`, `progress_percent`, ...).

In its reply, Botpress can send **text**, **interactive buttons/cards**, and
**handoff/assignment actions**. Botpress owns all routing logic (which team, when).

Reply body shape (any combination):

```jsonc
{
  // conversation id is auto-detected from conversationId / metadata.chatwootConvId
  "messages": [
    { "text": "أهلاً، أنا ماجد 👋" },

    // interactive buttons rendered INSIDE the Chatwoot chat window
    {
      "content": "اختر طريقة التواصل:",
      "content_type": "input_select",
      "content_attributes": {
        "items": [
          { "title": "واتساب", "value": "whatsapp" },
          { "title": "إيميل",  "value": "email" },
          { "title": "ماجد فويس (قريبًا)", "value": "voice_soon" }
        ]
      }
    }
    // ("content_type": "cards" with actions[].uri also supported for links)
  ],

  // handoff to a human — Botpress decides WHEN and WHICH team
  "actions": [
    { "type": "handoff", "team_id": 3 }        // status -> open + assign team
    // { "type": "assign", "assignee_id": 12 } // assign a specific agent
    // { "type": "status", "status": "resolved" }
  ]
}
```

Shorthands also accepted: top-level `text`, or `handoff: { "team_id": 3 }`.

| Action | Chatwoot API called |
|--------|---------------------|
| `handoff` | `toggle_status` → `open` then `assignments` (team/agent) |
| `assign`  | `assignments` |
| `status`  | `toggle_status` |

> Use case mapping (handled in Botpress): "ريسيل" → `team_id` of sales team,
> "شكوى" → `team_id` of complaints team, etc. The bridge just executes.

---

## Wakeelk brain (`BRAIN=wakeelk`)

The bridge can send Majed's conversations to a Wakeelk agent through the Wakeelk
Bridge API instead of the Botpress Chat API. Chatwoot stays the source of truth
and the widget does not change; only the bot behind the bridge changes.
It is **off by default** (`BRAIN=botpress`).

### Switch on

1. In Wakeelk, open the agent's connection page and create a bridge key (`wk_bridge_…`).
2. In Railway, set:

   | Variable | Default | What it does |
   |---|---|---|
   | `BRAIN` | `botpress` | `wakeelk` sends turns to Wakeelk |
   | `WAKEELK_API_URL` | — | Bridge API base URL, **including** `/v1/bridge` |
   | `WAKEELK_BRIDGE_KEY` | — | The connection's bridge key (secret; never logged or shown in `/debug/config`) |
   | `WAKEELK_HANDOFF_TEAM_ID` | `2` | Chatwoot team that receives the agent's handoffs |
   | `WAKEELK_TIMEOUT_MINUTES` | `3` | Idle follow-up delay after the bot's last reply (`0` = off) |
   | `MAJED_TIMEOUT_WEBHOOK_URL` | empty | n8n webhook for the idle follow-up lead, e.g. `https://n8n.example.com/webhook/...`. It is unauthenticated, so treat the URL as a secret (Railway only). Empty = the nudge is still sent, no lead is posted (logged once at boot) |
   | `COMPLAINT_NOTIFY_EMAILS` | empty | Comma list sent as `to` in the n8n handoff alert for complaints |

3. Redeploy. `GET /` shows `"brain": "wakeelk"` and `"wakeelk": "bridge-api"`;
   `GET /debug/config` shows `wakeelk.apiUrl` / `wakeelk.bridgeKey` as booleans.

### Switch off (rollback)

Set `BRAIN=botpress` (or delete it) and redeploy. The Botpress mapping attributes
(`bp_*`) were never touched, so Botpress picks the conversations up as before.
The `wk_*` attributes stay on the Chatwoot conversations and are ignored.

### What changes with `BRAIN=wakeelk`

- **Conversation ids.** Each Chatwoot conversation `N` is the Wakeelk conversation
  `cw-N-g<gen>` for user `cw-conv-N`. `gen` is the Chatwoot custom attribute
  `wk_gen` (default 0). When the widget's "new conversation" reuses a trainee's
  Chatwoot thread, `gen` goes up by one: a fresh AI context, the same agent thread.
- **Sending.** Every customer message is `POST {WAKEELK_API_URL}/conversations/{id}/messages`
  with `Accept: text/event-stream`. Chatwoot message ids become `externalMessageId`
  and the `Idempotency-Key` when they are known (attachments, voice notes, external
  Chatwoot messages). The turn's events are read as they stream: `message.created`
  goes to the widget and Chatwoot, `handoff.requested` hands off, `message.delta`
  and typing are ignored, and the stream ends at `turn.completed`. A send is capped
  at 90 seconds; if the stream breaks first, the bridge reads the rest once from
  `GET /conversations/{id}/events?after=<last seq>` (nothing is delivered twice).
- **Messages to the agent.** Text as `text`; images as `image` (with the caption);
  other files as `file` (a caption follows as text); voice notes still go through
  Deepgram and the transcript is sent as text.
- **Trainee context.** Every message carries `user.attributes` from Odoo:
  `isEnrolled`, `name`, `email`, `enrolledCourses`, `progressPercent` and the top 3
  `courses` (`name`, `progress`, `remainingLessons`, `nextLesson`). `isEnrolled` is
  true when `enrolled_courses > 0` or `courses_json` is not empty. Wakeelk agents do
  not read `user.attributes` yet, so the first message (and any message after the
  context changes) also carries the hidden text block: the welcome note, then a line
  `isEnrolled: true|false` and the JSON. Guests get `isEnrolled: false` once. This
  block is never written to Chatwoot or the widget (TODO ADR-107: drop it once
  agents read attributes).
- **Replies.** Wakeelk messages are shown with the same bubbles as Botpress ones:
  text; a text whose **last line** is `[[buttons: A | B | C]]` becomes buttons
  (label = value, at most 8) with that line removed; `choice` / `dropdown` options;
  `card` / `carousel` (`url` actions become link buttons, `postback` / `say` become
  buttons that send their value); images and files. Any other `[[…]]` tag is removed
  before a customer sees the text.
- **Handoff.** The agent's handoff tool gives a reason `شكوى: <summary>` or
  `مبيعات: <summary>`. The bridge runs the usual handoff (status open, team
  `WAKEELK_HANDOFF_TEAM_ID`, 3-hour auto-return, private summary note, n8n `handoff`
  alert) and adds `category` (`complaint` or `sales`) to the alert; complaints also
  carry `to` from `COMPLAINT_NOTIFY_EMAILS`. The agent's own "سيتم تحويلك الآن…"
  message of that turn is still delivered; later turns wait for the human as before.
- **Giving the conversation back.** The bridge calls
  `POST /conversations/{id}/handoff/release` when the 3-hour auto-return fires and
  when Chatwoot moves a conversation from open to pending or resolved. If Wakeelk
  still answers `handed_off` while Chatwoot says the bot should answer, the bridge
  releases and resends the message once.
- **Idle follow-up.** Botpress sends its own; with Wakeelk the bridge does it.
  `WAKEELK_TIMEOUT_MINUTES` after the bot's last reply of a turn (any customer
  message restarts the wait; at most once per idle period; skipped while a human
  has the conversation) it sends, based on the bot's last text:
  a course link (`engosoft.com/shop/` or `engosoft.com/training_package/`) →
  «شفت تفاصيل الدورة؟ تحب أكمل معك أو عندك أي سؤال؟ 😊»; «ماذا تريد بعد ذلك» →
  «جاهز نكمّل موضوع جديد أو نراجع المذاكرة؟ ممكن نعمل Quiz تاني 💪»; otherwise
  «هل لا تزال تحتاج مساعدة؟ أنا هنا 😊». The message goes to the widget and to
  Chatwoot (`content_attributes.mjd_src = "timeout"`), then
  `{ name, email, phone, transcript, lastAction, source: "Majed Timeout" }` is posted
  to `MAJED_TIMEOUT_WEBHOOK_URL` (`transcript` = last 10 non-private messages as
  `Client:` / `Bot:` lines; `lastAction` = `sent_course_link` | `quiz_done` | `idle`).
  The timers live in memory: a bridge restart drops the pending ones.

---

## Widget conversation tokens (`WIDGET_AUTH`)

Without tokens, anyone who knows a Chatwoot conversation id can read its transcript,
subscribe to its stream and post into it. With `WIDGET_SESSION_SECRET` set,
`/widget/session` returns a `token` = base64url(HMAC-SHA256(secret, `"cw:" + conversationId`)).
The widget (v4.15.0+) keeps it with the conversation in localStorage and sends it as the
`X-Majed-Token` header on `/widget/message`, `/widget/upload`, `/widget/voice`,
`/widget/subscribe` and `/widget/messages`, as `?token=` on `/widget/stream`
(EventSource cannot send headers), and as a parallel `tokens=` list on
`/widget/conversations?ids=`.

| `WIDGET_AUTH` | Behaviour |
|---|---|
| `off` (default) | Tokens are issued when a secret is set, never checked |
| `warn` | Missing or wrong tokens are logged (`WIDGET-AUTH warn …`); the call goes through |
| `enforce` | 401 problem document. `/widget/session` does not resume a conversation without its token (it starts a new one), skips the reuse-by-email lookup, and `/widget/conversations` lists only ids whose token verifies |

Roll-out: set `WIDGET_SESSION_SECRET` and `WIDGET_AUTH=warn` for 14 days (resuming a
conversation in `off`/`warn` issues its token, so existing browsers migrate), watch
the `WIDGET-AUTH warn` log lines drop, then set `WIDGET_AUTH=enforce`. A mode other
than `off` without a secret is treated as `off` and logged at startup.

Trade-off of `enforce`: the "one Chatwoot thread per trainee" reuse-by-email in
`/widget/session` is skipped, because the email comes from the browser and is not
proof of identity; "new conversation" then opens a new Chatwoot conversation.

Follow-up (not done here): `/chatwoot/webhook` is still unauthenticated. Chatwoot
can sign webhooks; verifying that signature is the next step.

### Tests

```bash
npm test   # unit tests + Botpress e2e + Wakeelk e2e (fake Chatwoot, fake Botpress, fake Wakeelk)
```
