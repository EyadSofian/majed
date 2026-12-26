/*!
 * Majed «نور» Widget — custom chat widget for Engosoft (Path B)
 * Loads on the Odoo site, talks to the bridge (Railway):
 *   POST {bridge}/widget/session        → { conversationId }
 *   GET  {bridge}/widget/stream         → SSE (bot + agent replies, real-time)
 *   POST {bridge}/widget/message        → send customer message (+ trainee userData)
 *   POST {bridge}/widget/call           → call step (ringing/answered/missed) → Chatwoot private note
 *   POST {bridge}/widget/call-contact   → phone or e-mail left after a missed call → private note
 *   POST {bridge}/widget/upload         → send customer attachment (multipart)
 *   GET  {bridge}/widget/messages       → conversation transcript (restore/history)
 *   GET  {bridge}/widget/conversations  → summaries for the history list
 *
 * /widget/session returns a per-conversation `token` when the bridge has WIDGET_SESSION_SECRET.
 * It is stored next to the conversation id and sent back as the X-Majed-Token header (or
 * ?token= for EventSource), so only this browser can read or write its conversations.
 *
 * Configure before this script loads:
 *   window.MajedConfig = {
 *     bridgeUrl:       'https://your-bridge.up.railway.app',   // REQUIRED
 *     userContextUrl:  '/ai_webhook/user_context',             // Odoo endpoint (optional)
 *     avatarUrl:       '/ai_user_context_webhook/static/src/img/majed-avatar.png',
 *     waNumber:        '966920016295',
 *     supportEmail:    'aibot@engosoft.com',
 *     theme:           'light',                                // 'light' | 'dark'
 *     greeting:        'أهلاً، أنا ماجد',
 *     courseUrl:       'https://engosoft.com/shop/the-freelance-masterclass-2056',
 *     promoCode:       'free100',    // كود عرض الزوار (دورة مجانية)
 *     teaserDelay:    3500,      // ms before the attention bubble appears
 *     teaserRotate:    9000,      // ms between teaser messages
 *     teasers:         [{ html, link, linkText, code, codeLabel, botMessage, botMessageLabel, showOn, showOnSelector, guestOnly, loggedInOnly }]
 *       // guestOnly:     يظهر للزوار قبل اللوجين فقط.
 *       // loggedInOnly:  يظهر للعملاء المسجّلين (بعد اللوجين) فقط.
 *       // showOn:   string | string[] — يظهر التيزر فقط لما يطابق الـ URL أحد الأنماط (substring),
 *       //           مثال: showOn:'/shop'  أو  showOn:['engosoft.com/shop','/course'] . بدونها يظهر في كل الصفحات.
 *       // showOnSelector: CSS selector — يظهر التيزر لو العنصر ده موجود في الصفحة (بديل/إضافة لـ showOn).
 *       // excludeOn: string | string[] — يخفي التيزر لو الـ URL طابق أحد الأنماط دي (يكسب على showOn).
 *       //            مفيد لمنع تيزر المتجر/الكورس من الظهور على '/shop/cart' و'/shop/payment'.
 *       // excludeOnSelector: CSS selector — يخفي التيزر لو العنصر ده موجود في الصفحة.
 *       // showOnHome: true — يظهر في الصفحة الرئيسية (/ و /ar و /en و /home).
 *       // showOnText: string | string[] — يظهر لو كلمة منهم موجودة في عنوان الصفحة أو الـ h1 أو
 *       //            الـ breadcrumb (مثلاً 'ميكانيك' أو 'HVAC') — مفيد لما رابط القسم مش ثابت.
 *       // activeFrom / activeUntil: تاريخ ISO — التيزر يظهر في الفترة دي بس (عروض بمدة محدّدة).
 *       // priority: true — يظهر أول واحد قبل أي تيزر تاني.
 *       // ملاحظة: التيزر المستهدَف المطابق للصفحة بيظهر قبل التيزرات العامة (زي الترحيب).
 *       // botMessage / botMessageLabel: زرار يفتح الشات ويبعت رسالة جاهزة للبوت (يشغّل فلو المبيعات).
 *       // {{course}} داخل html أو botMessage يتحوّل تلقائيًا لاسم الكورس المقروء من الصفحة الحالية.
 *       // en: { html, botMessage, botMessageLabel, linkText, codeLabel } — النص الإنجليزي.
 *       //     يظهر تلقائيًا لما تكون لغة الصفحة إنجليزي (من <html lang> أو بادئة /en/). بدونه يظهر العربي.
 *     call:            { pbx, code, popup },   // مكالمة من المتصفح (Yeastar) — false يقفلها. الافتراضي جاي من البريدج.
 *     courseNameSelector: 'h1[itemprop="name"]',   // (اختياري) من فين يقرأ اسم الكورس — الافتراضي يغطي صفحات Odoo
 *   };
 *
 *   // بديل بدون تعديل الصفحة: التحكم من البريدج (Railway env vars) عبر window.MajedServerConfig
 *   // اللي البريدج بيحقنها في أول الملف. الأولوية: MajedConfig > MajedServerConfig > الافتراضي المدمج.
 *   // أمثلة env: MAJED_PROMO_CODE, MAJED_COURSE_TEASER_HTML/_MSG/_LABEL, MAJED_COURSE_SHOWON, MAJED_TEASERS_JSON.
 */
