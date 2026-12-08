/* core.js - Wakeel agent core. No DOM. Runs in the Android WebView (through the NET bridge)
   and in Node for tests. Every step is a visible stage; roles are stages of one model,
   not separate agents. */
(function (root) {
  'use strict';

  var CFG = {
    gemini_model: 'gemini-3-flash-preview',
    nvidia_model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    groq_model: 'openai/gpt-oss-120b',
    order: ['groq', 'gemini', 'nvidia']
  };

  var STEPS = [
    { id: 'understand', role: 'المخطط',   title: 'فهم الطلب',              hint: 'الهدف، الجمهور، شكل المخرج، الثغرات' },
    { id: 'subq',       role: 'المخطط',   title: 'تقسيم لأسئلة فرعية',      hint: 'مرتبة بالأهمية' },
    { id: 'hyp',        role: 'المخطط',   title: 'فروض متعددة',             hint: 'كل فرض قابل للاختبار' },
    { id: 'plan',       role: 'المخطط',   title: 'خطة البحث',               hint: 'استعلامات ومصادر متنوعة' },
    { id: 'evidence',   role: 'الباحث',   title: 'جمع الأدلة',              hint: 'مصدر وتاريخ لكل دليل' },
    { id: 'compute',    role: 'المحلل',   title: 'حساب ومقارنة بالأرقام',    hint: 'حسابات في الكود لا في الكلام' },
    { id: 'verify',     role: 'المدقق',   title: 'التحقق من المصادر',        hint: 'مصدران لكل حقيقة ورصد التعارض' },
    { id: 'falsify',    role: 'المحلل',   title: 'محاولة تكذيب الفروض',      hint: 'هل تصمد أمام الأدلة؟' },
    { id: 'critique',   role: 'الناقد',   title: 'نقد ذاتي ومراجعة الثغرات',  hint: 'يرفض الضعيف ويعيده مرة واحدة' },
    { id: 'conclude',   role: 'المحلل',   title: 'استنتاج وثقة وحدود',        hint: 'درجة ثقة صريحة وما لا نعرفه' },
    { id: 'output',     role: 'الكاتب',   title: 'الإخراج النهائي',           hint: 'ملخص سطرين، تفصيل، خطوات، مصادر' },
    { id: 'memory',     role: 'الذاكرة',  title: 'حفظ الدرس سحابياً',         hint: 'طلب، طريقة، مصادر، تصحيحات' }
  ];

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function nowIso() { return new Date().toISOString(); }

  /* ---------- model layer: one model, several providers, honest fallback ---------- */
  function keys() { return (root.WAKEEL_CONFIG || {}); }

  function buildOpenAI(messages, opts) {
    return JSON.stringify({
      model: null,
      messages: messages,
      temperature: opts.temperature == null ? 0.2 : opts.temperature,
      max_tokens: opts.max_tokens || 4000,
      top_p: 0.9
    });
  }

  async function callProvider(name, messages, opts) {
    var c = keys();
    var key = c[name + '_key'];
    if (!key) return null;
    var sys = messages.filter(function (m) { return m.role === 'system'; }).map(function (m) { return m.text; }).join('\n');
    var rest = messages.filter(function (m) { return m.role !== 'system'; });

    if (name === 'gemini') {
      var model = c.gemini_model || CFG.gemini_model;
      var url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + encodeURIComponent(key);
      var body = {
        contents: rest.map(function (m) {
          return { role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.text }] };
        }),
        generationConfig: {
          temperature: opts.temperature == null ? 0.2 : opts.temperature,
          maxOutputTokens: opts.max_tokens || 2000
        }
      };
      if (sys) body.systemInstruction = { parts: [{ text: sys }] };
      if (opts.json) body.generationConfig.responseMimeType = 'application/json';
      var raw = await NET.post(url, JSON.stringify(body), { 'Content-Type': 'application/json' });
      var j = JSON.parse(raw);
      if (j.error) throw new Error('gemini: ' + (j.error.message || j.error.status));
      var cand = (j.candidates || [])[0] || {};
      var parts = ((cand.content || {}).parts) || [];
      var text = parts.map(function (p) { return p.text || ''; }).join('');
      if (!text) throw new Error('gemini: empty');
      return { text: text, provider: 'gemini', model: model };
    }

    var spec = name === 'groq'
      ? { url: 'https://api.groq.com/openai/v1/chat/completions', model: c.groq_model || CFG.groq_model }
      : { url: 'https://integrate.api.nvidia.com/v1/chat/completions', model: c.nvidia_model || CFG.nvidia_model };

    var payload = JSON.parse(buildOpenAI(messages.map(function (m) {
      return { role: m.role === 'assistant' ? 'assistant' : (m.role === 'system' ? 'system' : 'user'), content: m.text };
    }), opts));
    payload.model = spec.model;
    if (opts.json) payload.response_format = { type: 'json_object' };
    var raw2 = await NET.post(spec.url, JSON.stringify(payload), {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + key
    });
    var j2 = JSON.parse(raw2);
    if (j2.error) throw new Error(name + ': ' + (j2.error.message || JSON.stringify(j2.error).slice(0, 120)));
    var ch = (j2.choices || [])[0] || {};
    var msg = ch.message || {};
    var out = msg.content || '';
    if (!out) throw new Error(name + ': empty(finish=' + (ch.finish_reason || '?') + ')');
    if (opts.arabic !== false && arabicRatio(out) < 0.25) throw new Error(name + ': not_arabic');
    return { text: out, provider: name, model: spec.model };
  }

  function arabicRatio(str) {
    var ar = (String(str).match(/[\u0600-\u06FF]/g) || []).length;
    var lat = (String(str).match(/[A-Za-z]/g) || []).length;
    var all = ar + lat;
    return all ? ar / all : 0;
  }

  var lastProvider = null;
  async function llm(messages, opts) {
    opts = opts || {};
    var c = keys();
    var order = (c.order || CFG.order).slice();
    if (lastProvider && order.indexOf(lastProvider) > 0) {
      order = [lastProvider].concat(order.filter(function (x) { return x !== lastProvider; }));
    }
    var errors = [];
    for (var i = 0; i < order.length; i++) {
      try {
        var r = await callProvider(order[i], messages, opts);
        if (r) { lastProvider = order[i]; return r; }
      } catch (e) {
        errors.push(String(e.message || e).slice(0, 160));
      }
    }
    var strict = messages.map(function (m) {
      return m.role === 'system' ? { role: 'system', text: m.text + ' اكتب كل الناتج بالعربية حصراً، بلا أي كلمة إنجليزية، وبلا أي شرح خارج المطلوب.' } : m;
    });
    for (var j = 0; j < Math.min(1, order.length); j++) {
      try {
        var r2 = await callProvider(order[j], strict, opts);
        if (r2) { lastProvider = order[j]; return r2; }
      } catch (e) { errors.push('retry:' + String(e.message || e).slice(0, 100)); }
    }
    throw new Error('model_unavailable ' + errors.join(' | '));
  }

  /* ---------- JSON repair ---------- */
  function jsonFrom(text) {
    if (!text) return null;
    var s = String(text).replace(/```json/gi, '```').trim();
    var fenced = s.match(/```([\s\S]*?)```/);
    if (fenced) s = fenced[1].trim();
    var start = s.indexOf('{');
    var end = s.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    var body = s.slice(start, end + 1);
    try { return JSON.parse(body); } catch (e) {}
    try { return JSON.parse(body.replace(/,\s*([}\]])/g, '$1').replace(/[\u201c\u201d]/g, '"')); } catch (e) {}
    return null;
  }

  /* ---------- web layer ---------- */
  function stripTags(html) {
    var s = String(html || '');
    s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ');
    s = s.replace(/<style[\s\S]*?<\/style>/gi, ' ');
    s = s.replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ');
    s = s.replace(/<\/(p|div|li|h[1-6]|tr|br)>/gi, '\n');
    s = s.replace(/<[^>]+>/g, ' ');
    s = s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
         .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&rsquo;/g, "'").replace(/&ldquo;|&rdquo;/g, '"');
    s = s.replace(/&#(\d+);/g, function (m, d) { return String.fromCharCode(parseInt(d, 10)); });
    s = s.replace(/[ \t\u00a0]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
    return s;
  }

  function domainOf(u) {
    var m = String(u || '').match(/^https?:\/\/([^\/?#]+)/i);
    return m ? m[1].replace(/^www\./, '') : '';
  }

  function goodUrl(u) {
    if (!/^https?:\/\//i.test(u)) return false;
    var d = domainOf(u);
    if (!d) return false;
    if (/(startpage|google|duckduckgo|bing|facebook\.com\/l\.php|doubleclick)/i.test(d)) return false;
    if (/\/(clev|do\/search|sp\/)/i.test(u)) return false;
    return true;
  }

  function parseStartpage(html) {
    var out = [];
    var re = /<a[^>]+class="[^"]*result-title[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    var m;
    while ((m = re.exec(html)) && out.length < 14) {
      var url = String(m[1]).replace(/&amp;/g, '&');
      if (!goodUrl(url)) continue;
      var title = stripTags(m[2]);
      var tail = html.slice(re.lastIndex, re.lastIndex + 2200);
      var pm = tail.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
      out.push({ title: title, url: url, snippet: pm ? stripTags(pm[1]).slice(0, 300) : '' });
    }
    return out;
  }

  function parseRSS(xml) {
    var out = [];
    var re = /<item>([\s\S]*?)<\/item>/gi;
    var m;
    while ((m = re.exec(xml)) && out.length < 10) {
      var block = m[1];
      var t = (block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '';
      var l = (block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || '';
      var d = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i) || [])[1] || '';
      var desc = (block.match(/<description>([\s\S]*?)<\/description>/i) || [])[1] || '';
      out.push({
        title: stripTags(t.replace(/<!\[CDATA\[|\]\]>/g, '')),
        url: stripTags(l),
        snippet: stripTags(desc.replace(/<!\[CDATA\[|\]\]>/g, '')).slice(0, 400),
        date: d ? new Date(d).toISOString().slice(0, 10) : ''
      });
    }
    return out;
  }

  var searchCache = {};

  async function searchWeb(query) {
    var q = String(query || '').trim();
    if (!q) return [];
    if (searchCache[q]) return searchCache[q];
    var found = [];
    function add(list) { (list || []).forEach(function (r) { if (r && r.url && goodUrl(r.url)) found.push(r); }); }

    // Google News RSS first: reliable, has real numbers in titles and snippets
    for (var n0 = 0; n0 < 2 && found.length < 4; n0++) {
      try {
        var rss = await NET.get('https://news.google.com/rss/search?q=' + encodeURIComponent(q) + '&hl=ar&gl=EG&ceid=EG:ar');
        add(parseRSS(rss));
      } catch (e) {}
      if (found.length < 4) await sleep(900);
    }

    // Startpage: general web, throttled so it goes second and only once per query
    if (found.length < 6) {
      try {
        var sp = await NET.get('https://www.startpage.com/sp/search?query=' + encodeURIComponent(q));
        add(parseStartpage(sp));
      } catch (e) {}
    }

    // Wikipedia: definitions and background
    if (found.length < 5) {
      try {
        var w = JSON.parse(await NET.get('https://ar.wikipedia.org/w/api.php?action=query&list=search&srsearch=' + encodeURIComponent(q) + '&srlimit=2&format=json'));
        add(((w.query || {}).search || []).map(function (x) {
          return { title: x.title, url: 'https://ar.wikipedia.org/wiki/' + encodeURIComponent(x.title.replace(/ /g, '_')), snippet: stripTags(x.snippet || '') };
        }));
      } catch (e) {}
    }

    // DuckDuckGo html as a last resort (often fine on mobile networks)
    if (found.length < 2) {
      try {
        var ddg = await NET.get('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q));
        var re = /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, m;
        var list = [];
        while ((m = re.exec(ddg)) && list.length < 6) {
          list.push({ title: stripTags(m[2]), url: decodeURIComponent(m[1].replace(/^\/\/duckduckgo.com\/l\/\?uddg=/, '')), snippet: '' });
        }
        add(list);
      } catch (e) {}
    }

    var out = dedupe(found);
    searchCache[q] = out;
    return out;
  }

  function dedupe(list) {
    var seen = {}, perDomain = {}, out = [];
    (list || []).forEach(function (r) {
      var k = r.url.replace(/[#?].*$/, '');
      var d = domainOf(r.url);
      if (seen[k]) return;
      if ((perDomain[d] || 0) >= 2) return;
      seen[k] = 1; perDomain[d] = (perDomain[d] || 0) + 1;
      out.push(r);
    });
    return out;
  }

  async function readPage(url) {
    var html = await NET.get(url);
    if (!html || String(html).slice(0, 5) === 'ERR:' || String(html).length < 600) {
      await sleep(600);
      html = await NET.get(url);
    }
    if (!html || String(html).slice(0, 5) === 'ERR:') throw new Error('fetch_failed');
    var head = String(html).slice(0, 400);
    if (/^%PDF/.test(head) || /^PK/.test(head) || /\u0000/.test(head)) return { url: url, domain: domainOf(url), title: '', text: '' };
    var text = stripTags(html);
    if ((text.match(/[^\x20-\x7E\u0600-\u06FF\n]/g) || []).length > text.length * 0.2) {
      return { url: url, domain: domainOf(url), title: '', text: '' };
    }
    var title = (String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
    return { url: url, domain: domainOf(url), title: stripTags(title).slice(0, 160), text: text };
  }

  /* ---------- numbers: computed in code, never in prose ---------- */
  function safeEval(expr) {
    var s = String(expr).replace(/[×xX]/g, '*').replace(/÷/g, '/').replace(/[٠-٩]/g, function (d) {
      return String('٠١٢٣٤٥٦٧٨٩'.indexOf(d));
    }).replace(/[,\s]/g, '');
    if (!/^[-+*/%^().0-9]+$/.test(s)) return null;
    var pos = 0;
    function peek() { return s[pos]; }
    function num() {
      var st = pos;
      while (/[0-9.]/.test(peek())) pos++;
      if (st === pos) throw new Error('num');
      return parseFloat(s.slice(st, pos));
    }
    function factor() {
      if (peek() === '(') { pos++; var v = expr0(); if (peek() === ')') pos++; return v; }
      if (peek() === '-') { pos++; return -factor(); }
      if (peek() === '+') { pos++; return factor(); }
      return num();
    }
    function power() {
      var base = factor();
      if (peek() === '^') { pos++; return Math.pow(base, power()); }
      return base;
    }
    function term() {
      var v = power();
      while (peek() === '*' || peek() === '/' || peek() === '%') {
        var op = s[pos++]; var r = power();
        v = op === '*' ? v * r : op === '/' ? v / r : v % r;
      }
      return v;
    }
    function expr0() {
      var v = term();
      while (peek() === '+' || peek() === '-') {
        var op = s[pos++]; var r = term();
        v = op === '+' ? v + r : v - r;
      }
      return v;
    }
    try { var out = expr0(); if (pos !== s.length) return null; return isFinite(out) ? out : null; } catch (e) { return null; }
  }

  function numbersIn(text) {
    var out = [];
    var re = /(\d[\d.,]*)\s*(%|جنيه|مليار|مليون|دولار|EGP|USD)?/g;
    var m;
    while ((m = re.exec(String(text || '')))) {
      var raw = m[1].replace(/,/g, '');
      var v = parseFloat(raw);
      if (isFinite(v) && m[1].length > 0) out.push({ value: v, unit: m[2] || '', raw: m[1] });
    }
    return out;
  }

  function computeBlock(task, evidence) {
    var rows = [];
    var expr = String(task || '').match(/[-+]?\d[\d.,\s]*([+\-*/×÷^%][\d.,\s()+\-*/×÷^%]+)+/);
    if (expr) {
      var val = safeEval(expr[0]);
      if (val != null) rows.push({ label: 'حساب: ' + expr[0].trim(), value: String(Math.round(val * 10000) / 10000), source: 'الكود' });
    }
    var byUnit = {};
    (evidence || []).forEach(function (ev, idx) {
      numbersIn(ev.text).slice(0, 60).forEach(function (n) {
        if (!n.unit) return;
        byUnit[n.unit] = byUnit[n.unit] || [];
        byUnit[n.unit].push({ v: n.value, src: idx + 1 });
      });
    });
    Object.keys(byUnit).forEach(function (unit) {
      var arr = byUnit[unit];
      if (arr.length < 2) return;
      var vals = arr.map(function (x) { return x.v; });
      var mn = Math.min.apply(null, vals), mx = Math.max.apply(null, vals);
      var first = vals[0], last = vals[vals.length - 1];
      var change = first ? Math.round(((last - first) / Math.abs(first)) * 1000) / 10 : null;
      rows.push({
        label: 'أرقام بوحدة ' + unit + ' (' + arr.length + ' قيمة)',
        value: 'أقل ' + mn + ' / أعلى ' + mx + (change != null ? ' / تغيّر أول-آخر ' + change + '%' : ''),
        source: 'من الأدلة'
      });
    });
    return rows;
  }

  /* ---------- memory ---------- */
  function emptyState() { return { version: 1, history: [], rules: [], lessons: [], updated: nowIso() }; }

  var State = null;
  async function loadState() {
    if (State) return State;
    var local = null;
    try { local = JSON.parse(root.localStorage.getItem('wakeel.state') || 'null'); } catch (e) {}
    State = local || emptyState();
    return State;
  }
  async function saveState() {
    State.updated = nowIso();
    try { root.localStorage.setItem('wakeel.state', JSON.stringify(State)); } catch (e) {}
    if (root.onStateSaved) root.onStateSaved(State);
  }

  function cloudUrl() {
    var c = keys();
    return c.bucket ? 'https://kvdb.io/' + c.bucket + '/wakeel' : '';
  }
  async function cloudPull() {
    var u = cloudUrl();
    if (!u) return null;
    try {
      var raw = await NET.get(u);
      if (!raw || String(raw).slice(0, 5) === 'ERR:' || String(raw).indexOf('Not Found') === 0) return null;
      return JSON.parse(raw);
    } catch (e) { return null; }
  }
  async function cloudPush(state) {
    var u = cloudUrl();
    if (!u) return false;
    try {
      var r = await NET.post(u, JSON.stringify(state), { 'Content-Type': 'application/json' });
      return !/^ERR:/.test(String(r || ''));
    } catch (e) { return false; }
  }
  async function syncCloud() {
    await loadState();
    var remote = await cloudPull();
    if (remote) {
      var merged = emptyState();
      merged.history = mergeById(State.history.concat(remote.history || []));
      merged.rules = mergeById(State.rules.concat(remote.rules || []));
      merged.lessons = mergeById(State.lessons.concat(remote.lessons || []));
      State = merged;
      await saveState();
    }
    return State;
  }
  function mergeById(list) {
    var seen = {}, out = [];
    (list || []).forEach(function (x) {
      var k = x.id || JSON.stringify(x).slice(0, 80);
      if (seen[k]) return;
      seen[k] = 1;
      out.push(x);
    });
    out.sort(function (a, b) { return String(b.at || '').localeCompare(String(a.at || '')); });
    return out.slice(0, 200);
  }

  function relevantMemory(task, state) {
    var words = String(task).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(function (w) { return w.length > 2; });
    function score(item) {
      var t = JSON.stringify(item).toLowerCase();
      var s = 0;
      words.forEach(function (w) { if (t.indexOf(w) >= 0) s++; });
      return s;
    }
    var hist = (state.history || []).map(function (h) { return { kind: 'مهمة سابقة', score: score(h), text: h.task + ' → ' + (h.summary || '') }; })
      .filter(function (x) { return x.score > 0; }).sort(function (a, b) { return b.score - a.score; }).slice(0, 3);
    var rules = (state.rules || []).map(function (r) { return { kind: 'قاعدة من تصحيح سابق', score: 1, text: r.text }; }).slice(0, 6);
    var lessons = (state.lessons || []).map(function (l) { return { kind: 'درس سحابي', score: score(l), text: l.text + ' (' + (l.source || '') + ')' }; })
      .filter(function (x) { return x.score > 0; }).sort(function (a, b) { return b.score - a.score; }).slice(0, 3);
    return rules.concat(hist, lessons);
  }

  /* ---------- prompts ---------- */
  var SYS = 'أنت وكيل بحث عربي يعمل على هاتف المستخدم. تفكر بطريقة علمية وتلتزم بالصدق: لا تخترع رقماً ولا مصدراً. '
    + 'إذا لم يوجد دليل تقول ذلك صراحة وتكتب "غير مؤكد". تكتب بالعربية المصرية الواضحة وتتجنب الحشو.';

  function today() {
    try {
      var d = new Date();
      var months = ['يناير','فبراير','مارس','أبريل','مايو','يونيو','يوليو','أغسطس','سبتمبر','أكتوبر','نوفمبر','ديسمبر'];
      return d.getDate() + ' ' + months[d.getMonth()] + ' ' + d.getFullYear();
    } catch (e) { return ''; }
  }

  function promptPlan(task, mode, memory) {
    return [
      { role: 'system', text: SYS + ' مهمتك الآن: التخطيط فقط. أعد JSON صحيحاً فقط بلا أي نص خارجه، وكل القيم النصية بالعربية.' },
      { role: 'user', text:
        'اليوم: ' + today() + '\n' +
        'الطلب: ' + task + '\n' +
        'الوضع: ' + (mode === 'deep' ? 'عميق (دقة أعلى ووقت أطول)' : 'سريع') + '\n' +
        (memory.length ? 'ذاكرة وقواعد يجب احترامها:\n- ' + memory.map(function (m) { return m.text; }).join('\n- ') + '\n' : '') +
        'أعد JSON بالمفاتيح التالية حصراً:\n' +
        '{"goal":"الهدف في سطر","audience":"لمن النتيجة","output_form":"شكل المخرج المناسب",' +
        '"gaps":["ما ينقص وما يمكن افتراضه"],' +
        '"subquestions":["سؤال فرعي مرتب، 2 إلى 4"],' +
        '"hypotheses":[{"text":"فرض قابل للاختبار","test":"كيف نتحقق منه من الأدلة"}],' +
        '"queries":["استعلام بحث فعّال، 2 إلى 4، بمصادر متنوعة"]}\n' +
        'اجعل الفروض متعددة ومختلفة وليست تكراراً لبعضها. ' +
        'إذا كان الطلب عن «آخر» بيانات فابنِ الاستعلامات على الشهر والسنة الحاليين أو السابقين مباشرة، واذكر الجهة الرسمية بالاسم داخل الاستعلام.' }
    ];
  }

  function promptAnalyse(task, plan, evidence) {
    var ev = evidence.map(function (e, i) {
      return '[' + (i + 1) + '] ' + e.title + ' — ' + e.domain + (e.date ? ' — ' + e.date : '') + '\n' + e.text.slice(0, 2600);
    }).join('\n\n');
    return [
      { role: 'system', text: SYS + ' مهمتك الآن: التحليل والتحقق فقط. أعد JSON صحيحاً فقط، وكل القيم النصية بالعربية.' },
      { role: 'user', text:
        'اليوم: ' + today() + '\nالطلب: ' + task + '\nالهدف: ' + (plan.goal || '') + '\n' +
        'الفروض:\n' + (plan.hypotheses || []).map(function (h, i) { return (i + 1) + ') ' + (h.text || h); }).join('\n') + '\n\n' +
        'الأدلة المتاحة (رقم كل دليل بين قوسين):\n' + ev + '\n\n' +
        'أعد JSON بالمفاتيح:\n' +
        '{"facts":[{"claim":"حقيقة أساسية","sources":[1,2],"agree":true}],' +
        '"verdicts":[{"hypothesis":"نص الفرض","verdict":"مدعوم أو مرفوض أو غير حاسم","why":"السبب من الأدلة","sources":[1]}],' +
        '"conflicts":["تعارض بين مصدرين إن وجد"],' +
        '"single_source":["حقائق عليها مصدر واحد فقط"],' +
        '"gaps":["ما لم تجده الأدلة"],' +
        '"confidence":0,"limits":["حدود الاستنتاج"]}\n' +
        'confidence رقم من 0 إلى 100 يعبّر عن قوة الأدلة فعلياً، وليس عن ثقتك في نفسك.\n' +
        'قاعدة الأحدث: عند وجود أرقام متعددة اعتمد الأحدث تاريخاً واذكر شهره وسنته صراحة، وإن كانت الأدلة كلها قديمة فقل ذلك.\n' +
        'فرّق بين التضخم السنوي (سنة كاملة أو على أساس سنوي) والتضخم الشهري؛ لا تستخدم رقم الشهري جواباً عن سؤال سنوي. ' +
        'وإذا طُلب مقارنة بلدين فابحث عن رقم كل بلد على حدة من الأدلة.' }
    ];
  }

  function promptWrite(task, plan, analysis, evidence, computation, mode) {
    var ev = evidence.map(function (e, i) { return '[' + (i + 1) + '] ' + e.title + ' — ' + e.domain + (e.date ? ' — ' + e.date : ''); }).join('\n');
    return [
      { role: 'system', text: SYS + ' مهمتك الآن: كتابة النتيجة النهائية. أعد JSON صحيحاً فقط، وكل القيم النصية بالعربية.' },
      { role: 'user', text:
        'اليوم: ' + today() + '\nالطلب: ' + task + '\n' +
        'التحليل: ' + JSON.stringify(analysis).slice(0, 2200) + '\n' +
        'حسابات الكود (انقلها كما هي ولا تعيد حسابها): ' + JSON.stringify(computation) + '\n' +
        'المصادر المرقمة:\n' + ev + '\n\n' +
        'أعد JSON بالمفاتيح: {"summary":"سطران بالضبط","details":"نقاط، كل نقطة تنتهي بـ[رقم المصدر]",' +
        '"actions":["خطوة عملية"],"uncertain":["ما لا تكفيه الأدلة"]}\n' +
        'اذكر الشهر والسنة في الملخص نفسه إذا كان الطلب عن آخر رقم.' +
        'قواعد: كل رقم كما ورد في الأدلة أو في حسابات الكود بلا تقريب ولا اختراع. لا تذكر مصدراً غير موجود في القائمة. ' +
        'لا حشو ولا مقدمات.' + (mode === 'deep' ? ' اذكر التعارض بين المصادر إن وجد.' : '') }
    ];
  }

  function parseWriter(text) {
    var t = String(text || '').trim();
    if (!t) return null;
    var out = { summary: '', details: '', actions: [], uncertain: [] };
    var mi = t.indexOf('الملخص');
    var di = t.indexOf('التفصيل');
    var ai = t.indexOf('الخطوات');
    var ui = t.indexOf('غير مؤكد');
    function cut(a, b) {
      if (a < 0) return '';
      var body = t.slice(a, b > a ? b : undefined);
      body = body.replace(/^[^:\n]*[:\n]/, '');
      return body.trim();
    }
    out.summary = cut(mi, di).split('\n').filter(function (x) { return x.trim(); }).slice(0, 2).join(' ').trim();
    out.details = cut(di, ai >= 0 ? ai : ui);
    var acts = cut(ai, ui);
    out.actions = acts.split('\n').map(function (x) { return x.replace(/^[-•\d.\s]+/, '').trim(); }).filter(function (x) { return x.length >= 3; }).slice(0, 6);
    var unc = cut(ui, -1);
    out.uncertain = unc.split('\n').map(function (x) { return x.replace(/^[-•\d.\s]+/, '').trim(); }).filter(function (x) { return x.length >= 3; }).slice(0, 6);
    if (!out.summary && !out.details) { out.details = t; out.summary = t.split('\n')[0].slice(0, 300); }
    if (!out.details) out.details = out.summary;
    return out;
  }

  /* ---------- the run ---------- */
  async function run(task, opts) {
    opts = opts || {};
    var mode = opts.mode === 'deep' ? 'deep' : 'fast';
    var onStep = opts.onStep || function () {};
    var state = await loadState();
    var result = {
      id: 'r' + Date.now(), at: nowIso(), task: task, mode: mode,
      steps: STEPS.map(function (s) { return { id: s.id, role: s.role, title: s.title, status: 'pending', detail: '' }; }),
      sources: [], evidence: [], plan: null, analysis: null, output: null,
      computation: [], provider: '', model: '', retried: false, error: ''
    };

    function step(id, status, detail) {
      for (var i = 0; i < result.steps.length; i++) {
        if (result.steps[i].id === id) {
          result.steps[i].status = status;
          if (detail) result.steps[i].detail = detail;
        }
      }
      onStep(result);
    }

    var memory = relevantMemory(task, state);

    /* 1-4 plan */
    step('understand', 'running');
    var plan = null;
    try {
      var r1 = await llm(promptPlan(task, mode, memory), { json: true, max_tokens: 2000 });
      result.provider = r1.provider; result.model = r1.model;
      plan = jsonFrom(r1.text);
    } catch (e) {
      result.error = String(e.message || e);
    }
    if (!plan) {
      plan = {
        goal: task, audience: 'المستخدم', output_form: 'إجابة عربية منظمة',
        gaps: ['لم يتوفر النموذج، تم التخطيط محلياً'],
        subquestions: [task],
        hypotheses: [{ text: 'الطلب يمكن الإجابة عليه من مصادر مباشرة', test: 'وجود مصدرين متفقين' }],
        queries: [task]
      };
    }
    result.plan = plan;
    step('understand', 'done', (plan.goal || '') + ' | ' + (plan.audience || ''));
    step('subq', 'done', (plan.subquestions || []).length + ' أسئلة فرعية');
    step('hyp', 'done', (plan.hypotheses || []).length + ' فروض');
    step('plan', 'done', (plan.queries || []).length + ' استعلامات');

    /* 5 evidence */
    step('evidence', 'running');
    var queries = (plan.queries || [task]).slice(0, mode === 'deep' ? 4 : 2);
    var batches = await Promise.all(queries.map(function (q) {
      return searchWeb(q).catch(function () { return []; });
    }));
    var found = [];
    batches.forEach(function (b) { found = found.concat(b.slice(0, mode === 'deep' ? 4 : 3)); });
    found = dedupe(found);
    step('evidence', 'running', 'وُجد ' + found.length + ' نتيجة، جاري قراءة المصادر');
    var pages = found.slice(0, mode === 'deep' ? 8 : 6);
    var fetched = await Promise.all(pages.map(function (p) {
      return readPage(p.url).catch(function () { return null; });
    }));
    var words = String(task).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(function (w) { return w.length > 3; });
    var scored = [];
    fetched.forEach(function (page, idx) {
      if (!page || !page.text || page.text.length < 500) return;
      var text = page.text;
      var digits = (text.match(/\d/g) || []).length;
      var hits = 0;
      var low = text.toLowerCase();
      words.forEach(function (w) { if (low.indexOf(w) >= 0) hits++; });
      var score = Math.min(text.length, 4000) / 1200 + digits * 0.08 + hits * 2.5;
      scored.push({
        score: score,
        item: {
          title: pages[idx].title || page.title, url: pages[idx].url, domain: page.domain,
          date: pages[idx].date || '', text: text.slice(0, 3200)
        }
      });
    });
    scored.sort(function (a, b) { return b.score - a.score; });
    var evidence = scored.slice(0, mode === 'deep' ? 5 : 4).map(function (x) { return x.item; });
    var snipAdded = 0;
    {
      pages.forEach(function (pg, idx) {
        if (snipAdded >= 8) return;
        var snip = (pg.snippet || '').trim();
        if (snip.length < 50) return;
        if (!/\d/.test(snip)) return;
        snipAdded++;
        evidence.push({
          title: (pg.title || 'مقتطف') + ' (مقتطف)', url: pg.url, domain: domainOf(pg.url) || 'news',
          date: pg.date || '', text: 'مقتطف من نتيجة بحث يحوي رقماً: ' + snip + ' — ' + (pg.title || '')
        });
      });
    }
    result.evidence = evidence;
    result.sources = evidence.map(function (e, i) {
      return { n: i + 1, title: e.title, url: e.url, domain: e.domain, date: e.date };
    });
    step('evidence', 'done', evidence.length + ' مصادر مقروءة من ' + countDomains(evidence) + ' نطاقات');

    /* compute */
    step('compute', 'running');
    result.computation = computeBlock(task, evidence);
    step('compute', 'done', result.computation.length ? result.computation.length + ' حساب/مقارنة بالأرقام' : 'لا أرقام تحتاج حساباً');

    /* 6-9 analyse + verify + falsify + critic */
    step('verify', 'running');
    var analysis = null;
    try {
      var r2 = await llm(promptAnalyse(task, plan, evidence), { json: true, max_tokens: 3000 });
      result.provider = r2.provider; result.model = r2.model;
      analysis = jsonFrom(r2.text);
    } catch (e) { result.error = String(e.message || e); }
    analysis = analysis || {
      facts: [], verdicts: [], conflicts: [], single_source: [], gaps: ['تعذر التحليل الآلي'],
      confidence: 0, limits: ['لم يتوفر النموذج، النتيجة مبنية على المصادر مباشرة']
    };
    result.analysis = analysis;
    step('verify', 'done', (analysis.facts || []).length + ' حقائق، ' + (analysis.conflicts || []).length + ' تعارض');
    step('falsify', 'done', (analysis.verdicts || []).filter(function (v) { return v.verdict === 'مرفوض'; }).length + ' فرض مرفوض من ' + (analysis.verdicts || []).length);

    /* critic: one bounded retry if evidence is weak */
    var weak = (analysis.confidence || 0) < 45 || evidence.length < 2;
    step('critique', 'running');
    if (weak && mode === 'deep' && queries.length) {
      result.retried = true;
      step('critique', 'running', 'الناقد رفض النتيجة: الأدلة ضعيفة، جولة بحث إضافية');
      try {
        var extraQ = (plan.queries || [])[0] + ' تقرير رسمي';
        var more = await searchWeb(extraQ);
        for (var mi = 0; mi < Math.min(2, more.length); mi++) {
          try {
            var pg = await readPage(more[mi].url);
            if (pg.text && pg.text.length > 250 && evidence.length < 7) {
              evidence.push({ title: more[mi].title || pg.title, url: more[mi].url, domain: pg.domain, date: more[mi].date || '', text: pg.text.slice(0, 3200) });
            }
          } catch (e) {}
        }
        result.evidence = evidence;
        result.sources = evidence.map(function (e, i) { return { n: i + 1, title: e.title, url: e.url, domain: e.domain, date: e.date }; });
        var r2b = await llm(promptAnalyse(task, plan, evidence), { json: true, max_tokens: 3000 });
        var a2 = jsonFrom(r2b.text);
        if (a2) { analysis = a2; result.analysis = a2; }
      } catch (e) {}
      step('critique', 'done', 'أعاد المحاولة مرة واحدة: ' + evidence.length + ' مصادر');
    } else {
      step('critique', 'done', weak ? 'قبل النتيجة مع تعليم الثقة المنخفضة' : 'النتيجة صمدت للنقد');
    }

    /* 9-10 conclusion + output */
    step('conclude', 'running');
    var out = null;
    try {
      var r3 = await llm(promptWrite(task, plan, analysis, evidence, result.computation, mode), { json: true, max_tokens: 6000 });
      result.provider = r3.provider; result.model = r3.model;
      out = jsonFrom(r3.text) || parseWriter(r3.text);
      if (out && out.summary && !out.uncertain) out.uncertain = (analysis.gaps || []).slice(0, 4);
    } catch (e) { result.error = String(e.message || e); }
    if (!out) out = extractiveOutput(task, evidence, analysis);
    result.output = out;
    var conf = typeof out.confidence === 'number' ? out.confidence : (analysis.confidence || 0);
    var single = (analysis.single_source || []).length;
    var doms = countDomains(evidence);
    if (doms < 2) conf = Math.min(conf, 40);
    if (single > 2) conf = Math.min(conf, 55);
    if (evidence.length === 0) conf = Math.min(conf, 15);
    conf = Math.round(conf);
    step('conclude', 'done', 'ثقة ' + conf + '%');
    step('output', 'done', 'ملخص وتفصيل وخطوات و' + result.sources.length + ' مصادر');

    /* 11 memory */
    step('memory', 'running');
    var entry = {
      id: result.id, at: result.at, task: task, mode: mode,
      summary: out.summary || '', sources: result.sources.slice(0, 6).map(function (s) { return { title: s.title, url: s.url, domain: s.domain }; }),
      method: 'خطوات علمية: ' + result.steps.map(function (s) { return s.title; }).join(' ← '),
      confidence: conf
    };
    state.history = mergeById([entry].concat(state.history || []));
    state.lessons = mergeById([{
      id: 'l' + Date.now(), at: result.at, text: (out.summary || '').slice(0, 400),
      source: (result.sources[0] || {}).url || '', task: task
    }].concat(state.lessons || []));
    var pushed = await cloudPush(state);
    await saveState();
    step('memory', 'done', pushed ? 'تم الحفظ محلياً وسحابياً' : 'حفظ محلي فقط (السحابة غير متاحة)');
    result.confidence = conf;
    return result;
  }

  function countDomains(ev) {
    var s = {};
    ev.forEach(function (e) { s[e.domain] = 1; });
    return Object.keys(s).length;
  }

  function extractiveOutput(task, evidence, analysis) {
    var lines = [];
    evidence.slice(0, 3).forEach(function (e, i) {
      var sentences = e.text.split(/(?<=[.!؟])\s+/).filter(function (s) { return s.length > 60; }).slice(0, 2);
      sentences.forEach(function (s) { lines.push('• ' + s.trim() + ' [' + (i + 1) + ']'); });
    });
    return {
      summary: 'ملخص استخراجي بدون نموذج: أقوى ما ورد في المصادر عن الطلب. جودة أقل من المعتاد.',
      details: lines.join('\n') || 'لم تُقرأ مصادر كافية.',
      table: [], actions: ['أعد المحاولة عند توفر الإنترنت'],
      uncertain: ['النتيجة استخراجية وليست تحليلاً'], confidence: 30
    };
  }

  root.WakeelCore = {
    STEPS: STEPS,
    run: run,
    loadState: loadState,
    saveState: saveState,
    syncCloud: syncCloud,
    state: function () { return State; },
    addRule: async function (text) {
      var st = await loadState();
      st.rules = mergeById([{ id: 'u' + Date.now(), at: nowIso(), text: String(text).slice(0, 500) }].concat(st.rules || []));
      await saveState();
      var ok = await cloudPush(st);
      return ok;
    },
    searchWeb: searchWeb,
    readPage: readPage,
    safeEval: safeEval,
    computeBlock: computeBlock,
    jsonFrom: jsonFrom,
    parseWriter: parseWriter
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
