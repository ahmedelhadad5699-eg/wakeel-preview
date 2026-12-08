/* app.js - UI glue for the Wakeel APK. All network goes through the native bridge (no CORS). */
(function () {
  'use strict';

  var hasBridge = typeof Bridge !== 'undefined';

  globalThis.NET = {
    get: function (url) {
      return new Promise(function (resolve) {
        if (hasBridge) resolve(String(Bridge.get(url)));
        else resolve('ERR:no_bridge');
      });
    },
    post: function (url, body, headers) {
      return new Promise(function (resolve) {
        if (hasBridge) resolve(String(Bridge.post(url, body, JSON.stringify(headers || {}))));
        else resolve('ERR:no_bridge');
      });
    }
  };

  var C = globalThis.WakeelCore;
  var mode = 'fast';
  var busy = false;

  var el = function (id) { return document.getElementById(id); };
  var stepsEl = el('steps'), stepsMeta = el('stepsMeta');

  function config() {
    try {
      if (hasBridge) return JSON.parse(Bridge.config() || '{}');
    } catch (e) {}
    return globalThis.WAKEEL_CONFIG || {};
  }
  globalThis.WAKEEL_CONFIG = config();

  function renderSteps(run) {
    var html = '';
    run.steps.forEach(function (s, i) {
      var cls = s.status === 'done' ? 'done' : s.status === 'running' ? 'running' : '';
      var mark = s.status === 'done' ? '✓' : s.status === 'running' ? '•' : (i + 1);
      html += '<li class="' + cls + '"><span class="dot">' + mark + '</span><span>' + s.title +
        '<span class="role">' + s.role + '</span>' +
        (s.detail ? '<span class="d">' + escapeHtml(s.detail) + '</span>' : '') + '</span></li>';
    });
    stepsEl.innerHTML = html;
    var done = run.steps.filter(function (s) { return s.status === 'done'; }).length;
    stepsMeta.textContent = done + '/' + run.steps.length + ' خطوة';
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function linkify(text, sources) {
    return escapeHtml(text).replace(/\[(\d+)\]/g, function (m, n) {
      var s = (sources || []).filter(function (x) { return String(x.n) === n; })[0];
      return s ? '<a href="#" data-url="' + escapeHtml(s.url) + '">[' + n + ']</a>' : m;
    });
  }

  function renderResult(res) {
    el('resultBox').classList.remove('hidden');
    var out = res.output || {};
    el('summary').innerHTML = linkify(out.summary || '', res.sources);
    el('details').innerHTML = linkify(out.details || '', res.sources);
    el('confBadge').textContent = 'ثقة ' + (res.confidence || 0) + '%';

    var rows = (res.computation || []);
    if (rows.length) {
      el('tableWrap').classList.remove('hidden');
      el('table').innerHTML = '<tr><th>البند</th><th>القيمة</th><th>المصدر</th></tr>' +
        rows.map(function (r) {
          return '<tr><td>' + escapeHtml(r.label) + '</td><td>' + escapeHtml(r.value) + '</td><td>' + escapeHtml(r.source) + '</td></tr>';
        }).join('');
    } else el('tableWrap').classList.add('hidden');

    var acts = out.actions || [];
    el('actionsWrap').classList.toggle('hidden', !acts.length);
    el('actions').innerHTML = acts.map(function (a) { return '<li>' + escapeHtml(a) + '</li>'; }).join('');

    var unc = out.uncertain || [];
    el('uncertainWrap').classList.toggle('hidden', !unc.length);
    el('uncertain').innerHTML = unc.map(function (a) { return '<li>' + escapeHtml(a) + '</li>'; }).join('');

    var src = res.sources || [];
    el('sourcesWrap').classList.toggle('hidden', !src.length);
    el('sources').innerHTML = src.map(function (s) {
      return '<li><a href="#" data-url="' + escapeHtml(s.url) + '">' + escapeHtml(s.title || s.url) + '</a>' +
        ' <small>' + escapeHtml(s.domain) + (s.date ? ' — ' + escapeHtml(s.date) : '') + '</small></li>';
    }).join('');
    el('resultBox').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  document.addEventListener('click', function (e) {
    var a = e.target.closest ? e.target.closest('a[data-url]') : null;
    if (a) {
      e.preventDefault();
      var u = a.getAttribute('data-url');
      if (hasBridge) Bridge.open(u);
      return;
    }
  });

  async function start() {
    if (busy) return;
    var task = el('task').value.trim();
    if (!task) return;
    busy = true;
    el('go').disabled = true;
    el('status').textContent = 'بيشتغل…';
    el('resultBox').classList.add('hidden');
    el('saved').classList.add('hidden');
    var startedAt = Date.now();
    var res = null;
    try {
      res = await C.run(task, {
        mode: mode,
        onStep: function (r) {
          renderSteps(r);
          var running = r.steps.filter(function (s) { return s.status === 'running'; })[0];
          if (running) el('status').textContent = running.title + '…';
        }
      });
      renderSteps(res);
      renderResult(res);
      el('status').textContent = 'خلصت في ' + Math.round((Date.now() - startedAt) / 1000) + ' ثانية';
    } catch (e) {
      el('status').textContent = 'حصل خطأ: ' + String(e.message || e).slice(0, 80);
    }
    busy = false;
    el('go').disabled = false;
    el('task').value = '';
    el('task').style.height = 'auto';
    refreshMemory();
  }

  el('go').addEventListener('click', start);
  el('task').addEventListener('input', function () {
    this.style.height = 'auto';
    this.style.height = Math.min(120, this.scrollHeight) + 'px';
  });
  el('task').addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); start(); }
  });
  el('mFast').addEventListener('click', function () { mode = 'fast'; el('mFast').classList.add('on'); el('mDeep').classList.remove('on'); });
  el('mDeep').addEventListener('click', function () { mode = 'deep'; el('mDeep').classList.add('on'); el('mFast').classList.remove('on'); });

  el('saveCorrection').addEventListener('click', async function () {
    var txt = el('correction').value.trim();
    if (!txt) return;
    await C.addRule(txt);
    el('correction').value = '';
    el('saved').classList.remove('hidden');
    refreshMemory();
  });

  async function refreshMemory() {
    var st = await C.loadState();
    el('memoryBox').classList.remove('hidden');
    var n = (st.history || []).length, r = (st.rules || []).length, l = (st.lessons || []).length;
    el('memMeta').textContent = n + ' مهمة · ' + r + ' قاعدة · ' + l + ' درس';
    var items = (st.history || []).slice(0, 8).map(function (h) {
      return '<div class="item">' + escapeHtml(String(h.task).slice(0, 120)) +
        '<small>' + escapeHtml(String(h.summary || '').slice(0, 160)) + ' — ثقة ' + (h.confidence || 0) + '%</small></div>';
    }).join('');
    var rules = (st.rules || []).slice(0, 5).map(function (x) {
      return '<div class="item">قاعدة: ' + escapeHtml(x.text) + '</div>';
    }).join('');
    el('memList').innerHTML = (rules + items) || '<div class="item">لسه مفيش ذاكرة. أول مهمة هتتسجل هنا.</div>';
  }

  renderSteps({ steps: C.STEPS.map(function (s) { return { id: s.id, role: s.role, title: s.title, status: 'pending' }; }) });
  refreshMemory();
  C.syncCloud().then(function () { refreshMemory(); });
})();