(function () {
  'use strict';
  if (window.__majedWidgetLoaded) return;
  window.__majedWidgetLoaded = true;

  // bump on every release; AVATAR_VERSION = sha256[0:16] of public/majed-avatar.png
  var WIDGET_VERSION = '5.2.0';
  var AVATAR_VERSION = 'a73382e0227f2703';
  var CUTOUT_VERSION = 'ac8b84cad14e5119'; // نفس الفكرة لـ public/majed-cutout.webp
  var ODOO_AVATAR_PATH = '/ai_user_context_webhook/static/src/img/majed-avatar.png';

  var CFG = window.MajedConfig || {};
  // إعدادات جاية من البريدج (Railway env vars) — أولوية أقل من MajedConfig وأعلى من الافتراضي المدمج.
  // بتتحقن في أول الملف المقدَّم من /majed-widget.js (شوف integration/bridge/index.js).
  var SCFG = window.MajedServerConfig || {};
  var BRIDGE = (CFG.bridgeUrl || '').replace(/\/$/, '');
  if (!BRIDGE) { console.error('[Majed] MajedConfig.bridgeUrl is required'); return; }
  var USER_CTX_URL = CFG.userContextUrl || '/ai_webhook/user_context';

  // Canonical avatar = the bridge copy (Railway) with a content-hash query → immutable
  // cache, updates the moment a new image is deployed. The Odoo static path (legacy
  // default) and empty values resolve to the canonical URL; a genuinely custom URL
  // (e.g. company CDN) is respected. Whatever is primary, the other is the onerror
  // fallback, so the picture can never break.
  var AVATAR_CANON = BRIDGE + '/majed-avatar.png?v=' + AVATAR_VERSION;
  var cfgAvatar = String(CFG.avatarUrl || '').trim();
  var avatarIsCustom = cfgAvatar &&
    cfgAvatar.indexOf(ODOO_AVATAR_PATH) === -1 &&
    cfgAvatar.replace(/\?.*$/, '') !== BRIDGE + '/majed-avatar.png';
  var AVATAR = avatarIsCustom ? cfgAvatar : AVATAR_CANON;
  var AVATAR_FB = avatarIsCustom ? AVATAR_CANON : ODOO_AVATAR_PATH;
  // ماجد مقصوص بخلفية شفافة (للهيدر والبوب-أب وشاشة المكالمة). أفاتار مخصّص → نستخدمه هو.
  var CUTOUT = avatarIsCustom ? AVATAR : BRIDGE + '/majed-cutout.webp?v=' + CUTOUT_VERSION;
  function cutHtml(cls) {
    return '<span class="' + cls + '"><img class="mjd-cut" src="' + CUTOUT + '" onerror="this.onerror=null;this.src=\'' + AVATAR + '\'" alt=""/></span>';
  }
  var AVA_ERR = ' onerror="this.onerror=null;this.src=\'' + AVATAR_FB + '\'"';
  // واتساب + إيميل: أولوية Railway (SCFG) لو متحطّة، وإلا إعداد صفحة Odoo (CFG)، وإلا الافتراضي.
  // كده تقدر تتحكم فيهم من Railway env (WA_NUMBER / SUPPORT_EMAIL) من غير ما تلمس Odoo.
  var WA = String(SCFG.waNumber || CFG.waNumber || '966920016295').replace(/[^\d]/g, '');
  var EMAIL = SCFG.supportEmail || CFG.supportEmail || 'aibot@engosoft.com';
  var THEME = CFG.theme === 'dark' ? 'dark' : 'light';
  var GREETING = CFG.greeting || 'مرحبًا، أنا ماجد';
  // تسجيل صوتي: يظهر زرار المايك فقط لو Deepgram متفعّل في البريدج (SCFG.voice) أو مفعّل من الصفحة.
  var VOICE_ON = SCFG.voice === true || CFG.voice === true;
  // مكالمة من المتصفح (Yeastar web trunk). الإعداد من البريدج (MAJED_CALL_*) والصفحة تقدر تغيّره أو تقفله بـ call:false.
  var CALL = (function () {
    if (CFG.call === false) return null;
    var a = CFG.call || {}, b = SCFG.call || {};
    var pbx = String(a.pbx || b.pbx || '').replace(/\/$/, ''), code = String(a.code || b.code || '');
    if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(pbx) || !code) return null;
    return {
      pbx: pbx, code: code,
      popup: a.popup != null ? a.popup !== false : b.popup !== false,
      link: pbx + '/webtrunk/calllink?code=' + encodeURIComponent(code)
    };
  })();
  var COURSE_URL = CFG.courseUrl || SCFG.courseUrl || 'https://engosoft.com/shop/the-freelance-masterclass-2056';
  // صفحة المتجر (كل الدورات) — وجهة زر «تصفّح الدورات»
  var SHOP_URL = CFG.shopUrl || SCFG.shopUrl || 'https://engosoft.com/shop';
  var PROMO_CODE = CFG.promoCode || SCFG.promoCode || 'free100';
  // خصم 20% (engo20) اتلغى — مفيش كود خصم افتراضي في أي بوب-أب. زرار نسخ الكود بيظهر بس
  // لو تيزر معيّن اتحدّد له code (من الصفحة أو Railway).
  function tzCode(v) { return v || ''; }
  var TZ_DELAY = Number(CFG.teaserDelay) > 0 ? Number(CFG.teaserDelay) : 3500;
  var TZ_ROTATE = Number(CFG.teaserRotate) > 2000 ? Number(CFG.teaserRotate) : 9000;
  var MAX_FILE_MB = 10;
  var STORE_PREFIX = 'majed:conversation:' + BRIDGE + ':';
  var LIST_PREFIX = 'majed:convlist:' + BRIDGE + ':';
  var SUBSCRIBE_KEY = 'majed:subscribe:' + BRIDGE;
  var SUBSCRIBE_DONE_KEY = 'majed:subscribe:done:' + BRIDGE;
  var SUBSCRIBE_CFG = {
    enabled: CFG.subscribeEnabled !== false,
    title: CFG.subscribeTitle || 'ابقَ قريبًا من تحديثات ماجد',
    text: CFG.subscribeText || 'اكتب بريدك الإلكتروني لتصلك أهم أخبار الدورات والعروض التعليمية. يمكنك تجاهلها ومتابعة المحادثة عاديًا.',
    exitTitle: CFG.subscribeExitTitle || 'قبل أن تغادر…',
    exitText: CFG.subscribeExitText || 'هل تريد أن نرسل لك تحديثات ماجد وأخبار الدورات الجديدة على بريدك؟'
  };

  // تيزر صفحة الكورس — قابل للتخصيص بالكامل من Railway env vars (عبر SCFG.courseTeaser)
  // بيظهر لأي زائر على صفحة كورس مفردة (مسجّل أو لا) بفكرة «مساعدة الشراء».
  // مهم: المقصود صفحة الدورة الواحدة (مثال: /shop/the-freelance-masterclass-2056)،
  // مش قائمة المتجر العامة (/shop). عشان كده بنعتمد على علامتين معًا:
  //  1) showOnSelector على عنصر صفحة المنتج المفردة في Odoo (تفاصيل المنتج/الفورم الرئيسي)
  //     — العنصر ده مش موجود في صفحة القائمة، فالتيزر مايظهرش هناك.
  //  2) showOn على '/shop/' و '/course/' و '/training_package/' بشَرطة في الآخر كشرط
  //     احتياطي يضمن الظهور على صفحة الدورة/الباقة حتى لو القالب مختلف، ومع كده القائمة
  //     العامة '/shop' (من غير شرطة) متطلعش.
  // صفحات المتجر اللي مش صفحة كورس/قائمة (سلة/دفع/تأكيد) — نستثنيها من تيزر الكورس والكتالوج
  // عشان '/shop/cart' و'/shop/payment' بتحتوي على '/shop' كـ substring فكانت بتسرّبهم بالغلط.
  var SHOP_FLOW_EXCLUDE = ['/shop/cart', '/shop/checkout', '/shop/payment', '/shop/confirmation', '/shop/address'];
  var ct = SCFG.courseTeaser || {};
  var COURSE_TEASER = {
    showOn: ct.showOn != null ? ct.showOn : ['/shop/', '/course/', '/training_package/'],
    excludeOn: ct.excludeOn != null ? ct.excludeOn : SHOP_FLOW_EXCLUDE,
    showOnSelector: ct.showOnSelector || '#product_details, #product_detail, .js_main_product',
    html: ct.html || 'هل تحتاج مساعدة في شراء «{{course}}»؟<br/>ماجد جاهز يجاوب على أسئلتك ويساعدك تكمّل التسجيل',
    botMessage: ct.botMessage || 'أحتاج مساعدة في شراء دورة «{{course}}».',
    botMessageLabel: ct.botMessageLabel || 'ساعدني في الشراء',
    code: tzCode(ct.code),
    codeLabel: ct.codeLabel || '',
    en: ct.en || {
      html: 'Need help buying «{{course}}»?<br/>Majed is here to answer your questions and help you enroll',
      botMessage: 'I need help buying the course «{{course}}».',
      botMessageLabel: 'Help me buy'
    }
  };

  // تيزر قائمة الدورات (صفحة المتجر العامة /shop) — رسالة عامة «تحب أساعدك تختار الدورة المناسبة؟»
  // بيظهر على صفحة القائمة بس، ويتستثنى تلقائيًا على صفحة الدورة المفردة (اللي فيها تفاصيل المنتج)
  // عشان COURSE_TEASER هو اللي يظهر هناك. قابل للتخصيص من Railway env عبر SCFG.shopTeaser.
  var st = SCFG.shopTeaser || {};
  var CATALOG_TEASER = {
    showOn: st.showOn != null ? st.showOn : ['/shop', '/course'],
    excludeOn: st.excludeOn != null ? st.excludeOn : SHOP_FLOW_EXCLUDE,
    excludeOnSelector: st.excludeOnSelector != null ? st.excludeOnSelector : '#product_details, #product_detail, .js_main_product',
    html: st.html || 'هل تحب أن أساعدك في اختيار الدورة المناسبة لك؟',
    botMessage: st.botMessage || 'هل يمكنك مساعدتي في اختيار الدورة المناسبة لي من دوراتكم؟',
    botMessageLabel: st.botMessageLabel || 'ساعدني في الاختيار',
    code: tzCode(st.code),
    codeLabel: st.codeLabel || '',
    en: st.en || {
      html: 'Would you like me to help you choose the right course?',
      botMessage: 'Can you help me choose the right course from your catalog?',
      botMessageLabel: 'Help me choose'
    }
  };
  // ── تيزرات مخصّصة لكل صفحة (ماجد يظهر بسياق الصفحة اللي العميل واقف عليها) ──
  // كلها مستهدَفة بـ showOn (مسار الـ URL) فبتظهر لوحدها على صفحتها وتخفي التيزرات العامة.
  // الزرار بيفتح الشات ويبعت botMessage للبوت → ماجد يكمّل الشرح/المساعدة (التعليمات في Botpress).
  // قابلة للتخصيص من Railway env عبر SCFG.<name>Teaser (أو MAJED_TEASERS_JSON للتحكم الكامل).

  // صفحة إنشاء الحساب — للزوار فقط
  var sgt = SCFG.signupTeaser || {};
  var SIGNUP_TEASER = {
    showOn: sgt.showOn != null ? sgt.showOn : ['/web/signup', '/web/reset_password'],
    guestOnly: sgt.guestOnly != null ? sgt.guestOnly : true,
    html: sgt.html || 'هل تُنشئ حسابًا جديدًا؟<br/>إن واجهتك أي خطوة، فأنا <b>ماجد</b> لمساعدتك فورًا',
    botMessage: sgt.botMessage || 'أنا في صفحة إنشاء الحساب وتوقّفت، هل يمكنك مساعدتي في إكمال التسجيل خطوة بخطوة؟',
    botMessageLabel: sgt.botMessageLabel || 'ساعدني في التسجيل',
    en: sgt.en || {
      html: 'Creating a new account?<br/>If you get stuck on any step, I\'m <b>Majed</b>, here to help right away',
      botMessage: 'I\'m on the sign-up page and got stuck, can you help me complete the registration step by step?',
      botMessageLabel: 'Help me sign up'
    }
  };

  // صفحة تسجيل الدخول — للزوار فقط (نسيت الباسورد / مش عارف يدخل)
  var lgt = SCFG.loginTeaser || {};
  var LOGIN_TEASER = {
    showOn: lgt.showOn != null ? lgt.showOn : ['/web/login'],
    guestOnly: lgt.guestOnly != null ? lgt.guestOnly : true,
    html: lgt.html || 'تواجه مشكلة في الدخول؟<br/>نسيت كلمة المرور؟ أساعدك على إعادة تعيينها ويصلك الرابط على بريدك',
    botMessage: lgt.botMessage || 'لديّ مشكلة في تسجيل الدخول، ربما نسيت كلمة المرور، هل يمكنك مساعدتي في إعادة تعيينها؟',
    botMessageLabel: lgt.botMessageLabel || 'ساعدني في الدخول',
    en: lgt.en || {
      html: 'Trouble signing in?<br/>Forgot your password? I\'ll help you reset it and you\'ll get the link by email',
      botMessage: 'I\'m having trouble logging in, maybe I forgot my password, can you help me reset it?',
      botMessageLabel: 'Help me sign in'
    }
  };

  // صفحة السلة — تشجيع إتمام الطلب
  var crt = SCFG.cartTeaser || {};
  var CART_TEASER = {
    showOn: crt.showOn != null ? crt.showOn : ['/shop/cart'],
    html: crt.html || 'تفصلك خطوة واحدة عن إتمام طلبك!<br/>هل تحتاج مساعدة؟',
    botMessage: crt.botMessage || 'أنا في سلة الشراء وأرغب في إتمام الطلب، هل يمكنك مساعدتي؟',
    botMessageLabel: crt.botMessageLabel || 'ساعدني في الإتمام',
    code: tzCode(crt.code),
    codeLabel: crt.codeLabel || '',
    en: crt.en || {
      html: 'You\'re one step away from completing your order!<br/>Need help?',
      botMessage: 'I\'m in the cart and want to complete my order, can you help me?',
      botMessageLabel: 'Help me checkout'
    }
  };

  // صفحات الدفع/الإتمام — شرح الفرق بين بوابات الدفع الفعلية على الموقع
  // (Kashier / Apple Pay / PayPal / Tap) + زرار نسخ كود الخصم.
  var pmt = SCFG.paymentTeaser || {};
  var PAYMENT_TEASER = {
    showOn: pmt.showOn != null ? pmt.showOn : ['/shop/checkout', '/shop/payment', '/shop/confirmation'],
    html: pmt.html || 'محتار في طريقة الدفع؟<br/>أوضّح لك الفرق بين <b>Kashier</b> و<b>Apple Pay</b> و<b>Tap</b> وأيها أنسب لك',
    botMessage: pmt.botMessage || 'أنا في صفحة الدفع ومحتار بين طرق الدفع (Kashier / Apple Pay / PayPal / Tap)، هل يمكنك توضيح الفرق بينها وأيها أنسب لي؟',
    botMessageLabel: pmt.botMessageLabel || 'وضّح لي طرق الدفع',
    // مفيش كود خصم على صفحة الدفع — التيزر بيشرح طرق الدفع بس.
    code: pmt.code || '',
    codeLabel: pmt.codeLabel || '',
    en: pmt.en || {
      html: 'Not sure which payment method?<br/>I\'ll explain the difference between <b>Kashier</b>, <b>Apple Pay</b> and <b>Tap</b> and which suits you',
      botMessage: 'I\'m on the payment page and unsure between the methods (Kashier / Apple Pay / PayPal / Tap), can you explain the difference and which suits me best?',
      botMessageLabel: 'Explain payment methods'
    }
  };

  // صفحة طلبات الشركات — طلب تدريب خاص/مخصّص للشركات (مش باقات جاهزة)
  var cmt = SCFG.companyTeaser || {};
  var COMPANY_TEASER = {
    showOn: cmt.showOn != null ? cmt.showOn : ['/company-requests', '/company-request'],
    html: cmt.html || 'هل تحتاج تدريبًا خاصًا لفريق شركتك؟<br/>أساعدك على تجهيز طلب تدريب مخصّص بسرعة',
    botMessage: cmt.botMessage || 'أرغب في تقديم طلب تدريب خاص لشركتي، هل يمكنك مساعدتي في تجهيز الطلب ومعرفة الخطوات؟',
    botMessageLabel: cmt.botMessageLabel || 'اطلب تدريبًا خاصًا',
    en: cmt.en || {
      html: 'Need custom training for your company team?<br/>I\'ll help you prepare a tailored training request quickly',
      botMessage: 'I\'d like to submit a custom training request for my company, can you help me prepare it and know the steps?',
      botMessageLabel: 'Request custom training'
    }
  };

  // صفحة «عن إنجوسوفت» — تعريف بالشركة وعرض المساعدة
  var abt = SCFG.aboutTeaser || {};
  var ABOUT_TEASER = {
    showOn: abt.showOn != null ? abt.showOn : ['/about-us', '/about'],
    html: abt.html || 'هل ترغب في معرفة المزيد عن <b>إنجوسوفت</b>؟<br/>اسألني عن خبرتنا ودوراتنا وكيف نساعدك',
    botMessage: abt.botMessage || 'أرغب في معرفة المزيد عن إنجوسوفت وخبرتكم والمجالات التي تدرّبون فيها، هل يمكنك إخباري؟',
    botMessageLabel: abt.botMessageLabel || 'عرّفني بإنجوسوفت',
    en: abt.en || {
      html: 'Want to know more about <b>Engosoft</b>?<br/>Ask me about our experience, courses and how we help you',
      botMessage: 'I\'d like to know more about Engosoft, your experience and the fields you train in, can you tell me?',
      botMessageLabel: 'About Engosoft'
    }
  };

  // ── رسائل تحفيزية لصفحة المتجر (/shop) — تظهر واحدة تلو الأخرى كل بضع ثوانٍ ──
  // تستهدف قائمة المتجر فقط (مستثناة من صفحة الدورة المفردة وصفحات السلة/الدفع)،
  // وتشجّع الزائر المتردّد على البدء. قابلة للتجاوز الكامل من Railway عبر MAJED_TEASERS_JSON.
  function shopMotivation(html, botMessage, botMessageLabel, extra) {
    var t = {
      showOn: ['/shop', '/course'],
      excludeOn: SHOP_FLOW_EXCLUDE,
      excludeOnSelector: '#product_details, #product_detail, .js_main_product',
      html: html, botMessage: botMessage, botMessageLabel: botMessageLabel
    };
    if (extra) { for (var k in extra) { if (extra.hasOwnProperty(k)) t[k] = extra[k]; } }
    return t;
  }
  var SHOP_MOTIVATION_TEASERS = [
    shopMotivation(
      'هل أنت متردّد في اختيار دورتك؟<br/>دعني أساعدك على اختيار الأنسب لمجالك',
      'أنا متردّد في اختيار الدورة المناسبة لي، هل يمكنك مساعدتي في الاختيار؟',
      'ساعدني في الاختيار',
      { en: {
        html: 'Not sure which course to pick?<br/>Let me help you choose the best fit for your field',
        botMessage: 'I\'m hesitant about choosing the right course, can you help me choose?',
        botMessageLabel: 'Help me choose'
      } }
    ),
    shopMotivation(
      'اغتنم الفرصة كما فعل غيرك!<br/>آلاف المهندسين طوّروا مهاراتهم وانطلقوا في مسارهم المهني معنا',
      'أرغب في تطوير مهاراتي المهنية مثل غيري من المهندسين، ما الدورات التي تنصحني بها؟',
      'ابدأ الآن',
      { en: {
        html: 'Seize the opportunity like others did!<br/>Thousands of engineers upgraded their skills and advanced their careers with us',
        botMessage: 'I want to develop my professional skills like other engineers, which courses do you recommend?',
        botMessageLabel: 'Start now'
      } }
    ),
    shopMotivation(
      'انضمّ إلى أكثر من <b>50,000 متدرّب</b><br/>اختر دورتك وابدأ رحلتك التعليمية اليوم',
      'أرغب في الانضمام إليكم والبدء في رحلتي التعليمية، ما الخطوات؟',
      'انضمّ إلينا',
      { en: {
        html: 'Join more than <b>50,000 trainees</b><br/>Pick your course and start your learning journey today',
        botMessage: 'I\'d like to join and start my learning journey, what are the steps?',
        botMessageLabel: 'Join us'
      } }
    )
  ];

  // ── رسائل تحفيزية لصفحة السلة (/shop/cart) — تشجّع العميل على إتمام عملية الشراء ──
  // تتبدّل واحدة تلو الأخرى كل بضع ثوانٍ مع تيزر السلة الأساسي (CART_TEASER).
  var CART_MOTIVATION_TEASERS = [
    {
      showOn: ['/shop/cart'],
      html: 'لا تفوّت الفرصة!<br/>أكمل طلبك الآن واحجز مقعدك في الدورة',
      botMessage: 'أنا في سلة الشراء وأريد إكمال طلبي وحجز مقعدي، هل يمكنك مساعدتي؟',
      botMessageLabel: 'أكمل طلبي',
      en: {
        html: 'Don\'t miss out!<br/>Complete your order now and reserve your seat',
        botMessage: 'I\'m in the cart and want to complete my order and reserve my seat, can you help me?',
        botMessageLabel: 'Complete my order'
      }
    },
    {
      showOn: ['/shop/cart'],
      html: 'استثمر في مستقبلك المهني!<br/>أكمل الشراء وابدأ رحلة التعلّم فورًا',
      botMessage: 'أرغب في إتمام الشراء والبدء في التعلّم فورًا، ما الخطوات؟',
      botMessageLabel: 'أكمل الشراء',
      en: {
        html: 'Invest in your career!<br/>Complete your purchase and start learning right away',
        botMessage: 'I\'d like to complete the purchase and start learning right away, what are the steps?',
        botMessageLabel: 'Complete purchase'
      }
    }
  ];

  // الرسالة التي تلفت انتباه العميل.
  // الأولوية: MajedConfig.teasers (الصفحة) ← MajedServerConfig.teasers (Railway) ← الافتراضي المدمج.
  var TEASERS = (CFG.teasers && CFG.teasers.length) ? CFG.teasers
    : (SCFG.teasers && SCFG.teasers.length) ? SCFG.teasers
    : [
      {
        html: 'مرحبًا! أنا <b>ماجد</b>، مستشارك التعليمي<br/>اسألني عن أي دورة أو عن خطتك التعليمية',
        en: { html: 'Hi! I\'m <b>Majed</b>, your learning advisor<br/>Ask me about any course or your learning plan' }
      },
      {
        // عرض الدورة المجانية — يظهر قبل تسجيل الدخول فقط (للزوار)
        guestOnly: true,
        html: 'دورة <b>احتراف العمل الحر - Freelance</b><br/><b>مجانًا</b><br/>أنشئ حسابك واحصل على هديتك',
        link: COURSE_URL, linkText: 'رابط الدورة', code: PROMO_CODE, codeLabel: 'كود الخصم',
        en: {
          html: '<b>Freelance Masterclass</b><br/><b>Free</b><br/>Create your account and get your gift',
          linkText: 'Course link', codeLabel: 'Promo code'
        }
      },
      // ── بوب-أبات عامة (كل الصفحات) — بتتبدّل مع رسالة الترحيب ──
      {
        html: '<b>تدور على دورة تطوّر مهاراتك؟</b><br/>اكتشف دورات إنجوسوفت في المجالات الهندسية والإدارية، واختَر الدورة المناسبة لأهدافك المهنية.',
        link: SHOP_URL, linkText: 'تصفّح الدورات',
        botMessage: 'أبغى أطوّر مهاراتي، ساعدني أختار الدورة المناسبة لأهدافي المهنية.',
        botMessageLabel: 'خلّ ماجد يساعدك',
        en: {
          html: '<b>Looking for a course to grow your skills?</b><br/>Explore Engosoft courses in engineering and management, and pick the one that fits your career goals.',
          linkText: 'Browse courses',
          botMessage: 'I want to grow my skills, help me choose the right course for my career goals.',
          botMessageLabel: 'Let Majed help'
        }
      },
      {
        html: '<b>وش خطوتك الجاية في مسارك المهني؟</b><br/>سواء كنت تطمح لشهادة مهنية أو تبغى تطوّر مهاراتك، ماجد موجود يساعدك تختار الدورة المناسبة.',
        link: SHOP_URL, linkText: 'اكتشف دوراتنا',
        botMessage: 'أبغى أعرف وش الدورة أو الشهادة المهنية المناسبة لخطوتي الجاية في مساري المهني.',
        botMessageLabel: 'اسأل ماجد',
        en: {
          html: '<b>What\'s your next career step?</b><br/>Whether you\'re after a professional certificate or want to grow your skills, Majed is here to help you choose the right course.',
          linkText: 'Explore our courses',
          botMessage: 'I want to know which course or professional certificate fits my next career step.',
          botMessageLabel: 'Ask Majed'
        }
      },
      {
        html: '<b>خلّ خطوتك المهنية تبدأ هنا!</b><br/>اكتشف دورات إنجوسوفت، وابدأ تطوّر مهاراتك وتحقق أهدافك المهنية.',
        link: SHOP_URL, linkText: 'تصفّح الدورات',
        en: {
          html: '<b>Let your career step start here!</b><br/>Explore Engosoft courses, grow your skills and reach your career goals.',
          linkText: 'Browse courses'
        }
      },
      SIGNUP_TEASER,
      LOGIN_TEASER,
      CART_TEASER,
      PAYMENT_TEASER,
      COMPANY_TEASER,
      ABOUT_TEASER,
      COURSE_TEASER,
      CATALOG_TEASER
    ].concat(SHOP_MOTIVATION_TEASERS, CART_MOTIVATION_TEASERS);

  // بوب-أب الاتصال: أول واحد في كل الصفحات (الرئيسية وغيرها)، والضغط عليه يطلب المكالمة علطول.
  // بيتضاف فوق أي قائمة تيزرات (المدمجة أو MAJED_TEASERS_JSON) — يتقفل بـ MAJED_CALL_POPUP=false.
  if (CALL && CALL.popup) {
    TEASERS = [{
      call: true, priority: true,
      html: 'عندك سؤال؟ كلّمنا الآن<br/>مكالمة مجانية من المتصفح مباشرة',
      callLabel: 'اتصل الآن', chatLabel: 'محادثة',
      en: {
        html: 'Got a question? Call us now<br/>A free call, straight from your browser',
        callLabel: 'Call now', chatLabel: 'Chat'
      }
    }].concat(TEASERS);
  }

  // ---------- state ----------
  var convId = null, es = null, started = false, userData = {};
  var ctxPromise = null;          // current user-context fetch
  var ctxRequestSeq = 0;          // prevents an older auth response winning a race
  var seenIds = {};               // message-id de-dup between transcript + SSE
  var convTokens = {};            // conversationId -> token issued by /widget/session
  var loadingTranscript = false;  // buffer SSE renders while a transcript loads
  var pendingEvents = [];
  var pendingFile = null;         // file picked but not sent yet
  var pendingThumb = '';          // objectURL of the pending image preview
  var uploading = false;
  var forceNew = false;           // «محادثة جديدة»: skip the stored conversation id
  var live = false;               // customer actually chatting → contact cards make room for the chat
  var sessionConfig = {};
  var subCard = null, subAfterReplyShown = false, subExitShown = false;
  var tzTimer = null, tzRotateTimer = null, tzIndex = 0, tzVisible = false;

  // ---------- styles ----------
  var CSS = [
    '@import url("https://fonts.googleapis.com/css2?family=Noto+Kufi+Arabic:wght@400;500;600;700&display=swap");',
    '/* tokens — Engosoft identity, taken from engosoft.com: royal blue, navy, ice blue, white. Red = hang up / recording / errors only */',
    '#mjd-root{--ink:#01174e;--muted:#46568a;--soft:#5b6b96;--bg:#f3faff;--surf:#fff;--surf2:#e3f0fd;--line:#cfe2f8;--me:#1b57d6;--brand:#0655d6;--btn:#1b57d6;--btnh:#0047bb;--tint:#e8f2ff;--bad:#c62f2f;--hero:linear-gradient(135deg,#1b57d6,#0047bb);--sh:0 18px 48px rgba(1,23,78,.24),0 2px 8px rgba(1,23,78,.08);--ease:cubic-bezier(.2,.8,.2,1)}',
    '#mjd-panel[data-theme="dark"]{--ink:#fff;--muted:#b4c9ec;--soft:#9fbbe6;--bg:#001d35;--surf:#06304f;--surf2:#0a3d63;--line:rgba(159,187,230,.24);--brand:#9cc2ff;--tint:#0a3d63;--bad:#ff8d8d}',
    '#mjd-root{position:fixed;bottom:22px;left:22px;z-index:2147483000;direction:rtl;font-family:"Noto Kufi Arabic",system-ui,"Segoe UI",Tahoma,sans-serif;font-size:13px;line-height:1.75;color:var(--ink);-webkit-font-smoothing:antialiased}',
    '#mjd-root[data-side="right"]{left:auto;right:22px}',
    '#mjd-root *,#mjd-root *::before,#mjd-root *::after{box-sizing:border-box}',
    ':where(#mjd-root) button{font-family:inherit;margin:0;letter-spacing:0}',
    '#mjd-root b,#mjd-root strong{font-weight:700}',
    '#mjd-root svg{display:block;flex-shrink:0}',
    '/* Majed: transparent cut-out standing on brand blue. Centred with margins: the site forces transform:none on every img */',
    '.mjd-cut{display:block;max-width:none;object-fit:contain;object-position:50% 100%;pointer-events:none;user-select:none}',
    '.mjd-ava{display:block;overflow:hidden;flex-shrink:0;background:var(--hero)}',
    '.mjd-ava img{display:block;width:100%;height:100%;object-fit:cover;object-position:50% 0}',
    '/* launcher: head rises out of the blue circle */',
    '#mjd-fab{width:68px;height:68px;padding:0;border:0;background:transparent;border-radius:50%;cursor:pointer;position:relative;touch-action:none;display:block;transition:transform .18s var(--ease)}',
    '#mjd-fab::before{content:"";position:absolute;inset:0;border-radius:50%;background:var(--hero);border:3px solid #fff;box-shadow:0 10px 28px rgba(1,23,78,.34)}',
    '#mjd-fab .mjd-fabpic{position:absolute;left:3px;right:3px;bottom:3px;height:76px;overflow:hidden;border-radius:0 0 31px 31px}',
    '#mjd-fab .mjd-cut{position:absolute;left:50%;top:0;width:76px;height:auto;margin-left:-38px}',
    '#mjd-fab:hover{transform:translateY(-2px)}#mjd-fab:active{transform:scale(.97)}',
    '#mjd-fab .mjd-dot{position:absolute;bottom:3px;inset-inline-start:1px;width:16px;height:16px;border-radius:50%;background:#2fbf5b;border:3px solid #fff}',
    '#mjd-fab .mjd-fabcall{position:absolute;bottom:-10px;left:50%;transform:translateX(-50%);display:none;align-items:center;gap:4px;height:26px;padding:0 10px;border-radius:13px;background:#01174e;color:#fff;font-size:12px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap;border:2px solid #fff}',
    '#mjd-fab .mjd-fabcall svg{width:12px;height:12px}',
    '#mjd-root.mjd-oncall #mjd-fab .mjd-fabcall{display:flex}',
    '#mjd-root.mjd-oncall #mjd-fab .mjd-dot{display:none}',
    '/* popup: solid brand card, Majed standing beside the text */',
    '#mjd-tz{position:absolute;bottom:88px;left:0;width:min(352px,calc(100vw - 32px));cursor:pointer;display:none;background:var(--hero);color:#fff;border-radius:18px;border:2px solid #fff;box-shadow:0 20px 52px rgba(1,23,78,.4)}',
    '#mjd-root[data-side="right"] #mjd-tz{left:auto;right:0}',
    '#mjd-tz.mjd-on{display:block;animation:mjdUp .28s var(--ease) both}',
    '@keyframes mjdUp{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}',
    '.mjd-tz-in{position:relative;min-height:120px;padding:16px;padding-inline:108px 16px;transition:opacity .2s ease}',
    '#mjd-tz.mjd-swap .mjd-tz-in{opacity:0}',
    '.mjd-tz-pic{position:absolute;bottom:0;inset-inline-start:0;width:104px;height:122px;overflow:hidden;border-end-start-radius:16px}',
    '.mjd-tz-pic .mjd-cut{position:absolute;top:0;left:50%;width:116px;height:auto;margin-left:-58px}',
    '.mjd-tz-tt{display:block;font-size:17px;line-height:1.65;font-weight:700;color:#fff;padding-inline-end:20px}',
    '.mjd-tz-tx{display:block;font-size:13px;line-height:1.8;color:#e3edff;margin-top:4px;text-wrap:balance}',
    '#mjd-tz .mjd-tz-tt b,#mjd-tz .mjd-tz-tx b{font-weight:700;color:#fff}',
    '.mjd-tz-act{display:flex;gap:8px;margin-top:14px;flex-wrap:wrap}',
    '#mjd-tz .mjd-tz-go,#mjd-tz .mjd-tz-code{display:inline-flex;align-items:center;justify-content:center;gap:8px;flex:1 1 auto;min-height:42px;padding:0 10px;border-radius:10px;font-family:inherit;font-size:13px;font-weight:600;line-height:1.4;cursor:pointer;text-decoration:none;border:1.5px solid rgba(255,255,255,.7);background:transparent;color:#fff;transition:background-color .15s ease}',
    '#mjd-tz .mjd-tz-go:hover,#mjd-tz .mjd-tz-code:hover{background:rgba(255,255,255,.14);color:#fff}',
    '#mjd-tz .mjd-tz-go:first-child{background:#fff;border-color:#fff;color:#0047bb;font-weight:700}',
    '#mjd-tz .mjd-tz-go:first-child:hover{background:#e8f2ff;color:#0047bb}',
    '#mjd-tz .mjd-tz-code{border-style:dashed}',
    '#mjd-tz .mjd-tz-go svg{width:18px;height:18px}',
    '#mjd-tz .mjd-callnow{flex:1;font-size:15px;min-height:46px;white-space:nowrap}',
    '#mjd-tz .mjd-tz-x{position:absolute;top:-14px;inset-inline-end:-8px;z-index:1;width:34px;height:34px;padding:0;border:2px solid #fff;border-radius:50%;background:#01174e;color:#fff;cursor:pointer;display:grid;place-items:center}',
    '#mjd-tz .mjd-tz-x svg{width:16px;height:16px}',
    '/* panel */',
    '#mjd-panel{position:absolute;bottom:88px;left:0;width:396px;max-width:calc(100vw - 44px);height:672px;max-height:calc(100vh - 124px);border-radius:20px;overflow:hidden;display:none;flex-direction:column;background:var(--bg);color:var(--ink);box-shadow:var(--sh)}',
    '#mjd-root[data-side="right"] #mjd-panel{left:auto;right:0}',
    '#mjd-panel.mjd-open{display:flex;animation:mjdUp .24s var(--ease) both}',
    '/* header: brand blue with Majed standing in it; shrinks once the chat starts */',
    '.mjd-hd{position:relative;display:flex;align-items:flex-start;height:96px;padding:12px 12px 0;padding-inline-start:108px;background:var(--hero);color:#fff;flex-shrink:0;cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none}',
    '.mjd-hdpic{position:absolute;bottom:0;inset-inline-start:12px;width:86px;height:84px;overflow:hidden}',
    '.mjd-hdpic .mjd-cut{position:absolute;top:0;left:0;width:86px;height:auto}',
    '.mjd-nm{min-width:0;align-self:center;padding-bottom:10px}',
    '.mjd-nm b{display:block;font-size:21px;line-height:1.6;white-space:nowrap}',
    '.mjd-nm>span{display:block;font-size:12px;line-height:1.7;color:#dbe7ff;white-space:nowrap}',
    '.mjd-nm>span.mjd-on-now::before{content:"";display:inline-block;width:8px;height:8px;border-radius:50%;background:#5fe38a;margin-inline-end:6px}',
    '.mjd-tools{margin-inline-start:auto;display:flex;gap:4px;align-items:center}',
    '.mjd-ic{width:38px;height:40px;padding:0;border:0;border-radius:10px;background:transparent;color:var(--muted);cursor:pointer;display:grid;place-items:center;transition:background-color .15s ease}',
    '.mjd-ic:hover{background:var(--surf2)}',
    '.mjd-hd .mjd-ic{color:#fff}',
    '.mjd-hd .mjd-ic:hover,.mjd-hd .mjd-ic[aria-expanded="true"]{background:rgba(255,255,255,.18)}',
    '.mjd-ic svg{width:20px;height:20px}',
    '.mjd-hcall{display:none;height:40px;min-width:40px;padding:0 10px;border:0;border-radius:10px;background:#fff;color:#0047bb;cursor:pointer;align-items:center;justify-content:center;gap:6px;font-size:13px;font-weight:700;font-variant-numeric:tabular-nums}',
    '.mjd-hcall:hover{background:#e8f2ff}',
    '.mjd-hcall svg{width:19px;height:19px}',
    '.mjd-hcall span:empty{display:none}',
    '#mjd-panel.mjd-live .mjd-hcall,#mjd-root.mjd-oncall .mjd-hcall{display:flex}',
    '#mjd-panel.mjd-live .mjd-hd{height:64px;padding-inline-start:80px}',
    '#mjd-panel.mjd-live .mjd-hdpic{width:60px;height:56px}',
    '#mjd-panel.mjd-live .mjd-hdpic .mjd-cut{width:60px}',
    '#mjd-panel.mjd-live .mjd-nm b{font-size:17px}',
    '#mjd-panel.mjd-live .mjd-nm .mjd-role{display:none}',
    '/* overflow menu */',
    '.mjd-menu{position:absolute;top:60px;inset-inline-end:12px;z-index:8;width:232px;padding:8px;border-radius:14px;background:var(--surf);box-shadow:var(--sh);display:none}',
    '#mjd-panel:not(.mjd-live) .mjd-menu .mjd-inchat{display:none}',
    '.mjd-menu.mjd-on{display:block;animation:mjdUp .16s var(--ease) both}',
    '.mjd-menu a,.mjd-menu button{display:flex;align-items:center;gap:12px;width:100%;height:44px;padding:0 12px;border:0;border-radius:12px;background:transparent;color:var(--ink);font-size:13px;font-weight:500;text-align:start;text-decoration:none;cursor:pointer}',
    '.mjd-menu a:hover,.mjd-menu button:hover{background:var(--bg)}',
    '.mjd-menu svg{width:18px;height:18px;color:var(--brand)}',
    '.mjd-menu hr{border:0;border-top:1px solid var(--line);margin:8px 12px;opacity:1}',
    '.mjd-credit{padding:8px 12px 4px;font-size:12px;color:var(--soft)}',
    '/* contact buttons: always visible until the customer starts chatting, then they live in the menu */',
    '.mjd-cbar{display:flex;gap:8px;padding:12px;border-bottom:1px solid var(--line);flex-shrink:0}',
    '.mjd-cb{flex:1;min-width:0;display:flex;align-items:center;justify-content:center;gap:8px;height:46px;padding:0 8px;border:1.5px solid var(--btn);border-radius:10px;background:var(--surf);color:var(--brand);font-size:13px;font-weight:700;line-height:1.4;white-space:nowrap;text-decoration:none;cursor:pointer;transition:background-color .15s ease}',
    '.mjd-cb:hover{background:var(--tint);color:var(--brand)}',
    '.mjd-cb svg{width:19px;height:19px}',
    '.mjd-cb.mjd-cb-call{background:var(--btn);color:#fff}',
    '.mjd-cb.mjd-cb-call:hover{background:var(--btnh);color:#fff}',
    '#mjd-panel.mjd-live .mjd-cbar{display:none}',
    '/* conversation */',
    '.mjd-bd{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;padding:12px 16px 16px;display:flex;flex-direction:column;gap:8px;scrollbar-width:thin;scrollbar-color:var(--line) transparent}',
    '/* column flex: without flex-shrink:0 picture bubbles collapse to zero height in long chats */',
    '.mjd-bd>*{flex-shrink:0}',
    '.mjd-day{align-self:center;font-size:12px;line-height:1.5;color:var(--soft);padding:4px 0}',
    '.mjd-row{display:flex;gap:4px;align-items:center;max-width:88%;min-width:0;animation:mjdUp .22s var(--ease) both}',
    '.mjd-row.mjd-bot{align-self:flex-start}.mjd-row.mjd-me{align-self:flex-end;flex-direction:row-reverse}',
    '.mjd-bot+.mjd-me,.mjd-me+.mjd-bot,.mjd-options+.mjd-me{margin-top:8px}',
    '.mjd-bub{font-size:14px;line-height:1.8;padding:10px 14px;border-radius:16px;overflow-wrap:anywhere;word-break:break-word;max-width:100%;min-width:0}',
    '.mjd-bot .mjd-bub{background:var(--surf);border:1px solid var(--line);border-start-start-radius:4px}',
    '.mjd-me .mjd-bub{background:var(--me);color:#fff;border-end-end-radius:4px}',
    '.mjd-tx{white-space:pre-wrap}',
    '.mjd-t{display:block;margin-top:4px;font-size:11px;line-height:1.5;color:var(--soft);font-variant-numeric:tabular-nums}',
    '.mjd-me .mjd-t{color:#dbe7ff;text-align:end}',
    '.mjd-bub a{color:var(--brand);text-decoration:underline;text-underline-offset:3px;font-weight:500}',
    '.mjd-me .mjd-bub a{color:inherit}',
    '/* rich (markdown) bot message */',
    '.mjd-tx.mjd-md{white-space:normal}',
    '.mjd-md>:first-child{margin-top:0}.mjd-md>:last-child{margin-bottom:0}',
    '.mjd-md p{margin:0 0 8px;font-size:inherit;line-height:inherit;color:inherit}',
    '.mjd-md em{font-style:italic}',
    '.mjd-md code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.88em;background:var(--bg);color:inherit;border-radius:6px;padding:2px 6px}',
    '.mjd-md ul,.mjd-md ol{margin:8px 0;padding-inline-start:20px;padding-inline-end:0}',
    '.mjd-md li{margin:4px 0}',
    '.mjd-md li::marker{color:var(--brand)}',
    '.mjd-md .mjd-h{font-weight:600;line-height:1.5;margin:12px 0 4px}',
    '.mjd-md .mjd-h1{font-size:17px}.mjd-md .mjd-h2{font-size:16px}.mjd-md .mjd-h3{font-size:15px}',
    '.mjd-md hr{border:0;border-top:1px solid var(--line);margin:12px 0;opacity:1}',
    '/* choices: one aligned list instead of uneven pills */',
    '.mjd-options{align-self:flex-start;display:flex;flex-direction:column;width:88%;gap:6px;animation:mjdUp .22s var(--ease) both}',
    '.mjd-opt{display:flex;align-items:center;gap:8px;width:100%;min-height:44px;padding:6px 14px;border:1px solid var(--line);border-radius:10px;background:var(--surf);color:var(--brand);font-size:13px;font-weight:600;line-height:1.5;text-align:start;cursor:pointer;transition:background-color .15s ease,color .15s ease}',
    '.mjd-opt span{flex:1;min-width:0}',
    '.mjd-opt svg{width:16px;height:16px}',
    '.mjd-opt:hover{background:var(--btn);border-color:var(--btn);color:#fff}',
    '/* cards */',
    '.mjd-card{align-self:flex-start;width:88%;background:var(--surf);border:1px solid var(--line);border-radius:14px;overflow:hidden;animation:mjdUp .22s var(--ease) both}',
    '.mjd-card img{width:100%;max-height:168px;object-fit:cover;display:block;background:var(--surf2)}',
    '.mjd-card .mjd-ct{padding:12px 16px 8px}',
    '.mjd-card .mjd-ct b{font-size:14px;line-height:1.7;display:block}',
    '.mjd-card .mjd-ct span{display:block;font-size:13px;line-height:1.6;color:var(--muted)}',
    '.mjd-card>a,.mjd-card>button{display:flex;align-items:center;justify-content:center;min-height:44px;margin:4px 8px 8px;padding:8px 12px;width:calc(100% - 16px);border:0;border-radius:10px;background:var(--btn);color:#fff;font-size:13px;font-weight:600;line-height:1.5;text-align:center;text-decoration:none;cursor:pointer}',
    '.mjd-card>a:hover,.mjd-card>button:hover{background:var(--btnh);color:#fff}',
    '.mjd-card>a+a,.mjd-card>a+button,.mjd-card>button+a,.mjd-card>button+button{margin-top:0}',
    '/* newsletter card */',
    '.mjd-sub{align-self:stretch;background:var(--surf);border:1px solid var(--line);border-radius:14px;padding:16px;animation:mjdUp .22s var(--ease) both}',
    '.mjd-sub-hd{display:flex;align-items:flex-start;gap:8px;margin-bottom:12px}',
    '.mjd-sub-hd b{font-size:14px;line-height:1.7;color:var(--ink)}',
    '.mjd-sub-hd span{display:block;font-size:13px;line-height:1.6;color:var(--muted);margin-top:4px}',
    '.mjd-sub-x{margin-inline-start:auto;width:32px;height:32px;padding:0;border:0;border-radius:10px;background:transparent;color:var(--muted);cursor:pointer;display:grid;place-items:center;flex-shrink:0}',
    '.mjd-sub-x svg{width:16px;height:16px}',
    '.mjd-sub-x:hover{background:var(--surf2)}',
    '.mjd-sub-form{display:flex;gap:8px}',
    '.mjd-sub-form input{flex:1;min-width:0;height:44px;border:1px solid var(--line);background:var(--bg);color:var(--ink);border-radius:14px;padding:0 12px;font:inherit;font-size:14px;outline:0;direction:ltr;text-align:left}',
    '.mjd-sub-form input::placeholder{text-align:right;direction:rtl;color:var(--soft)}',
    '.mjd-sub-btn{height:44px;border:0;border-radius:14px;padding:0 16px;background:var(--btn);color:#fff;font-size:14px;font-weight:600;cursor:pointer;white-space:nowrap}',
    '.mjd-sub-skip{height:36px;border:0;background:transparent;color:var(--muted);font-size:13px;font-weight:500;cursor:pointer;margin-top:8px;padding:0 4px}',
    '.mjd-sub-msg{font-size:12px;color:var(--muted);line-height:1.5}',
    '.mjd-sub.mjd-ok .mjd-sub-hd{margin-bottom:0}',
    '.mjd-sub.mjd-err .mjd-sub-msg{color:var(--bad)}',
    '/* media */',
    '.mjd-media{align-self:flex-start;max-width:88%;min-width:0;background:var(--surf);border:1px solid var(--line);border-radius:14px;overflow:hidden;animation:mjdUp .22s var(--ease) both}',
    '.mjd-media.mjd-mine{align-self:flex-end;background:var(--me);border-color:var(--me);color:#fff}',
    '.mjd-media.mjd-haspic{width:88%}',
    '.mjd-media .mjd-pic{display:block;position:relative;line-height:0;background:var(--surf2);cursor:zoom-in;-webkit-tap-highlight-color:transparent}',
    '.mjd-media img{width:100%;height:auto;max-height:none;object-fit:contain;display:block;border:0}',
    '.mjd-media.mjd-imgloading .mjd-pic{min-height:130px}',
    '.mjd-media.mjd-imgloading img{opacity:0}',
    '.mjd-media.mjd-tall img{max-height:340px}',
    '.mjd-media .mjd-full{position:absolute;bottom:8px;inset-inline-start:8px;display:none;align-items:center;gap:6px;border:0;cursor:pointer;background:rgba(1,23,78,.86);color:#fff;font-size:12px;font-weight:500;border-radius:10px;padding:8px 12px;line-height:1}',
    '.mjd-media .mjd-full svg{width:14px;height:14px}',
    '.mjd-media.mjd-tall .mjd-full{display:inline-flex}',
    '.mjd-media video{width:100%;max-height:300px;display:block;background:#000}',
    '.mjd-media audio{width:260px;max-width:calc(100% - 16px);height:44px;display:block;margin:8px}',
    '.mjd-media a:not(.mjd-pic):not(.mjd-file){display:block;padding:12px 16px;color:var(--brand);text-decoration:none;font-weight:500;word-break:break-word;font-size:14px}',
    '.mjd-media .mjd-imgerr{padding:12px 16px;color:var(--muted);font-size:13px;line-height:1.6}',
    '.mjd-media .mjd-imgerr a:not(.mjd-pic):not(.mjd-file){display:inline;padding:0;font-size:13px}',
    '.mjd-file{display:flex;align-items:center;gap:12px;padding:12px 16px 12px 12px;text-decoration:none;color:inherit}',
    '.mjd-fi{width:40px;height:40px;border-radius:12px;background:var(--tint);color:var(--brand);display:grid;place-items:center;flex-shrink:0}',
    '.mjd-fi svg{width:20px;height:20px}',
    '.mjd-file b{font-size:14px;display:block;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.mjd-file span span{display:block;font-size:12px;opacity:.75}',
    '/* typing */',
    '.mjd-typing{align-self:flex-start;display:flex;align-items:center;gap:10px;padding:10px 14px;background:var(--surf);border:1px solid var(--line);border-radius:16px;border-start-start-radius:4px}',
    '.mjd-dots{display:flex;gap:4px}',
    '.mjd-dots i{width:6px;height:6px;border-radius:50%;background:var(--brand);animation:mjdBlink 1s infinite}',
    '.mjd-dots i:nth-child(2){animation-delay:.16s}.mjd-dots i:nth-child(3){animation-delay:.32s}',
    '@keyframes mjdBlink{0%,60%,100%{opacity:.25}30%{opacity:1}}',
    '.mjd-tw{font-size:13px;color:var(--muted);white-space:nowrap}',
    '/* reply */',
    '.mjd-reply-btn{flex-shrink:0;width:32px;height:32px;padding:0;border-radius:10px;border:0;background:transparent;color:var(--soft);cursor:pointer;display:grid;place-items:center;opacity:0;transition:opacity .15s ease,background-color .15s ease}',
    '.mjd-reply-btn svg{width:16px;height:16px}',
    '.mjd-row:hover .mjd-reply-btn,.mjd-reply-btn:focus-visible{opacity:1}',
    '.mjd-reply-btn:hover{background:var(--surf2);color:var(--ink)}',
    '@media (hover:none){.mjd-reply-btn{opacity:.6}}',
    '.mjd-quote{display:block;border-inline-start:3px solid currentColor;padding:0 8px;margin:0 0 8px;font-size:13px;line-height:1.55;max-height:42px;overflow:hidden;opacity:.72}',
    '/* bars above the composer */',
    '.mjd-replybar,.mjd-attbar,.mjd-recbar{display:none;align-items:center;gap:12px;margin:0 16px 8px;padding:8px 8px 8px 12px;min-height:56px;background:var(--surf);border:1px solid var(--line);border-radius:12px}',
    '.mjd-replybar{padding-inline-start:16px}',
    '.mjd-replybar.mjd-on,.mjd-attbar.mjd-on,.mjd-recbar.mjd-on{display:flex}',
    '.mjd-rb-tx,.mjd-att-tx{flex:1;min-width:0;font-size:13px;line-height:1.5;color:var(--muted)}',
    '.mjd-rb-tx b,.mjd-att-tx b{display:block;font-size:13px;color:var(--ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.mjd-rb-tx span,.mjd-att-tx span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.mjd-attbar img{width:40px;height:40px;border-radius:12px;object-fit:cover}',
    '.mjd-bar-x{flex-shrink:0;width:36px;height:36px;padding:0;border-radius:12px;border:0;background:transparent;color:var(--muted);cursor:pointer;display:grid;place-items:center}',
    '.mjd-bar-x:hover{background:var(--surf2);color:var(--ink)}',
    '.mjd-bar-x svg{width:16px;height:16px}',
    '.mjd-rec-dot{width:10px;height:10px;border-radius:50%;background:var(--bad);flex-shrink:0;margin-inline-start:4px;animation:mjdBlink 1.4s infinite}',
    '.mjd-rec-time{font-size:15px;font-weight:600;font-variant-numeric:tabular-nums}',
    '.mjd-rec-lbl{flex:1;font-size:13px;color:var(--muted)}',
    '/* composer */',
    '.mjd-ip{padding:12px;display:flex;align-items:center;gap:8px;background:var(--surf);border-top:1px solid var(--line);flex-shrink:0}',
    '.mjd-box{flex:1;min-width:0;display:flex;align-items:center;height:46px;border:1.5px solid var(--line);border-radius:10px;background:var(--bg);transition:border-color .15s ease}',
    '.mjd-box:focus-within{border-color:var(--brand)}',
    '#mjd-panel .mjd-box input{flex:1;min-width:0;height:100%;background:transparent;border:0;outline:0;box-shadow:none;color:var(--ink);font-family:inherit;font-size:14px;padding:0 12px}',
    '.mjd-box input::placeholder{color:var(--soft);opacity:1}',
    '.mjd-att-btn,.mjd-snd{width:46px;height:46px;padding:0;border:0;border-radius:10px;cursor:pointer;display:grid;place-items:center;flex-shrink:0;transition:background-color .15s ease,transform .1s ease}',
    '.mjd-att-btn{background:var(--tint);color:var(--brand)}',
    '.mjd-att-btn svg,.mjd-snd svg{width:20px;height:20px}',
    '.mjd-att-btn.mjd-rec{width:40px;height:40px;margin-inline-end:3px;border-radius:8px;background:transparent;color:var(--brand)}',
    '.mjd-att-btn.mjd-rec:hover{background:var(--surf2)}',
    '.mjd-att-btn.mjd-recording{background:var(--bad)!important;color:#fff}',
    '.mjd-snd{background:var(--btn);color:#fff}',
    '.mjd-snd:hover{background:var(--btnh)}',
    '.mjd-snd:active,.mjd-att-btn:active{transform:scale(.96)}',
    '.mjd-snd svg{transform:scaleX(-1)}',
    '.mjd-snd[disabled]{opacity:.5;cursor:default}',
    '/* history */',
    '.mjd-hist{position:absolute;inset:0;z-index:9;background:var(--bg);display:none;flex-direction:column}',
    '.mjd-hist.mjd-on{display:flex;animation:mjdUp .2s var(--ease) both}',
    '.mjd-hist-hd{display:flex;align-items:center;padding:12px 16px;min-height:68px;margin-bottom:12px;background:var(--hero);color:#fff}',
    '.mjd-hist-hd b{font-size:16px}',
    '.mjd-hist-hd .mjd-ic{color:#fff}',
    '.mjd-hist-hd .mjd-ic:hover{background:rgba(255,255,255,.18)}',
    '.mjd-hist-hd .mjd-ic{margin-inline-start:auto}',
    '.mjd-hist-ls{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:0 16px;display:flex;flex-direction:column;gap:8px}',
    '.mjd-hrow{display:flex;align-items:center;gap:12px;width:100%;flex-shrink:0;text-align:start;padding:12px;border-radius:12px;border:1.5px solid var(--line);background:var(--surf);cursor:pointer;color:var(--ink)}',
    '.mjd-hrow:hover{background:var(--surf2)}',
    '.mjd-hrow.mjd-cur{border-color:var(--brand)}',
    '.mjd-hrow .mjd-ava{width:42px;height:42px;border-radius:50%}',
    '.mjd-hx{flex:1;min-width:0}',
    '.mjd-hx b{display:block;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.mjd-hx span{display:block;font-size:12px;color:var(--muted)}',
    '.mjd-st{width:8px;height:8px;border-radius:50%;flex-shrink:0;background:var(--soft)}',
    '.mjd-st[data-st="open"],.mjd-st[data-st="pending"]{background:var(--btn)}',
    '.mjd-hist-empty{text-align:center;color:var(--muted);font-size:14px;padding:48px 16px}',
    '.mjd-skel{height:68px;border-radius:12px;background:var(--surf);flex-shrink:0;opacity:.6}',
    '.mjd-hist-new{margin:12px 16px 16px;height:48px;border-radius:10px;border:0;cursor:pointer;font-size:14px;font-weight:700;color:#fff;background:var(--btn);display:flex;align-items:center;justify-content:center;gap:8px;flex-shrink:0}',
    '.mjd-hist-new svg{width:18px;height:18px}',
    '/* call screen */',
    '.mjd-call{position:absolute;inset:0;z-index:10;display:none;flex-direction:column;background:linear-gradient(160deg,#1b57d6,#0047bb 55%,#01174e);color:#fff}',
    '.mjd-call.mjd-on{display:flex;container-type:size}',
    '.mjd-call-top{display:flex;justify-content:space-between;padding:16px}',
    '.mjd-call-top button{height:44px;min-width:44px;padding:0 14px;border:0;border-radius:10px;background:rgba(255,255,255,.16);color:#fff;font-size:13px;font-weight:500;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:8px}',
    '.mjd-call-top button:hover{background:rgba(255,255,255,.26)}',
    '.mjd-call-top svg{width:18px;height:18px}',
    '.mjd-call-mid{flex:1;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:0 32px;text-align:center}',
    '.mjd-call-ava{position:relative;width:176px;height:176px;margin-bottom:28px}',
    '.mjd-call-ava i{position:absolute;inset:0;border-radius:50%;background:rgba(255,255,255,.16)}',
    '.mjd-call-ava .mjd-fabpic{position:absolute;left:0;right:0;bottom:0;height:192px;overflow:hidden;border-radius:0 0 88px 88px}',
    '.mjd-call-ava .mjd-cut{position:absolute;top:0;left:50%;width:196px;height:auto;margin-left:-98px}',
    '.mjd-call-ava::before{content:"";position:absolute;inset:0;border-radius:50%;border:2px solid #fff;opacity:0}',
    '.mjd-call[data-st="ring"] .mjd-call-ava::before{animation:mjdRing 1.8s ease-out infinite}',
    '@keyframes mjdRing{0%{transform:scale(1);opacity:.8}100%{transform:scale(1.3);opacity:0}}',
    '.mjd-call-mid>b{font-size:21px;line-height:1.6}',
    '.mjd-call-st{font-size:14px;line-height:1.9;color:#dbe7ff;margin-top:4px;max-width:290px}',
    '/* optional call-back number, only while it rings */',
    '.mjd-ph{display:none;width:100%;max-width:300px;margin-top:20px}',
    '.mjd-call[data-st="ring"] .mjd-ph{display:block}',
    '.mjd-ph form,.mjd-ph-ok{display:none}',
    '.mjd-ph[data-v="form"] form{display:block}',
    '.mjd-ph[data-v="ok"] .mjd-ph-ok{display:block}',
    '.mjd-ph:not([data-v="btn"]) .mjd-ph-open{display:none}',
    '.mjd-ph-open{display:inline-flex;align-items:center;justify-content:center;height:44px;padding:0 20px;border:1.5px solid rgba(255,255,255,.6);border-radius:10px;background:transparent;color:#fff;font-size:14px;font-weight:600;cursor:pointer}',
    '.mjd-ph-open:hover{background:rgba(255,255,255,.14)}',
    '.mjd-ph-open span{font-weight:400;color:#dbe7ff;margin-inline-start:6px}',
    '.mjd-ph label{display:block;font-size:13px;line-height:1.7;color:#dbe7ff;margin-bottom:8px}',
    '.mjd-ph-row{display:flex;gap:8px}',
    '#mjd-root .mjd-ph-row input{flex:1;min-width:0;height:48px;padding:0 12px;border:0;border-radius:10px;background:#fff;color:#01174e;font-family:inherit;font-size:16px;direction:ltr;text-align:right}',
    '.mjd-ph-row button{height:48px;padding:0 18px;border:0;border-radius:10px;background:#01174e;color:#fff;font-size:14px;font-weight:600;cursor:pointer}',
    '.mjd-ph-row button:hover{background:#0a2a75}',
    '.mjd-ph-row button:disabled{opacity:.6;cursor:default}',
    '.mjd-ph-err{font-size:13px;line-height:1.7;color:#ffd9d9;margin-top:6px}',
    '.mjd-ph-err:empty{display:none}',
    '.mjd-ph-skip{height:44px;padding:0 12px;border:0;background:transparent;color:#dbe7ff;font-size:13px;cursor:pointer}',
    '.mjd-ph-ok{font-size:14px;line-height:1.9;padding:10px 14px;border-radius:10px;background:rgba(255,255,255,.14)}',
    '.mjd-ph-ok bdi{font-weight:600}',
    '.mjd-ph-ok button{min-height:32px;padding:0 6px;border:0;background:transparent;color:#fff;font-size:13px;text-decoration:underline;cursor:pointer}',
    '.mjd-call.mjd-ph-on .mjd-call-ava{width:112px;height:112px;margin-bottom:12px}',
    '.mjd-call.mjd-ph-on .mjd-call-ava .mjd-fabpic{height:122px;border-radius:0 0 56px 56px}',
    '.mjd-call.mjd-ph-on .mjd-call-ava .mjd-cut{width:124px;margin-left:-62px}',
    '.mjd-call-time{font-size:32px;line-height:1.4;font-weight:500;font-variant-numeric:tabular-nums;margin-top:8px;display:none}',
    '.mjd-call[data-st="live"] .mjd-call-time{display:block}',
    '.mjd-call-form{display:none;width:100%;margin-top:20px;text-align:start}',
    '.mjd-call.mjd-missed .mjd-call-form{display:block}',
    '.mjd-call-form label{display:block;font-size:13px;font-weight:600;line-height:1.6;margin-bottom:6px}',
    '.mjd-call-form input{display:block;box-sizing:border-box;width:100%;height:48px;border:1.5px solid #fff;border-radius:10px;background:#fff;color:#01174e;padding:0 14px;font:inherit;font-size:16px;outline:0;text-align:start}',
    '.mjd-call-form [aria-invalid="true"]{border-color:#ffb4b4}',
    '.mjd-call-err{font-size:13px;line-height:1.7;color:#ffd9d9;margin-top:6px}',
    '.mjd-call-err:empty{display:none}',
    '.mjd-call-form button{display:block;width:100%;height:48px;margin-top:10px;border:0;border-radius:10px;background:#fff;color:#0047bb;font:inherit;font-size:15px;font-weight:700;cursor:pointer}',
    '.mjd-call-form button:hover{background:#e8f2ff}',
    '.mjd-call-form button:disabled{opacity:.6;cursor:default}',
    '.mjd-call.mjd-missed .mjd-call-ava{width:96px;height:96px;margin-bottom:12px}',
    '.mjd-call.mjd-missed .mjd-call-ava .mjd-fabpic{height:105px;border-radius:0 0 48px 48px}',
    '.mjd-call.mjd-missed .mjd-call-ava .mjd-cut{width:107px;margin-left:-54px}',
    '/* keyboard open: the form needs the room, the picture does not */',
    '@container (max-height:500px){.mjd-call.mjd-missed .mjd-call-ava{display:none}.mjd-call.mjd-missed .mjd-call-form{margin-top:12px}}',
    '.mjd-call.mjd-missed .mjd-call-alt{flex-direction:row}',
    '.mjd-call.mjd-missed .mjd-call-alt button{flex:1;min-width:0}',
    '.mjd-call.mjd-missed .mjd-call-alt #mjd-call-again{background:transparent;border-color:rgba(255,255,255,.6);color:#fff}',
    '.mjd-call.mjd-missed .mjd-call-alt #mjd-call-again:hover{background:rgba(255,255,255,.14)}',
    '.mjd-call-ctl{display:flex;justify-content:center;gap:32px;padding:16px 16px 40px}',
    '.mjd-call-ctl button{border:0;padding:0;background:transparent;color:#fff;cursor:pointer;display:flex;flex-direction:column;align-items:center;gap:8px;font-size:13px;font-weight:500;width:80px}',
    '.mjd-call-ctl i{width:64px;height:64px;border-radius:50%;display:grid;place-items:center;background:rgba(255,255,255,.14);transition:background-color .15s ease}',
    '.mjd-call-ctl svg{width:26px;height:26px}',
    '.mjd-call-ctl button:hover i{background:rgba(255,255,255,.22)}',
    '.mjd-call-ctl [aria-pressed="true"] i{background:#fff;color:#01174e}',
    '.mjd-call-ctl .mjd-call-end i,.mjd-call-ctl .mjd-call-end:hover i{background:#d23b3b}',
    '.mjd-call-ctl .mjd-call-end svg{transform:rotate(135deg)}',
    '.mjd-call:not([data-st="live"]) #mjd-call-mute{display:none}',
    '.mjd-call-alt{display:none;flex-direction:column;gap:8px;padding:8px 24px 24px}',
    '.mjd-call[data-st="done"] .mjd-call-ctl{display:none}',
    '.mjd-call[data-st="done"] .mjd-call-alt{display:flex}',
    '.mjd-call-alt a,.mjd-call-alt button{display:flex;align-items:center;justify-content:center;gap:8px;height:48px;border:1.5px solid rgba(255,255,255,.6);border-radius:10px;background:transparent;color:#fff;font-size:14px;font-weight:600;text-decoration:none;cursor:pointer}',
    '.mjd-call-alt a:hover,.mjd-call-alt button:hover{background:rgba(255,255,255,.14);color:#fff}',
    '.mjd-call-alt #mjd-call-again{background:#fff;border-color:#fff;color:#0047bb;font-weight:700}',
    '.mjd-call-alt #mjd-call-again:hover{background:#e8f2ff}',
    '.mjd-call-alt svg{width:18px;height:18px}',
    '.mjd-call:not(.mjd-bad) #mjd-call-link{display:none}',
    '/* dragging + temporary hide */',
    '#mjd-root.mjd-dragging .mjd-hd,#mjd-root.mjd-dragging #mjd-fab{cursor:grabbing}',
    '#mjd-root.mjd-dragging,#mjd-root.mjd-dragging *{user-select:none!important;-webkit-user-select:none!important}',
    '#mjd-root.mjd-hidden #mjd-fab,#mjd-root.mjd-hidden #mjd-panel,#mjd-root.mjd-hidden #mjd-tz{display:none!important}',
    '#mjd-edge{position:fixed;bottom:30px;width:36px;height:56px;z-index:2147483000;display:none;align-items:center;justify-content:center;border:0;background:#1b57d6;cursor:pointer;box-shadow:0 8px 24px rgba(1,23,78,.3);padding:0}',
    '#mjd-edge.mjd-on{display:flex}',
    '#mjd-edge[data-side="right"]{right:0;left:auto;border-radius:16px 0 0 16px}',
    '#mjd-edge[data-side="left"]{left:0;right:auto;border-radius:0 16px 16px 0}',
    '#mjd-edge .mjd-ava{width:30px;height:30px;border-radius:50%;background:transparent}',
    '/* focus */',
    '#mjd-root button:focus-visible,#mjd-root a:focus-visible,#mjd-root .mjd-sub input:focus-visible{outline:2px solid var(--brand);outline-offset:2px}',
    '#mjd-root .mjd-call :focus-visible,#mjd-root .mjd-hd :focus-visible,#mjd-root .mjd-hist-hd :focus-visible,#mjd-root #mjd-tz :focus-visible{outline-color:#fff}',
    '#mjd-root .mjd-call-ctl button:focus-visible{outline:0}',
    '#mjd-root .mjd-call-ctl button:focus-visible i{outline:2px solid #fff;outline-offset:3px}',
    '/* phones: the open panel is a full-screen sheet (--mjd-vh follows the on-screen keyboard) */',
    '@media (max-width:480px){',
    '#mjd-root #mjd-panel{position:fixed;top:var(--mjd-vt,0);bottom:auto;left:0;right:0;width:100%;max-width:none;height:var(--mjd-vh,100dvh);max-height:none;border-radius:0}',
    '#mjd-root.mjd-opened #mjd-fab{display:none}',
    '#mjd-panel .mjd-hd{cursor:default;touch-action:auto;box-sizing:content-box;height:84px;padding-top:calc(12px + env(safe-area-inset-top))}',
    '#mjd-panel.mjd-live .mjd-hd{height:52px}',
    '.mjd-hist-hd,.mjd-call-top{padding-top:calc(12px + env(safe-area-inset-top))}',
    '.mjd-menu{top:calc(60px + env(safe-area-inset-top))}',
    '#mjd-tz{width:calc(100vw - 44px)}',
    '.mjd-call.mjd-ph-on .mjd-call-ava{display:none}', // الكيبورد مفتوح → المساحة للخانة
    '.mjd-tz-in{padding-inline:94px 12px}',
    '.mjd-tz-pic{width:90px;height:108px}',
    '.mjd-tz-pic .mjd-cut{width:102px;margin-left:-51px}',
    '.mjd-tz-tt{font-size:15px;padding-inline-end:12px}',
    '.mjd-tz-tx{font-size:12px}',
    '#mjd-tz .mjd-callnow{font-size:14px}',
    '.mjd-ip{padding-bottom:calc(12px + env(safe-area-inset-bottom))}',
    '#mjd-panel .mjd-box input,.mjd-sub-form input{font-size:16px}',
    '}',
    '@media (max-height:620px) and (min-width:481px){.mjd-call-ava{width:112px;height:112px;margin-bottom:12px}.mjd-call-ava .mjd-fabpic{height:122px;border-radius:0 0 56px 56px}.mjd-call-ava .mjd-cut{width:124px;margin-left:-62px}.mjd-call-ctl{padding-bottom:20px}}',
    '@media (prefers-reduced-motion:reduce){#mjd-root,#mjd-root *,#mjd-root *::before{animation:none!important;transition:none!important}}'
  ].join('\n');

  function inject(tag, attrs, html) {
    var el = document.createElement(tag);
    for (var k in attrs) el.setAttribute(k, attrs[k]);
    if (html != null) el.innerHTML = html;
    return el;
  }

  // ---------- icons (مجموعة واحدة: 24px / stroke 1.75) ----------
  function ico(d) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>';
  }
  var I = {
    wa: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M17.47 14.38c-.3-.15-1.76-.87-2.03-.97-.27-.1-.47-.15-.67.15-.2.3-.77.97-.94 1.16-.17.2-.35.22-.65.07-.3-.15-1.25-.46-2.39-1.47-.88-.79-1.48-1.76-1.65-2.06-.17-.3-.02-.46.13-.6.13-.14.3-.35.45-.53.15-.17.2-.3.3-.5.1-.2.05-.37-.03-.52-.07-.15-.67-1.61-.91-2.2-.24-.58-.49-.5-.67-.51h-.57c-.2 0-.52.07-.79.37-.27.3-1.04 1.02-1.04 2.48 0 1.46 1.06 2.87 1.21 3.07.15.2 2.1 3.2 5.08 4.49.71.3 1.26.49 1.69.62.71.23 1.36.2 1.87.12.57-.09 1.76-.72 2.01-1.41.25-.7.25-1.29.17-1.41-.07-.13-.27-.2-.57-.35zM12.05 21.79h0a9.87 9.87 0 0 1-5.03-1.38l-.36-.21-3.74.98 1-3.65-.24-.37a9.86 9.86 0 0 1-1.51-5.26c0-5.45 4.44-9.88 9.89-9.88a9.83 9.83 0 0 1 9.88 9.89c0 5.45-4.44 9.88-9.89 9.88zM20.46 3.49A11.82 11.82 0 0 0 12.05 0C5.5 0 .16 5.34.16 11.89c0 2.1.55 4.14 1.59 5.95L.06 24l6.3-1.65a11.88 11.88 0 0 0 5.69 1.45c6.55 0 11.89-5.34 11.89-11.9a11.82 11.82 0 0 0-3.48-8.41z"/></svg>',
    phone: ico('<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.8 19.8 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/>'),
    mail: ico('<rect x="2" y="4" width="20" height="16" rx="3"/><path d="m3 7 9 6 9-6"/>'),
    mic: ico('<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v3"/>'),
    micOff: ico('<path d="m2 2 20 20"/><path d="M18.89 13.23A7 7 0 0 0 19 12v-2M5 10v2a7 7 0 0 0 12 5M15 9.34V5a3 3 0 0 0-5.68-1.33M9 9v3a3 3 0 0 0 5.12 2.12M12 19v3"/>'),
    send: ico('<path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/>'),
    close: ico('<path d="M18 6 6 18M6 6l12 12"/>'),
    more: ico('<path d="M12 5h.01M12 12h.01M12 19h.01" stroke-width="3"/>'),
    chat: ico('<path d="M21 11.5a8.4 8.4 0 0 1-8.5 8.5 8.5 8.5 0 0 1-3.8-.9L3 21l1.9-5.7a8.5 8.5 0 0 1-.9-3.8A8.4 8.4 0 0 1 12.5 3 8.4 8.4 0 0 1 21 11.5z"/>'),
    down: ico('<path d="m6 9 6 6 6-6"/>'),
    next: ico('<path d="m15 18-6-6 6-6"/>'),
    reply: ico('<path d="M9 17l-5-5 5-5"/><path d="M4 12h11a4 4 0 0 1 4 4v2"/>'),
    moon: ico('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>'),
    clip: ico('<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>'),
    hist: ico('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 3"/>'),
    file: ico('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>'),
    pen: ico('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>'),
    hide: ico('<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.4 10.4 0 0 1 12 5c7 0 10 7 10 7a13.2 13.2 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.5 13.5 0 0 0 2 12s3 7 10 7a9.7 9.7 0 0 0 5.39-1.61"/><path d="m2 2 20 20"/>'),
    expand: ico('<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>')
  };

  // ---------- build DOM ----------
  var root = inject('div', { id: 'mjd-root', 'data-side': CFG.position === 'left' ? 'left' : 'right' });
  var styleEl = inject('style', {}, CSS);
  document.head.appendChild(styleEl);

  // ماجد في دايرة صغيرة (قائمة المحادثات ومقبض الحافة)
  function avaHtml() { return cutHtml('mjd-ava'); }
  var WA_ATTRS = 'href="https://wa.me/' + WA + '" target="_blank" rel="noopener"';

  root.appendChild(inject('div', {}, '' +
    '<div id="mjd-panel" data-theme="' + THEME + '" role="dialog" aria-label="محادثة ماجد">' +
      '<div class="mjd-hd">' +
        cutHtml('mjd-hdpic') +
        '<div class="mjd-nm"><b>م. ماجد</b><span class="mjd-role">مستشارك التعليمي</span><span class="mjd-on-now">متاح الآن</span></div>' +
        '<div class="mjd-tools">' +
          (CALL ? '<button class="mjd-hcall" id="mjd-hcall" type="button" aria-label="اتصل بالفريق" title="اتصل بالفريق">' + I.phone + '<span class="mjd-calltime"></span></button>' : '') +
          '<button class="mjd-ic" id="mjd-more" type="button" aria-label="خيارات أكثر" aria-expanded="false" aria-controls="mjd-menu">' + I.more + '</button>' +
          '<button class="mjd-ic" id="mjd-x" type="button" aria-label="إغلاق المحادثة">' + I.close + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="mjd-menu" id="mjd-menu">' +
        '<button type="button" id="mjd-hist-btn">' + I.hist + 'المحادثات السابقة</button>' +
        '<button type="button" id="mjd-new-menu">' + I.pen + 'محادثة جديدة</button>' +
        '<hr/>' +
        '<a class="mjd-inchat" ' + WA_ATTRS + '>' + I.wa + 'واتساب</a>' +
        '<a class="mjd-inchat" href="mailto:' + EMAIL + '">' + I.mail + 'البريد الإلكتروني</a>' +
        '<hr class="mjd-inchat"/>' +
        '<button type="button" id="mjd-theme">' + I.moon + '<span id="mjd-theme-tx"></span></button>' +
        '<button type="button" id="mjd-hide">' + I.hide + 'إخفاء ماجد مؤقتًا</button>' +
        '<div class="mjd-credit">مدعوم بواسطة Engosoft</div>' +
      '</div>' +
      '<div class="mjd-cbar">' +
        (CALL ? '<button class="mjd-cb mjd-cb-call" id="mjd-cb-call" type="button">' + I.phone + 'اتصل بنا</button>' : '') +
        '<a class="mjd-cb" ' + WA_ATTRS + '>' + I.wa + 'واتساب</a>' +
        '<a class="mjd-cb" href="mailto:' + EMAIL + '">' + I.mail + 'إيميل</a>' +
      '</div>' +
      '<div class="mjd-bd" id="mjd-bd"></div>' +
      '<div class="mjd-replybar" id="mjd-replybar"></div>' +
      '<div class="mjd-attbar" id="mjd-attbar"></div>' +
      (VOICE_ON ? '<div class="mjd-recbar" id="mjd-recbar"><span class="mjd-rec-dot"></span><span class="mjd-rec-time" id="mjd-rec-time">0:00</span><span class="mjd-rec-lbl">اضغط المايك للإرسال</span><button class="mjd-bar-x" id="mjd-rec-cancel" type="button" aria-label="إلغاء التسجيل">' + I.close + '</button></div>' : '') +
      '<div class="mjd-ip">' +
        '<button class="mjd-att-btn" id="mjd-att-btn" type="button" aria-label="إرفاق ملف" title="إرفاق ملف">' + I.clip + '</button>' +
        '<div class="mjd-box">' +
          '<input id="mjd-in" type="text" placeholder="اكتب رسالتك" aria-label="رسالة" enterkeyhint="send" autocomplete="off"/>' +
          (VOICE_ON ? '<button class="mjd-att-btn mjd-rec" id="mjd-rec-btn" type="button" aria-label="تسجيل صوتي" title="تسجيل صوتي">' + I.mic + '</button>' : '') +
        '</div>' +
        '<button class="mjd-snd" id="mjd-send" type="button" aria-label="إرسال">' + I.send + '</button>' +
      '</div>' +
      '<input type="file" id="mjd-file" hidden accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm,audio/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip"/>' +
      '<div class="mjd-hist" id="mjd-hist" role="dialog" aria-label="المحادثات السابقة">' +
        '<div class="mjd-hist-hd"><b>المحادثات السابقة</b><button class="mjd-ic" id="mjd-hist-x" type="button" aria-label="رجوع">' + I.close + '</button></div>' +
        '<div class="mjd-hist-ls" id="mjd-hist-ls"></div>' +
        '<button class="mjd-hist-new" id="mjd-new" type="button">' + I.pen + 'محادثة جديدة</button>' +
      '</div>' +
      '<div class="mjd-call" id="mjd-call" data-st="idle" role="dialog" aria-label="مكالمة مع فريق إنجوسوفت">' +
        '<div class="mjd-call-top">' +
          '<button type="button" id="mjd-call-chat">' + I.chat + 'المحادثة</button>' +
          '<button type="button" id="mjd-call-min" aria-label="تصغير" title="تصغير">' + I.down + '</button>' +
        '</div>' +
        '<div class="mjd-call-mid">' +
          '<div class="mjd-call-ava"><i></i>' + cutHtml('mjd-fabpic') + '</div>' +
          '<b>فريق إنجوسوفت</b>' +
          '<div class="mjd-call-st" id="mjd-call-st" role="status"></div>' +
          '<div class="mjd-call-time" id="mjd-call-time"></div>' +
          '<div class="mjd-ph" id="mjd-ph" data-v="btn">' +
            '<button type="button" class="mjd-ph-open" id="mjd-ph-open"></button>' +
            '<form id="mjd-ph-form" novalidate>' +
              '<label for="mjd-ph-in" id="mjd-ph-lb"></label>' +
              '<div class="mjd-ph-row"><input id="mjd-ph-in" type="tel" inputmode="tel" autocomplete="tel" maxlength="24" placeholder="رقم الجوال" aria-describedby="mjd-ph-err"/><button type="submit" id="mjd-ph-save">حفظ</button></div>' +
              '<div class="mjd-ph-err" id="mjd-ph-err" role="alert"></div>' +
              '<button type="button" class="mjd-ph-skip" id="mjd-ph-skip">بدون رقم</button>' +
            '</form>' +
            '<div class="mjd-ph-ok" role="status">تم حفظ رقمك <bdi dir="ltr" id="mjd-ph-num"></bdi><button type="button" id="mjd-ph-edit">تعديل</button></div>' +
          '</div>' +
          '<form class="mjd-call-form" id="mjd-call-form" novalidate>' +
            '<label for="mjd-call-contact">رقم الجوال أو البريد الإلكتروني</label>' +
            '<input id="mjd-call-contact" type="text" inputmode="tel" autocomplete="tel" maxlength="120" dir="auto" aria-describedby="mjd-call-err"/>' +
            '<div class="mjd-call-err" id="mjd-call-err" role="alert"></div>' +
            '<button type="submit" id="mjd-call-send">اطلب معاودة الاتصال</button>' +
          '</form>' +
        '</div>' +
        '<div class="mjd-call-ctl">' +
          '<button type="button" id="mjd-call-mute" aria-pressed="false"></button>' +
          '<button type="button" class="mjd-call-end" id="mjd-call-end"><i>' + I.phone + '</i>إنهاء</button>' +
        '</div>' +
        '<div class="mjd-call-alt">' +
          '<button type="button" id="mjd-call-again">' + I.phone + 'اتصل مرة أخرى</button>' +
          (CALL ? '<a id="mjd-call-link" href="' + CALL.link + '" target="_blank" rel="noopener">افتح صفحة الاتصال</a>' : '') +
          '<button type="button" id="mjd-call-back">' + I.chat + 'اكتب لماجد</button>' +
        '</div>' +
        '<audio id="mjd-call-au" autoplay playsinline></audio>' +
      '</div>' +
    '</div>' +
    '<div id="mjd-tz" role="group" aria-label="رسالة من ماجد"><button class="mjd-tz-x" type="button" aria-label="إخفاء">' + I.close + '</button><div class="mjd-tz-in" id="mjd-tz-in"></div></div>' +
    '<button id="mjd-fab" type="button" aria-label="تحدّث مع ماجد">' + cutHtml('mjd-fabpic') + '<span class="mjd-dot"></span><span class="mjd-fabcall">' + I.phone + '<span class="mjd-calltime"></span></span></button>' +
    '<button id="mjd-edge" type="button" data-side="right" aria-label="إظهار مساعد ماجد" title="إظهار ماجد">' + avaHtml() + '</button>'
  ));
  document.body.appendChild(root);

  var panel = document.getElementById('mjd-panel');
  var bd = document.getElementById('mjd-bd');
  var input = document.getElementById('mjd-in');
  var sendBtn = document.getElementById('mjd-send');
  var attBar = document.getElementById('mjd-attbar');
  var replyBar = document.getElementById('mjd-replybar');
  var fileIn = document.getElementById('mjd-file');
  var recBtn = document.getElementById('mjd-rec-btn');
  var recBar = document.getElementById('mjd-recbar');
  var recTime = document.getElementById('mjd-rec-time');
  var tz = document.getElementById('mjd-tz');
  var tzIn = document.getElementById('mjd-tz-in');
  var hist = document.getElementById('mjd-hist');
  var histLs = document.getElementById('mjd-hist-ls');

  // ---------- rendering ----------
  function scrollDown() { bd.scrollTop = bd.scrollHeight; }
  function esc(s) { var d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; }
  // escape first (XSS-safe), then turn bare http(s) URLs into clickable links
  function linkify(s) {
    return esc(s).replace(/https?:\/\/[^\s<>"']+/g, function (u) {
      var tail = '';
      var m = u.match(/[)\].,!?؟،;:]+$/);   // don't swallow trailing punctuation
      if (m) { tail = m[0]; u = u.slice(0, u.length - tail.length); }
      return '<a href="' + u + '" target="_blank" rel="noopener">' + u + '</a>' + tail;
    });
  }
  // ---------- lightweight markdown → safe HTML (for bot replies) ----------
  // Botpress sends markdown-ish text (**bold**, lists, headings). We escape first
  // (XSS-safe) then re-introduce only a small, known set of tags.
  function mdInline(s) {
    var store = [];
    var hold = function (html) { store.push(html); return '\u0000' + (store.length - 1) + '\u0000'; };
    // inline code first, so its contents aren't touched by other rules
    s = s.replace(/`([^`]+)`/g, function (_, c) { return hold('<code>' + c + '</code>'); });
    // [text](url) links
    s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, function (_, t, u) {
      return hold('<a href="' + u + '" target="_blank" rel="noopener">' + t + '</a>');
    });
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    s = s.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
    // bare URLs (kept out of any link we already built via placeholders)
    s = s.replace(/https?:\/\/[^\s<>"']+/g, function (u) {
      var tail = '', m = u.match(/[)\].,!?؟،;:]+$/);
      if (m) { tail = m[0]; u = u.slice(0, u.length - tail.length); }
      return hold('<a href="' + u + '" target="_blank" rel="noopener">' + u + '</a>') + tail;
    });
    return s.replace(/\u0000(\d+)\u0000/g, function (_, i) { return store[+i]; });
  }
  function mdToHtml(src) {
    var lines = esc(src || '').split(/\r?\n/);
    var html = '', para = [], listType = null;
    var flushPara = function () { if (para.length) { html += '<p>' + mdInline(para.join('<br>')) + '</p>'; para = []; } };
    var closeList = function () { if (listType) { html += '</' + listType + '>'; listType = null; } };
    for (var i = 0; i < lines.length; i++) {
      var t = lines[i].trim();
      if (!t) { flushPara(); closeList(); continue; }
      var h = t.match(/^(#{1,3})\s+(.*)$/);
      var ul = t.match(/^[-*•]\s+(.*)$/);
      var ol = t.match(/^(\d+)[.)]\s+(.*)$/);
      if (/^(-{3,}|_{3,}|\*{3,})$/.test(t)) { flushPara(); closeList(); html += '<hr>'; continue; }
      if (h) { flushPara(); closeList(); html += '<div class="mjd-h mjd-h' + h[1].length + '">' + mdInline(h[2]) + '</div>'; continue; }
      if (ul) { flushPara(); if (listType !== 'ul') { closeList(); html += '<ul>'; listType = 'ul'; } html += '<li>' + mdInline(ul[1]) + '</li>'; continue; }
      if (ol) { flushPara(); if (listType !== 'ol') { closeList(); html += '<ol>'; listType = 'ol'; } html += '<li>' + mdInline(ol[2]) + '</li>'; continue; }
      closeList(); para.push(t);
    }
    flushPara(); closeList();
    return html || '<p></p>';
  }
  function fmtSize(b) {
    b = Number(b) || 0;
    if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB';
    if (b >= 1024) return Math.round(b / 1024) + ' KB';
    return b + ' B';
  }
  function fmtRel(ts) {
    if (!ts) return '';
    var ms = ts > 1e12 ? ts : ts * 1000;
    var d = Date.now() - ms;
    if (d < 90e3) return 'الآن';
    if (d < 3600e3) return 'من ' + Math.round(d / 60e3) + ' دقيقة';
    if (d < 86400e3) return 'من ' + Math.round(d / 3600e3) + ' ساعة';
    if (d < 7 * 86400e3) return 'من ' + Math.round(d / 86400e3) + ' يوم';
    try { return new Date(ms).toLocaleDateString('ar-EG', { day: 'numeric', month: 'short' }); } catch (e) { return ''; }
  }
  function cleanUrl(raw) {
    var url = String(raw || '').trim();
    while (/[)\]}>.,;!?،؛]/.test(url.slice(-1))) url = url.slice(0, -1);
    return url;
  }
  // «#mjd-media=image»: وسم البريدج المخزن في نص Chatwoot عشان نوع الميديا
  // ميتحولش لرابط نصي بعد إعادة فتح المحادثة (الـ fragment مبيوصلش للسيرفر أصلًا)
  var MJD_MEDIA_TAG = /#mjd-media=(image|video|audio|voice|file)\b/i;
  function stripMediaTag(url) {
    return String(url || '').replace(MJD_MEDIA_TAG, '').replace(/#$/, '');
  }
  function mediaKindFromUrl(url) {
    var tagged = String(url || '').match(MJD_MEDIA_TAG);
    if (tagged) {
      var k = tagged[1].toLowerCase();
      return k === 'voice' ? 'audio' : k;
    }
    var base = String(url || '').split(/[?#]/)[0].toLowerCase();
    if (/\.(png|jpe?g|webp|gif|svg)$/.test(base)) return 'image';
    if (/\.(mp4|webm|mov|m4v)$/.test(base)) return 'video';
    if (/\.(mp3|m4a|aac|ogg|oga|wav|webm)$/.test(base)) return 'audio';
    if (/\.(pdf|docx?|xlsx?|pptx?|txt|csv|zip)$/.test(base)) return 'file';
    // روابط Botpress CDN غالبًا بدون امتداد — جرّبها كصورة (في fallback للخطأ)
    if (/^https?:\/\/[^\/]*\bbpcontent\.cloud\//i.test(base) || /^https?:\/\/files\.botpress\.cloud\//i.test(base)) return 'image';
    return '';
  }
  function mediaTitleFromUrl(url, kind) {
    try {
      var path = new URL(url).pathname.split('/').pop() || '';
      return decodeURIComponent(path) || kind || 'file';
    } catch (e) {
      return kind || 'file';
    }
  }
  function detectMediaInText(text) {
    var body = String(text || '');
    var urls = body.match(/https?:\/\/[^\s<>"']+/g) || [];
    for (var i = 0; i < urls.length; i++) {
      var raw = urls[i];
      var url = cleanUrl(raw);
      var kind = mediaKindFromUrl(url);
      if (!kind) continue;
      var caption = body.replace(raw, '').replace(url, '').trim()
        .replace(/!\[[^\]]*]\(\s*\)/g, '')
        .replace(/\[[^\]]*]\(\s*\)/g, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      var captionAsTitle = caption && caption.length <= 80 && caption.indexOf('\n') < 0;
      var cleanedUrl = stripMediaTag(url);
      return {
        kind: kind,
        url: cleanedUrl,
        caption: captionAsTitle ? '' : caption,
        title: captionAsTitle ? caption : mediaTitleFromUrl(cleanedUrl, kind)
      };
    }
    return null;
  }
  function objectAttrs(value) {
    if (!value) return {};
    if (typeof value === 'object') return value;
    if (typeof value === 'string') {
      try {
        var parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' ? parsed : {};
      } catch (e) {}
    }
    return {};
  }

  // وضع المحادثة: أول ما العميل يبدأ يتكلم أزرار التواصل تتنقل للقائمة، والهيدر يصغر، وزرار الاتصال يظهر فيه
  function setLive(on) {
    live = !!on;
    panel.classList.toggle('mjd-live', live);
  }

  // ---------- الوقت واليوم ----------
  // renderTs: وقت الرسالة اللي بتترسم دلوقتي (من السجل/الستريم)، و0 = رسالة محلية → الآن.
  var renderTs = 0, lastDay = '';
  function tsMs(v) {
    if (v == null || v === '') return 0;
    var n = Number(v);
    if (isNaN(n)) n = Date.parse(v) || 0;
    return n && n < 1e12 ? n * 1000 : n;
  }
  function fmtTime(ms) {
    try { return new Date(ms).toLocaleTimeString('ar-EG-u-nu-latn', { hour: 'numeric', minute: '2-digit' }); } catch (e) { return ''; }
  }
  function dayLabel(ms) {
    var d = new Date(ms), t = new Date();
    if (d.toDateString() === t.toDateString()) return 'اليوم';
    t.setDate(t.getDate() - 1);
    if (d.toDateString() === t.toDateString()) return 'أمس';
    try { return d.toLocaleDateString('ar-EG-u-nu-latn', { day: 'numeric', month: 'long' }); } catch (e) { return ''; }
  }
  // كل عنصر في المحادثة بيتضاف من هنا: فاصل اليوم لو اليوم اتغيّر
  function addItem(el) {
    var ms = renderTs || Date.now(), day = new Date(ms).toDateString();
    if (day !== lastDay) { lastDay = day; bd.appendChild(inject('div', { class: 'mjd-day' }, esc(dayLabel(ms)))); }
    bd.appendChild(el);
    scrollDown();
  }
  function addBubble(role, inner) {
    var time = fmtTime(renderTs || Date.now());
    var row = inject('div', { class: 'mjd-row mjd-' + role, 'data-time': time },
      '<div class="mjd-bub">' + inner + '<time class="mjd-t">' + esc(time) + '</time></div>');
    // رسايل ورا بعض من نفس الشخص في نفس الدقيقة → الوقت على آخر واحدة بس
    var prev = bd.lastElementChild;
    if (prev && prev.classList.contains('mjd-' + role) && prev.getAttribute('data-time') === time) {
      var old = prev.querySelector('.mjd-t');
      if (old) old.remove();
    }
    addItem(row);
    attachReply(row, role);
  }
  function clearBody() { bd.innerHTML = ''; lastDay = ''; hideTyping(); }

  // ---------- reply-to-message ----------
  var replyTo = null; // { text, role } captured for the next send
  function attachReply(row, role) {
    var bub = row.querySelector('.mjd-tx');
    if (!bub) return;
    var btn = inject('button', { class: 'mjd-reply-btn', type: 'button', 'aria-label': 'رد على هذه الرسالة', title: 'رد' }, I.reply);
    btn.addEventListener('click', function () { startReply(bub.textContent || '', role); });
    row.appendChild(btn);
  }
  function startReply(text, role) {
    text = (text || '').replace(/\s+/g, ' ').trim();
    if (!text) return;
    replyTo = { text: text, role: role };
    var who = role === 'me' ? 'ردًّا على رسالتك' : 'ردًّا على ماجد';
    replyBar.innerHTML = '<div class="mjd-rb-tx"><b>' + esc(who) + '</b><span>' + esc(text.slice(0, 140)) + '</span></div>' +
      '<button class="mjd-bar-x mjd-rb-x" type="button" aria-label="إلغاء الرد">' + I.close + '</button>';
    replyBar.querySelector('.mjd-rb-x').addEventListener('click', clearReply);
    replyBar.classList.add('mjd-on');
    try { input.focus(); } catch (e) {}
  }
  function clearReply() {
    replyTo = null;
    replyBar.classList.remove('mjd-on');
    replyBar.innerHTML = '';
  }

  function addBot(html, isMd) {
    addBubble('bot', '<div class="mjd-tx' + (isMd ? ' mjd-md' : '') + '">' + html + '</div>');
  }
  function addMe(text, quote) {
    addBubble('me', (quote ? '<span class="mjd-quote">' + esc(String(quote).slice(0, 200)) + '</span>' : '') +
      '<div class="mjd-tx">' + esc(text) + '</div>');
  }
  function subscribeBackendEnabled() {
    return SUBSCRIBE_CFG.enabled && (!sessionConfig.subscribe || sessionConfig.subscribe.enabled !== false);
  }
  function subscribeState() {
    try {
      if (localStorage.getItem(SUBSCRIBE_DONE_KEY) === '1') return 'subscribed';
      return sessionStorage.getItem(SUBSCRIBE_KEY) || '';
    } catch (e) { return ''; }
  }
  function markSubscribeState(state) {
    try {
      sessionStorage.setItem(SUBSCRIBE_KEY, state);
      if (state === 'subscribed') localStorage.setItem(SUBSCRIBE_DONE_KEY, '1');
    } catch (e) {}
  }
  function canShowSubscribe(kind) {
    if (!subscribeBackendEnabled() || isLoggedIn()) return false;
    var st = subscribeState();
    if (st === 'subscribed' || st === 'dismissed') return false;
    if (kind === 'after_reply' && (subAfterReplyShown || st === 'after_seen')) return false;
    if (kind === 'exit' && subExitShown) return false;
    return true;
  }
  function removeSubscribeCard() {
    if (subCard && subCard.parentNode) subCard.parentNode.removeChild(subCard);
    subCard = null;
  }
  function setSubscribeMsg(el, text, bad) {
    el.textContent = text || '';
    if (subCard) subCard.classList.toggle('mjd-err', !!bad);
  }
  function submitSubscribe(email, source, msg, btn) {
    email = String(email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/i.test(email)) {
      setSubscribeMsg(msg, 'اكتب بريدًا إلكترونيًا صحيحًا.', true);
      return;
    }
    btn.disabled = true;
    setSubscribeMsg(msg, 'جاري الاشتراك…');
    fetch(BRIDGE + '/widget/subscribe', {
      method: 'POST',
      headers: authHeaders(convId, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        email: email,
        name: userData.name || '',
        conversationId: convId,
        source: source,
        userData: userData
      })
    }).then(function (r) {
      if (!r.ok) throw new Error('bad_status');
      markSubscribeState('subscribed');
      if (subCard) {
        subCard.classList.add('mjd-ok');
        subCard.innerHTML = '<div class="mjd-sub-hd"><div><b>تم الاشتراك بنجاح.</b><span>ستصلك تحديثات ماجد على بريدك الإلكتروني عند توفر أخبار مهمة.</span></div></div>';
      }
      if (source === 'exit') setTimeout(function () { closePanel(true); }, 900);
    }).catch(function () {
      btn.disabled = false;
      setSubscribeMsg(msg, 'تعذّر الاشتراك الآن. جرّب مرة أخرى لاحقًا.', true);
    });
  }
  function showSubscribeCard(kind) {
    if (!canShowSubscribe(kind)) return false;
    removeSubscribeCard();
    var isExit = kind === 'exit';
    if (isExit) subExitShown = true;
    else {
      subAfterReplyShown = true;
      try { sessionStorage.setItem(SUBSCRIBE_KEY, 'after_seen'); } catch (e) {}
    }
    var title = isExit ? SUBSCRIBE_CFG.exitTitle : SUBSCRIBE_CFG.title;
    var text = isExit ? SUBSCRIBE_CFG.exitText : SUBSCRIBE_CFG.text;
    subCard = inject('div', { class: 'mjd-sub', role: 'group', 'aria-label': title },
      '<div class="mjd-sub-hd">' +
        '<div><b>' + esc(title) + '</b><span>' + esc(text) + '</span></div>' +
        '<button class="mjd-sub-x" type="button" aria-label="إغلاق">' + I.close + '</button>' +
      '</div>' +
      '<div class="mjd-sub-form">' +
        '<input type="email" inputmode="email" autocomplete="email" placeholder="بريدك الإلكتروني"/>' +
        '<button class="mjd-sub-btn" type="button">' + (isExit ? 'اشترك وأغلق' : 'اشترك') + '</button>' +
      '</div>' +
      '<button class="mjd-sub-skip" type="button">' + (isExit ? 'لا، شكرًا' : 'ليس الآن') + '</button>' +
      '<div class="mjd-sub-msg" aria-live="polite"></div>');
    var mail = subCard.querySelector('input');
    var btn = subCard.querySelector('.mjd-sub-btn');
    var skip = subCard.querySelector('.mjd-sub-skip');
    var close = subCard.querySelector('.mjd-sub-x');
    var msg = subCard.querySelector('.mjd-sub-msg');
    btn.addEventListener('click', function () { submitSubscribe(mail.value, kind, msg, btn); });
    mail.addEventListener('keydown', function (e) { if (e.key === 'Enter') submitSubscribe(mail.value, kind, msg, btn); });
    skip.addEventListener('click', function () {
      markSubscribeState('dismissed');
      removeSubscribeCard();
      if (isExit) closePanel(true);
    });
    close.addEventListener('click', function () {
      removeSubscribeCard();
      if (isExit) closePanel(true);
    });
    addItem(subCard);
    return true;
  }
  function fileChipHtml(name, size, url) {
    return '<a class="mjd-file"' + (url ? ' href="' + esc(url) + '" target="_blank" rel="noopener"' : '') + '>' +
      '<span class="mjd-fi">' + I.file + '</span>' +
      '<span><b>' + esc(name || 'ملف') + '</b><span>' + fmtSize(size) + '</span></span></a>';
  }
  // فقاعة صورة موحّدة: skeleton أثناء التحميل، الصورة كاملة بنسبتها الأصلية (بدون قص)،
  // سقف ارتفاع للصور الطويلة جدًا + زر «الحجم الكامل»، وfallback برابط لو فشل التحميل.
  function buildImageMedia(el, url, title) {
    var openUrl = stripMediaTag(url);
    el.classList.add('mjd-haspic', 'mjd-imgloading');
    var pic = inject('a', {
      class: 'mjd-pic', href: openUrl, target: '_blank', rel: 'noopener',
      'aria-label': 'افتح الصورة بالحجم الكامل'
    }, '');
    var img = new Image();
    img.alt = title || 'صورة';
    // eager عمدًا: lazy جوة panel مقفول (display:none) عمره ما يحمّل → skeleton للأبد
    img.decoding = 'async';
    img.onload = function () {
      el.classList.remove('mjd-imgloading');
      // بورتريه طويل (الارتفاع > 1.5× العرض): سقف 340px مع contain — إطار بدون قص
      if (img.naturalHeight > img.naturalWidth * 1.5) {
        el.classList.add('mjd-tall');
        var full = inject('button', { class: 'mjd-full', type: 'button', 'aria-label': 'عرض الصورة بالحجم الكامل' },
          I.expand + '<span>الحجم الكامل</span>');
        full.addEventListener('click', function (ev) {
          ev.preventDefault(); ev.stopPropagation();
          window.open(openUrl, '_blank', 'noopener');
        });
        pic.appendChild(full);
      }
      scrollDown();
    };
    img.onerror = function () {
      el.classList.remove('mjd-imgloading', 'mjd-haspic', 'mjd-tall');
      pic.remove();
      el.insertBefore(inject('div', { class: 'mjd-imgerr' },
        'تعذّر تحميل الصورة — <a href="' + esc(openUrl) + '" target="_blank" rel="noopener">افتحها من هنا</a>'),
        el.firstChild);
      scrollDown();
    };
    img.src = openUrl;
    pic.appendChild(img);
    el.appendChild(pic);
  }
  // attachment bubble (image/video/audio preview, otherwise a file chip)
  function addAttachment(att, mine) {
    var kind = att.file_type || att.kind || 'file';
    var url = att.data_url || att.url || '';
    var el = inject('div', { class: 'mjd-media' + (mine ? ' mjd-mine' : '') }, '');
    if (kind === 'image' && url) buildImageMedia(el, url, att.name || 'صورة');
    else if (kind === 'video' && url) el.innerHTML = '<video src="' + esc(url) + '" controls></video>';
    else if (kind === 'audio' && url) el.innerHTML = '<audio src="' + esc(url) + '" controls></audio>';
    else el.innerHTML = fileChipHtml(att.name, att.file_size || att.size, url);
    addItem(el);
  }
  // customer's own voice note → an inline audio player of their recording. We show the
  // recording (not the transcript) so the spoken text stays private; only the bot sees it.
  function addVoiceNote(blob) {
    var url = '';
    try { url = URL.createObjectURL(blob); } catch (e) {}
    if (url) addAttachment({ file_type: 'audio', data_url: url }, true);
  }
  function addCard(attrs) {
    var items = (attrs && attrs.items) || [];
    items.forEach(function (it) {
      var h = (it.media_url || it.image_url ? '<img src="' + esc(it.media_url || it.image_url) + '" alt=""/>' : '') +
        '<div class="mjd-ct"><b>' + esc(it.title) + '</b>' + (it.description ? '<span>' + esc(it.description) + '</span>' : '') + '</div>';
      (it.actions || []).forEach(function (a) {
        if (a.type === 'link') h += '<a href="' + esc(a.uri) + '" target="_blank" rel="noopener">' + esc(a.text) + '</a>';
        else h += '<button data-pb="' + esc(a.payload || a.text) + '">' + esc(a.text) + '</button>';
      });
      var card = inject('div', { class: 'mjd-card' }, h);
      card.querySelectorAll('button[data-pb]').forEach(function (btn) {
        // send the postback value to the bot, but show the human label in the bubble
        btn.addEventListener('click', function () { sendMessage(btn.getAttribute('data-pb'), btn.textContent); });
      });
      addItem(card);
    });
  }
  function addOptions(attrs, content) {
    var items = (attrs && attrs.items) || [];
    if (content) addBot(mdToHtml(content), true);
    var wrap = inject('div', { class: 'mjd-options' }, '');
    items.forEach(function (it) {
      var b = inject('button', { class: 'mjd-opt', type: 'button', 'data-val': it.value || it.title || '' }, '<span>' + esc(it.title || it.value || 'اختيار') + '</span>' + I.next);
      // the customer sees the label they clicked; the bot receives the option value
      b.addEventListener('click', function () { sendMessage(b.getAttribute('data-val'), b.textContent); });
      wrap.appendChild(b);
    });
    if (items.length) addItem(wrap);
  }
  function addMedia(attrs, content) {
    attrs = attrs || {};
    var url = stripMediaTag(attrs.url || '');
    var kind = attrs.media_type || 'file';
    var title = attrs.title || mediaTitleFromUrl(url, kind) || url || 'ملف';
    var caption = String(content || '').trim();
    if (caption && caption !== title && caption !== url) addBot(mdToHtml(caption), true);
    var el = inject('div', { class: 'mjd-media' }, '');
    if (url && kind === 'image') {
      buildImageMedia(el, url, title);
      el.appendChild(inject('a', { href: url, target: '_blank', rel: 'noopener' }, esc(title)));
    } else if (url && kind === 'video') {
      el.innerHTML = '<video src="' + esc(url) + '" controls></video>' +
        '<a href="' + esc(url) + '" target="_blank" rel="noopener">' + esc(title) + '</a>';
    } else if (url && (kind === 'audio' || kind === 'voice')) {
      el.innerHTML = '<audio src="' + esc(url) + '" controls></audio>' +
        '<a href="' + esc(url) + '" target="_blank" rel="noopener">' + esc(title) + '</a>';
    } else if (url) {
      el.innerHTML = '<a href="' + esc(url) + '" target="_blank" rel="noopener">' + esc(title) + '</a>';
    } else {
      el.innerHTML = '<a>' + esc(title) + '</a>';
    }
    addItem(el);
  }
  var typingEl = null, typingTimer = null;
  // rotating "thinking" phrases shown while Majed prepares a reply
  var THINK_PHRASES = [
    'ماجد يفكّر…',
    'يُجهّز الرد…',
    'يراجع التفاصيل…',
    'يبحث عن أفضل إجابة…',
    'لحظة من فضلك…',
    'بعد ثوانٍ يصلك الرد…'
  ];
  function showTyping() {
    if (typingEl) return;
    typingEl = inject('div', { class: 'mjd-typing' },
      '<span class="mjd-dots"><i></i><i></i><i></i></span><span class="mjd-tw"></span>');
    var tw = typingEl.querySelector('.mjd-tw');
    var i = Math.floor(Math.random() * THINK_PHRASES.length);
    var rotate = function () {
      tw.textContent = THINK_PHRASES[i % THINK_PHRASES.length];
      i++;
    };
    rotate();
    typingTimer = setInterval(rotate, 2400);
    bd.appendChild(typingEl); scrollDown();
  }
  function hideTyping() {
    if (typingTimer) { clearInterval(typingTimer); typingTimer = null; }
    if (typingEl) { typingEl.remove(); typingEl = null; }
  }

  // one agent/bot message (from SSE or transcript) → the right bubble type
  function renderAgentMessage(m) {
    m = m || {};
    renderTs = tsMs(m.created_at);
    m.content_attributes = objectAttrs(m.content_attributes);
    var inlineMedia = (!m.content_type || m.content_type === 'text') && m.content ? detectMediaInText(m.content) : null;
    if (inlineMedia) {
      if (inlineMedia.caption) addBot(mdToHtml(inlineMedia.caption), true);
      addMedia({ media_type: inlineMedia.kind, url: inlineMedia.url, title: inlineMedia.title }, '');
    } else if (m.content_type === 'cards' && m.content_attributes && (m.content_attributes.items || []).length) {
      if (m.content) addBot(mdToHtml(m.content), true);
      addCard(m.content_attributes);
    } else if (m.content_type === 'input_select' && m.content_attributes) {
      addOptions(m.content_attributes, m.content);
    } else if (m.content_type === 'media' && m.content_attributes) {
      addMedia(m.content_attributes, m.content);
    } else if (m.content) {
      addBot(mdToHtml(m.content), true);
    }
    (m.attachments || []).forEach(function (a) { addAttachment(a, false); });
    renderTs = 0;
  }

  // ---------- network ----------
  function fetchUserContext() {
    return fetch(USER_CTX_URL, { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (ctx) {
        if (!ctx) {
          console.info('[Majed] user context: فارغ — زائر غير مسجّل أو /ai_webhook/user_context غير متاح');
          return {};
        }
        var u = ctx.user || {}, lp = ctx.learning_progress || {};
        var out = {
          name: u.name || '', email: u.email || '',
          odoo_user_id: String(u.user_id || ''),
          enrolled_courses: String(lp.total_courses_enrolled || 0),
          remaining_lessons: String(lp.total_remaining_lessons || 0),
          progress_percent: String(lp.average_progress || 0),
          courses_json: JSON.stringify(ctx.courses || [])
        };
        if (!out.name && !out.email) console.info('[Majed] user context: بدون اسم/إيميل — هيتعامل كزائر');
        else console.info('[Majed] user context: ' + out.name + ' · كورسات=' + out.enrolled_courses);
        return out;
      })
      .catch(function () {
        console.info('[Majed] user context fetch فشل — هيتعامل كزائر');
        return {};
      });
  }
  function ensureCtx(force) {
    if (force || !ctxPromise) {
      var requestSeq = ++ctxRequestSeq;
      ctxPromise = fetchUserContext().then(function (ud) {
        if (requestSeq === ctxRequestSeq) userData = ud || {};
        return userData;
      });
    }
    return ctxPromise;
  }

  function uid() { return userData.odoo_user_id || userData.email || 'anon'; }
  function isLoggedIn() { return !!(userData && (userData.email || userData.odoo_user_id)); }
  // Login/logout can happen without a full page reload in Odoo. Re-read the
  // session when the page becomes visible and refresh the teaser audience if
  // the auth state changed while the widget was open.
  function refreshUserContext() {
    var wasLoggedIn = isLoggedIn();
    return ensureCtx(true).then(function () {
      var nowLoggedIn = isLoggedIn();
      if (wasLoggedIn !== nowLoggedIn && typeof hideTeaser === 'function') {
        hideTeaser();
        tzIndex = 0;
        if (typeof showTeaser === 'function') showTeaser(0);
      }
      return userData;
    });
  }
  function storageKey() { return STORE_PREFIX + uid(); }
  function listKey() { return LIST_PREFIX + uid(); }

  function loadStoredRecord() {
    try {
      var raw = localStorage.getItem(storageKey());
      if (!raw) return null;
      var d = JSON.parse(raw);
      if (!d || !d.conversationId) return null;
      if (Date.now() - (d.ts || 0) > 14 * 24 * 60 * 60 * 1000) return null;
      return { id: String(d.conversationId), token: d.token ? String(d.token) : '' };
    } catch (e) { return null; }
  }
  function loadStoredConv() {
    var rec = loadStoredRecord();
    return rec ? rec.id : '';
  }
  function saveStoredConv(id) {
    var rec = { conversationId: id, ts: Date.now() };
    var t = tokenFor(id);
    if (t) rec.token = t;
    try { localStorage.setItem(storageKey(), JSON.stringify(rec)); } catch (e) {}
  }
  // conversation tokens: memory first, then the stored records (current + history list)
  function setToken(id, token) { if (id && token) convTokens[String(id)] = String(token); }
  function tokenFor(id) {
    if (!id) return '';
    id = String(id);
    if (convTokens[id]) return convTokens[id];
    var rec = loadStoredRecord();
    if (rec && rec.id === id && rec.token) return (convTokens[id] = rec.token);
    try {
      var arr = JSON.parse(localStorage.getItem(listKey()) || '[]');
      for (var i = 0; arr instanceof Array && i < arr.length; i++) {
        if (arr[i] && String(arr[i].id) === id && arr[i].token) return (convTokens[id] = String(arr[i].token));
      }
    } catch (e) {}
    return '';
  }
  // The page the customer is on, sent with each message so the bot knows where they are.
  // Stable for the same page (no time, no ids); pathname only, never the query string.
  // course: only on a single course/product page (the same check and name the course teaser uses).
  function pageInfo() {
    var p = {};
    try {
      var path = String(location.pathname || '').slice(0, 300);
      if (path) p.path = path;
      var title = String(document.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (title) p.title = title;
      var course = tzMatchesPage(COURSE_TEASER) ? pageCourseName() : '';
      if (course) p.course = course;
    } catch (e) {}
    return p;
  }
  function authHeaders(id, headers) {
    headers = headers || {};
    var t = tokenFor(id);
    if (t) headers['X-Majed-Token'] = t;
    return headers;
  }
  // history list (newest first, max 10) — the widget remembers its own conversations
  function listConvs() {
    try {
      var arr = JSON.parse(localStorage.getItem(listKey()) || '[]');
      if (!(arr instanceof Array)) arr = [];
      var legacy = loadStoredRecord();
      if (legacy && !arr.some(function (e) { return String(e.id) === legacy.id; })) {
        arr.push(legacy.token ? { id: legacy.id, ts: Date.now(), token: legacy.token } : { id: legacy.id, ts: Date.now() });
      }
      return arr;
    } catch (e) { return []; }
  }
  function rememberConv(id) {
    if (!id) return;
    try {
      var arr = listConvs().filter(function (e) { return String(e.id) !== String(id); });
      var entry = { id: String(id), ts: Date.now() };
      var t = tokenFor(id);
      if (t) entry.token = t;
      arr.unshift(entry);
      localStorage.setItem(listKey(), JSON.stringify(arr.slice(0, 10)));
    } catch (e) {}
  }

  function closeStream() { if (es) { try { es.close(); } catch (e) {} es = null; } }

  function openStream() {
    if (!convId || es) return;
    var t = tokenFor(convId);  // EventSource cannot send headers
    es = new EventSource(BRIDGE + '/widget/stream?conversationId=' + encodeURIComponent(convId) +
      (t ? '&token=' + encodeURIComponent(t) : ''));
    es.addEventListener('message', function (ev) {
      var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (loadingTranscript) { pendingEvents.push(m); return; }
      renderStreamMessage(m);
    });
    es.onerror = function () { /* EventSource auto-reconnects */ };
  }
  // backstop ضد الرسالة المكرّرة: لو نفس المحتوى وصل عبر الستريم مرتين بـ id مختلف
  // خلال نافذة قصيرة (مثلاً echo من Chatwoot بعد البث الحي)، نتجاهل التكرار.
  var recentStream = []; // [{ sig, ts }]
  function streamSig(m) {
    m = m || {};
    var ca = m.content_attributes || {};
    var att = (m.attachments || []).map(function (a) { return a.data_url || a.url || a.name || ''; }).join(',');
    var extra = ca.url || ca.image_url || '';
    try { if (ca.items) extra += '#' + ca.items.length; } catch (e) {}
    return (m.content_type || 'text') + '|' + (m.content || '') + '|' + att + '|' + extra;
  }
  function isRecentDuplicate(m) {
    var sig = streamSig(m), now = Date.now();
    recentStream = recentStream.filter(function (e) { return now - e.ts < 4000; });
    for (var i = 0; i < recentStream.length; i++) { if (recentStream[i].sig === sig) return true; }
    recentStream.push({ sig: sig, ts: now });
    return false;
  }
  function renderStreamMessage(m) {
    if (m.id != null) {
      if (seenIds[m.id]) return;
      seenIds[m.id] = 1;
    }
    if (isRecentDuplicate(m)) return;
    hideTyping();
    renderAgentMessage(m);
    if (live) showSubscribeCard('after_reply');
  }

  // transcript restore (reopen / switch from history)
  function loadMessages(id) {
    loadingTranscript = true;
    return fetch(BRIDGE + '/widget/messages?conversationId=' + encodeURIComponent(id), { headers: authHeaders(id) })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        var msgs = (d && d.messages) || [];
        if (!msgs.length) return;
        clearBody();
        var anyMine = false;
        msgs.forEach(function (m) {
          if (m.id != null) seenIds[m.id] = 1;
          if (m.sender === 'contact') {
            anyMine = true;
            renderTs = tsMs(m.created_at);
            if (m.content) addMe(m.content);
            (m.attachments || []).forEach(function (a) { addAttachment(a, true); });
            renderTs = 0;
          } else {
            renderAgentMessage(m);
          }
        });
        if (anyMine) setLive(true);
        scrollDown();
      })
      .catch(function () {})
      .then(function () {
        loadingTranscript = false;
        var q = pendingEvents.splice(0);
        q.forEach(renderStreamMessage);
      });
  }

  function startSession() {
    if (started) return Promise.resolve();
    started = true;
    return ensureCtx().then(function () {
      var existingConversationId = forceNew ? '' : loadStoredConv();
      return fetch(BRIDGE + '/widget/session', {
        method: 'POST', headers: authHeaders(existingConversationId, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ name: userData.name, email: userData.email, userData: userData, existingConversationId: existingConversationId })
      });
    }).then(function (r) { return r.json(); }).then(function (d) {
      sessionConfig = d || {};
      if (d && d.conversationId) {
        convId = d.conversationId;
        setToken(convId, d.token);
        forceNew = false;
        saveStoredConv(convId);
        rememberConv(convId);
        var p = d.reused ? loadMessages(convId) : Promise.resolve();
        return p.then ? p.then(function () { openStream(); }) : openStream();
      }
      addBot('تعذّر بدء المحادثة، حاول تاني بعد لحظات.'); started = false;
    }).catch(function () { addBot('تعذّر الاتصال، حاول تاني.'); started = false; });
  }

  // text = what is sent to the bridge/bot; display = what the customer sees in their bubble
  // (for choice/postback clicks display is the button label, not the raw value).
  function sendMessage(text, display) {
    text = (text || '').trim();
    // a picked file goes out with the typed text as caption (button clicks don't consume it)
    if (pendingFile && display == null) { clearReply(); sendAttachment(text); return; }
    if (!text) return;
    removeSubscribeCard();
    var rep = replyTo;   // capture before clearing, so the send carries the quote
    clearReply();
    addMe((display || text).trim() || text, rep ? rep.text : '');
    setLive(true);
    if (!convId) { startSession().then(function () { if (convId) postMsg(text, rep); }); return; }
    postMsg(text, rep);
  }
  function postMsg(text, rep) {
    showTyping();
    var body = { conversationId: convId, text: text, userData: userData, page: pageInfo() };
    if (rep && rep.text) body.replyTo = { text: rep.text, role: rep.role };
    fetch(BRIDGE + '/widget/message', {
      method: 'POST', headers: authHeaders(convId, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(body)
    }).catch(function () { hideTyping(); addBot('تعذّر إرسال الرسالة.'); });
  }

  // ---------- attachments («اضافة ملفات») ----------
  function clearPendingFile() {
    pendingFile = null;
    if (pendingThumb) { try { URL.revokeObjectURL(pendingThumb); } catch (e) {} pendingThumb = ''; }
    attBar.classList.remove('mjd-on');
    attBar.innerHTML = '';
    fileIn.value = '';
  }
  function setPendingFile(f) {
    if (!f) return;
    if (f.size > MAX_FILE_MB * 1024 * 1024) {
      addBot('الملف أكبر من ' + MAX_FILE_MB + 'MB — ابعت ملف أصغر');
      fileIn.value = '';
      return;
    }
    clearPendingFile();
    pendingFile = f;
    var isImg = /^image\//.test(f.type);
    var head = '';
    if (isImg) { pendingThumb = URL.createObjectURL(f); head = '<img src="' + pendingThumb + '" alt=""/>'; }
    else head = '<span class="mjd-fi">' + I.file + '</span>';
    attBar.innerHTML = head + '<span class="mjd-att-tx"><b>' + esc(f.name) + '</b><span>' + fmtSize(f.size) + '</span></span>' +
      '<button class="mjd-bar-x mjd-att-x" type="button" aria-label="إزالة">' + I.close + '</button>';
    attBar.querySelector('.mjd-att-x').addEventListener('click', clearPendingFile);
    attBar.classList.add('mjd-on');
    input.focus();
  }
  function sendAttachment(caption) {
    if (!pendingFile || uploading) return;
    var f = pendingFile;
    var thumb = pendingThumb;
    pendingThumb = '';            // bubble keeps the objectURL alive
    clearPendingFile();
    input.value = '';

    // optimistic local bubbles
    var isImg = /^image\//.test(f.type);
    addAttachment(isImg && thumb ? { file_type: 'image', data_url: thumb } : { file_type: 'file', name: f.name, size: f.size }, true);
    if (caption) addMe(caption);
    setLive(true);
    uploading = true;
    sendBtn.setAttribute('disabled', 'disabled');
    showTyping();

    var doUpload = function () {
      if (!convId) { fail('تعذّر بدء المحادثة، حاول تاني.'); return; }
      var fd = new FormData();
      fd.append('file', f, f.name);
      fd.append('conversationId', convId);
      if (caption) fd.append('caption', caption);
      try { fd.append('userData', JSON.stringify(userData)); } catch (e) {}
      try { fd.append('page', JSON.stringify(pageInfo())); } catch (e) {}
      fetch(BRIDGE + '/widget/upload', { method: 'POST', headers: authHeaders(convId), body: fd })
        .then(function (r) {
          if (r.ok) return r.json();
          if (r.status === 413) throw new Error('الملف أكبر من ' + MAX_FILE_MB + 'MB — ابعت ملف أصغر');
          if (r.status === 415) throw new Error('نوع الملف ده مش مدعوم.');
          throw new Error('تعذّر رفع الملف، حاول تاني.');
        })
        .then(function () { done(); })
        .catch(function (e) { fail(e && e.message ? e.message : 'تعذّر رفع الملف، حاول تاني.'); });
    };
    var done = function () { uploading = false; sendBtn.removeAttribute('disabled'); };
    var fail = function (msg) { uploading = false; sendBtn.removeAttribute('disabled'); hideTyping(); addBot(esc(msg)); };

    if (!convId) startSession().then(doUpload);
    else doUpload();
  }

  // ---------- voice recording (تسجيل صوتي → Deepgram → نص للبوت؛ العميل يشوف التسجيل فقط) ----------
  var mediaRec = null, mediaChunks = [], mediaStream = null, recTimer = null, recStart = 0, recCancelled = false, voiceSending = false;
  function isRecording() { return !!(mediaRec && mediaRec.state === 'recording'); }
  function pickRecMime() {
    if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return '';
    var opts = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
    for (var i = 0; i < opts.length; i++) { if (MediaRecorder.isTypeSupported(opts[i])) return opts[i]; }
    return '';
  }
  function stopTracks() {
    if (mediaStream) { try { mediaStream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {} mediaStream = null; }
  }
  function tickRec() {
    var s = Math.floor((Date.now() - recStart) / 1000);
    if (recTime) recTime.textContent = Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
    if (s >= 120) stopRecording(false); // حد أقصى دقيقتين
  }
  function showRecBar() {
    if (recBar) recBar.classList.add('mjd-on');
    if (recBtn) recBtn.classList.add('mjd-recording');
    tickRec(); clearInterval(recTimer); recTimer = setInterval(tickRec, 500);
  }
  function hideRecBar() {
    if (recBar) recBar.classList.remove('mjd-on');
    if (recBtn) recBtn.classList.remove('mjd-recording');
    clearInterval(recTimer);
  }
  function startRecording() {
    if (voiceSending) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
      addBot('التسجيل الصوتي غير مدعوم في هذا المتصفح'); return;
    }
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      mediaStream = stream;
      var mime = pickRecMime();
      try { mediaRec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream); }
      catch (e) { mediaRec = new MediaRecorder(stream); }
      mediaChunks = []; recCancelled = false;
      mediaRec.ondataavailable = function (ev) { if (ev.data && ev.data.size) mediaChunks.push(ev.data); };
      mediaRec.onstop = function () {
        stopTracks();
        if (recCancelled) { mediaChunks = []; return; }
        var type = (mediaRec && mediaRec.mimeType) || mime || 'audio/webm';
        var blob = new Blob(mediaChunks, { type: type });
        mediaChunks = [];
        if (blob.size > 400) sendVoice(blob);
      };
      mediaRec.start();
      recStart = Date.now();
      showRecBar();
    }).catch(function () { addBot('محتاج إذن الميكروفون عشان أسجّل صوتك'); });
  }
  function stopRecording(cancel) {
    recCancelled = !!cancel;
    hideRecBar();
    if (mediaRec && mediaRec.state !== 'inactive') { try { mediaRec.stop(); } catch (e) { stopTracks(); } }
    else stopTracks();
  }
  function sendVoice(blob) {
    if (!blob || !blob.size || voiceSending) return;
    voiceSending = true;
    setLive(true);
    var doSend = function () {
      if (!convId) { voiceSending = false; return; }
      var ext = blob.type.indexOf('mp4') >= 0 ? 'm4a' : blob.type.indexOf('ogg') >= 0 ? 'ogg' : 'webm';
      var fd = new FormData();
      fd.append('file', blob, 'voice.' + ext);
      fd.append('conversationId', convId);
      fd.append('userData', JSON.stringify(userData));
      try { fd.append('page', JSON.stringify(pageInfo())); } catch (e) {}
      // Show the customer's recording (audio player), NOT the transcript — the spoken text
      // stays private and only reaches the bot server-side. Then «ماجد يفكّر…» → رد ماجد.
      addVoiceNote(blob);
      showTyping();
      fetch(BRIDGE + '/widget/voice', { method: 'POST', headers: authHeaders(convId), body: fd })
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (res) {
          voiceSending = false;
          // Speech recognised → keep the indicator until Majed's reply lands over SSE.
          if (res.ok && res.d && res.d.transcript) return;
          // No speech / transcription failed → stop the indicator and nudge the customer.
          hideTyping();
          if (res.d && res.d.error === 'transcribe_failed') addBot('تعذّر تحويل الصوت إلى نص، حاول مرة أخرى');
          else addBot('لم أسمع صوتًا واضحًا، حاول مرة أخرى');
        })
        .catch(function () { voiceSending = false; hideTyping(); addBot('تعذّر إرسال التسجيل، حاول مرة أخرى.'); });
    };
    if (!convId) startSession().then(doSend); else doSend();
  }

  // ---------- conversation history («المحادثات السابقة») ----------
  function openHistory() {
    hist.classList.add('mjd-on');
    histLs.innerHTML = '<div class="mjd-skel"></div><div class="mjd-skel"></div><div class="mjd-skel"></div>';
    ensureCtx().then(function () {
      var entries = listConvs();
      if (!entries.length) {
        histLs.innerHTML = '<div class="mjd-hist-empty">لسه مفيش محادثات سابقة —<br/>ابدأ أول محادثة مع ماجد</div>';
        return;
      }
      var ids = entries.map(function (e) { return e.id; }).join(',');
      // parallel list: the bridge returns only conversations whose token verifies (enforce mode)
      var toks = entries.map(function (e) { return e.token || tokenFor(e.id) || ''; });
      var hasToks = toks.some(function (t) { return !!t; });
      fetch(BRIDGE + '/widget/conversations?ids=' + encodeURIComponent(ids) +
        (hasToks ? '&tokens=' + encodeURIComponent(toks.join(',')) : ''))
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          var list = (d && d.conversations) || [];
          if (!list.length) {
            histLs.innerHTML = '<div class="mjd-hist-empty">لسه مفيش محادثات سابقة —<br/>ابدأ أول محادثة مع ماجد</div>';
            return;
          }
          // keep widget order (newest first per local list)
          var byId = {};
          list.forEach(function (c) { byId[String(c.id)] = c; });
          histLs.innerHTML = '';
          entries.forEach(function (e) {
            var c = byId[String(e.id)];
            if (!c) return;
            var row = inject('button', { class: 'mjd-hrow' + (String(c.id) === String(convId) ? ' mjd-cur' : ''), type: 'button' },
              avaHtml() +
              '<span class="mjd-hx"><b>' + esc(c.last_message || 'محادثة مع ماجد') + '</b>' +
              '<span>' + fmtRel(c.last_at) + '</span></span>' +
              '<span class="mjd-st" data-st="' + esc(c.status || 'pending') + '"></span>');
            row.addEventListener('click', function () { switchConv(String(c.id)); });
            histLs.appendChild(row);
          });
        })
        .catch(function () {
          histLs.innerHTML = '<div class="mjd-hist-empty">تعذّر تحميل المحادثات، حاول تاني.</div>';
        });
    });
  }
  function closeHistory() { hist.classList.remove('mjd-on'); }

  function switchConv(id) {
    closeHistory();
    if (String(id) === String(convId)) return;
    closeStream();
    convId = String(id);
    started = true;
    forceNew = false;
    saveStoredConv(convId);
    rememberConv(convId);
    seenIds = {};
    removeSubscribeCard();
    clearBody();
    setLive(false);
    loadMessages(convId).then(function () { openStream(); input.focus(); });
  }

  function newConversation() {
    closeHistory();
    closeStream();
    convId = null;
    started = false;
    forceNew = true;
    seenIds = {};
    removeSubscribeCard();
    clearBody();
    clearPendingFile();
    setLive(false);
    startSession().then(function () { input.focus(); });
  }

  // ---------- teaser (رسالة لفت الانتباه — بتتبدل) ----------
  // Dismissal is scoped to the widget release and auth audience. A guest who
  // dismisses a bubble must not suppress the logged-in bubble after signing in,
  // and old releases must not permanently hide newly shipped campaigns.
  function tzDismissKey() { return 'majed:tz:off:' + WIDGET_VERSION + ':' + (isLoggedIn() ? 'logged-in' : 'guest'); }
  function tzDismissed() { try { return sessionStorage.getItem(tzDismissKey()) === '1'; } catch (e) { return false; } }
  function tzDismiss() { try { sessionStorage.setItem(tzDismissKey(), '1'); } catch (e) {} }

  // تيزر «مستهدَف» = مربوط بصفحة معيّنة (showOn / showOnSelector / showOnHome / showOnText)
  function tzIsTargeted(t) {
    return !!(t && (t.showOn != null || t.showOnSelector != null || t.showOnHome || t.showOnText != null));
  }

  // الصفحة الرئيسية: / أو /home، بالعربي أو الإنجليزي (/ar، /en، /en_US/ …)
  function tzIsHome() {
    try { return /^\/(?:(?:ar|en)(?:[_-][a-z0-9]{2,4})?\/?)?(?:home\/?)?$/.test(location.pathname.toLowerCase()); }
    catch (e) { return false; }
  }
  // الـ URL الحالي (host+path+query) بحروف صغيرة — مع نسخة مفكوكة الترميز عشان الأنماط العربي
  // (زي 'ميكانيك') تطابق الروابط اللي المتصفح بيرمّزها (%d9%85…).
  function tzUrlHas(pats) {
    var here = '';
    try { here = (location.host + location.pathname + location.search).toLowerCase(); } catch (e) { return false; }
    var dec = here;
    try { dec = decodeURIComponent(here); } catch (e) {}
    var list = Array.isArray(pats) ? pats : [pats];
    for (var i = 0; i < list.length; i++) {
      var p = String(list[i] || '').trim().toLowerCase();
      if (p && (here.indexOf(p) !== -1 || dec.indexOf(p) !== -1)) return true;
    }
    return false;
  }
  // كلمة من الأنماط موجودة في عنوان الصفحة أو الـ h1 أو الـ breadcrumb؟ (مش كل نص الصفحة — عشان
  // قائمة الأقسام الجانبية في /shop فيها «ميكانيكا» على كل صفحة)
  function tzTextHas(pats) {
    var parts = [document.title || ''];
    try {
      var els = document.querySelectorAll('h1, .breadcrumb');
      for (var j = 0; j < els.length && j < 6; j++) parts.push(els[j].textContent || '');
    } catch (e) {}
    var txt = parts.join(' ').replace(/\s+/g, ' ').toLowerCase();
    var list = Array.isArray(pats) ? pats : [pats];
    for (var i = 0; i < list.length; i++) {
      var p = String(list[i] || '').trim().toLowerCase();
      if (p && txt.indexOf(p) !== -1) return true;
    }
    return false;
  }
  // عروض بمدة (activeFrom / activeUntil بتاريخ ISO): برّه الفترة → التيزر مايظهرش.
  // تاريخ مش صالح بيتجاهل (التيزر يفضل ظاهر) عشان غلطة في الإعداد ماتخفيش العرض.
  function tzInWindow(t) {
    var now = Date.now();
    var from = t.activeFrom ? Date.parse(t.activeFrom) : NaN;
    var until = t.activeUntil ? Date.parse(t.activeUntil) : NaN;
    if (!isNaN(from) && now < from) return false;
    if (!isNaN(until) && now >= until) return false;
    return true;
  }

  // هل التيزر مسموح يظهر على الصفحة الحالية؟
  //  - excludeOnSelector: لو العنصر ده موجود في الصفحة → التيزر مايظهرش (مثلاً قائمة الدورات
  //    تستثني صفحة الدورة المفردة اللي فيها تفاصيل المنتج)
  //  - showOn: substring أو مصفوفة في الـ URL (host+path+query)
  //  - showOnSelector: يظهر لو عنصر بالـ selector ده موجود في الصفحة (مفيد لصفحات الكورس/المنتج)
  //  - showOnHome: الصفحة الرئيسية — showOnText: كلمة في عنوان الصفحة/الـ h1/الـ breadcrumb
  //  - activeFrom / activeUntil: برّه فترة العرض → مايظهرش
  //  - من غير أي منهم → يظهر في كل صفحة
  function tzMatchesPage(t) {
    if (!t) return false;
    if (!tzInWindow(t)) return false;
    // excludeOn: لو الـ URL طابق أحد الأنماط دي → التيزر مايظهرش (يكسب على showOn).
    // بيمنع تسرّب تيزرات المتجر/الكورس العامة على صفحات السلة/الدفع (لأن '/shop/cart'
    // بتحتوي على '/shop' كـ substring).
    if (t.excludeOn != null && tzUrlHas(t.excludeOn)) return false;
    if (t.excludeOnSelector) {
      try { if (document.querySelector(t.excludeOnSelector)) return false; } catch (e) {}
    }
    if (!tzIsTargeted(t)) return true;
    if (t.showOnHome && tzIsHome()) return true;
    if (t.showOnSelector) {
      try { if (document.querySelector(t.showOnSelector)) return true; } catch (e) {}
    }
    if (t.showOn != null && tzUrlHas(t.showOn)) return true;
    if (t.showOnText != null && tzTextHas(t.showOnText)) return true;
    return false;
  }

  // اسم الكورس من صفحة المتجر الحالية — عشان البوت يعرف العميل بيسأل عن أي كورس.
  // مصدر الاسم قابل للتخصيص: CFG.courseNameSelector (صفحة Odoo) أو SCFG.courseNameSelector
  // (Railway: MAJED_COURSE_NAME_SELECTOR). لو محدّد → أعلى ثقة. غير كده: عنوان الصفحة، ثم عناصر شائعة.
  var COURSE_NAME_SELECTOR = CFG.courseNameSelector || SCFG.courseNameSelector || '';
  function pickText(sel) {
    if (!sel) return '';
    try {
      var el = document.querySelector(sel);
      var name = el && (el.textContent || '').trim();
      if (name) return name.replace(/\s+/g, ' ').slice(0, 80);
    } catch (e) {}
    return '';
  }
  function pageCourseName() {
    // 1) selector صريح من الإعداد (لو محدّد)
    var explicit = pickText(COURSE_NAME_SELECTOR);
    if (explicit) return explicit;
    // 2) عنوان الصفحة من غير اسم الموقع — أوثق مصدر افتراضي على أغلب صفحات الدورات
    var t = (document.title || '').split(/\s[|\-–—•·]\s/)[0].trim();
    if (t && t.length > 2) return t.slice(0, 80);
    // 3) عناصر شائعة كحل أخير (من غير #wrap h1 العام عشان ميمسكش بلوك غلط)
    return pickText('h1[itemprop="name"], #product_details h1, .oe_website_sale h1, main h1');
  }
  // يستبدل {{course}} باسم الكورس الحالي (escapeName=true لما يتحقن في HTML)
  function resolveCourse(s, escapeName) {
    if (!s || s.indexOf('{{course}}') === -1) return s;
    var name = pageCourseName() || (pageLang() === 'en' ? 'this course' : 'هذه الدورة');
    if (escapeName) name = esc(name);
    return s.replace(/\{\{course\}\}/g, name);
  }

  // لغة الصفحة الحالية: 'en' لو الموقع إنجليزي (من <html lang> أو بادئة الرابط /en/…)، وإلا 'ar'.
  // بيتحدّث تلقائيًا لما العميل يبدّل لغة الموقع (Odoo بيعمل reload)، فالتيزر بيظهر باللغة الصح.
  function pageLang() {
    var l = '';
    try { l = (document.documentElement.getAttribute('lang') || '').toLowerCase(); } catch (e) {}
    if (l.indexOf('en') === 0) return 'en';
    if (l.indexOf('ar') === 0) return 'ar';
    try {
      var m = location.pathname.toLowerCase().match(/^\/([a-z]{2})(?:[-_][a-z]{2,3})?(?:\/|$)/);
      if (m && m[1] === 'en') return 'en';
    } catch (e) {}
    return 'ar';
  }
  // نص التيزر باللغة الحالية: لو الصفحة إنجليزي وللتيزر ترجمة en[key] → استخدمها، وإلا العربي.
  function tzText(t, key) {
    if (pageLang() === 'en' && t && t.en && t.en[key] != null) return t.en[key];
    return t ? t[key] : undefined;
  }

  // التيزرات المعروضة دلوقتي:
  //  1) فلترة حسب الصفحة (showOn / showOnSelector).
  //  2) الترتيب: تيزر الحملة (priority) الأول، بعده التيزرات المخصّصة للصفحة (زي الكورس أو السلة)،
  //     وبعدهم العامة — المخصّصة بتضاف جنب العامة ومابتستبدلهاش.
  //  3) حسب حالة اللوجين: guestOnly للزوار فقط، loggedInOnly للمسجّلين فقط، والباقي للكل.
  function visibleTeasers() {
    var base = TEASERS.filter(tzMatchesPage);
    var logged = isLoggedIn();
    var only = base.filter(function (t) {
      if (t.guestOnly) return !logged;      // عروض الزوار — تختفي بعد اللوجين
      if (t.loggedInOnly) return logged;    // عروض المسجّلين — تظهر بعد اللوجين فقط
      return true;
    });
    var first = only.filter(function (t) { return t.priority; });
    var rest = only.filter(function (t) { return !t.priority; });
    return first.concat(rest.filter(tzIsTargeted), rest.filter(function (t) { return !tzIsTargeted(t); }));
  }
  // أول سطر (قبل أول <br>) = عنوان واضح، والباقي نص أصغر تحته — لأي تيزر، مدمج أو من Railway
  function tzHead(html) {
    var m = String(html).match(/^([\s\S]*?)<br\s*\/?>([\s\S]*)$/i);
    return cutHtml('mjd-tz-pic') + '<span class="mjd-tz-tt">' + (m ? m[1] : html) + '</span>' +
      (m ? '<span class="mjd-tz-tx">' + m[2] + '</span>' : '');
  }
  function renderTeaser() {
    var list = visibleTeasers();
    var t = list[tzIndex % list.length] || {};
    var en = pageLang() === 'en';
    tz.classList.toggle('mjd-tz-call', !!t.call);
    tz.setAttribute('dir', en ? 'ltr' : 'rtl');
    if (t.call) {
      tzIn.innerHTML = tzHead(tzText(t, 'html')) +
        '<div class="mjd-tz-act">' +
          '<button class="mjd-tz-go mjd-callnow" type="button">' + I.phone + esc(tzText(t, 'callLabel')) + '</button>' +
          '<button class="mjd-tz-go mjd-towrite" type="button">' + esc(tzText(t, 'chatLabel')) + '</button>' +
        '</div>';
      // «اتصل الآن» بيوصل لـ tz click (الكارت كله بيتصل)؛ الزرار التاني بس اللي بيفتح الشات
      tzIn.querySelector('.mjd-towrite').addEventListener('click', function (ev) { ev.stopPropagation(); openPanel(); });
      return;
    }
    var txHtml = resolveCourse(tzText(t, 'html') || '', true);
    var msg = tzText(t, 'botMessage');
    var msgLabel = tzText(t, 'botMessageLabel') || (en ? 'Chat' : 'كلّمني');
    var linkTx = tzText(t, 'linkText') || (en ? 'Open link' : 'افتح الرابط');
    var codeLbl = tzText(t, 'codeLabel') || t.code;
    var h = tzHead(txHtml);
    if (t.link || t.code || msg) {
      h += '<div class="mjd-tz-act">';
      if (msg) h += '<button class="mjd-tz-go mjd-tz-ask" type="button" data-msg="' + esc(msg) + '">' + esc(msgLabel) + '</button>';
      if (t.link) h += '<a class="mjd-tz-go" href="' + esc(t.link) + '" target="_blank" rel="noopener">' + esc(linkTx) + '</a>';
      if (t.code) h += '<button class="mjd-tz-code" type="button" data-code="' + esc(t.code) + '" data-label="' + esc(codeLbl) + '">' + esc(codeLbl) + '</button>';
      h += '</div>';
    }
    tzIn.innerHTML = h;
    var codeBtn = tzIn.querySelector('.mjd-tz-code');
    if (codeBtn) codeBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var code = codeBtn.getAttribute('data-code') || '';
      var label = codeBtn.getAttribute('data-label') || code;
      // after copying show the actual code briefly so the customer sees what landed in the clipboard
      var copied = en ? 'Copied: ' : 'تم النسخ: ';
      var ok = function () { codeBtn.textContent = copied + code; setTimeout(function () { codeBtn.textContent = label; }, 2200); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(code).then(ok, ok);
      else ok();
    });
    var ask = tzIn.querySelector('.mjd-tz-ask');
    if (ask) ask.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var msg = resolveCourse(ask.getAttribute('data-msg') || '', false);
      if (msg) openPanelAndSend(msg);
    });
    var go = tzIn.querySelector('.mjd-tz-go:not(.mjd-tz-ask)');
    if (go) go.addEventListener('click', function (ev) { ev.stopPropagation(); });
  }
  function rotateTeaser() {
    if (!tzVisible || visibleTeasers().length < 2) return;
    // العميل واقف على البوب-أب (ماوس/كيبورد) → منبدّلوش تحت إيده
    if (tz.contains(document.activeElement) || (window.matchMedia && matchMedia('(hover:hover)').matches && tz.matches(':hover'))) return;
    tz.classList.add('mjd-swap');
    setTimeout(function () {
      tzIndex++;
      renderTeaser();
      tz.classList.remove('mjd-swap');
    }, 260);
  }
  function showTeaser(delay) {
    if (tzDismissed() || tzVisible || panel.classList.contains('mjd-open') || live || callBusy()) return;
    if (!visibleTeasers().length) return; // مفيش تيزر مناسب للصفحة دي
    clearTimeout(tzTimer);
    tzTimer = setTimeout(function () {
      if (panel.classList.contains('mjd-open') || tzDismissed() || live || callBusy() || !visibleTeasers().length) return;
      renderTeaser();
      tz.classList.add('mjd-on');
      tzVisible = true;
      clearInterval(tzRotateTimer);
      tzRotateTimer = setInterval(rotateTeaser, TZ_ROTATE);
    }, delay == null ? TZ_DELAY : delay);
  }
  function hideTeaser() {
    clearTimeout(tzTimer);
    clearInterval(tzRotateTimer);
    tz.classList.remove('mjd-on');
    tzVisible = false;
  }
  tz.addEventListener('click', function () { tz.classList.contains('mjd-tz-call') ? startCall() : openPanel(); });
  tz.querySelector('.mjd-tz-x').addEventListener('click', function (ev) {
    ev.stopPropagation();
    hideTeaser();
    tzDismiss();
  });

  // ---------- interactions ----------
  var fab = document.getElementById('mjd-fab');
  var edge = document.getElementById('mjd-edge');

  // ===== مكان الويدجت: سحب + snap لليمين/اليسار + حفظ واسترجاع =====
  var POS_KEY = 'majed:pos:' + BRIDGE;     // localStorage (مكان دائم لكل bridge)
  var HIDE_KEY = 'majed:hidden:' + BRIDGE; // sessionStorage فقط — يرجع تلقائيًا في الزيارة الجاية
  var EDGE_GAP = 22, VP_MARGIN = 8;
  var side = CFG.position === 'left' ? 'left' : 'right';
  var bottomPx = 22;
  var suppressClick = false; // سحبة خلصت لسه — متعملش click

  function loadPos() {
    try {
      var p = JSON.parse(localStorage.getItem(POS_KEY) || '');
      if (p && (p.side === 'left' || p.side === 'right') && isFinite(Number(p.bottom))) {
        side = p.side;
        bottomPx = Number(p.bottom);
      }
    } catch (e) {}
  }
  function savePos() {
    try { localStorage.setItem(POS_KEY, JSON.stringify({ side: side, bottom: Math.round(bottomPx) })); } catch (e) {}
  }
  // أقصى مسافة من تحت بحيث الويدجت كله (بما فيه النافذة المفتوحة فوق الزر) يفضل جوة الشاشة
  // موبايل: النافذة المفتوحة بتبقى شاشة كاملة (نفس الـ breakpoint في الـ CSS)
  function isPhone() { return window.innerWidth <= 480; }
  function maxBottom() {
    var limit = window.innerHeight - (fab.offsetHeight || 64) - VP_MARGIN;
    if (panel.classList.contains('mjd-open') && !isPhone()) {
      var ph = panel.offsetHeight || 600;
      limit = Math.min(limit, window.innerHeight - ph - 88 - VP_MARGIN); // النافذة مثبتة 88px فوق قاع الـ root
    }
    return Math.max(VP_MARGIN, limit);
  }
  function applyPos() {
    bottomPx = Math.min(Math.max(VP_MARGIN, bottomPx), maxBottom());
    root.setAttribute('data-side', side);
    root.style.bottom = bottomPx + 'px';
    if (side === 'left') { root.style.left = EDGE_GAP + 'px'; root.style.right = 'auto'; }
    else { root.style.right = EDGE_GAP + 'px'; root.style.left = 'auto'; }
    root.style.transform = '';
  }
  // FLIP خفيف: من نقطة الإفلات لمكان الـ snap بحركة قصيرة (transform بس — مفيش تقطيع)
  function snapToEdge() {
    var from = root.getBoundingClientRect();
    applyPos();
    var to = root.getBoundingClientRect();
    var dx = from.left - to.left, dy = from.top - to.top;
    if (dx || dy) {
      root.style.transition = 'none';
      root.style.transform = 'translate3d(' + dx + 'px,' + dy + 'px,0)';
      requestAnimationFrame(function () {
        root.style.transition = 'transform .18s ease';
        root.style.transform = '';
        setTimeout(function () { root.style.transition = ''; }, 240);
      });
    }
    savePos();
  }
  function resetPos() {
    side = CFG.position === 'left' ? 'left' : 'right';
    bottomPx = 22;
    snapToEdge();
  }

  // سحب بـ Pointer Events (ماوس + لمس + قلم): يبدأ بعد عتبة 6px عشان الضغطة العادية تفضل ضغطة
  function makeDraggable(handle, enabled) {
    var sx = 0, sy = 0, pid = null, dragging = false;
    function onMove(e) {
      if (pid == null || e.pointerId !== pid) return;
      var dx = e.clientX - sx, dy = e.clientY - sy;
      if (!dragging) {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return; // movement threshold
        dragging = true;
        root.classList.add('mjd-dragging');
        hideTeaser();
      }
      if (e.cancelable) e.preventDefault();
      root.style.transform = 'translate3d(' + dx + 'px,' + dy + 'px,0)';
    }
    function onEnd(e) {
      if (pid == null || e.pointerId !== pid) return;
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onEnd);
      handle.removeEventListener('pointercancel', onEnd);
      try { handle.releasePointerCapture(pid); } catch (err) {}
      pid = null;
      if (!dragging) return;
      dragging = false;
      root.classList.remove('mjd-dragging');
      suppressClick = true;
      setTimeout(function () { suppressClick = false; }, 0);
      var r = root.getBoundingClientRect();
      side = (r.left + r.width / 2) < window.innerWidth / 2 ? 'left' : 'right';
      bottomPx = Math.round(window.innerHeight - r.bottom);
      snapToEdge();
    }
    handle.addEventListener('pointerdown', function (e) {
      if (e.button != null && e.button !== 0) return;       // الزر الأساسي بس
      if (enabled && !enabled(e)) return;
      sx = e.clientX; sy = e.clientY; pid = e.pointerId; dragging = false;
      // الالتقاط فورًا = الأحداث تفضل واصلة حتى لو المؤشر خرج عن المقبض (مش بيمنع الـ click)
      try { handle.setPointerCapture(pid); } catch (err) {}
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onEnd);
      handle.addEventListener('pointercancel', onEnd);
    });
  }
  root.addEventListener('dragstart', function (e) { e.preventDefault(); }); // منع سحب الصور الأصلي
  var hd = panel.querySelector('.mjd-hd');
  // النافذة المفتوحة: تتسحب من الهيدر بس (مش من الأزرار اللي جواه)
  makeDraggable(hd, function (e) {
    return panel.classList.contains('mjd-open') && !isPhone() && !(e.target && e.target.closest && e.target.closest('button,a,input'));
  });
  // الزر العائم: يتسحب وهو مقفول
  makeDraggable(fab, function () { return !panel.classList.contains('mjd-open'); });
  hd.addEventListener('dblclick', function (e) {
    if (e.target && e.target.closest && e.target.closest('button,a,input')) return;
    resetPos(); // دبل-كليك على الهيدر = إعادة الضبط للمكان الافتراضي
  });
  // الشاشة اتغيّر مقاسها/اتجاهها؟ رجّع الويدجت جوة الحدود
  var resizeRaf = 0;
  function onViewportChange() {
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(function () { resizeRaf = 0; applyPos(); });
  }
  window.addEventListener('resize', onViewportChange);
  window.addEventListener('orientationchange', onViewportChange);

  // كيبورد الموبايل: نخلي النافذة بارتفاع الجزء الظاهر فعلًا عشان خانة الكتابة متستخباش وراه
  if (window.visualViewport) {
    var syncViewport = function () {
      panel.style.setProperty('--mjd-vh', Math.round(window.visualViewport.height) + 'px');
      panel.style.setProperty('--mjd-vt', Math.round(window.visualViewport.offsetTop) + 'px');
    };
    window.visualViewport.addEventListener('resize', syncViewport);
    window.visualViewport.addEventListener('scroll', syncViewport);
    syncViewport();
  }

  // ===== فتح/إغلاق/إخفاء =====
  function showPanel() {
    hideTeaser();
    panel.classList.add('mjd-open');
    root.classList.add('mjd-opened');
    requestAnimationFrame(applyPos); // النافذة دلوقتي ليها ارتفاع حقيقي → نضمن إنها جوة الشاشة
  }
  // على الموبايل مبنعملش focus تلقائي: الكيبورد كان بيغطي الترحيب والاختيارات
  function focusInput() { if (!isPhone()) setTimeout(function () { input.focus(); }, 200); }
  function openPanel() {
    showPanel();
    if (callEl.classList.contains('mjd-on')) return; // مكالمة شغالة → ارجع لشاشتها
    startSession();
    focusInput();
  }
  // يفتح الشات ويبعت رسالة جاهزة للبوت (مستخدَم من زرار التيزر «ساعدني في الشراء»).
  // بنبدأ الجلسة الأول وننتظرها عشان convId يبقى جاهز قبل الإرسال (نتفادى سباق startSession).
  function openPanelAndSend(text, label) {
    showPanel();
    focusInput();
    startSession().then(function () { sendMessage(text, label || text); });
  }

  // X = قفل النافذة ورجوع الزر العائم فقط — المحادثة وSSE فاضلين شغالين بالظبط
  function closePanel(force) {
    var forced = force === true || callEl.classList.contains('mjd-on');
    if (!forced && panel.classList.contains('mjd-open') && live && showSubscribeCard('exit')) return;
    removeSubscribeCard();
    closeMenu();
    clearMissed(); // العميل قفل بنفسه → منفتحش الشات عليه
    if (!callBusy()) hideCallScreen(); // مكالمة خلصت → المرة الجاية يفتح على الشات
    panel.classList.remove('mjd-open');
    root.classList.remove('mjd-opened');
    if (!live) showTeaser(1500); // رجّع التيزر بعد قفل النافذة
  }
  fab.addEventListener('click', function () {
    if (suppressClick) return; // دي نهاية سحبة مش ضغطة
    panel.classList.contains('mjd-open') ? closePanel() : openPanel();
  });
  document.getElementById('mjd-x').addEventListener('click', closePanel);
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || !panel.classList.contains('mjd-open')) return;
    if (menu.classList.contains('mjd-on')) { closeMenu(); moreBtn.focus(); return; }
    if (hist.classList.contains('mjd-on')) { closeHistory(); return; }
    closePanel();
  });

  // ===== قائمة «خيارات أكثر» =====
  var menu = document.getElementById('mjd-menu');
  var moreBtn = document.getElementById('mjd-more');
  function setMenu(on) {
    menu.classList.toggle('mjd-on', on);
    moreBtn.setAttribute('aria-expanded', on ? 'true' : 'false');
  }
  function closeMenu() { setMenu(false); }
  moreBtn.addEventListener('click', function (e) { e.stopPropagation(); setMenu(!menu.classList.contains('mjd-on')); });
  menu.addEventListener('click', closeMenu); // أي اختيار يقفل القائمة
  document.addEventListener('click', function (e) { if (!menu.contains(e.target)) closeMenu(); });

  // ---------- مكالمة مباشرة من المتصفح (Yeastar web trunk) ----------
  // نفس خطوات صفحة الاتصال الرسمية ({pbx}/webtrunk/calllink): إذن المايك ← تحميل الـ SDK ←
  // getinfo ← تسجيل ← طلب الرقم الثابت للـ web trunk. الـ SDK (300KB) بيتحمّل عند الضغط بس.
  // callSeq: كل مكالمة ليها رقم؛ أي خطوة async راجعة من مكالمة اتقفلت بتتجاهل نفسها.
  var CALL_TARGET = '123456';       // هدف ثابت في web trunk — التوجيه الحقيقي متضبط في الـ PBX
  var CALL_RING_MS = 60000, CALL_REG_MS = 15000;
  var CALL_GAVE_UP_MS = 15000;      // العميل قفل بعد رنّ 15 ثانية من غير رد = مكالمة فايتة
  var callEl = document.getElementById('mjd-call');
  var callStEl = document.getElementById('mjd-call-st');
  var callTimeEl = document.getElementById('mjd-call-time');
  var callMuteBtn = document.getElementById('mjd-call-mute');
  var callAudio = document.getElementById('mjd-call-au');
  var callSeq = 0, callState = 'idle', callOp = null, callSes = null, callMuted = false;
  var callTick = 0, callWait = 0, callT0 = 0, callRingAt = 0;
  var missTimer = 0, missPending = false; // مكالمة فايتة مستنية العميل يسيب رقمه أو يكمّل مع ماجد
  var MISS_TO_CHAT_MS = 20000;            // ساب الخانة من غير ما يلمسها → ماجد يكمّل معاه في الشات
  var callContactEl = document.getElementById('mjd-call-contact');
  var callErrEl = document.getElementById('mjd-call-err');
  var callSendBtn = document.getElementById('mjd-call-send');
  var callId = '', callLogged = true, callLogReady = Promise.resolve();

  function callBusy() { return callState === 'prep' || callState === 'ring' || callState === 'live'; }
  function setCallState(st, msg) {
    callState = st;
    callEl.setAttribute('data-st', st);
    if (msg != null) callStEl.textContent = msg;
    root.classList.toggle('mjd-oncall', callBusy());
    if (st !== 'live') setCallTime('');
  }
  function setCallTime(txt) {
    callTimeEl.textContent = txt;
    var label = txt || (callBusy() ? '…' : '');
    root.querySelectorAll('.mjd-calltime').forEach(function (el) { el.textContent = label; });
  }
  function showCallScreen() { callEl.classList.add('mjd-on'); }
  function hideCallScreen() { callEl.classList.remove('mjd-on'); }
  function setCallMuted(on) {
    callMuted = on;
    callMuteBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    callMuteBtn.innerHTML = '<i>' + (on ? I.micOff : I.mic) + '</i>' + (on ? 'تشغيل الصوت' : 'كتم الصوت');
  }
  // ينهي المكالمة وينضّف كل حاجة. bad = فشل تقني → نعرض رابط صفحة الاتصال كبديل.
  function finishCall(msg, bad) {
    if (!callBusy()) return;
    callSeq++;
    clearInterval(callTick); clearTimeout(callWait);
    var ses = callSes, op = callOp;
    callSes = callOp = null;
    try { if (ses) ses.terminate(); } catch (e) {}
    try { if (op) op.destroy(); } catch (e) {}
    callAudio.srcObject = null;
    callEl.classList.remove('mjd-ph-on');
    callEl.classList.toggle('mjd-bad', !!bad);
    setCallState('done', msg);
  }
  // محدش رد: ماجد يرجع يظهر ويستلم العميل (ياخد بياناته ويحوّلها للفريق).
  // النص ده هو العلامة اللي برومبت الـ agent بيشتغل عليها — لو اتغيّر هنا يتغيّر هناك.
  function missedCallText() {
    return pageLang() === 'en' ? 'I called the team from the website and no one answered.' : 'اتصلت بالفريق من الموقع ولم يرد أحد.';
  }
  // رقم اختياري يسيبه العميل والمكالمة بترن. بيتحفظ عند الفريق فورًا (note في Chatwoot)،
  // ولو محدش رد بيتبعت لماجد كمان. الجملة بتتغيّر كل مكالمة: [المصدر، الزرار، عنوان الخانة]
  var PH_TEXTS = [
    ['call_contact', 'أضف رقمك للتواصل', 'نتواصل معك على هذا الرقم'],
    ['call_offers', 'أضف رقمك لأحدث العروض', 'نرسل لك أحدث العروض على هذا الرقم'],
    ['call_contact', 'اترك رقمك وسنتواصل معك', 'اكتب رقمك ليتواصل معك فريقنا'],
    ['call_courses', 'أضف رقمك للدورات الجديدة', 'نخبرك بالدورات الجديدة على هذا الرقم']
  ];
  var phText = PH_TEXTS[0];
  function nextPhoneText() {
    var n = 0;
    try { n = parseInt(localStorage.getItem('mjd_ph_n'), 10) || 0; localStorage.setItem('mjd_ph_n', String(n + 1)); } catch (e) {}
    phText = PH_TEXTS[n % PH_TEXTS.length];
    document.getElementById('mjd-ph-open').innerHTML = phText[1] + '<span>(اختياري)</span>';
    document.getElementById('mjd-ph-lb').textContent = phText[2];
  }
  function savePhone(v) {
    // المحادثة بتتفتح أول ما المكالمة ترن → نستناها
    return callLogReady.then(startSession).then(function () {
      if (!convId) throw new Error('no_session');
      return fetch(BRIDGE + '/widget/subscribe', {
        method: 'POST', headers: authHeaders(convId, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ phone: v, name: userData.name || '', conversationId: convId, source: phText[0], userData: userData })
      });
    }).then(function (r) { if (!r.ok) throw new Error('bad_status'); });
  }
  var callPhone = '';
  var phEl = document.getElementById('mjd-ph'), phIn = document.getElementById('mjd-ph-in'), phErr = document.getElementById('mjd-ph-err');
  function cleanPhone(v) {
    v = String(v || '').replace(/[٠-٩]/g, function (d) { return d.charCodeAt(0) - 0x660; })
      .replace(/[۰-۹]/g, function (d) { return d.charCodeAt(0) - 0x6f0; }).replace(/[\s().\-\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
    return /^\+?\d{8,15}$/.test(v) ? v : '';
  }
  function setPhoneView(v) {
    phEl.setAttribute('data-v', v);
    callEl.classList.toggle('mjd-ph-on', v === 'form');
    phErr.textContent = '';
    if (v === 'ok') document.getElementById('mjd-ph-num').textContent = callPhone;
    if (v === 'form') { phIn.value = callPhone; phIn.focus(); }
  }
  // ---- تسجيل المكالمة في Chatwoot (نوت داخلية): بيرن ← اترد عليها / محدش رد / العميل قفل ----
  // المكالمة نفسها بتشتغل لو التسجيل فشل — عمرها ما تستنى السيرفر.
  function callPayload(event) {
    var body = { conversationId: convId, callId: callId, event: event, page: pageInfo() };
    if (event !== 'ringing') body.ringSeconds = Math.round((Date.now() - callRingAt) / 1000);
    return JSON.stringify(body);
  }
  function newCallLog() {
    callId = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    callRingAt = Date.now();
    callLogged = false;
    callLogReady = startSession();
  }
  function logCallRinging() {
    newCallLog();
    callLogReady = callLogReady.then(function () { return postCall('ringing'); });
  }
  function postCall(event) {
    if (!convId) return Promise.resolve();
    return fetch(BRIDGE + '/widget/call', {
      method: 'POST', headers: authHeaders(convId, { 'Content-Type': 'application/json' }), body: callPayload(event)
    }).catch(function () {});
  }
  // نتيجة واحدة لكل مكالمة رنّت. leaving = الصفحة بتتقفل → sendBeacon عشان الطلب يوصل بعد القفل.
  function logCallResult(event, leaving) {
    if (callLogged) return;
    callLogged = true;
    if (!leaving) { var id = callId; callLogReady = callLogReady.then(function () { if (id === callId) return postCall(event); }); return; }
    if (!convId || !navigator.sendBeacon) return;
    var t = tokenFor(convId);
    navigator.sendBeacon(BRIDGE + '/widget/call' + (t ? '?token=' + encodeURIComponent(t) : ''), callPayload(event));
  }

  function clearMissed() {
    clearTimeout(missTimer); missTimer = 0; missPending = false;
    callEl.classList.remove('mjd-missed');
  }
  function setCallError(msg) {
    callErrEl.textContent = msg;
    callContactEl.setAttribute('aria-invalid', msg ? 'true' : 'false');
  }
  function missedCall() {
    if (!callBusy()) return;
    if (!callId) newCallLog(); // الخط مشغول قبل ما يرن → برضه مكالمة محدش رد عليها
    logCallResult('missed');
    missPending = true;
    if (callPhone) { // ساب رقمه وهي بترن → منطلبوش تاني
      finishCall('لم يرد أحد الآن. ماجد سيكمل معك ليتصل بك الفريق على رقمك.');
      missTimer = setTimeout(missedToChat, 2600);
      return;
    }
    finishCall('لم يرد أحد الآن. اترك رقمك وسيتصل بك الفريق.');
    setCallError('');
    if (phEl.getAttribute('data-v') === 'form' && phIn.value) callContactEl.value = phIn.value; // كان بيكتبه ولسه محفظش
    callEl.classList.add('mjd-missed');
    if (!isPhone()) callContactEl.focus({ preventScroll: true });
    missTimer = setTimeout(function () { if (!callContactEl.value) missedToChat(); }, MISS_TO_CHAT_MS);
  }
  // contact = الرقم اللي العميل سابه (لو سابه) — بيروح لماجد مع نفس جملة التفعيل عشان ميسألش عنه تاني
  function missedToChat(contact) {
    clearMissed();
    hideCallScreen();
    subAfterReplyShown = true; // كارت الاشتراك مايقاطعش ماجد وهو بياخد البيانات
    var text = missedCallText();
    contact = contact || callPhone;
    if (contact) text += (contact === callPhone ? (pageLang() === 'en' ? ' My number: ' : ' رقمي: ') : (pageLang() === 'en' ? ' My contact: ' : ' للتواصل معي: ')) + '\u200e' + contact; // LRM: علامة + تفضل قبل الرقم في سطر عربي
    openPanelAndSend(text);
  }
  function sendCallContact(e) {
    e.preventDefault();
    var value = callContactEl.value.trim();
    clearTimeout(missTimer); missTimer = 0;
    if (!value) { setCallError('اكتب رقم جوالك أو بريدك الإلكتروني.'); callContactEl.focus(); return; }
    setCallError('');
    callSendBtn.disabled = true;
    startSession().then(function () {
      if (!convId) throw new Error('session');
      return fetch(BRIDGE + '/widget/call-contact', {
        method: 'POST', headers: authHeaders(convId, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ conversationId: convId, contact: value })
      });
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) throw new Error(d.error || 'failed');
        return d.contact;
      });
    }).then(function (contact) {
      callSendBtn.disabled = false;
      callContactEl.value = '';
      // العميل ممكن يكون قفل النافذة وهو مستني → الرقم اتسجل، ومنفتحش الشات عليه
      if (missPending) missedToChat(contact);
    }).catch(function (err) {
      callSendBtn.disabled = false;
      setCallError(err.message === 'invalid_contact'
        ? 'الرقم أو البريد غير صحيح. اكتب الرقم مع رمز الدولة، مثل \u200e+966501234567\u200e.'
        : 'تعذّر الإرسال. أعد المحاولة أو اكتب لماجد.');
      callContactEl.focus();
    });
  }
  function loadCallSdk() {
    if (window.YSWebRTC) return Promise.resolve();
    return new Promise(function (ok, no) {
      var s = document.createElement('script');
      s.src = CALL.pbx + '/ys-webrtc.umd.js';
      s.onload = ok;
      s.onerror = function () { s.remove(); no(new Error('net')); };
      document.head.appendChild(s);
    });
  }
  // → phone مسجّل وجاهز للطلب
  function connectCall(alive) {
    return loadCallSdk().then(function () {
      return fetch(CALL.pbx + '/api/v1.0/webrtctrunk/getinfo?code=' + encodeURIComponent(CALL.code));
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (!alive()) throw new Error('gone');
      if (j.errcode !== 0) throw new Error('code');
      var r = j.data.register, g = j.data.global;
      return window.YSWebRTC.init({
        pbxURL: CALL.pbx, registerName: r.name, registerPwd: r.password, realm: r.realm, username: r.username,
        registerExpress: 30,
        pbxInfo: {
          cloud_domain: g.cloud_domain, enable_nat_fqdn: g.enable_nat_fqdn, fqdn_domain: g.fqdn_domain,
          turn_port: g.turn_port, platform_name: g.platform_name
        },
        accessType: g.access_type
      });
    }).then(function (op) {
      if (!alive()) { try { op.destroy(); } catch (e) {} throw new Error('gone'); }
      callOp = op;
      op.phone.extraHeaders = ['Webrtc-Type: webtrunk'];
      return new Promise(function (ok, no) {
        var timer = setTimeout(function () { no(new Error('net')); }, CALL_REG_MS);
        var ready = function (v) {
          if (v === false || (v && v.isRegistered === false)) return;
          clearTimeout(timer); ok(op.phone);
        };
        op.phone.on('registered', function () { ready(true); });
        op.phone.on('isRegisteredChange', ready);
        op.phone.on('registrationFailed', function () { clearTimeout(timer); no(new Error('busy')); });
        op.phone.start();
      });
    });
  }
  function playCall(stream) {
    if (!stream) return;
    callAudio.srcObject = stream;
    var p = callAudio.play();
    if (p && p.catch) p.catch(function () {});
  }
  function hookCall(ses, alive) {
    if (callSes || !ses || !ses.on || !alive()) return;
    callSes = ses;
    ses.on('updateRemoteStream', function (e) { if (alive()) playCall((e && e.remoteStream) || ses.remoteStream); });
    ses.on('streamAdded', function (e) {
      if (alive() && e && e.communicationType !== 'outbound' && e.communicationType !== 'local') playCall(e.stream);
    });
    ses.on('accepted', function () {
      if (!alive()) return;
      clearTimeout(callWait);
      logCallResult('answered');
      playCall(ses.remoteStream);
      callT0 = Date.now();
      setCallState('live', 'المكالمة جارية');
      var tick = function () {
        var s = Math.floor((Date.now() - callT0) / 1000);
        setCallTime(Math.floor(s / 60) + ':' + ('0' + s % 60).slice(-2));
      };
      tick();
      callTick = setInterval(tick, 500);
    });
    ses.on('ended', function () { if (alive()) { callSes = null; finishCall('انتهت المكالمة. شكرًا لاتصالك.'); } });
    ses.on('failed', function () { if (alive()) { callSes = null; missedCall(); } });
    playCall(ses.remoteStream);
  }
  // يتنادى من ضغطة العميل مباشرة (popup / الهيدر / الكارت) — فتح الشاشة والطلب في خطوة واحدة
  function startCall() {
    if (!CALL) return;
    hideTeaser(); closeMenu(); closeHistory();
    if (isRecording()) stopRecording(true); // المايك هيتاخد للمكالمة
    showPanel();
    showCallScreen();
    if (callBusy()) return;
    clearMissed();
    callId = ''; callLogged = true;
    var seq = ++callSeq;
    var alive = function () { return seq === callSeq; };
    callEl.classList.remove('mjd-bad');
    setCallMuted(false);
    nextPhoneText();
    setPhoneView(callPhone ? 'ok' : 'btn');
    setCallState('prep', 'اسمح باستخدام الميكروفون لبدء المكالمة');
    document.getElementById('mjd-call-end').focus();
    var p = callAudio.play(); // يفتح الصوت من نفس الضغطة (Safari)
    if (p && p.catch) p.catch(function () {});
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.RTCPeerConnection) {
      finishCall('هذا المتصفح لا يدعم المكالمات.', true);
      return;
    }
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (m) {
      m.getTracks().forEach(function (t) { t.stop(); });
      if (!alive()) throw new Error('gone');
      setCallState('prep', 'جارٍ تجهيز المكالمة');
      return connectCall(alive);
    }).then(function (phone) {
      if (!alive()) return;
      setCallState('ring', 'جارٍ الاتصال بالفريق');
      logCallRinging();
      phone.on('newRTCSession', function (d) { hookCall(d && d.session, alive); });
      callWait = setTimeout(function () { if (alive()) missedCall(); }, CALL_RING_MS);
      return phone.call(CALL_TARGET, { video: undefined }).then(function () {
        // بعض النسخ بتعمل الـ session من غير newRTCSession → ناخدها من phone.sessions
        var n = 0, k = setInterval(function () {
          if (callSes || !alive() || ++n > 40) return clearInterval(k);
          hookCall(phone.sessions && phone.sessions.values().next().value, alive);
        }, 50);
      });
    }).catch(function (e) {
      if (!alive()) return;
      var x = String((e && (e.name || '')) + ' ' + (e && e.message || ''));
      console.warn('[Majed] call failed:', x);
      if (!/busy/.test(x)) logCallResult('failed'); // رنّت وبعدين فشلت تقنيًا
      if (/NotAllowed|Permission/i.test(x)) finishCall('نحتاج إذن الميكروفون لنسمعك. اسمح به من إعدادات المتصفح ثم أعد المحاولة.', true);
      else if (/NotFound/i.test(x)) finishCall('لا يوجد ميكروفون متصل بهذا الجهاز.');
      else if (/busy/.test(x)) missedCall();
      else finishCall('تعذّر الاتصال. أعد المحاولة أو جرّب صفحة الاتصال.', true);
    });
  }
  // الرجوع للشات — المكالمة (لو شغالة) بتكمّل، والعدّاد بيفضل ظاهر على زر الهيدر
  function callToChat() {
    if (missPending) { missedToChat(); return; }
    hideCallScreen();
    startSession();
    if (!isPhone()) input.focus();
  }
  setCallMuted(false);
  if (CALL) {
    document.getElementById('mjd-hcall').addEventListener('click', startCall);
    document.getElementById('mjd-cb-call').addEventListener('click', startCall);
    document.getElementById('mjd-call-again').addEventListener('click', startCall);
    document.getElementById('mjd-call-end').addEventListener('click', function () {
      if (callState === 'ring' && Date.now() - callRingAt >= CALL_GAVE_UP_MS) missedCall();
      else { logCallResult('cancelled'); finishCall('انتهت المكالمة.'); }
    });
    document.getElementById('mjd-ph-open').addEventListener('click', function () { setPhoneView('form'); });
    document.getElementById('mjd-ph-edit').addEventListener('click', function () { setPhoneView('form'); });
    document.getElementById('mjd-ph-skip').addEventListener('click', function () { callPhone = ''; setPhoneView('btn'); });
    document.getElementById('mjd-ph-form').addEventListener('submit', function (e) {
      e.preventDefault();
      var v = cleanPhone(phIn.value);
      if (!v) { phErr.textContent = 'اكتب رقمًا صحيحًا، مثل 0501234567'; phIn.focus(); return; }
      var btn = document.getElementById('mjd-ph-save');
      if (v === callPhone) { setPhoneView('ok'); return; }
      phErr.textContent = '';
      btn.disabled = true;
      savePhone(v).then(function () {
        callPhone = v;
        phIn.blur();
        setPhoneView('ok');
      }).catch(function () { phErr.textContent = 'تعذّر حفظ الرقم. حاول مرة أخرى.'; })
        .then(function () { btn.disabled = false; });
    });
    document.getElementById('mjd-call-chat').addEventListener('click', callToChat);
    document.getElementById('mjd-call-back').addEventListener('click', callToChat);
    document.getElementById('mjd-call-min').addEventListener('click', function () { closePanel(true); });
    callMuteBtn.addEventListener('click', function () {
      if (!callSes) return;
      try { callMuted ? callSes.unmute() : callSes.mute(); } catch (e) { return; }
      setCallMuted(!callMuted);
    });
    // الانتقال لصفحة تانية بيقفل المكالمة → نسأل العميل الأول
    window.addEventListener('beforeunload', function (e) {
      if (callState === 'live' || callState === 'ring') { e.preventDefault(); e.returnValue = ''; }
    });
    window.addEventListener('pagehide', function () {
      logCallResult(Date.now() - callRingAt >= CALL_GAVE_UP_MS ? 'missed' : 'cancelled', true);
      finishCall('');
    });
    document.getElementById('mjd-call-form').addEventListener('submit', sendCallContact);
  }

  // «إخفاء مؤقتًا»: يخفي الزر العائم ويسيب مقبض صغير على حافة الشاشة فيه صورة ماجد.
  // الحالة في sessionStorage فقط — ماجد بيرجع طبيعي في الزيارة الجاية.
  function setHidden(on) {
    root.classList.toggle('mjd-hidden', on);
    edge.classList.toggle('mjd-on', on);
    if (on) {
      edge.setAttribute('data-side', side);
      edge.style.bottom = Math.max(VP_MARGIN, Math.min(bottomPx, window.innerHeight - 70)) + 'px';
      hideTeaser();
    }
    try {
      if (on) sessionStorage.setItem(HIDE_KEY, '1');
      else sessionStorage.removeItem(HIDE_KEY);
    } catch (e) {}
  }
  document.getElementById('mjd-hide').addEventListener('click', function () {
    closePanel(true);
    setHidden(true);
  });
  edge.addEventListener('click', function () { setHidden(false); });

  // استرجاع المكان وحالة الإخفاء عند تحميل الصفحة (لو المكان المحفوظ بقى برة الشاشة → ينضبط تلقائي)
  loadPos();
  applyPos();
  try { if (sessionStorage.getItem(HIDE_KEY) === '1') setHidden(true); } catch (e) {}
  sendBtn.addEventListener('click', function () { sendMessage(input.value); input.value = ''; });
  input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { sendMessage(input.value); input.value = ''; } });
  var themeTx = document.getElementById('mjd-theme-tx');
  function setTheme(name) {
    panel.setAttribute('data-theme', name);
    themeTx.textContent = name === 'dark' ? 'الوضع الفاتح' : 'الوضع الداكن';
  }
  setTheme(THEME);
  document.getElementById('mjd-theme').addEventListener('click', function () {
    setTheme(panel.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
  });
  document.getElementById('mjd-att-btn').addEventListener('click', function () { fileIn.click(); });
  fileIn.addEventListener('change', function () { setPendingFile(fileIn.files && fileIn.files[0]); });
  if (recBtn) {
    recBtn.addEventListener('click', function () { if (isRecording()) stopRecording(false); else startRecording(); });
    var recCancel = document.getElementById('mjd-rec-cancel');
    if (recCancel) recCancel.addEventListener('click', function () { stopRecording(true); });
  }
  document.getElementById('mjd-hist-btn').addEventListener('click', function () {
    hist.classList.contains('mjd-on') ? closeHistory() : openHistory();
  });
  document.getElementById('mjd-hist-x').addEventListener('click', closeHistory);
  document.getElementById('mjd-new').addEventListener('click', newConversation);
  document.getElementById('mjd-new-menu').addEventListener('click', newConversation);

  // أول ظهور — التيزر بيظهر للكل (الترحيب)، وعروض الحملة تتفلتر حسب auth state.
  ensureCtx().then(function () { showTeaser(); });
  window.addEventListener('pageshow', function () { refreshUserContext(); });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) refreshUserContext();
  });
})();
