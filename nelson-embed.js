(function () {
  'use strict';

  var DATA = window.NELSON_DATA || { meta: {}, chapters: [], questions: [] };
  var QUESTIONS = DATA.questions || [];
  var CHAPTERS = DATA.chapters || [];
  var Q_MAP = {};
  var CH_MAP = {};
  var i;
  for (i = 0; i < QUESTIONS.length; i++) Q_MAP[QUESTIONS[i].id] = QUESTIONS[i];
  for (i = 0; i < CHAPTERS.length; i++) CH_MAP[CHAPTERS[i].id] = CHAPTERS[i];

  var DB_NAME = 'nelson_20_qbank_db';
  var DB_STORE = 'state';
  var LS_KEY = 'nelson_20_qbank_state_v1';

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function pad2(n) { return n < 10 ? '0' + n : String(n); }
  function fmtTime(sec) { if (sec < 0) sec = 0; return pad2(Math.floor(sec / 60)) + ':' + pad2(sec % 60); }
  function shuffle(arr) {
    var a = arr.slice(), j, t, k;
    for (k = a.length - 1; k > 0; k--) { j = Math.floor(Math.random() * (k + 1)); t = a[k]; a[k] = a[j]; a[j] = t; }
    return a;
  }

  function defaultState() { return { answers: {}, bookmarks: {}, history: [], updatedAt: 0 }; }
  function sanitize(raw) {
    var out = defaultState();
    if (!raw || typeof raw !== 'object') return out;
    if (raw.answers && typeof raw.answers === 'object') {
      var ak = Object.keys(raw.answers);
      for (var ai = 0; ai < ak.length; ai++) {
        var id = ak[ai], v = raw.answers[id];
        if (Q_MAP[id] && v && /^[A-E]$/.test(String(v.chosen || ''))) {
          out.answers[id] = { chosen: v.chosen, correct: v.chosen === Q_MAP[id].answer, ts: Number(v.ts) || Date.now() };
        }
      }
    }
    if (raw.bookmarks && typeof raw.bookmarks === 'object') {
      var bk = Object.keys(raw.bookmarks);
      for (var bi = 0; bi < bk.length; bi++) if (Q_MAP[bk[bi]] && raw.bookmarks[bk[bi]]) out.bookmarks[bk[bi]] = true;
    }
    if (Array.isArray(raw.history)) out.history = raw.history.slice(-100);
    out.updatedAt = Number(raw.updatedAt) || 0;
    return out;
  }
  function loadLS() {
    try { var r = localStorage.getItem(LS_KEY); if (r) return sanitize(JSON.parse(r)); } catch (e) {}
    return defaultState();
  }
  function saveLS(st) { try { localStorage.setItem(LS_KEY, JSON.stringify(st)); } catch (e) {} }

  var idb = null;
  function openIDB(cb) {
    if (!window.indexedDB) { cb(null); return; }
    var done = false, tm = setTimeout(function () { if (!done) { done = true; cb(null); } }, 700);
    try {
      var req = window.indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function (e) {
        var d = e.target.result;
        if (!d.objectStoreNames.contains(DB_STORE)) d.createObjectStore(DB_STORE);
      };
      req.onsuccess = function (e) { if (done) return; done = true; clearTimeout(tm); idb = e.target.result; cb(idb); };
      req.onerror = function () { if (!done) { done = true; clearTimeout(tm); cb(null); } };
    } catch (e) { if (!done) { done = true; clearTimeout(tm); cb(null); } }
  }

  var state = loadLS();
  openIDB(function (d) {
    if (!d) return;
    try {
      var tx = d.transaction(DB_STORE, 'readonly');
      var r = tx.objectStore(DB_STORE).get('main');
      r.onsuccess = function () {
        if (r.result && Number(r.result.updatedAt || 0) > Number(state.updatedAt || 0)) {
          state = sanitize(r.result);
          saveLS(state);
          if (mounted) render();
        }
      };
    } catch (e) {}
  });

  function persist() {
    state.updatedAt = Date.now();
    saveLS(state);
    if (idb) { try { idb.transaction(DB_STORE, 'readwrite').objectStore(DB_STORE).put(state, 'main'); } catch (e) {} }
  }

  function getStats() {
    var keys = Object.keys(state.answers), answered = keys.length, correct = 0, wrongIds = [];
    for (var k = 0; k < keys.length; k++) {
      if (state.answers[keys[k]].correct) correct++;
      else wrongIds.push(keys[k]);
    }
    var bmIds = Object.keys(state.bookmarks).filter(function (id) { return state.bookmarks[id] && Q_MAP[id]; });
    return {
      total: QUESTIONS.length, chapters: CHAPTERS.length, withExp: (DATA.meta && DATA.meta.totalWithExp) || 0,
      answered: answered, correct: correct, wrong: wrongIds.length, wrongIds: wrongIds,
      bmCount: bmIds.length, bmIds: bmIds,
      pct: QUESTIONS.length ? Math.round((answered / QUESTIONS.length) * 100) : 0,
      acc: answered ? Math.round((correct / answered) * 100) : 0
    };
  }
  function chStats(cid) {
    var total = 0, ans = 0, ok = 0;
    for (var k = 0; k < QUESTIONS.length; k++) {
      var q = QUESTIONS[k];
      if (q.ch_id !== cid) continue;
      total++;
      if (state.answers[q.id]) { ans++; if (state.answers[q.id].correct) ok++; }
    }
    return { total: total, ans: ans, ok: ok, pct: total ? Math.round((ans / total) * 100) : 0, acc: ans ? Math.round((ok / ans) * 100) : 0 };
  }

  var mounted = false;
  var subView = 'chapters'; // chapters | browse | review | quiz | results
  var chFilter = '';
  var brQuery = '', brCh = '', brStatus = 'all', brLimit = 40;
  var launch = null;
  var quiz = null;
  var lastRes = null;

  function stopTimer() { if (quiz && quiz.tm) { clearInterval(quiz.tm); quiz.tm = null; } }

  function openLaunch(title, titleAr, ids) {
    if (!ids || !ids.length) { return; }
    launch = { title: title, titleAr: titleAr || '', ids: ids.slice(), mode: 'tutor', timer: 0, order: 'seq', count: ids.length };
    render();
  }

  function startQuiz() {
    if (!launch) return;
    var ids = launch.order === 'shuffle' ? shuffle(launch.ids) : launch.ids.slice();
    ids = ids.slice(0, Math.max(1, Math.min(ids.length, Number(launch.count) || ids.length)));
    stopTimer();
    quiz = { title: launch.title, mode: launch.mode, ids: ids, idx: 0, sa: {}, sec: launch.timer > 0 ? launch.timer * 60 : 0, hasTimer: launch.timer > 0, tm: null };
    launch = null;
    subView = 'quiz';
    if (quiz.hasTimer) {
      quiz.tm = setInterval(function () {
        if (!quiz || !mounted || subView !== 'quiz') { stopTimer(); return; }
        quiz.sec--;
        var el = document.getElementById('nlTimer');
        if (el) el.textContent = fmtTime(quiz.sec);
        if (quiz.sec <= 0) { stopTimer(); finishQuiz(); }
      }, 1000);
    }
    render();
    window.scrollTo(0, 0);
  }

  function finishQuiz() {
    if (!quiz) return;
    stopTimer();
    var ok = 0, wrongIds = [], items = [];
    for (var j = 0; j < quiz.ids.length; j++) {
      var id = quiz.ids[j], a = quiz.sa[id];
      if (a && a.correct) ok++; else wrongIds.push(id);
      items.push({ id: id, chosen: a ? a.chosen : null, correct: Boolean(a && a.correct) });
    }
    var rec = { id: 'NH' + Date.now(), title: quiz.title, mode: quiz.mode, total: quiz.ids.length, correct: ok, wrongIds: wrongIds, ts: Date.now() };
    state.history.push(rec);
    if (state.history.length > 100) state.history = state.history.slice(-100);
    persist();
    lastRes = { title: rec.title, total: rec.total, correct: rec.correct, wrongIds: wrongIds, items: items };
    quiz = null;
    subView = 'results';
    render();
    window.scrollTo(0, 0);
  }

  function filteredBrowse() {
    var q = brQuery.trim().toLowerCase(), out = [];
    for (var j = 0; j < QUESTIONS.length; j++) {
      var it = QUESTIONS[j];
      if (brCh && it.ch_id !== brCh) continue;
      var a = state.answers[it.id];
      if (brStatus === 'unanswered' && a) continue;
      if (brStatus === 'wrong' && (!a || a.correct)) continue;
      if (brStatus === 'correct' && (!a || !a.correct)) continue;
      if (brStatus === 'bookmarked' && !state.bookmarks[it.id]) continue;
      if (brStatus === 'exp' && !it.exp) continue;
      if (q) {
        var hay = (it.stem + ' ' + it.exp + ' ' + it.ch_en + ' ' + it.options.map(function (o) { return o.text; }).join(' ')).toLowerCase();
        if (hay.indexOf(q) === -1) continue;
      }
      out.push(it.id);
    }
    return out;
  }

  function renderTopBar(st) {
    return '<div class="nl-topbar">' +
      '<div style="display:flex;align-items:center;gap:8px">' +
        '<button type="button" class="nl-btn nl-btn-sec nl-btn-sm" id="nlBackHub">← الرئيسية (المجلدات)</button>' +
        '<strong style="font-size:14px;color:var(--nl-accent-light)">نماذج نيلسون (35 شابتر)</strong>' +
      '</div>' +
      '<div class="nl-subtabs">' +
        '<button type="button" class="nl-tab' + (subView === 'chapters' ? ' active' : '') + '" data-nl-tab="chapters">الشباتر (' + CHAPTERS.length + ')</button>' +
        '<button type="button" class="nl-tab' + (subView === 'browse' ? ' active' : '') + '" data-nl-tab="browse">البحث والشرح</button>' +
        '<button type="button" class="nl-tab' + (subView === 'review' ? ' active' : '') + '" data-nl-tab="review">المراجعة (' + (st.wrong + st.bmCount) + ')</button>' +
      '</div>' +
    '</div>';
  }

  function renderChapters(st) {
    var q = chFilter.trim().toLowerCase(), cards = '';
    for (var ci = 0; ci < CHAPTERS.length; ci++) {
      var ch = CHAPTERS[ci];
      if (q && ch.title_en.toLowerCase().indexOf(q) === -1 && ch.title_ar.indexOf(q) === -1 && String(ch.num).indexOf(q) === -1) continue;
      var cs = chStats(ch.id);
      cards += '<button type="button" class="nl-ch-card" data-nl-ch="' + esc(ch.id) + '">' +
        '<div class="nl-ch-top"><span class="nl-ch-num">CH ' + pad2(ch.num) + '</span><span style="font-size:11px;color:var(--ink-secondary);font-weight:700">' + ch.count + ' Qs</span></div>' +
        '<div class="nl-ch-en">' + esc(ch.title_en) + '</div>' +
        '<div class="nl-ch-ar">' + esc(ch.title_ar) + '</div>' +
        '<div class="nl-track"><div class="nl-fill" style="width:' + cs.pct + '%"></div></div>' +
        '<div class="nl-ch-meta"><span>' + cs.ans + '/' + cs.total + ' solved</span><span class="acc">' + (cs.ans ? cs.acc + '% acc' : ch.exp_count + ' exp') + '</span></div>' +
      '</button>';
    }
    return '<div class="nl-hero">' +
      '<div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px">' +
        '<div><div style="font-size:11px;font-weight:800;color:var(--nl-accent-light);margin-bottom:3px">Nelson Textbook of Pediatrics · 20th Edition</div>' +
        '<div style="font-size:17px;font-weight:800">نماذج نيلسون الشاملة مع الشرح الكامل</div></div>' +
        '<span class="nl-badge green">' + st.total + ' MCQs · ' + st.withExp + ' Explanations</span>' +
      '</div>' +
      '<div class="nl-hero-stats">' +
        '<div class="nl-stat"><div class="nl-stat-v acc">' + st.answered + '</div><div class="nl-stat-l">محلول</div></div>' +
        '<div class="nl-stat"><div class="nl-stat-v">' + st.acc + '%</div><div class="nl-stat-l">الدقة</div></div>' +
        '<div class="nl-stat"><div class="nl-stat-v">' + st.wrong + '</div><div class="nl-stat-l">أخطاء</div></div>' +
        '<div class="nl-stat"><div class="nl-stat-v">' + st.bmCount + '</div><div class="nl-stat-l">محفوظة</div></div>' +
      '</div>' +
    '</div>' +
    '<div class="nl-quick-row">' +
      '<button type="button" class="nl-quick-btn" id="nlMix20"><div><strong>اختبار سريع 20</strong><span class="sub">عشوائي من نيلسون</span></div><span class="nl-quick-dot">20</span></button>' +
      '<button type="button" class="nl-quick-btn" id="nlMix50"><div><strong>محاكاة 50 سؤال</strong><span class="sub">مع مؤقت اختياري</span></div><span class="nl-quick-dot cyan">50</span></button>' +
      '<button type="button" class="nl-quick-btn" id="nlWrong"><div><strong>إعادة الأخطاء</strong><span class="sub">' + st.wrong + ' سؤال خاطئ</span></div><span class="nl-quick-dot danger">' + st.wrong + '</span></button>' +
      '<button type="button" class="nl-quick-btn" id="nlBm"><div><strong>المحفوظة</strong><span class="sub">' + st.bmCount + ' علامة</span></div><span class="nl-quick-dot amber">' + st.bmCount + '</span></button>' +
    '</div>' +
    '<div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px">' +
      '<strong style="font-size:14.5px">الشباتر (CH 01 – CH 35)</strong>' +
      '<input type="search" class="nl-input" style="min-width:220px" id="nlChSearch" placeholder="ابحث عن شابتر..." value="' + esc(chFilter) + '">' +
    '</div>' +
    '<div class="nl-ch-grid">' + cards + '</div>';
  }

  function renderBrowse() {
    var ids = filteredBrowse(), show = Math.min(ids.length, brLimit), opts = '<option value="">كل الشباتر (35)</option>';
    for (var c = 0; c < CHAPTERS.length; c++) {
      opts += '<option value="' + esc(CHAPTERS[c].id) + '"' + (brCh === CHAPTERS[c].id ? ' selected' : '') + '>CH ' + pad2(CHAPTERS[c].num) + ' — ' + esc(CHAPTERS[c].title_en) + '</option>';
    }
    var list = '';
    for (var k = 0; k < show; k++) {
      var q = Q_MAP[ids[k]], a = state.answers[q.id];
      var ansText = (q.options.filter(function (o) { return o.letter === q.answer; })[0] || {}).text || '';
      list += '<div class="nl-prev">' +
        '<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:6px">' +
          '<span class="nl-badge green">CH ' + pad2(q.ch_num) + '</span>' +
          '<span class="nl-badge">' + esc(q.ch_en) + ' · Q' + q.qnum + '</span>' +
          (a ? (a.correct ? '<span class="nl-badge green">✓</span>' : '<span class="nl-badge red">✕</span>') : '') +
          '<button type="button" class="nl-btn nl-btn-sec nl-btn-sm" style="margin-left:auto" data-nl-bm="' + q.id + '">' + (state.bookmarks[q.id] ? '★' : '☆') + '</button>' +
        '</div>' +
        '<div style="font-size:13.5px;font-weight:700;margin-bottom:5px">' + esc(q.stem) + '</div>' +
        '<div style="font-size:12.5px;color:var(--nl-accent-light);font-weight:700">Answer: ' + esc(q.answer) + '. ' + esc(ansText) + '</div>' +
        (q.exp ? '<div style="font-size:12px;color:var(--ink-secondary);margin-top:5px;padding-top:5px;border-top:1px dashed var(--border)">' + esc(q.exp) + '</div>' : '') +
      '</div>';
    }
    return '<div class="nl-card">' +
      '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:8px">' +
        '<input type="search" class="nl-input" style="flex:1;min-width:190px" id="nlBrS" placeholder="ابحث في السؤال أو الخيارات أو الشرح..." value="' + esc(brQuery) + '">' +
        '<select class="nl-select" id="nlBrC">' + opts + '</select>' +
        '<select class="nl-select" id="nlBrSt">' +
          '<option value="all"' + (brStatus === 'all' ? ' selected' : '') + '>الكل</option>' +
          '<option value="unanswered"' + (brStatus === 'unanswered' ? ' selected' : '') + '>غير محلولة</option>' +
          '<option value="wrong"' + (brStatus === 'wrong' ? ' selected' : '') + '>الأخطاء</option>' +
          '<option value="bookmarked"' + (brStatus === 'bookmarked' ? ' selected' : '') + '>المحفوظة</option>' +
          '<option value="exp"' + (brStatus === 'exp' ? ' selected' : '') + '>بشرح فقط</option>' +
        '</select>' +
        (ids.length ? '<button type="button" class="nl-btn nl-btn-primary nl-btn-sm" id="nlStartFilt">اختبر (' + Math.min(ids.length, 50) + ')</button>' : '') +
      '</div>' +
      '<div style="font-size:12px;color:var(--ink-secondary)">عدد النتائج: ' + ids.length + ' سؤال</div>' +
    '</div>' + list +
    (ids.length > show ? '<button type="button" class="nl-btn nl-btn-sec" style="width:100%" id="nlMore">عرض المزيد (' + (ids.length - show) + ')</button>' : '');
  }

  function renderReview(st) {
    var h = '';
    var rev = state.history.slice().reverse().slice(0, 12);
    for (var hi = 0; hi < rev.length; hi++) {
      var r = rev[hi], pct = r.total ? Math.round((r.correct / r.total) * 100) : 0;
      h += '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px;border-radius:10px;background:var(--surface-subtle);border:1px solid var(--border);margin-bottom:7px">' +
        '<div><div style="font-weight:700;font-size:13px;direction:ltr;text-align:left">' + esc(r.title) + '</div><div style="font-size:11.5px;color:var(--ink-secondary)">' + r.correct + '/' + r.total + ' (' + pct + '%)</div></div>' +
        (r.wrongIds && r.wrongIds.length ? '<button type="button" class="nl-btn nl-btn-danger nl-btn-sm" data-nl-retry="' + hi + '">أعد الخطأ (' + r.wrongIds.length + ')</button>' : '') +
      '</div>';
    }
    return '<div class="nl-quick-row">' +
      '<button type="button" class="nl-quick-btn" id="nlRevW"><div><strong>إعادة جميع الأخطاء</strong><span class="sub">' + st.wrong + ' سؤال</span></div><span class="nl-quick-dot danger">' + st.wrong + '</span></button>' +
      '<button type="button" class="nl-quick-btn" id="nlRevB"><div><strong>مراجعة المحفوظة</strong><span class="sub">' + st.bmCount + ' سؤال</span></div><span class="nl-quick-dot amber">' + st.bmCount + '</span></button>' +
    '</div>' +
    '<div class="nl-card"><div style="font-weight:800;margin-bottom:10px">آخر جلسات نيلسون</div>' + (h || '<div style="color:var(--ink-secondary);font-size:13px;text-align:center;padding:18px">لا توجد جلسات بعد.</div>') + '</div>';
  }

  function renderQuiz() {
    if (!quiz || !quiz.ids.length) { subView = 'chapters'; return renderChapters(getStats()); }
    var id = quiz.ids[quiz.idx], q = Q_MAP[id], sa = quiz.sa[id], rev = (quiz.mode === 'tutor' && Boolean(sa));
    var opts = '';
    for (var oi = 0; oi < q.options.length; oi++) {
      var o = q.options[oi], cls = 'nl-opt';
      if (rev) { if (o.letter === q.answer) cls += ' ok'; else if (sa && sa.chosen === o.letter) cls += ' bad'; }
      else if (sa && sa.chosen === o.letter) cls += ' sel';
      opts += '<button type="button" class="' + cls + '" data-nl-opt="' + o.letter + '"' + (rev ? ' disabled' : '') + '>' +
        '<span class="nl-opt-l">' + o.letter + '</span><span>' + esc(o.text) + '</span></button>';
    }
    var pal = '';
    var pShow = Math.min(quiz.ids.length, 60);
    for (var pi = 0; pi < pShow; pi++) {
      var pa = quiz.sa[quiz.ids[pi]], pc = 'nl-pal-b';
      if (pi === quiz.idx) pc += ' cur';
      if (pa) pc += (quiz.mode === 'tutor' ? (pa.correct ? ' ok' : ' bad') : ' ans');
      pal += '<button type="button" class="' + pc + '" data-nl-jump="' + pi + '">' + (pi + 1) + '</button>';
    }
    return '<div class="nl-card" style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px">' +
      '<div><div style="font-weight:800;font-size:13.5px;direction:ltr">' + esc(quiz.title) + '</div><div style="font-size:12px;color:var(--ink-secondary)">' + (quiz.idx + 1) + ' / ' + quiz.ids.length + ' · ' + (quiz.mode === 'exam' ? 'اختبار' : 'شرح فوري') + '</div></div>' +
      '<div style="display:flex;gap:8px;align-items:center">' +
        (quiz.hasTimer ? '<span class="nl-badge cyan" id="nlTimer">' + fmtTime(quiz.sec) + '</span>' : '') +
        '<button type="button" class="nl-btn nl-btn-sec nl-btn-sm" id="nlFinish">إنهاء وعرض النتيجة</button>' +
      '</div>' +
    '</div>' +
    '<div class="nl-qcard">' +
      '<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">' +
        '<span class="nl-badge green">CH ' + pad2(q.ch_num) + '</span><span class="nl-badge">' + esc(q.ch_en) + ' · Q' + q.qnum + '</span>' +
        '<button type="button" class="nl-btn nl-btn-sec nl-btn-sm" style="margin-left:auto" id="nlQBm">' + (state.bookmarks[id] ? '★ Saved' : '☆ Save') + '</button>' +
      '</div>' +
      '<div class="nl-stem">' + esc(q.stem) + '</div>' + opts +
      (rev ? '<div class="nl-exp"><div class="nl-exp-h">' + (sa.correct ? '✓ Correct — ' : '✕ Answer: ') + esc(q.answer) + (q.exp ? ' · Nelson Explanation' : '') + '</div><div class="nl-exp-b">' + (q.exp ? esc(q.exp) : 'Verified answer key from Nelson 20th Edition.') + '</div></div>' : '') +
    '</div>' +
    '<div style="display:flex;justify-content:space-between;gap:8px;margin-bottom:12px">' +
      '<button type="button" class="nl-btn nl-btn-sec" id="nlPrev"' + (quiz.idx === 0 ? ' disabled' : '') + '>السابق</button>' +
      '<button type="button" class="nl-btn nl-btn-primary" id="nlNext">' + (quiz.idx === quiz.ids.length - 1 ? 'إنهاء وعرض النتيجة' : 'التالي') + '</button>' +
    '</div>' +
    '<div class="nl-card"><div class="nl-pal">' + pal + '</div></div>';
  }

  function renderResults() {
    if (!lastRes) { subView = 'chapters'; return renderChapters(getStats()); }
    var pct = lastRes.total ? Math.round((lastRes.correct / lastRes.total) * 100) : 0, rows = '';
    for (var j = 0; j < lastRes.items.length; j++) {
      var it = lastRes.items[j], q = Q_MAP[it.id];
      if (!q) continue;
      var at = (q.options.filter(function (o) { return o.letter === q.answer; })[0] || {}).text || '';
      rows += '<div class="nl-prev"><div style="display:flex;gap:6px;margin-bottom:5px"><span class="nl-badge green">CH ' + pad2(q.ch_num) + ' Q' + q.qnum + '</span>' +
        (it.correct ? '<span class="nl-badge green">Correct ✓</span>' : '<span class="nl-badge red">Key: ' + q.answer + '</span>') + '</div>' +
        '<div style="font-size:13.5px;font-weight:700;margin-bottom:4px">' + esc(q.stem) + '</div>' +
        '<div style="font-size:12.5px;color:var(--nl-accent-light);font-weight:700">✓ ' + esc(q.answer) + '. ' + esc(at) + '</div>' +
        (q.exp ? '<div style="font-size:12px;color:var(--ink-secondary);margin-top:5px">' + esc(q.exp) + '</div>' : '') + '</div>';
    }
    return '<div class="nl-hero" style="text-align:center">' +
      '<div style="font-size:32px;font-weight:800;color:var(--nl-accent-light);direction:ltr">' + pct + '%</div>' +
      '<div style="font-size:13px;color:var(--ink-secondary);margin-bottom:12px">' + esc(lastRes.title) + ' — ' + lastRes.correct + '/' + lastRes.total + '</div>' +
      '<div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap">' +
        (lastRes.wrongIds.length ? '<button type="button" class="nl-btn nl-btn-primary" id="nlResRetry">إعادة الأخطاء (' + lastRes.wrongIds.length + ')</button>' : '') +
        '<button type="button" class="nl-btn nl-btn-sec" data-nl-tab="chapters">العودة للشباتر</button>' +
      '</div></div>' + rows;
  }

  function renderModal() {
    if (!launch) return '';
    return '<div class="nl-modal-bg" id="nlModalBg"><div class="nl-modal">' +
      '<h3 style="margin:0 0 3px;direction:ltr;text-align:left">' + esc(launch.title) + '</h3>' +
      '<div style="font-size:12px;color:var(--ink-secondary)">' + esc(launch.titleAr) + ' · ' + launch.ids.length + ' سؤال</div>' +
      '<div class="nl-mode-g">' +
        '<button type="button" class="nl-mode-o' + (launch.mode === 'tutor' ? ' active' : '') + '" data-nl-mode="tutor"><strong>وضع الشرح</strong><div style="font-size:11px;color:var(--ink-secondary)">تصحيح فوري + شرح Nelson</div></button>' +
        '<button type="button" class="nl-mode-o' + (launch.mode === 'exam' ? ' active' : '') + '" data-nl-mode="exam"><strong>وضع الاختبار</strong><div style="font-size:11px;color:var(--ink-secondary)">نتيجة نهائية + مؤقت</div></button>' +
      '</div>' +
      '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:12px">' +
        '<label style="font-size:11.5px;color:var(--ink-secondary)">عدد الأسئلة<input type="number" class="nl-input" style="width:100%;margin-top:4px" id="nlMCnt" min="1" max="' + launch.ids.length + '" value="' + launch.count + '"></label>' +
        '<label style="font-size:11.5px;color:var(--ink-secondary)">المؤقت (دقائق)<input type="number" class="nl-input" style="width:100%;margin-top:4px" id="nlMTm" min="0" max="240" value="' + launch.timer + '"></label>' +
      '</div>' +
      '<div style="display:flex;gap:8px;margin-bottom:12px">' +
        '<button type="button" class="nl-btn nl-btn-sm ' + (launch.order === 'seq' ? 'nl-btn-primary' : 'nl-btn-sec') + '" data-nl-ord="seq">بالترتيب</button>' +
        '<button type="button" class="nl-btn nl-btn-sm ' + (launch.order === 'shuffle' ? 'nl-btn-primary' : 'nl-btn-sec') + '" data-nl-ord="shuffle">عشوائي</button>' +
      '</div>' +
      '<div style="display:flex;gap:8px">' +
        '<button type="button" class="nl-btn nl-btn-primary" style="flex:1" id="nlMStart">ابدأ الآن</button>' +
        '<button type="button" class="nl-btn nl-btn-sec" id="nlMCancel">إلغاء</button>' +
      '</div></div></div>';
  }

  function render() {
    var root = document.getElementById('nelsonRoot');
    if (!root || !mounted) return;
    var st = getStats(), body = '';
    if (subView === 'chapters') body = renderChapters(st);
    else if (subView === 'browse') body = renderBrowse();
    else if (subView === 'review') body = renderReview(st);
    else if (subView === 'quiz') body = renderQuiz();
    else if (subView === 'results') body = renderResults();
    else body = renderChapters(st);
    root.innerHTML = renderTopBar(st) + body + renderModal();
    bind(root, st);
  }

  function bind(root, st) {
    var back = document.getElementById('nlBackHub');
    if (back) back.onclick = function () { stopTimer(); if (typeof window.pedsOpenHub === 'function') window.pedsOpenHub(); };
    root.querySelectorAll('[data-nl-tab]').forEach(function (b) {
      b.onclick = function () { stopTimer(); subView = b.getAttribute('data-nl-tab'); render(); window.scrollTo(0, 0); };
    });
    var cs = document.getElementById('nlChSearch');
    if (cs) cs.oninput = function () { var p = this.selectionStart; chFilter = this.value; render(); var el = document.getElementById('nlChSearch'); if (el) { el.focus(); try { el.setSelectionRange(p, p); } catch (e) {} } };
    root.querySelectorAll('[data-nl-ch]').forEach(function (b) {
      b.onclick = function () {
        var cid = b.getAttribute('data-nl-ch'), ch = CH_MAP[cid];
        openLaunch('CH ' + pad2(ch.num) + ' — ' + ch.title_en, ch.title_ar, QUESTIONS.filter(function (q) { return q.ch_id === cid; }).map(function (q) { return q.id; }));
      };
    });
    var m20 = document.getElementById('nlMix20'); if (m20) m20.onclick = function () { openLaunch('Quick Random Mix (20)', 'اختبار عشوائي', shuffle(QUESTIONS.map(function (q) { return q.id; })).slice(0, 20)); };
    var m50 = document.getElementById('nlMix50'); if (m50) m50.onclick = function () { openLaunch('Nelson Simulation (50)', 'محاكاة شاملة', shuffle(QUESTIONS.map(function (q) { return q.id; })).slice(0, 50)); };
    var nw = document.getElementById('nlWrong'); if (nw) nw.onclick = function () { openLaunch('Wrong Answers Review', 'الأخطاء', st.wrongIds); };
    var nb = document.getElementById('nlBm'); if (nb) nb.onclick = function () { openLaunch('Bookmarked Questions', 'المحفوظة', st.bmIds); };
    var rw = document.getElementById('nlRevW'); if (rw) rw.onclick = function () { openLaunch('Wrong Answers Review', 'الأخطاء', st.wrongIds); };
    var rb = document.getElementById('nlRevB'); if (rb) rb.onclick = function () { openLaunch('Bookmarked Questions', 'المحفوظة', st.bmIds); };
    root.querySelectorAll('[data-nl-retry]').forEach(function (b) {
      b.onclick = function () { var r = state.history.slice().reverse()[Number(b.getAttribute('data-nl-retry'))]; if (r) openLaunch('Retry: ' + r.title, 'إعادة الأخطاء', r.wrongIds); };
    });

    var brS = document.getElementById('nlBrS');
    if (brS) brS.oninput = function () { var p = this.selectionStart; brQuery = this.value; brLimit = 40; render(); var el = document.getElementById('nlBrS'); if (el) { el.focus(); try { el.setSelectionRange(p, p); } catch (e) {} } };
    var brC = document.getElementById('nlBrC'); if (brC) brC.onchange = function () { brCh = this.value; brLimit = 40; render(); };
    var brStEl = document.getElementById('nlBrSt'); if (brStEl) brStEl.onchange = function () { brStatus = this.value; brLimit = 40; render(); };
    var more = document.getElementById('nlMore'); if (more) more.onclick = function () { brLimit += 40; render(); };
    var sf = document.getElementById('nlStartFilt'); if (sf) sf.onclick = function () { openLaunch('Filtered Nelson MCQs', 'نتائج البحث', filteredBrowse().slice(0, 100)); };
    root.querySelectorAll('[data-nl-bm]').forEach(function (b) {
      b.onclick = function () { var id = b.getAttribute('data-nl-bm'); if (state.bookmarks[id]) delete state.bookmarks[id]; else state.bookmarks[id] = true; persist(); render(); };
    });

    if (subView === 'quiz' && quiz) {
      root.querySelectorAll('[data-nl-opt]').forEach(function (b) {
        b.onclick = function () {
          var id = quiz.ids[quiz.idx], lt = b.getAttribute('data-nl-opt');
          if (quiz.mode === 'tutor' && quiz.sa[id]) return;
          var ok = (lt === Q_MAP[id].answer);
          quiz.sa[id] = { chosen: lt, correct: ok, ts: Date.now() };
          state.answers[id] = { chosen: lt, correct: ok, ts: Date.now() };
          persist();
          render();
        };
      });
      var qb = document.getElementById('nlQBm'); if (qb) qb.onclick = function () { var id = quiz.ids[quiz.idx]; if (state.bookmarks[id]) delete state.bookmarks[id]; else state.bookmarks[id] = true; persist(); render(); };
      var pv = document.getElementById('nlPrev'); if (pv) pv.onclick = function () { if (quiz.idx > 0) { quiz.idx--; render(); } };
      var nx = document.getElementById('nlNext'); if (nx) nx.onclick = function () { if (quiz.idx < quiz.ids.length - 1) { quiz.idx++; render(); window.scrollTo(0, 0); } else finishQuiz(); };
      var fn = document.getElementById('nlFinish'); if (fn) fn.onclick = finishQuiz;
      root.querySelectorAll('[data-nl-jump]').forEach(function (b) { b.onclick = function () { quiz.idx = Number(b.getAttribute('data-nl-jump')); render(); }; });
    }
    var rr = document.getElementById('nlResRetry'); if (rr && lastRes) rr.onclick = function () { openLaunch('Retry Wrong', 'إعادة الأخطاء', lastRes.wrongIds); };

    if (launch) {
      document.getElementById('nlMCancel').onclick = function () { launch = null; render(); };
      document.getElementById('nlModalBg').onclick = function (e) { if (e.target.id === 'nlModalBg') { launch = null; render(); } };
      root.querySelectorAll('[data-nl-mode]').forEach(function (b) { b.onclick = function () { launch.mode = b.getAttribute('data-nl-mode'); render(); }; });
      root.querySelectorAll('[data-nl-ord]').forEach(function (b) { b.onclick = function () { launch.order = b.getAttribute('data-nl-ord'); render(); }; });
      document.getElementById('nlMStart').onclick = function () {
        launch.count = Number(document.getElementById('nlMCnt').value) || launch.ids.length;
        launch.timer = Math.max(0, Number(document.getElementById('nlMTm').value) || 0);
        startQuiz();
      };
    }
  }

  window.NELSON_HUB = {
    getStats: getStats,
    mount: function () { mounted = true; render(); },
    unmount: function () { stopTimer(); mounted = false; }
  };
})();
