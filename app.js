(() => {
  'use strict';

  const BANK = window.PEDS_BANK || { meta: {}, questions: [] };
  const QUESTIONS = BANK.questions || [];
  const META = BANK.meta || {};
  const Q_BY_ID = Object.create(null);
  QUESTIONS.forEach((q) => { Q_BY_ID[q.id] = q; });

  const DB_NAME = 'peds_m2_qbank_db';
  const DB_STORE = 'state';
  const STATE_KEY = 'progress_v1';
  const LS_KEY = 'peds_m2_qbank_progress_v1';
  const THEME_KEY = 'peds_m2_theme_v2';

  // Default progress structure
  function defaultProgress() {
    return {
      answers: {},    // qId -> { chosen, correct, ts }
      bookmarks: {},  // qId -> true
      history: [],    // [{ id, title, mode, total, correct, ts, wrongIds }]
      activeSession: null,
      updatedAt: 0
    };
  }

  let storageEngine = 'IndexedDB';
  let idbInstance = null;

  function openIDB() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) return reject(new Error('no-idb'));
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(val);
      };
      const timer = setTimeout(() => done(reject, new Error('idb-timeout')), 700);
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(DB_STORE)) {
            db.createObjectStore(DB_STORE);
          }
        };
        req.onsuccess = () => done(resolve, req.result);
        req.onerror = () => done(reject, req.error || new Error('idb-error'));
        req.onblocked = () => done(reject, new Error('idb-blocked'));
      } catch (err) {
        done(reject, err);
      }
    });
  }

  function merge() {
    var out = {};
    for (var i = 0; i < arguments.length; i++) {
      var src = arguments[i];
      if (!src || typeof src !== 'object') continue;
      for (var k in src) {
        if (Object.prototype.hasOwnProperty.call(src, k)) out[k] = src[k];
      }
    }
    return out;
  }

  function loadFromLocalStorage() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      if (raw) {
        return merge(defaultProgress(), JSON.parse(raw));
      }
    } catch (_) {}
    return defaultProgress();
  }

  function loadProgress(cb) {
    if (typeof Promise === 'undefined' || !('indexedDB' in window)) {
      storageEngine = 'localStorage';
      cb(loadFromLocalStorage());
      return;
    }
    openIDB().then(function (db) {
      idbInstance = db;
      return new Promise(function (resolve, reject) {
        var settled = false;
        var timer = setTimeout(function () {
          if (!settled) { settled = true; reject(new Error('idb-read-timeout')); }
        }, 700);
        try {
          var tx = idbInstance.transaction(DB_STORE, 'readonly');
          var req = tx.objectStore(DB_STORE).get(STATE_KEY);
          req.onsuccess = function () { if (!settled) { settled = true; clearTimeout(timer); resolve(req.result); } };
          req.onerror = function () { if (!settled) { settled = true; clearTimeout(timer); reject(req.error); } };
        } catch (err) {
          if (!settled) { settled = true; clearTimeout(timer); reject(err); }
        }
      });
    }).then(function (val) {
      storageEngine = 'IndexedDB';
      if (val && typeof val === 'object') {
        cb(merge(defaultProgress(), val));
      } else {
        cb(loadFromLocalStorage());
      }
    }, function () {
      storageEngine = 'localStorage';
      cb(loadFromLocalStorage());
    });
  }

  function saveProgress() {
    progress.updatedAt = Date.now();
    // Always mirror to localStorage quickly for reliability
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(progress));
    } catch (_) {}
    if (idbInstance) {
      try {
        const tx = idbInstance.transaction(DB_STORE, 'readwrite');
        tx.objectStore(DB_STORE).put(progress, STATE_KEY);
      } catch (_) {}
    }
    // Optional cloud sync hook if configured
    if (window.PEDS_CLOUD_CONFIG && window.PEDS_CLOUD_CONFIG.enabled && typeof window.pedsCloudPush === 'function') {
      try { window.pedsCloudPush(progress); } catch (_) {}
    }
  }

  window.pedsGetProgress = function () {
    return progress;
  };
  window.pedsCloudMerge = function (remote) {
    if (!remote || typeof remote !== 'object') return;
    progress = merge(defaultProgress(), progress, {
      answers: merge(remote.answers || {}, progress.answers || {}),
      bookmarks: merge(remote.bookmarks || {}, progress.bookmarks || {}),
      history: (Array.isArray(remote.history) && remote.history.length > (progress.history || []).length)
        ? remote.history.slice(-100)
        : (progress.history || []),
      updatedAt: Math.max(progress.updatedAt || 0, Number(remote.updatedAt || 0))
    });
    try { localStorage.setItem(LS_KEY, JSON.stringify(progress)); } catch (_) {}
    if (currentView !== 'quiz') render();
  };

  // App state
  let progress = defaultProgress();
  let currentView = 'hub'; // hub | nelson | chapters | batches | repeats | browse | history | quiz | results
  let expandedChapters = new Set();
  let launchContext = null;     // { title, subtitle, pool }
  let selectedMode = 'tutor';
  let browseState = {
    search: '',
    chapter: 'all',
    chip: 'all', // all | unanswered | wrong | bookmarked | repeat2 | repeat3 | conflict | practice
    limit: 40,
    revealed: {}
  };
  let repeatFilter = 2; // 2 | 3 | 4 | conflict
  let quiz = null;
  let timerHandle = null;
  let lastResult = null;
  let resultReviewFilter = 'all'; // all | wrong

  // Utilities
  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
  }

  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function fmtDate(ts) {
    try {
      return new Date(ts).toLocaleString('ar-YE', {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
      });
    } catch (_) {
      return new Date(ts).toLocaleDateString();
    }
  }

  function repeatLabel(count) {
    if (count === 2) return 'تكرر مرتين';
    if (count === 3) return 'تكرر 3 مرات';
    return `تكرر ${count} مرات`;
  }

  function bidiLabel(txt) {
    // Prevent RTL bidi scrambling on strings like "دفعة 3(B)/2(E)"
    return String(txt || '').replace(/([A-Za-z0-9()\/]+)/g, (m) => `<bdi dir="ltr">${esc(m)}</bdi>`);
  }

  function correctOptText(q) {
    const opt = q.options.find((o) => o.letter === q.answer);
    return opt ? `${opt.letter}. ${opt.text}` : q.answer;
  }

  // Aggregations
  const CHAPTER_ORDER = ['neuro', 'fluids', 'emergency', 'toxicology', 'endocrine', 'respiratory', 'cardio', 'rheum', 'general'];
  function buildChapters() {
    const map = {};
    QUESTIONS.forEach((q) => {
      if (!map[q.chapter_id]) {
        map[q.chapter_id] = {
          id: q.chapter_id,
          ar: q.chapter_ar,
          en: q.chapter_en,
          questions: [],
          topics: {}
        };
      }
      const ch = map[q.chapter_id];
      ch.questions.push(q);
      if (!ch.topics[q.topic_id]) {
        ch.topics[q.topic_id] = {
          id: q.topic_id,
          ar: q.topic_ar,
          en: q.topic_en,
          questions: []
        };
      }
      ch.topics[q.topic_id].questions.push(q);
    });
    return CHAPTER_ORDER
      .filter((id) => map[id])
      .map((id) => {
        const ch = map[id];
        ch.topicList = Object.values(ch.topics).sort((a, b) => b.questions.length - a.questions.length);
        return ch;
      });
  }

  const BATCH_ORDER = [
    'b6_gc', 'b5_oct', 'b5_a', 'b4_a', 'b4_b', 'b4_comp',
    'b3_oct', 'b3_d', 'b3_a', 'b3_c', 'b3b_b2e',
    'bachelor', 'b2_f', 'b2_g', 'b2_h', 'b1_r3', 'b1_r2'
  ];

  function buildBatches() {
    const map = {};
    QUESTIONS.forEach((q) => {
      (q.appearances || []).forEach((ap) => {
        if (!map[ap.id]) {
          map[ap.id] = {
            id: ap.id,
            label: ap.label,
            fullLabel: ap.full_label,
            approved: ap.id === 'b6_gc',
            questions: []
          };
        }
        map[ap.id].questions.push(q);
      });
    });
    const list = BATCH_ORDER.filter((id) => map[id]).map((id) => map[id]);
    // Also add practice-only bucket
    const practiceOnly = QUESTIONS.filter((q) => q.source_type === 'practice');
    if (practiceOnly.length) {
      list.push({
        id: 'practice_only',
        label: 'أسئلة تجريبية من الملازم',
        fullLabel: 'أسئلة تجريبية من الملازم وشرح الدكتورة (غير مكررة بالامتحانات)',
        approved: false,
        isPractice: true,
        questions: practiceOnly
      });
    }
    return list;
  }

  const CHAPTERS = buildChapters();
  const BATCHES = buildBatches();

  function calcStats(qs) {
    let answered = 0, correct = 0, wrong = 0, bookmarked = 0;
    qs.forEach((q) => {
      const a = progress.answers[q.id];
      if (a) {
        answered++;
        if (a.correct) correct++;
        else wrong++;
      }
      if (progress.bookmarks[q.id]) bookmarked++;
    });
    return {
      total: qs.length,
      answered,
      correct,
      wrong,
      bookmarked,
      pctAnswered: qs.length ? Math.round((answered / qs.length) * 100) : 0,
      pctCorrect: answered ? Math.round((correct / answered) * 100) : 0
    };
  }

  function updateHeaderCounts() {
    const set = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
    set('cntChapters', CHAPTERS.length);
    set('cntBatches', BATCHES.filter((b) => !b.isPractice).length);
    set('cntRepeats', QUESTIONS.filter((q) => q.repeat_count >= 2).length);
    set('cntAll', QUESTIONS.length);
    set('cntHistory', progress.history.length);
    const sub = document.getElementById('brandSub');
    if (sub) sub.textContent = `${QUESTIONS.length} سؤال منقّح (من أصل ${META.totalRaw || 1033})`;
    const eng = document.getElementById('storageEngineLabel');
    if (eng) eng.textContent = storageEngine;
  }

  function setNavActive(view) {
    document.querySelectorAll('#mainNav .nav-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === view);
    });
    const nav = document.getElementById('mainNav');
    if (nav) {
      nav.style.display = (view === 'quiz' || view === 'results' || view === 'hub' || view === 'nelson') ? 'none' : 'flex';
    }
    const vRoot = document.getElementById('viewRoot');
    const nRoot = document.getElementById('nelsonRoot');
    if (vRoot) vRoot.style.display = view === 'nelson' ? 'none' : '';
    if (nRoot) nRoot.style.display = view === 'nelson' ? '' : 'none';
  }

  function goView(view) {
    stopTimer();
    if (currentView === 'nelson' && view !== 'nelson' && window.NELSON_HUB) {
      window.NELSON_HUB.unmount();
    }
    currentView = view;
    setNavActive(view);
    if (view === 'nelson' && window.NELSON_HUB) {
      window.NELSON_HUB.mount();
    } else {
      render();
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
  window.pedsOpenHub = function () { goView('hub'); };

  function renderHubView() {
    var mTotal = QUESTIONS.length;
    var mAns = Object.keys(progress.answers || {}).length;
    var mOk = 0;
    Object.keys(progress.answers || {}).forEach(function (k) {
      if (progress.answers[k] && progress.answers[k].correct) mOk++;
    });
    var mPct = mTotal > 0 ? Math.round((mAns / mTotal) * 100) : 0;
    var mAcc = mAns > 0 ? Math.round((mOk / mAns) * 100) : 0;

    var nlSt = (window.NELSON_HUB && window.NELSON_HUB.getStats) ? window.NELSON_HUB.getStats() : { total: 1779, chapters: 35, withExp: 1535, answered: 0, acc: 0, pct: 0 };

    return (
      '<div class="hub-wrap">' +
        '<section class="hub-hero">' +
          '<span class="hub-pill">الإصدار 5.0.0 · يعمل بدون إنترنت</span>' +
          '<h2 class="hub-title">اختر مجلد بنك الأسئلة</h2>' +
          '<p class="hub-sub">تم جمع بنك «اختبارات الدفع» و«نماذج نيلسون» داخل تطبيق واحد — كل مجلد يحفظ تقدمه بشكل منفصل ومرتّب.</p>' +
        '</section>' +
        '<div class="hub-grid">' +
          '<button type="button" class="hub-folder batches" id="btnOpenBatchesFolder">' +
            '<div class="hub-folder-top">' +
              '<div class="hub-folder-icon" aria-hidden="true">' +
                '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><line x1="9" y1="14" x2="15" y2="14"/><line x1="9" y1="17" x2="13" y2="17"/></svg>' +
              '</div>' +
              '<span class="hub-tag">البنك الأول</span>' +
            '</div>' +
            '<h3 class="hub-folder-title">اختبارات الدفع</h3>' +
            '<div class="hub-folder-en">Batch Exams · Major 2 (Batches 1–6 + Bachelor)</div>' +
            '<p class="hub-folder-desc">جميع النماذج الأولى المضافة: الدفعات 1 إلى 6 + البكالوريوس والأسئلة التجريبية، مجمّعة حسب الشابتر والمرض مع كشف التكرار.</p>' +
            '<div class="hub-folder-stats">' +
              '<span class="hub-stat-pill">' + mTotal + ' MCQs</span>' +
              '<span class="hub-stat-pill">17 Exams</span>' +
              '<span class="hub-stat-pill">' + mAns + ' Solved (' + mAcc + '%)</span>' +
            '</div>' +
            '<div class="hub-progress"><div class="hub-progress-fill" style="width:' + mPct + '%"></div></div>' +
            '<div class="hub-cta"><span>افتح اختبارات الدفع</span><span>←</span></div>' +
          '</button>' +

          '<button type="button" class="hub-folder nelson" id="btnOpenNelsonFolder">' +
            '<div class="hub-folder-top">' +
              '<div class="hub-folder-icon" aria-hidden="true">' +
                '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><line x1="9" y1="8" x2="16" y2="8"/><line x1="9" y1="12" x2="14" y2="12"/></svg>' +
              '</div>' +
              '<span class="hub-tag">جديد • تحديث 5.0</span>' +
            '</div>' +
            '<h3 class="hub-folder-title">نماذج نيلسون</h3>' +
            '<div class="hub-folder-en">Nelson Textbook of Pediatrics · 20th Edition</div>' +
            '<p class="hub-folder-desc">بنك أسئلة نيلسون الكامل موزّع على 35 شابتر رسمي مع شرح Nelson التفصيلي لأكثر من 1,500 سؤال وبحث شامل.</p>' +
            '<div class="hub-folder-stats">' +
              '<span class="hub-stat-pill">' + nlSt.total + ' MCQs</span>' +
              '<span class="hub-stat-pill">' + nlSt.chapters + ' Chapters</span>' +
              '<span class="hub-stat-pill">' + nlSt.answered + ' Solved (' + nlSt.acc + '%)</span>' +
            '</div>' +
            '<div class="hub-progress"><div class="hub-progress-fill" style="width:' + nlSt.pct + '%"></div></div>' +
            '<div class="hub-cta"><span>افتح نماذج نيلسون</span><span>←</span></div>' +
          '</button>' +
        '</div>' +
      '</div>'
    );
  }

  // Badge helper
  function renderBadges(q, showTopic = true) {
    const parts = [];
    if (showTopic) {
      parts.push(`<span class="badge badge-topic ltr">${esc(q.topic_en)}</span>`);
    }
    if (q.repeat_count >= 2) {
      parts.push(`<span class="badge badge-repeat">★ ${esc(repeatLabel(q.repeat_count))}</span>`);
    }
    if (q.approved_b6) {
      parts.push(`<span class="badge badge-approved">معتمد • دفعة 6</span>`);
    }
    if (q.conflict) {
      parts.push(`<span class="badge badge-conflict">تنبيه: اختلاف إجابة</span>`);
    }
    if (q.source_type === 'practice') {
      parts.push(`<span class="badge badge-practice">أسئلة تجريبية</span>`);
    }
    return parts.join('');
  }

  const CHAPTER_ICONS = {
    neuro: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 4.44-2.04"/><path d="M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-4.44-2.04"/></svg>',
    fluids: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/><path d="M9.5 14.5a3 3 0 0 0 3 2.5"/></svg>',
    emergency: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
    toxicology: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3h6v5l4.5 9a2 2 0 0 1-1.8 3H6.3a2 2 0 0 1-1.8-3L9 8V3z"/><line x1="8" y1="3" x2="16" y2="3"/><line x1="6.8" y1="15" x2="17.2" y2="15"/></svg>',
    endocrine: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v4"/><path d="M12 18v4"/><path d="M4.93 4.93l2.83 2.83"/><path d="M16.24 16.24l2.83 2.83"/><path d="M2 12h4"/><path d="M18 12h4"/><circle cx="12" cy="12" r="4"/></svg>',
    respiratory: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v8"/><path d="M12 12c-1.5-2-4.5-3.5-6.5-2C3.5 11.5 3 15.5 4 18.5c.6 1.8 2.2 2.5 3.8 2 1.8-.6 2.7-2.6 2.7-5"/><path d="M12 12c1.5-2 4.5-3.5 6.5-2 2 1.5 2.5 5.5 1.5 8.5-.6 1.8-2.2 2.5-3.8 2-1.8-.6-2.7-2.6-2.7-5"/></svg>',
    cardio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>',
    rheum: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M9 12h6"/><path d="M12 9v6"/></svg>',
    general: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 15c6.667-6 13.333 0 20-6"/><path d="M9 22c1.798-1.998 2.518-3.995 2.807-5.993"/><path d="M15 2c-1.798 1.998-2.518 3.995-2.807 5.993"/><path d="M2 9c6.667 6 13.333 0 20 6"/></svg>'
  };

  // Renderers
  function renderChaptersView() {
    const st = calcStats(QUESTIONS);
    const rep2 = QUESTIONS.filter((q) => q.repeat_count >= 2).length;
    const conflicts = QUESTIONS.filter((q) => q.conflict).length;

    const ringRadius = 50;
    const ringCirc = 2 * Math.PI * ringRadius;
    const ringPct = st.answered ? st.pctCorrect : st.pctAnswered;
    const ringOffset = ringCirc * (1 - ringPct / 100);
    const ringLabel = st.answered ? 'معدل الدقة' : 'نسبة الإنجاز';
    const ringDisplay = st.answered ? `${st.pctCorrect}%` : `${st.pctAnswered}%`;

    const resumeHtml = progress.activeSession && progress.activeSession.ids && progress.activeSession.ids.length
      ? `<div style="background:var(--primary-soft);border:1px solid var(--primary-border);border-radius:12px;padding:12px 16px;margin-bottom:16px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px">
          <div style="font-size:13.5px">
            <strong>لديك اختبار غير مكتمل:</strong> ${esc(progress.activeSession.title)}
            <span style="color:var(--ink-muted)">(${Object.keys(progress.activeSession.responses || {}).length}/${progress.activeSession.ids.length})</span>
          </div>
          <div style="display:flex;gap:8px">
            <button type="button" class="btn btn-sm btn-primary" data-act="resume-session">استكمال</button>
            <button type="button" class="btn btn-sm btn-ghost" data-act="discard-session">تجاهل</button>
          </div>
        </div>`
      : '';

    const cardsHtml = CHAPTERS.map((ch) => {
      const cst = calcStats(ch.questions);
      const isOpen = expandedChapters.has(ch.id);
      const corrW = ch.questions.length ? (cst.correct / ch.questions.length) * 100 : 0;
      const wrongW = ch.questions.length ? (cst.wrong / ch.questions.length) * 100 : 0;
      const iconSvg = CHAPTER_ICONS[ch.id] || CHAPTER_ICONS.general;
      const topicsHtml = isOpen ? `<div class="topics-list">
        ${ch.topicList.map((tp) => {
          const tst = calcStats(tp.questions);
          return `<button type="button" class="topic-row" data-act="launch-topic" data-ch="${esc(ch.id)}" data-tp="${esc(tp.id)}">
            <span class="topic-name ltr">${esc(tp.en)}</span>
            <span class="topic-meta tabular">${tst.answered ? `${tst.correct}/${tst.answered} صح • ` : ''}<strong>${tp.questions.length}</strong> سؤال</span>
          </button>`;
        }).join('')}
      </div>` : '';

      return `<article class="chapter-card">
        <div class="chapter-top" data-act="toggle-chapter" data-ch="${esc(ch.id)}">
          <div class="chapter-head-main">
            <div class="chapter-ic-box" aria-hidden="true">${iconSvg}</div>
            <div class="chapter-titles">
              <h3 class="chapter-name-ar ltr" style="text-align:right">${esc(ch.en)}</h3>
              <div class="chapter-name-en">${ch.topicList.length} Topics</div>
            </div>
          </div>
          <span class="chapter-badge tabular">${ch.questions.length}</span>
        </div>
        <div class="progress-row">
          <div class="progress-track">
            <div class="progress-fill-correct" style="width:${corrW}%"></div>
            <div class="progress-fill-wrong" style="width:${wrongW}%"></div>
          </div>
          <div class="progress-meta tabular">
            <span>تم حل ${cst.answered} من ${cst.total} (${cst.pctAnswered}%)</span>
            <span>${cst.answered ? `الدقة: ${cst.pctCorrect}%` : 'لم يبدأ'}</span>
          </div>
        </div>
        <div class="chapter-actions">
          <button type="button" class="btn btn-primary btn-sm" style="flex:1" data-act="launch-chapter" data-ch="${esc(ch.id)}">اختبر الشابتر</button>
          <button type="button" class="btn btn-secondary btn-sm" data-act="toggle-chapter" data-ch="${esc(ch.id)}">${isOpen ? 'إخفاء المواضيع' : 'المواضيع (' + ch.topicList.length + ')'}</button>
        </div>
        ${topicsHtml}
      </article>`;
    }).join('');

    return `
      ${resumeHtml}
      <div class="hero-summary">
        <div>
          <h2 class="hero-title">بنك أسئلة الأطفال (Major 2) المنقّح</h2>
          <p class="hero-desc">
            تم استخراج <strong>${META.totalRaw || 1033}</strong> سؤال MCQ من <strong>209 صفحات</strong> (بما فيها الصفحات المصورة)،
            ودمج الأسئلة المكررة بذكاء لتصبح <strong>${QUESTIONS.length} سؤالاً فريداً</strong> موزعة على الشباتر والأمراض، مع توضيح الدفعات التي تكرر فيها كل سؤال.
          </p>
          <div class="hero-ctas">
            <button type="button" class="btn btn-primary" data-act="launch-all">اختبار شامل (${QUESTIONS.length})</button>
            <button type="button" class="btn btn-secondary" data-act="launch-repeats">الأكثر تكراراً (${rep2})</button>
            ${st.wrong > 0 ? `<button type="button" class="btn btn-secondary" data-act="launch-wrong">مراجعة الأخطاء (${st.wrong})</button>` : ''}
            ${conflicts > 0 ? `<button type="button" class="btn btn-ghost" data-act="goto-conflicts">أسئلة فيها خلاف (${conflicts})</button>` : ''}
          </div>
        </div>

        <div class="hero-ring-box">
          <div class="acc-ring" aria-label="${ringLabel} ${ringDisplay}">
            <svg viewBox="0 0 120 120">
              <circle class="acc-ring-bg" cx="60" cy="60" r="${ringRadius}"/>
              <circle class="acc-ring-fg" cx="60" cy="60" r="${ringRadius}" stroke-dasharray="${ringCirc.toFixed(1)}" stroke-dashoffset="${ringOffset.toFixed(1)}"/>
            </svg>
            <div class="acc-ring-center">
              <span class="acc-ring-val tabular">${ringDisplay}</span>
              <span class="acc-ring-lbl">${ringLabel}</span>
            </div>
          </div>
          <svg class="ecg-strip" viewBox="0 0 140 28" fill="none" aria-hidden="true">
            <path d="M0 15 H28 L35 15 L41 6 L48 24 L56 2 L64 20 L70 15 H96 L102 10 L108 15 H140" stroke="#22D3EE" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </div>

        <div class="stats-grid">
          <div class="stat-tile">
            <div class="stat-val teal">${QUESTIONS.length}</div>
            <div class="stat-lbl">سؤال فريد منقّح</div>
          </div>
          <div class="stat-tile">
            <div class="stat-val amber">${rep2}</div>
            <div class="stat-lbl">سؤال تكرر مرتين+</div>
          </div>
          <div class="stat-tile">
            <div class="stat-val">${st.pctAnswered}%</div>
            <div class="stat-lbl">نسبة الإنجاز (${st.answered})</div>
          </div>
          <div class="stat-tile">
            <div class="stat-val green">${st.answered ? st.pctCorrect + '%' : '—'}</div>
            <div class="stat-lbl">متوسط الدقة</div>
          </div>
        </div>
      </div>

      <div class="section-head">
        <div>
          <h2 class="section-title">الشباتر والأمراض</h2>
          <div class="section-sub">اضغط على أي شابتر لعرض أمراضه ومواضيعه الفرعية أو اختبره بالكامل</div>
        </div>
        <button type="button" class="btn btn-ghost btn-sm" data-act="expand-all-chapters">${expandedChapters.size === CHAPTERS.length ? 'طيّ الجميع' : 'توسيع الجميع'}</button>
      </div>

      <div class="chapters-grid">${cardsHtml}</div>
    `;
  }

  function renderBatchesView() {
    const html = BATCHES.map((b) => {
      const st = calcStats(b.questions);
      const corrW = b.questions.length ? (st.correct / b.questions.length) * 100 : 0;
      const wrongW = b.questions.length ? (st.wrong / b.questions.length) * 100 : 0;
      return `<article class="batch-card">
        <div class="batch-head">
          <h3 class="batch-title">${bidiLabel(b.label)}</h3>
          <span class="batch-count tabular">${b.questions.length} سؤال</span>
        </div>
        <div style="font-size:12px;color:var(--ink-muted)">${bidiLabel(b.fullLabel)}</div>
        ${b.approved ? '<div><span class="batch-approved">حلول معتمدة من الدكتورة نورا</span></div>' : ''}
        <div class="progress-row">
          <div class="progress-track">
            <div class="progress-fill-correct" style="width:${corrW}%"></div>
            <div class="progress-fill-wrong" style="width:${wrongW}%"></div>
          </div>
          <div class="progress-meta tabular">
            <span>تم حل ${st.answered}/${st.total}</span>
            <span>${st.answered ? `الدقة: ${st.pctCorrect}%` : 'جديد'}</span>
          </div>
        </div>
        <button type="button" class="btn btn-primary btn-sm" data-act="launch-batch" data-batch="${esc(b.id)}">ابدأ هذا الاختبار</button>
      </article>`;
    }).join('');

    return `
      <div class="section-head">
        <div>
          <h2 class="section-title">الاختبارات حسب الدفعات (Batch 1–6 + البكالوريوس)</h2>
          <div class="section-sub">كل نموذج يجمع نفس أسئلة ذلك الاختبار كما وردت في الملف الأصلي</div>
        </div>
      </div>
      <div class="batches-grid">${html}</div>
    `;
  }

  function renderRepeatsView() {
    let list;
    if (repeatFilter === 'conflict') {
      list = QUESTIONS.filter((q) => q.conflict).sort((a, b) => b.repeat_count - a.repeat_count);
    } else {
      list = QUESTIONS.filter((q) => q.repeat_count >= repeatFilter).sort((a, b) => b.repeat_count - a.repeat_count);
    }

    const r2 = QUESTIONS.filter((q) => q.repeat_count >= 2).length;
    const r3 = QUESTIONS.filter((q) => q.repeat_count >= 3).length;
    const r4 = QUESTIONS.filter((q) => q.repeat_count >= 4).length;
    const cf = QUESTIONS.filter((q) => q.conflict).length;

    const cards = list.map((q) => {
      const revealed = !!browseState.revealed[q.id];
      return `<article class="q-preview-card">
        <div class="q-preview-meta">
          ${renderBadges(q, true)}
        </div>
        <p class="q-preview-stem">${esc(q.stem)}</p>
        <div class="q-preview-batches">
          <strong>ورد في:</strong> ${(q.appearances || []).map((a) => `${bidiLabel(a.label)} (س${a.qnum})`).join(' • ')}
          ${q.in_practice ? ' • أسئلة تجريبية' : ''}
        </div>
        ${q.conflict && q.conflict_notes && q.conflict_notes.length
          ? `<div class="conflict-box"><strong>تنبيه اختلاف مفتاح الإجابة:</strong> ${q.conflict_notes.map(bidiLabel).join(' | ')}</div>` : ''}
        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
          <button type="button" class="btn btn-secondary btn-sm" data-act="toggle-reveal" data-qid="${esc(q.id)}">${revealed ? 'إخفاء الإجابة' : 'إظهار الإجابة'}</button>
          <button type="button" class="bookmark-btn ${progress.bookmarks[q.id] ? 'active' : ''}" data-act="toggle-bm" data-qid="${esc(q.id)}">${progress.bookmarks[q.id] ? '★ محفوظ' : '☆ حفظ'}</button>
        </div>
        ${revealed ? `<div class="q-preview-ans">✓ ${esc(correctOptText(q))}</div>` : ''}
      </article>`;
    }).join('');

    return `
      <div class="section-head">
        <div>
          <h2 class="section-title">الأسئلة الأكثر تكراراً (High-Yield)</h2>
          <div class="section-sub">الأسئلة التي تكررت عبر أكثر من دفعة أو نموذج اختبار رسمي</div>
        </div>
        <button type="button" class="btn btn-primary btn-sm" data-act="launch-repeat-pool">اختبر هذه القائمة (${list.length})</button>
      </div>

      <div class="chips-row">
        <button type="button" class="chip ${repeatFilter === 2 ? 'active' : ''}" data-act="set-rep-filter" data-val="2">مرتان فأكثر (${r2})</button>
        <button type="button" class="chip ${repeatFilter === 3 ? 'active' : ''}" data-act="set-rep-filter" data-val="3">3 مرات فأكثر (${r3})</button>
        <button type="button" class="chip ${repeatFilter === 4 ? 'active' : ''}" data-act="set-rep-filter" data-val="4">4 مرات فأكثر (${r4})</button>
        <button type="button" class="chip ${repeatFilter === 'conflict' ? 'active' : ''}" data-act="set-rep-filter" data-val="conflict">خلاف إجابة بين الدفعات (${cf})</button>
      </div>

      ${list.length ? `<div class="q-list">${cards}</div>` : `<div class="empty-state">لا توجد أسئلة مطابقة لهذا الفلتر.</div>`}
    `;
  }

  function getFilteredBrowseQuestions() {
    const q = browseState.search.trim().toLowerCase();
    return QUESTIONS.filter((item) => {
      if (browseState.chapter !== 'all' && item.chapter_id !== browseState.chapter) return false;
      const ans = progress.answers[item.id];
      switch (browseState.chip) {
        case 'unanswered': if (ans) return false; break;
        case 'wrong': if (!ans || ans.correct) return false; break;
        case 'bookmarked': if (!progress.bookmarks[item.id]) return false; break;
        case 'repeat2': if (item.repeat_count < 2) return false; break;
        case 'repeat3': if (item.repeat_count < 3) return false; break;
        case 'conflict': if (!item.conflict) return false; break;
        case 'practice': if (item.source_type !== 'practice') return false; break;
      }
      if (q) {
        const hay = (item.stem + ' ' + item.options.map((o) => o.text).join(' ') + ' ' + item.topic_ar + ' ' + item.topic_en + ' ' + item.chapter_ar).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderBrowseView() {
    const list = getFilteredBrowseQuestions();
    const visible = list.slice(0, browseState.limit);
    const chips = [
      ['all', 'الكل'],
      ['unanswered', 'لم تُحل'],
      ['wrong', 'إجابات خاطئة'],
      ['bookmarked', 'المحفوظة'],
      ['repeat2', 'متكررة 2+'],
      ['conflict', 'خلاف إجابة'],
      ['practice', 'تجريبية فقط']
    ];

    const listHtml = visible.map((q) => {
      const revealed = !!browseState.revealed[q.id];
      const prevAns = progress.answers[q.id];
      return `<article class="q-preview-card">
        <div class="q-preview-meta">
          ${renderBadges(q, true)}
          ${prevAns ? `<span class="badge ${prevAns.correct ? 'badge-approved' : 'badge-conflict'}">${prevAns.correct ? 'أجبت صح' : 'أجبت خطأ'}</span>` : ''}
        </div>
        <p class="q-preview-stem">${esc(q.stem)}</p>
        <div class="q-preview-batches">
          ${(q.appearances || []).length ? (q.appearances || []).map((a) => bidiLabel(a.label)).join(' • ') : (q.source_type === 'practice' ? 'أسئلة تجريبية من الملازم' : 'تجميعة الدفعات 1–3')}
        </div>
        ${q.conflict && q.conflict_notes && q.conflict_notes.length ? `<div class="conflict-box"><strong>خلاف إجابة:</strong> ${q.conflict_notes.map(bidiLabel).join(' | ')}</div>` : ''}
        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
          <button type="button" class="btn btn-secondary btn-sm" data-act="toggle-reveal" data-qid="${esc(q.id)}">${revealed ? 'إخفاء الإجابة' : 'إظهار الإجابة'}</button>
          <button type="button" class="bookmark-btn ${progress.bookmarks[q.id] ? 'active' : ''}" data-act="toggle-bm" data-qid="${esc(q.id)}">${progress.bookmarks[q.id] ? '★ محفوظ' : '☆ حفظ'}</button>
        </div>
        ${revealed ? `<div class="q-preview-ans">✓ ${esc(correctOptText(q))}</div>` : ''}
      </article>`;
    }).join('');

    return `
      <div class="filter-bar">
        <input type="search" id="browseSearchInput" class="search-input" placeholder="ابحث عن مرض، دواء، كلمة في السؤال..." value="${esc(browseState.search)}" />
        <select id="browseChapterSelect" class="select-input">
          <option value="all">جميع الشباتر</option>
          ${CHAPTERS.map((c) => `<option value="${esc(c.id)}" ${browseState.chapter === c.id ? 'selected' : ''}>${esc(c.en)} (${c.questions.length})</option>`).join('')}
        </select>
        <button type="button" class="btn btn-primary btn-sm" data-act="launch-browse" ${list.length ? '' : 'disabled'}>اختبر النتائج (${list.length})</button>
      </div>

      <div class="chips-row">
        ${chips.map(([k, lbl]) => `<button type="button" class="chip ${browseState.chip === k ? 'active' : ''}" data-act="set-browse-chip" data-chip="${k}">${lbl}</button>`).join('')}
      </div>

      <div class="section-sub" style="margin-bottom:12px">عرض ${visible.length} من أصل ${list.length} سؤال مطابق</div>

      ${list.length
        ? `<div class="q-list">${listHtml}</div>
           ${list.length > visible.length ? `<div style="text-align:center;margin-top:16px"><button type="button" class="btn btn-secondary" data-act="browse-more">عرض المزيد (${list.length - visible.length} متبقي)</button></div>` : ''}`
        : `<div class="empty-state">لا توجد نتائج مطابقة لبحثك. جرّب تعديل الكلمات أو الفلتر.</div>`}
    `;
  }

  let lbSort = 'correct'; // correct | accuracy
  let cloudState = window.PEDS_CLOUD_STATE || { configured: false, signedIn: false, uid: null, nickname: '', loading: false, error: '', entries: [] };

  window.pedsOnCloudStateChange = function (st) {
    cloudState = st || cloudState;
    if (currentView === 'leaderboard') render();
  };

  function renderLeaderboardView() {
    const mySt = calcStats(QUESTIONS);
    const configured = cloudState && cloudState.configured;
    const signedIn = cloudState && cloudState.signedIn;
    const entries = (cloudState && Array.isArray(cloudState.entries)) ? cloudState.entries.slice() : [];

    let listHtml = '';
    if (!configured) {
      listHtml = `<div class="empty-state">
        <strong style="display:block;font-size:15px;margin-bottom:6px;color:var(--ink)">لوحة المتصدرين متاحة في النسخة المتصلة بالإنترنت</strong>
        أنت حالياً على نسخة الأوفلاين المستقلة — كل تقدمك محفوظ محلياً على جهازك (${mySt.answered} سؤال مجاب، ${mySt.correct} صحيح).
      </div>`;
    } else if (!signedIn) {
      listHtml = `<div class="lb-card" style="text-align:center;align-items:center;padding:30px 20px">
        <div style="font-size:17px;font-weight:800">انضم إلى لوحة المتصدرين</div>
        <div style="font-size:13.5px;color:var(--ink-secondary);max-width:440px">
          التسجيل اختياري تماماً — يمكنك متابعة الحل أوفلاين بدون أي حساب. عند تسجيل الدخول بـ Google، يمكنك اختيار <strong>اسم مستعار</strong> (دون إظهار إيميلك) لمزامنة تقدمك ومشاهدة ترتيب الطلاب.
        </div>
        <button type="button" class="btn btn-primary" data-act="lb-signin">تسجيل الدخول بـ Google (اختياري)</button>
      </div>`;
    } else {
      let filtered = entries;
      if (lbSort === 'accuracy') {
        filtered = entries
          .filter((e) => e.answeredCount >= 20)
          .sort((a, b) => (b.accuracyPct - a.accuracyPct) || (b.correctCount - a.correctCount));
      } else {
        filtered = entries.sort((a, b) => (b.correctCount - a.correctCount) || (b.accuracyPct - a.accuracyPct));
      }

      const nickCard = `<div class="lb-card">
        <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px">
          <div>
            <strong style="font-size:14.5px">الاسم المستعار في الترتيب</strong>
            <div style="font-size:12px;color:var(--ink-muted)">يظهر هذا الاسم فقط للطلاب — لا يتم مشاركة إيميلك إطلاقاً.</div>
          </div>
          <div style="display:flex;gap:6px">
            <button type="button" class="btn btn-secondary btn-sm" data-act="lb-sync">مزامنة الآن</button>
            <button type="button" class="btn btn-ghost btn-sm" data-act="lb-signout">خروج</button>
          </div>
        </div>
        <div class="lb-nick-row">
          <input type="text" id="lbNickInput" class="search-input" maxlength="40" placeholder="اختر اسماً مستعاراً..." value="${esc(cloudState.nickname || '')}" />
          <button type="button" class="btn btn-primary btn-sm" data-act="lb-save-nick">حفظ الاسم</button>
        </div>
      </div>`;

      const sortBar = `<div class="chips-row">
        <button type="button" class="chip ${lbSort === 'correct' ? 'active' : ''}" data-act="lb-sort" data-val="correct">حسب الإجابات الصحيحة</button>
        <button type="button" class="chip ${lbSort === 'accuracy' ? 'active' : ''}" data-act="lb-sort" data-val="accuracy">حسب الدقة (20+ سؤال)</button>
      </div>`;

      let rowsHtml = '';
      if (cloudState.loading && !filtered.length) {
        rowsHtml = `<div class="empty-state">جاري تحميل لوحة المتصدرين...</div>`;
      } else if (cloudState.error) {
        rowsHtml = `<div class="empty-state">${esc(cloudState.error)}</div>`;
      } else if (!filtered.length) {
        rowsHtml = `<div class="empty-state">${lbSort === 'accuracy'
          ? 'لا يوجد طلاب أكملوا 20 سؤالاً بعد في هذا الفلتر.'
          : 'لا توجد نتائج بعد — حل بضعة أسئلة ثم اضغط «مزامنة الآن».'}</div>`;
      } else {
        rowsHtml = `<div class="lb-list">${filtered.map((item, idx) => {
          const rank = idx + 1;
          const rankCls = rank === 1 ? 'r1' : (rank === 2 ? 'r2' : (rank === 3 ? 'r3' : ''));
          const isMe = cloudState.uid && item.uid === cloudState.uid;
          return `<div class="lb-row ${isMe ? 'me' : ''}">
            <div class="lb-left">
              <div class="lb-rank ${rankCls} tabular">${rank}</div>
              <div style="min-width:0">
                <div class="lb-name">${esc(item.displayName)}${isMe ? ' <span class="badge badge-approved">أنت</span>' : ''}</div>
                <div class="lb-sub tabular">تم حل ${item.answeredCount} من ${QUESTIONS.length} سؤال</div>
              </div>
            </div>
            <div class="lb-stats tabular">
              <div class="lb-score">${item.correctCount} صح</div>
              <div class="lb-acc">الدقة: ${item.accuracyPct}%</div>
            </div>
          </div>`;
        }).join('')}</div>`;
      }
      listHtml = nickCard + sortBar + rowsHtml;
    }

    return `
      <div class="section-head">
        <div>
          <h2 class="section-title">لوحة المتصدرين</h2>
          <div class="section-sub">تقدمك الحالي محفوظ على جهازك: ${mySt.correct} صح من أصل ${mySt.answered} مجاب (${mySt.answered ? mySt.pctCorrect : 0}%)</div>
        </div>
      </div>
      ${listHtml}
    `;
  }

  function renderHistoryView() {
    if (!progress.history.length) {
      return `<div class="empty-state">
        <strong style="display:block;font-size:15px;margin-bottom:6px;color:var(--ink)">لا يوجد سجل اختبارات بعد</strong>
        ابدأ أي شابتر أو دفعة وستظهر هنا نتائجك ومحاولاتك مع إمكانية إعادة حل الأخطاء.
      </div>`;
    }
    const rows = progress.history.slice().reverse().map((h) => {
      const pct = h.total ? Math.round((h.correct / h.total) * 100) : 0;
      const color = pct >= 75 ? 'var(--success)' : pct >= 50 ? 'var(--amber)' : 'var(--danger)';
      return `<div class="history-row">
        <div>
          <div style="font-weight:700;font-size:14.5px">${esc(h.title)}</div>
          <div style="font-size:12px;color:var(--ink-muted)">${h.mode === 'tutor' ? 'مذاكرة فورية' : 'وضع امتحان'} • ${fmtDate(h.ts)}</div>
        </div>
        <div style="display:flex;align-items:center;gap:12px">
          <div style="text-align:left">
            <div style="font-size:17px;font-weight:800;color:${color}" class="tabular">${pct}%</div>
            <div style="font-size:11.5px;color:var(--ink-muted)" class="tabular">${h.correct}/${h.total}</div>
          </div>
          ${h.wrongIds && h.wrongIds.length ? `<button type="button" class="btn btn-secondary btn-sm" data-act="retry-history" data-hid="${esc(h.id)}">أعد الأخطاء (${h.wrongIds.length})</button>` : ''}
        </div>
      </div>`;
    }).join('');
    return `
      <div class="section-head">
        <div>
          <h2 class="section-title">سجل المحاولات السابقة</h2>
          <div class="section-sub">محفوظ محلياً على جهازك (${progress.history.length} محاولة)</div>
        </div>
      </div>
      <div class="history-list">${rows}</div>
    `;
  }

  function renderQuizView() {
    if (!quiz || !quiz.ids.length) return '';
    const q = Q_BY_ID[quiz.ids[quiz.index]];
    if (!q) return '';
    const total = quiz.ids.length;
    const chosen = quiz.responses[q.id] || null;
    const isTutor = quiz.mode === 'tutor';
    const revealNow = isTutor && chosen !== null;
    const isBm = !!progress.bookmarks[q.id];
    const isFlag = !!quiz.flagged[q.id];
    const answeredCount = Object.keys(quiz.responses).length;

    const optsHtml = q.options.map((o) => {
      let cls = 'option-btn';
      if (revealNow) {
        if (o.letter === q.answer) cls += ' correct';
        else if (o.letter === chosen && chosen !== q.answer) cls += ' wrong';
      } else if (chosen === o.letter) {
        cls += ' selected';
      }
      return `<button type="button" class="${cls}" data-act="pick-opt" data-letter="${esc(o.letter)}" ${revealNow ? 'disabled' : ''}>
        <span class="opt-letter">${esc(o.letter)}</span>
        <span>${esc(o.text)}</span>
      </button>`;
    }).join('');

    const apps = q.appearances || [];
    const appsHtml = (apps.length || q.in_practice) ? `
      <div class="appearances-panel">
        <div class="appearances-title">
          ${q.repeat_count >= 2 ? `★ تكرر هذا السؤال ${q.repeat_count} مرات في:` : 'مصدر السؤال:'}
        </div>
        <div class="appearances-tags">
          ${apps.map((a) => `<span class="app-tag">${bidiLabel(a.label)} (س${a.qnum})</span>`).join('')}
          ${q.in_practice ? '<span class="app-tag">أسئلة تجريبية من الملازم</span>' : ''}
        </div>
      </div>
    ` : '';

    const feedbackHtml = revealNow ? `
      <div class="feedback-banner ${chosen === q.answer ? 'ok' : 'bad'}">
        ${chosen === q.answer
          ? `✓ إجابة صحيحة! (${esc(q.answer)})`
          : `✗ إجابة غير صحيحة — الإجابة الصحيحة هي: <span class="ltr" style="display:inline-block">${esc(correctOptText(q))}</span>`}
      </div>
      ${q.conflict && q.conflict_notes && q.conflict_notes.length
        ? `<div class="conflict-box"><strong>ملاحظة:</strong> وردت إجابة مختلفة في نسخة سابقة: ${q.conflict_notes.map(bidiLabel).join(' | ')}</div>` : ''}
      ${appsHtml}
    ` : '';

    const timerHtml = quiz.mode === 'exam' && quiz.remainingSec !== null
      ? `<span class="timer-pill tabular ${quiz.remainingSec <= 60 ? 'low' : ''}" id="quizTimer">${fmtTime(quiz.remainingSec)}</span>`
      : '';

    const paletteHtml = quiz.showPalette ? `
      <div class="nav-palette">
        ${quiz.ids.map((id, i) => {
          const resp = quiz.responses[id];
          const cls = ['nav-dot-btn'];
          if (i === quiz.index) cls.push('current');
          if (resp) {
            if (isTutor) cls.push(resp === Q_BY_ID[id].answer ? 'ok' : 'bad');
            else cls.push('answered');
          }
          if (quiz.flagged[id]) cls.push('flagged');
          return `<button type="button" class="${cls.join(' ')}" data-act="jump-q" data-idx="${i}">${i + 1}</button>`;
        }).join('')}
      </div>
    ` : '';

    return `
      <div class="quiz-shell">
        <div class="quiz-header">
          <div class="quiz-title-group">
            <h2 class="quiz-name">${esc(quiz.title)}</h2>
            <div class="quiz-counter tabular">السؤال ${quiz.index + 1} من ${total} • تمت الإجابة: ${answeredCount}/${total} • ${isTutor ? 'مذاكرة فورية' : 'وضع امتحان'}</div>
          </div>
          <div class="quiz-tools">
            ${timerHtml}
            <button type="button" class="btn btn-secondary btn-sm" data-act="toggle-palette">${quiz.showPalette ? 'إخفاء الأرقام' : 'الأرقام'}</button>
            <button type="button" class="btn btn-ghost btn-sm" data-act="exit-quiz">خروج</button>
          </div>
        </div>

        <div class="progress-track" style="height:6px">
          <div class="progress-fill-correct" style="width:${Math.round(((quiz.index + 1) / total) * 100)}%;background:var(--primary)"></div>
        </div>

        ${paletteHtml}

        <article class="quiz-card">
          <div class="quiz-meta-bar">
            <div class="quiz-badges">
              ${renderBadges(q, true)}
            </div>
            <div style="display:flex;gap:6px">
              <button type="button" class="bookmark-btn ${isFlag ? 'active' : ''}" data-act="toggle-flag">${isFlag ? '⚑ للمراجعة' : '⚐ تمييز'}</button>
              <button type="button" class="bookmark-btn ${isBm ? 'active' : ''}" data-act="toggle-bm" data-qid="${esc(q.id)}">${isBm ? '★ محفوظ' : '☆ حفظ'}</button>
            </div>
          </div>

          <p class="question-stem">${esc(q.stem)}</p>

          <div class="options-list">${optsHtml}</div>

          ${feedbackHtml}

          <div class="quiz-footer">
            <div style="display:flex;gap:8px">
              <button type="button" class="btn btn-secondary" data-act="prev-q" ${quiz.index === 0 ? 'disabled' : ''}>السابق</button>
              ${quiz.index < total - 1
                ? `<button type="button" class="btn btn-primary" data-act="next-q">التالي</button>`
                : `<button type="button" class="btn btn-primary" data-act="finish-quiz">إنهاء وعرض النتيجة</button>`}
            </div>
            <div style="display:flex;align-items:center;gap:10px">
              <span class="kbd-hint">اختصارات: A–D للإجابة • ← → للتنقل • B للحفظ</span>
              ${quiz.index < total - 1 ? `<button type="button" class="btn btn-ghost btn-sm" data-act="finish-quiz">تسليم وإنهاء</button>` : ''}
            </div>
          </div>
        </article>
      </div>
    `;
  }

  function renderResultsView() {
    if (!lastResult) return '';
    const r = lastResult;
    const pct = r.total ? Math.round((r.correct / r.total) * 100) : 0;
    const chMap = {};
    r.items.forEach((it) => {
      const q = Q_BY_ID[it.id];
      if (!q) return;
      if (!chMap[q.topic_id]) chMap[q.topic_id] = { label: q.topic_en, total: 0, correct: 0 };
      chMap[q.topic_id].total++;
      if (it.correct) chMap[q.topic_id].correct++;
    });
    const breakdown = Object.values(chMap).sort((a, b) => (a.correct / a.total) - (b.correct / b.total));

    const reviewItems = resultReviewFilter === 'wrong'
      ? r.items.filter((it) => !it.correct)
      : r.items;

    return `
      <div class="results-card">
        <div class="results-score-wrap">
          <div class="score-ring" style="--pct:${pct}">
            <div class="score-ring-inner">${pct}%</div>
          </div>
          <div style="flex:1;min-width:200px">
            <h2 style="margin:0 0 6px;font-size:22px;font-weight:800">${esc(r.title)}</h2>
            <div style="font-size:14px;color:var(--ink-secondary);margin-bottom:12px" class="tabular">
              أجبت بشكل صحيح على <strong>${r.correct}</strong> من أصل <strong>${r.total}</strong> سؤال
              • خطأ: <strong>${r.wrong}</strong>
              • غير مجاب: <strong>${r.unanswered}</strong>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:8px">
              ${r.wrongIds.length ? `<button type="button" class="btn btn-primary btn-sm" data-act="retry-result-wrong">إعادة الأسئلة الخاطئة (${r.wrongIds.length})</button>` : ''}
              <button type="button" class="btn btn-secondary btn-sm" data-act="back-home">العودة للرئيسية</button>
            </div>
          </div>
        </div>

        <div>
          <h3 style="margin:0 0 10px;font-size:15px">الأداء حسب الموضوع / المرض</h3>
          <div class="breakdown-list">
            ${breakdown.map((b) => {
              const p = Math.round((b.correct / b.total) * 100);
              const col = p >= 75 ? 'var(--success)' : p >= 50 ? 'var(--amber)' : 'var(--danger)';
              return `<div class="breakdown-item">
                <span>${esc(b.label)}</span>
                <strong class="tabular" style="color:${col}">${b.correct}/${b.total} (${p}%)</strong>
              </div>`;
            }).join('')}
          </div>
        </div>

        <div>
          <div class="section-head" style="margin-bottom:10px">
            <h3 style="margin:0;font-size:15px">مراجعة الإجابات</h3>
            <div style="display:flex;gap:6px">
              <button type="button" class="chip ${resultReviewFilter === 'all' ? 'active' : ''}" data-act="set-res-filter" data-val="all">الكل (${r.items.length})</button>
              <button type="button" class="chip ${resultReviewFilter === 'wrong' ? 'active' : ''}" data-act="set-res-filter" data-val="wrong">الخاطئة وغير المجابة (${r.items.filter((i) => !i.correct).length})</button>
            </div>
          </div>
          <div class="q-list">
            ${reviewItems.map((it) => {
              const q = Q_BY_ID[it.id];
              if (!q) return '';
              return `<article class="q-preview-card">
                <div class="q-preview-meta">
                  <span class="badge ${it.correct ? 'badge-approved' : 'badge-conflict'}">${it.correct ? '✓ صحيح' : (it.chosen ? `✗ اخترت ${it.chosen}` : '— لم تُجب')}</span>
                  ${renderBadges(q, true)}
                </div>
                <p class="q-preview-stem">${esc(q.stem)}</p>
                <div class="q-preview-ans">✓ ${esc(correctOptText(q))}</div>
                ${(q.appearances || []).length ? `<div class="q-preview-batches">ورد في: ${q.appearances.map((a) => esc(a.label)).join(' • ')}</div>` : ''}
              </article>`;
            }).join('')}
          </div>
        </div>
      </div>
    `;
  }

  function render() {
    updateHeaderCounts();
    const root = document.getElementById('viewRoot');
    if (!root) return;
    let html = '';
    if (currentView === 'hub') html = renderHubView();
    else if (currentView === 'chapters') html = renderChaptersView();
    else if (currentView === 'batches') html = renderBatchesView();
    else if (currentView === 'repeats') html = renderRepeatsView();
    else if (currentView === 'browse') html = renderBrowseView();
    else if (currentView === 'leaderboard') html = renderLeaderboardView();
    else if (currentView === 'history') html = renderHistoryView();
    else if (currentView === 'quiz') html = renderQuizView();
    else if (currentView === 'results') html = renderResultsView();
    root.setAttribute('data-ready', '1');
    root.innerHTML = html;

    const btnBF = document.getElementById('btnOpenBatchesFolder');
    if (btnBF) btnBF.addEventListener('click', () => goView('chapters'));
    const btnNF = document.getElementById('btnOpenNelsonFolder');
    if (btnNF) btnNF.addEventListener('click', () => goView('nelson'));

    // Bind dynamic search/select inputs in browse view
    const searchEl = document.getElementById('browseSearchInput');
    if (searchEl) {
      searchEl.addEventListener('input', (e) => {
        const pos = e.target.selectionStart;
        browseState.search = e.target.value;
        browseState.limit = 40;
        render();
        const el2 = document.getElementById('browseSearchInput');
        if (el2) {
          el2.focus();
          try { el2.setSelectionRange(pos, pos); } catch (_) {}
        }
      });
    }
    const chSel = document.getElementById('browseChapterSelect');
    if (chSel) {
      chSel.addEventListener('change', (e) => {
        browseState.chapter = e.target.value;
        browseState.limit = 40;
        render();
      });
    }
  }

  // Launch Modal
  function openLaunchModal(title, subtitle, pool) {
    if (!pool || !pool.length) {
      showToast('لا توجد أسئلة في هذا القسم');
      return;
    }
    launchContext = { title, subtitle, pool };
    document.getElementById('launchTitle').textContent = title;
    document.getElementById('launchSubtitle').textContent = `${subtitle} • إجمالي متاح: ${pool.length} سؤال`;
    document.getElementById('launchFilter').value = 'all';
    document.getElementById('launchCount').value = pool.length > 30 ? '20' : 'all';
    document.getElementById('launchOrder').value = 'original';
    setModalMode('tutor');
    document.getElementById('launchModal').classList.remove('hidden');
  }

  function closeLaunchModal() {
    document.getElementById('launchModal').classList.add('hidden');
  }

  function setModalMode(mode) {
    selectedMode = mode;
    document.getElementById('modeTutorBtn').classList.toggle('active', mode === 'tutor');
    document.getElementById('modeExamBtn').classList.toggle('active', mode === 'exam');
    document.getElementById('timerField').style.display = mode === 'exam' ? 'flex' : 'none';
  }

  function startQuizFromPool(title, mode, list, timerMinutes) {
    if (!list.length) {
      showToast('لا توجد أسئلة مطابقة لهذا الفلتر');
      return;
    }
    stopTimer();
    const ids = list.map((q) => q.id);
    quiz = {
      title,
      mode,
      ids,
      index: 0,
      responses: {},
      flagged: {},
      showPalette: false,
      startedAt: Date.now(),
      remainingSec: mode === 'exam' && timerMinutes > 0 ? timerMinutes * 60 : null
    };
    progress.activeSession = {
      title: quiz.title,
      mode: quiz.mode,
      ids: quiz.ids,
      index: quiz.index,
      responses: quiz.responses,
      flagged: quiz.flagged,
      remainingSec: quiz.remainingSec
    };
    saveProgress();
    startTimerIfNeeded();
    goView('quiz');
  }

  function syncActiveSession() {
    if (!quiz) return;
    progress.activeSession = {
      title: quiz.title,
      mode: quiz.mode,
      ids: quiz.ids,
      index: quiz.index,
      responses: quiz.responses,
      flagged: quiz.flagged,
      remainingSec: quiz.remainingSec
    };
    saveProgress();
  }

  function stopTimer() {
    if (timerHandle) {
      clearInterval(timerHandle);
      timerHandle = null;
    }
  }

  function startTimerIfNeeded() {
    stopTimer();
    if (!quiz || quiz.mode !== 'exam' || quiz.remainingSec === null) return;
    timerHandle = setInterval(() => {
      if (!quiz) { stopTimer(); return; }
      quiz.remainingSec = Math.max(0, quiz.remainingSec - 1);
      const pill = document.getElementById('quizTimer');
      if (pill) {
        pill.textContent = fmtTime(quiz.remainingSec);
        pill.classList.toggle('low', quiz.remainingSec <= 60);
      }
      if (quiz.remainingSec <= 0) {
        stopTimer();
        showToast('انتهى الوقت! تم تسليم الاختبار تلقائياً.');
        finishQuiz();
      }
    }, 1000);
  }

  function finishQuiz() {
    if (!quiz) return;
    stopTimer();
    let correct = 0, wrong = 0, unanswered = 0;
    const wrongIds = [];
    const items = quiz.ids.map((id) => {
      const q = Q_BY_ID[id];
      const chosen = quiz.responses[id] || null;
      const isOk = chosen !== null && chosen === q.answer;
      if (chosen === null) {
        unanswered++;
        wrongIds.push(id);
      } else if (isOk) {
        correct++;
      } else {
        wrong++;
        wrongIds.push(id);
      }
      // Persist answer to global progress
      if (chosen !== null) {
        progress.answers[id] = { chosen, correct: isOk, ts: Date.now() };
      }
      return { id, chosen, correct: isOk };
    });

    const res = {
      id: 'H' + Date.now(),
      title: quiz.title,
      mode: quiz.mode,
      total: quiz.ids.length,
      correct,
      wrong,
      unanswered,
      wrongIds,
      items,
      ts: Date.now()
    };
    progress.history.push({
      id: res.id, title: res.title, mode: res.mode,
      total: res.total, correct: res.correct, wrongIds: res.wrongIds, ts: res.ts
    });
    if (progress.history.length > 100) {
      progress.history = progress.history.slice(-100);
    }
    progress.activeSession = null;
    saveProgress();
    lastResult = res;
    resultReviewFilter = wrongIds.length ? 'wrong' : 'all';
    quiz = null;
    goView('results');
  }

  // Global Event Delegation
  document.addEventListener('click', (e) => {
    const tab = e.target.closest('#mainNav .nav-tab');
    if (tab && tab.dataset.view) {
      goView(tab.dataset.view);
      return;
    }

    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;

    if (act === 'toggle-chapter') {
      const cid = btn.dataset.ch;
      if (expandedChapters.has(cid)) expandedChapters.delete(cid);
      else expandedChapters.add(cid);
      render();
    } else if (act === 'expand-all-chapters') {
      if (expandedChapters.size === CHAPTERS.length) expandedChapters.clear();
      else CHAPTERS.forEach((c) => expandedChapters.add(c.id));
      render();
    } else if (act === 'launch-chapter') {
      const ch = CHAPTERS.find((c) => c.id === btn.dataset.ch);
      if (ch) openLaunchModal(ch.en, `${ch.topicList.length} Topics`, ch.questions);
    } else if (act === 'launch-topic') {
      const ch = CHAPTERS.find((c) => c.id === btn.dataset.ch);
      const tp = ch && ch.topicList.find((t) => t.id === btn.dataset.tp);
      if (tp) openLaunchModal(tp.en, ch.en, tp.questions);
    } else if (act === 'launch-all') {
      openLaunchModal('اختبار شامل — الأطفال Major 2', 'جميع الشباتر والمواضيع', QUESTIONS);
    } else if (act === 'launch-repeats') {
      const rep = QUESTIONS.filter((q) => q.repeat_count >= 2).sort((a, b) => b.repeat_count - a.repeat_count);
      openLaunchModal('الأسئلة الأكثر تكراراً', 'تكررت مرتين أو أكثر في الاختبارات الرسمية', rep);
    } else if (act === 'launch-wrong') {
      const wrong = QUESTIONS.filter((q) => progress.answers[q.id] && !progress.answers[q.id].correct);
      openLaunchModal('مراجعة الإجابات الخاطئة', 'ركّز على نقاط ضعفك', wrong);
    } else if (act === 'goto-conflicts') {
      repeatFilter = 'conflict';
      goView('repeats');
    } else if (act === 'launch-batch') {
      const b = BATCHES.find((x) => x.id === btn.dataset.batch);
      if (b) openLaunchModal(b.label, b.fullLabel, b.questions);
    } else if (act === 'set-rep-filter') {
      repeatFilter = btn.dataset.val === 'conflict' ? 'conflict' : Number(btn.dataset.val);
      render();
    } else if (act === 'launch-repeat-pool') {
      const list = repeatFilter === 'conflict'
        ? QUESTIONS.filter((q) => q.conflict)
        : QUESTIONS.filter((q) => q.repeat_count >= repeatFilter).sort((a, b) => b.repeat_count - a.repeat_count);
      const title = repeatFilter === 'conflict' ? 'أسئلة فيها اختلاف إجابة' : `الأسئلة المتكررة (${repeatFilter}+ مرات)`;
      openLaunchModal(title, 'اختبار مخصص للمراجعة السريعة', list);
    } else if (act === 'set-browse-chip') {
      browseState.chip = btn.dataset.chip;
      browseState.limit = 40;
      render();
    } else if (act === 'browse-more') {
      browseState.limit += 40;
      render();
    } else if (act === 'launch-browse') {
      const list = getFilteredBrowseQuestions();
      openLaunchModal('اختبار من نتائج البحث', 'الأسئلة المطابقة لفلترك الحالي', list);
    } else if (act === 'toggle-reveal') {
      const qid = btn.dataset.qid;
      browseState.revealed[qid] = !browseState.revealed[qid];
      render();
    } else if (act === 'toggle-bm') {
      const qid = btn.dataset.qid;
      if (progress.bookmarks[qid]) {
        delete progress.bookmarks[qid];
        showToast('تمت إزالة السؤال من المحفوظات');
      } else {
        progress.bookmarks[qid] = true;
        showToast('تم حفظ السؤال للمراجعة');
      }
      saveProgress();
      render();
    } else if (act === 'resume-session') {
      if (progress.activeSession) {
        quiz = merge(progress.activeSession, { showPalette: false });
        startTimerIfNeeded();
        goView('quiz');
      }
    } else if (act === 'discard-session') {
      progress.activeSession = null;
      saveProgress();
      render();
    } else if (act === 'retry-history') {
      const h = progress.history.find((x) => x.id === btn.dataset.hid);
      if (h && h.wrongIds) {
        const list = h.wrongIds.map((id) => Q_BY_ID[id]).filter(Boolean);
        startQuizFromPool(`إعادة الأخطاء — ${h.title}`, 'tutor', list, 0);
      }
    } else if (act === 'pick-opt') {
      if (!quiz) return;
      const q = Q_BY_ID[quiz.ids[quiz.index]];
      const letter = btn.dataset.letter;
      quiz.responses[q.id] = letter;
      if (quiz.mode === 'tutor') {
        progress.answers[q.id] = { chosen: letter, correct: letter === q.answer, ts: Date.now() };
      }
      syncActiveSession();
      render();
    } else if (act === 'prev-q') {
      if (quiz && quiz.index > 0) {
        quiz.index--;
        syncActiveSession();
        render();
      }
    } else if (act === 'next-q') {
      if (quiz && quiz.index < quiz.ids.length - 1) {
        quiz.index++;
        syncActiveSession();
        render();
      }
    } else if (act === 'jump-q') {
      if (quiz) {
        quiz.index = Number(btn.dataset.idx);
        syncActiveSession();
        render();
      }
    } else if (act === 'toggle-palette') {
      if (quiz) { quiz.showPalette = !quiz.showPalette; render(); }
    } else if (act === 'toggle-flag') {
      if (quiz) {
        const qid = quiz.ids[quiz.index];
        if (quiz.flagged[qid]) delete quiz.flagged[qid];
        else quiz.flagged[qid] = true;
        syncActiveSession();
        render();
      }
    } else if (act === 'exit-quiz') {
      stopTimer();
      goView('chapters');
    } else if (act === 'finish-quiz') {
      finishQuiz();
    } else if (act === 'retry-result-wrong') {
      if (lastResult && lastResult.wrongIds.length) {
        const list = lastResult.wrongIds.map((id) => Q_BY_ID[id]).filter(Boolean);
        startQuizFromPool(`إعادة الأخطاء — ${lastResult.title}`, 'tutor', list, 0);
      }
    } else if (act === 'back-home') {
      goView('chapters');
    } else if (act === 'set-res-filter') {
      resultReviewFilter = btn.dataset.val;
      render();
    } else if (act === 'lb-signin') {
      if (typeof window.pedsCloudSignIn === 'function') window.pedsCloudSignIn();
    } else if (act === 'lb-signout') {
      if (typeof window.pedsCloudSignOut === 'function') window.pedsCloudSignOut();
    } else if (act === 'lb-sync') {
      if (typeof window.pedsCloudSyncNow === 'function') {
        showToast('جاري مزامنة التقدم...');
        window.pedsCloudSyncNow();
      }
    } else if (act === 'lb-sort') {
      lbSort = btn.dataset.val === 'accuracy' ? 'accuracy' : 'correct';
      render();
    } else if (act === 'lb-save-nick') {
      const inp = document.getElementById('lbNickInput');
      const val = inp ? inp.value : '';
      if (typeof window.pedsCloudSaveNickname === 'function') {
        window.pedsCloudSaveNickname(val).then(function (r) {
          if (r && r.ok) showToast('تم حفظ الاسم المستعار');
          else showToast((r && r.error) || 'أدخل اسماً من حرفين على الأقل');
        });
      }
    }
  });

  // Top bar & Modals bindings
  document.getElementById('btnHomeLogo').addEventListener('click', () => goView('hub'));
  document.getElementById('closeLaunchModal').addEventListener('click', closeLaunchModal);
  document.getElementById('cancelLaunchBtn').addEventListener('click', closeLaunchModal);
  document.getElementById('modeTutorBtn').addEventListener('click', () => setModalMode('tutor'));
  document.getElementById('modeExamBtn').addEventListener('click', () => setModalMode('exam'));

  document.getElementById('startQuizBtn').addEventListener('click', () => {
    if (!launchContext) return;
    let pool = launchContext.pool.slice();
    const flt = document.getElementById('launchFilter').value;
    if (flt === 'unanswered') pool = pool.filter((q) => !progress.answers[q.id]);
    else if (flt === 'wrong') pool = pool.filter((q) => progress.answers[q.id] && !progress.answers[q.id].correct);
    else if (flt === 'bookmarked') pool = pool.filter((q) => progress.bookmarks[q.id]);
    else if (flt === 'repeated2') pool = pool.filter((q) => q.repeat_count >= 2);

    const ord = document.getElementById('launchOrder').value;
    if (ord === 'random') pool = shuffle(pool);
    else pool.sort((a, b) => b.repeat_count - a.repeat_count);

    const cnt = document.getElementById('launchCount').value;
    if (cnt !== 'all') pool = pool.slice(0, Number(cnt));

    const tVal = Number(document.getElementById('launchTimer').value || 0);
    const timerMin = selectedMode === 'exam' ? (tVal === 1 ? pool.length : tVal) : 0;

    if (!pool.length) {
      showToast('لا توجد أسئلة مطابقة للتصفية المختارة');
      return;
    }
    closeLaunchModal();
    startQuizFromPool(launchContext.title, selectedMode, pool, timerMin);
  });

  // Sync / Backup modal
  const syncModal = document.getElementById('syncModal');
  document.getElementById('btnSyncModal').addEventListener('click', () => {
    updateHeaderCounts();
    syncModal.classList.remove('hidden');
  });
  document.getElementById('closeSyncModal').addEventListener('click', () => syncModal.classList.add('hidden'));

  document.getElementById('btnExportJson').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(progress, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `peds-major2-progress-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('تم تصدير النسخة الاحتياطية بنجاح');
  });

  document.getElementById('importFileInput').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        if (!parsed || typeof parsed !== 'object') throw new Error('invalid');
        const cleanAns = {};
        if (parsed.answers && typeof parsed.answers === 'object') {
          Object.keys(parsed.answers).slice(0, 1500).forEach(function (k) {
            const v = parsed.answers[k];
            if (/^Q\d{1,4}$/.test(k) && v && typeof v === 'object' && /^[A-E]$/.test(v.chosen)) {
              cleanAns[k] = { chosen: v.chosen, correct: Boolean(v.correct), ts: Number(v.ts) >= 0 ? Math.floor(Number(v.ts)) : Date.now() };
            }
          });
        }
        const cleanBm = {};
        if (parsed.bookmarks && typeof parsed.bookmarks === 'object') {
          Object.keys(parsed.bookmarks).slice(0, 1500).forEach(function (k) {
            if (/^Q\d{1,4}$/.test(k) && parsed.bookmarks[k]) cleanBm[k] = true;
          });
        }
        const cleanHist = Array.isArray(parsed.history) ? parsed.history.slice(-100).filter(function (h) {
          return h && typeof h === 'object';
        }) : progress.history;
        progress = merge(defaultProgress(), {
          answers: merge(progress.answers, cleanAns),
          bookmarks: merge(progress.bookmarks, cleanBm),
          history: cleanHist,
          updatedAt: Date.now()
        });
        saveProgress();
        render();
        syncModal.classList.add('hidden');
        showToast('تم استيراد التقدم ودمجه بنجاح');
      } catch (_) {
        showToast('ملف النسخة الاحتياطية غير صالح');
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  });

  document.getElementById('btnResetProgress').addEventListener('click', () => {
    if (!confirm('هل أنت متأكد من مسح جميع إجاباتك ومحاولاتك المحفوظة؟ يُنصح بتصدير نسخة احتياطية أولاً.')) return;
    progress = defaultProgress();
    saveProgress();
    render();
    syncModal.classList.add('hidden');
    showToast('تم مسح جميع بيانات التقدم');
  });

  // Backdrop click to close modals
  [document.getElementById('launchModal'), syncModal].forEach((m) => {
    m.addEventListener('click', (e) => {
      if (e.target === m) m.classList.add('hidden');
    });
  });

  // Theme toggle
  function applyTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    try { localStorage.setItem(THEME_KEY, t); } catch (_) {}
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute('content', t === 'dark' ? '#0A0D12' : '#F4F7FA');
    const icon = document.getElementById('themeIcon');
    if (icon) {
      icon.innerHTML = t === 'dark'
        ? '<circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>'
        : '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
    }
  }
  document.getElementById('btnTheme').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });

  // Keyboard shortcuts during quiz
  document.addEventListener('keydown', (e) => {
    if (currentView !== 'quiz' || !quiz) return;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;
    const q = Q_BY_ID[quiz.ids[quiz.index]];
    if (!q) return;
    const k = e.key.toLowerCase();
    const mapNum = { '1': 'A', '2': 'B', '3': 'C', '4': 'D', '5': 'E' };
    const letter = mapNum[k] || (['a', 'b', 'c', 'd', 'e'].includes(k) ? k.toUpperCase() : null);
    if (letter && q.options.some((o) => o.letter === letter)) {
      const revealNow = quiz.mode === 'tutor' && quiz.responses[q.id] != null;
      if (!revealNow) {
        quiz.responses[q.id] = letter;
        if (quiz.mode === 'tutor') {
          progress.answers[q.id] = { chosen: letter, correct: letter === q.answer, ts: Date.now() };
        }
        syncActiveSession();
        render();
      }
    } else if (e.key === 'ArrowLeft') {
      if (quiz.index < quiz.ids.length - 1) { quiz.index++; syncActiveSession(); render(); }
    } else if (e.key === 'ArrowRight') {
      if (quiz.index > 0) { quiz.index--; syncActiveSession(); render(); }
    } else if (k === 'b') {
      if (progress.bookmarks[q.id]) delete progress.bookmarks[q.id];
      else progress.bookmarks[q.id] = true;
      saveProgress();
      render();
    }
  });

  // Online / Offline pill
  function updateNet() {
    const online = navigator.onLine !== false;
    const pill = document.getElementById('netPill');
    const lbl = document.getElementById('netLabel');
    if (pill) pill.classList.toggle('offline', !online);
    if (lbl) lbl.textContent = online ? 'متصل' : 'بدون نت';
  }
  window.addEventListener('online', updateNet);
  window.addEventListener('offline', updateNet);

  // Update notification banner (Web/PWA + Android APK)
  function showUpdateBanner(title, apkUrl, isWebReload) {
    var b = document.getElementById('updateBanner');
    if (!b) return;
    b.style.display = 'flex';
    var actionHtml = isWebReload
      ? '<button type="button" class="btn-upd" id="btnApplyUpdateNow">تحديث الآن</button>'
      : '<a class="btn-upd" href="' + esc(apkUrl || 'https://peds-major2.cloud.run/pediatrics-major2-qbank.apk') + '" download>تنزيل التحديث</a>';
    b.innerHTML = '<span><strong>' + esc(title) + '</strong></span>' + actionHtml +
      '<button type="button" id="btnDismissUpd" style="background:transparent;border:0;color:var(--ink-secondary);cursor:pointer;font-size:15px" aria-label="إغلاق">✕</button>';
    var dis = document.getElementById('btnDismissUpd');
    if (dis) dis.onclick = function () { b.style.display = 'none'; };
    var rel = document.getElementById('btnApplyUpdateNow');
    if (rel) {
      rel.onclick = function () {
        if (window.caches && window.caches.keys) {
          caches.keys().then(function (ks) {
            return Promise.all(ks.map(function (k) { return caches.delete(k); }));
          }).then(function () { window.location.reload(); });
        } else {
          window.location.reload();
        }
      };
    }
  }

  function checkAppUpdate() {
    if (typeof fetch !== 'function' || window.__PEDS_OFFLINE__) return;
    var isLocalHost = /^https?:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(location.href);
    var isCapacitor = (window.location.protocol === 'capacitor:') || Boolean(window.Capacitor);
    var url = isCapacitor
      ? 'https://peds-major2.cloud.run/version.json?t=' + Date.now()
      : (isLocalHost ? './version.json?t=' + Date.now() : './version.json?t=' + Date.now());
    fetch(url, { cache: 'no-store' }).then(function (r) {
      if (!r || !r.ok) return null;
      return r.json();
    }).then(function (info) {
      if (!info || !info.versionCode) return;
      var myCode = Number(window.APP_VERSION_CODE || 1);
      if (Number(info.versionCode) > myCode) {
        showUpdateBanner(
          info.title || ('يتوفر تحديث جديد (' + (info.version || '') + ')'),
          info.apkUrl,
          !isCapacitor
        );
      }
    }).catch(function () {});
  }

  // Register Service Worker (only on http/https)
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').then(function (reg) {
        reg.addEventListener('updatefound', function () {
          var nw = reg.installing;
          if (!nw) return;
          nw.addEventListener('statechange', function () {
            if (nw.state === 'installed' && navigator.serviceWorker.controller) {
              showUpdateBanner('تم تنزيل تحديث جديد للتطبيق!', '', true);
            }
          });
        });
      }).catch(() => {});
    });
  }

  // Boot (default to Style 6 Obsidian Dark; universal ES5-safe async hydration)
  (function () {
    var savedTheme = 'dark';
    try {
      savedTheme = localStorage.getItem(THEME_KEY) || 'dark';
    } catch (_) {}
    applyTheme(savedTheme);
    updateNet();
    progress = loadFromLocalStorage();
    setNavActive(currentView);
    render();
    try {
      loadProgress(function (idbProg) {
        if (idbProg && (idbProg.updatedAt || 0) > (progress.updatedAt || 0)) {
          progress = idbProg;
          if (currentView !== 'quiz' && currentView !== 'nelson') render();
        } else {
          updateHeaderCounts();
        }
      });
    } catch (_) {}
    setTimeout(checkAppUpdate, 1500);
    window.addEventListener('online', checkAppUpdate);
  })();
})();
