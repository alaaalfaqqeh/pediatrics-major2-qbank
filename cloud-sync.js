/**
 * Optional Google Sign-In + Cloud Firestore sync + PII-free Leaderboard
 * for Pediatrics Major 2 QBank.
 *
 * Offline-first: never blocks the app behind a login wall. All answers and
 * progress save immediately to local IndexedDB/localStorage and sync to
 * Google Cloud only when the student chooses to sign in and is online.
 */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js';
import {
  getFirestore,
  doc,
  getDoc,
  getDocs,
  setDoc,
  collection,
  query,
  orderBy,
  limit,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js';

let app = null;
let auth = null;
let db = null;
let currentUser = null;
let pushTimer = null;
let hasCreatedRemoteDoc = false;
let hasCreatedLeaderboardDoc = false;
let hasPulledRemote = false;
let unsubReady = false;
let cachedLeaderboard = [];
let leaderboardLoading = false;
let leaderboardError = '';
let savedNickname = '';

const NICK_KEY = 'peds_m2_nickname_v1';

function getStoredNickname() {
  try {
    return (localStorage.getItem(NICK_KEY) || '').trim();
  } catch (_) {
    return '';
  }
}

function setStoredNickname(name) {
  const clean = sanitizeNickname(name);
  savedNickname = clean;
  try { localStorage.setItem(NICK_KEY, clean); } catch (_) {}
  return clean;
}

function sanitizeNickname(raw) {
  let s = String(raw || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length > 40) s = s.slice(0, 40).trim();
  return s;
}

function defaultNickname(user) {
  const stored = getStoredNickname();
  if (stored.length >= 2) return stored;
  if (user && user.displayName) {
    const clean = sanitizeNickname(user.displayName);
    if (clean.length >= 2) return clean;
  }
  return 'طالب طب';
}

function sanitizeAnswersMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  const keys = Object.keys(raw).slice(0, 1500);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (!/^Q\d{1,4}$/.test(k)) continue;
    const v = raw[k];
    if (!v || typeof v !== 'object') continue;
    const chosen = typeof v.chosen === 'string' && /^[A-E]$/.test(v.chosen) ? v.chosen : '';
    if (!chosen) continue;
    const ts = Number.isFinite(Number(v.ts)) && Number(v.ts) >= 0 ? Math.floor(Number(v.ts)) : Date.now();
    out[k] = { chosen, correct: Boolean(v.correct), ts };
  }
  return out;
}

function sanitizeBookmarksMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  const keys = Object.keys(raw).slice(0, 1500);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (!/^Q\d{1,4}$/.test(k)) continue;
    if (raw[k]) out[k] = true;
  }
  return out;
}

function sanitizeHistoryList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(-100).map((h) => {
    if (!h || typeof h !== 'object') return null;
    const total = Math.max(0, Math.min(1500, Math.floor(Number(h.total || 0))));
    const correct = Math.max(0, Math.min(total, Math.floor(Number(h.correct || 0))));
    const wrongIds = Array.isArray(h.wrongIds)
      ? h.wrongIds.filter((id) => typeof id === 'string' && /^Q\d{1,4}$/.test(id)).slice(0, 300)
      : [];
    const ts = Number.isFinite(Number(h.ts)) && Number(h.ts) >= 0 ? Math.floor(Number(h.ts)) : Date.now();
    return {
      id: String(h.id || ('H' + ts)).slice(0, 40),
      title: String(h.title || '').slice(0, 120),
      mode: h.mode === 'exam' ? 'exam' : 'tutor',
      total,
      correct,
      wrongIds,
      ts
    };
  }).filter(Boolean);
}

function computeStatsFromAnswers(answers) {
  const keys = Object.keys(answers);
  const answeredCount = Math.min(1500, keys.length);
  let correctCount = 0;
  for (let i = 0; i < keys.length; i++) {
    if (answers[keys[i]] && answers[keys[i]].correct) correctCount++;
  }
  correctCount = Math.min(answeredCount, correctCount);
  const accuracyPct = answeredCount > 0 ? Math.round((correctCount / answeredCount) * 100) : 0;
  return { answeredCount, correctCount, accuracyPct };
}

function safeTimestampMs(val) {
  const n = Math.floor(Number(val));
  const now = Date.now();
  if (!Number.isFinite(n) || n < 0 || n > now + 3600000) return now;
  return n;
}

function formatFirestoreError(err, operationType, path) {
  const u = auth ? auth.currentUser : null;
  const info = {
    error: err instanceof Error ? err.message : String(err),
    operationType,
    path,
    authInfo: {
      userId: u ? u.uid : null,
      email: u ? u.email : null,
      emailVerified: u ? u.emailVerified : null,
      isAnonymous: u ? u.isAnonymous : null,
      tenantId: u ? u.tenantId : null,
      providerInfo: u && u.providerData ? u.providerData.map((p) => ({
        providerId: p.providerId,
        email: p.email
      })) : []
    }
  };
  console.error('Firestore Error:', JSON.stringify(info));
  return info;
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildOpenInBrowserLink() {
  try {
    const standalone = new URL(window.location.href);
    if (standalone.hostname === '127.0.0.1') {
      standalone.hostname = 'localhost';
    }
    return '<a class="btn btn-sm btn-secondary" href="' + escapeHtml(standalone.toString()) + '" target="_blank" rel="noopener noreferrer">Open in Browser to Sign In</a>';
  } catch (_) {
    return '';
  }
}

function notifyStateChange() {
  window.PEDS_CLOUD_STATE = {
    configured: Boolean(auth && db),
    signedIn: Boolean(currentUser),
    uid: currentUser ? currentUser.uid : null,
    email: currentUser ? (currentUser.email || '') : '',
    nickname: savedNickname || (currentUser ? defaultNickname(currentUser) : getStoredNickname()),
    loading: leaderboardLoading,
    error: leaderboardError,
    entries: cachedLeaderboard
  };
  if (typeof window.pedsOnCloudStateChange === 'function') {
    window.pedsOnCloudStateChange(window.PEDS_CLOUD_STATE);
  }
}

function updateCloudUI(statusText, isSignedIn, extraHtml) {
  const box = document.getElementById('cloudStatusBox');
  if (!box) return;
  if (isSignedIn && currentUser) {
    box.style.background = 'var(--success-soft)';
    box.style.borderColor = 'var(--success-border)';
    box.style.color = 'var(--success-text)';
    box.innerHTML =
      '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">' +
        '<div><strong>مرتبط بحساب Google:</strong> <span class="ltr">' + escapeHtml(currentUser.email || '') + '</span><br>' +
        '<span style="font-size:12px">' + escapeHtml(statusText) + '</span></div>' +
        '<div style="display:flex;gap:6px">' +
          '<button type="button" class="btn btn-sm btn-secondary" id="btnCloudSyncNow">مزامنة الآن</button>' +
          '<button type="button" class="btn btn-sm btn-ghost" id="btnCloudSignOut">خروج</button>' +
        '</div>' +
      '</div>' + (extraHtml || '');
    const outBtn = document.getElementById('btnCloudSignOut');
    if (outBtn) outBtn.onclick = () => { signOut(auth).catch(() => {}); };
    const syncBtn = document.getElementById('btnCloudSyncNow');
    if (syncBtn) syncBtn.onclick = () => { if (typeof window.pedsCloudSyncNow === 'function') window.pedsCloudSyncNow(); };
  } else {
    box.style.background = 'var(--primary-soft)';
    box.style.borderColor = 'var(--primary-border)';
    box.style.color = 'var(--ink)';
    box.innerHTML =
      '<div style="display:flex;flex-direction:column;gap:8px">' +
        '<div style="font-size:12.5px;color:var(--ink-secondary)">' + escapeHtml(statusText || 'التسجيل اختياري: سجّل الدخول بـ Google لمزامنة تقدمك والظهور باسم مستعار في لوحة المتصدرين.') + '</div>' +
        '<button type="button" class="btn btn-sm btn-primary" id="btnCloudSignIn">تسجيل الدخول بـ Google (اختياري)</button>' +
        (extraHtml || '') +
      '</div>';
    const inBtn = document.getElementById('btnCloudSignIn');
    if (inBtn) inBtn.onclick = () => handleSignIn();
  }
}

async function handleSignIn() {
  if (!auth) return;
  try {
    const standaloneUrl = new URL(window.location.href);
    if (standaloneUrl.hostname === '127.0.0.1') {
      standaloneUrl.hostname = 'localhost';
      window.location.replace(standaloneUrl.toString());
      return;
    }
  } catch (_) {}

  const provider = new GoogleAuthProvider();
  try {
    await signInWithPopup(auth, provider);
  } catch (err) {
    const code = err && err.code ? err.code : '';
    if (
      code === 'auth/popup-blocked' ||
      code === 'auth/popup-closed-by-user' ||
      code === 'auth/cancelled-popup-request' ||
      code === 'auth/unauthorized-domain'
    ) {
      updateCloudUI(
        'تعذّر فتح نافذة تسجيل الدخول داخل هذا العرض. افتح التطبيق في متصفح خارجي لتسجيل الدخول.',
        false,
        buildOpenInBrowserLink()
      );
      return;
    }
    updateCloudUI('تعذّر تسجيل الدخول حالياً. يعمل التقدم محلياً بدون نت.', false);
  }
}

async function pullAndMerge(user) {
  if (!db || !user) return;
  const uid = user.uid;
  const progPath = 'userProgress/' + uid;
  const lbPath = 'leaderboard/' + uid;
  try {
    const snap = await getDoc(doc(db, 'userProgress', uid));
    if (snap.exists()) {
      hasCreatedRemoteDoc = true;
      const remote = snap.data() || {};
      if (typeof window.pedsCloudMerge === 'function') {
        window.pedsCloudMerge({
          answers: sanitizeAnswersMap(remote.answers),
          bookmarks: sanitizeBookmarksMap(remote.bookmarks),
          history: sanitizeHistoryList(remote.history),
          updatedAt: safeTimestampMs(remote.updatedAt)
        });
      }
    } else {
      hasCreatedRemoteDoc = false;
    }
  } catch (err) {
    formatFirestoreError(err, 'get', progPath);
    hasPulledRemote = false;
    updateCloudUI('تم تسجيل الدخول، لكن تعذّرت المزامنة مؤقتاً (محفوظ محلياً).', true);
    notifyStateChange();
    return;
  }

  try {
    const lbSnap = await getDoc(doc(db, 'leaderboard', uid));
    if (lbSnap.exists()) {
      hasCreatedLeaderboardDoc = true;
      const lbData = lbSnap.data() || {};
      if (lbData.displayName && String(lbData.displayName).trim().length >= 2) {
        setStoredNickname(lbData.displayName);
      }
    } else {
      hasCreatedLeaderboardDoc = false;
      savedNickname = defaultNickname(user);
    }
  } catch (err) {
    formatFirestoreError(err, 'get', lbPath);
  }

  hasPulledRemote = true;
  if (typeof window.pedsGetProgress === 'function') {
    await pushProgressNow(window.pedsGetProgress());
  }
  await fetchLeaderboard();
}

async function pushLeaderboardNow(answers, updatedAt) {
  if (!db || !currentUser || !hasPulledRemote) return;
  const uid = currentUser.uid;
  const lbPath = 'leaderboard/' + uid;
  const ref = doc(db, 'leaderboard', uid);
  const displayName = sanitizeNickname(savedNickname || defaultNickname(currentUser));
  if (displayName.length < 2) return;
  const stats = computeStatsFromAnswers(answers);
  const payload = {
    displayName,
    answeredCount: stats.answeredCount,
    correctCount: stats.correctCount,
    accuracyPct: stats.accuracyPct,
    updatedAt: safeTimestampMs(updatedAt)
  };
  try {
    if (!hasCreatedLeaderboardDoc) {
      await setDoc(ref, {
        ownerId: uid,
        ...payload,
        createdAt: serverTimestamp()
      });
      hasCreatedLeaderboardDoc = true;
    } else {
      await setDoc(ref, payload, { merge: true });
    }
  } catch (err) {
    formatFirestoreError(err, 'write', lbPath);
  }
}

async function pushProgressNow(localProg) {
  if (!db || !currentUser || !localProg || !hasPulledRemote) return;
  const uid = currentUser.uid;
  const path = 'userProgress/' + uid;
  const ref = doc(db, 'userProgress', uid);

  const answers = sanitizeAnswersMap(localProg.answers);
  const bookmarks = sanitizeBookmarksMap(localProg.bookmarks);
  const history = sanitizeHistoryList(localProg.history);
  const updatedAt = safeTimestampMs(localProg.updatedAt);

  try {
    if (!hasCreatedRemoteDoc) {
      await setDoc(ref, {
        ownerId: uid,
        answers,
        bookmarks,
        history,
        updatedAt,
        createdAt: serverTimestamp()
      });
      hasCreatedRemoteDoc = true;
    } else {
      await setDoc(ref, {
        answers,
        bookmarks,
        history,
        updatedAt
      }, { merge: true });
    }
    await pushLeaderboardNow(answers, updatedAt);
    updateCloudUI('تمت مزامنة التقدم ولوحة المتصدرين.', true);
    notifyStateChange();
  } catch (err) {
    formatFirestoreError(err, 'write', path);
    updateCloudUI('حُفظ التقدم محلياً — تعذّرت المزامنة مؤقتاً.', true);
    notifyStateChange();
  }
}

async function fetchLeaderboard() {
  if (!db || !currentUser) {
    cachedLeaderboard = [];
    notifyStateChange();
    return;
  }
  leaderboardLoading = true;
  leaderboardError = '';
  notifyStateChange();
  try {
    const q = query(
      collection(db, 'leaderboard'),
      orderBy('correctCount', 'desc'),
      limit(100)
    );
    const snap = await getDocs(q);
    cachedLeaderboard = snap.docs.map((d) => {
      const data = d.data() || {};
      return {
        uid: d.id,
        displayName: String(data.displayName || 'طالب طب'),
        answeredCount: Number(data.answeredCount || 0),
        correctCount: Number(data.correctCount || 0),
        accuracyPct: Number(data.accuracyPct || 0),
        updatedAt: Number(data.updatedAt || 0)
      };
    });
  } catch (err) {
    formatFirestoreError(err, 'list', 'leaderboard');
    leaderboardError = 'تعذّر تحميل لوحة المتصدرين حالياً (تأكد من الاتصال بالإنترنت).';
  } finally {
    leaderboardLoading = false;
    notifyStateChange();
  }
}

// Public window API for app.js
window.pedsCloudPush = function (localProg) {
  if (!currentUser || !db || !hasPulledRemote) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushProgressNow(localProg);
  }, 800);
};

window.pedsCloudSignIn = () => handleSignIn();
window.pedsCloudSignOut = () => { if (auth) signOut(auth).catch(() => {}); };
window.pedsCloudRefreshLeaderboard = () => fetchLeaderboard();
window.pedsCloudSyncNow = async () => {
  if (!currentUser) {
    await handleSignIn();
    return;
  }
  if (!hasPulledRemote) {
    await pullAndMerge(currentUser);
    return;
  }
  if (typeof window.pedsGetProgress === 'function') {
    await pushProgressNow(window.pedsGetProgress());
  }
  await fetchLeaderboard();
};
window.pedsCloudSaveNickname = async (rawName) => {
  const clean = sanitizeNickname(rawName);
  if (clean.length < 2) {
    return { ok: false, error: 'الاسم المستعار يجب أن يكون حرفين على الأقل.' };
  }
  setStoredNickname(clean);
  if (!currentUser) {
    notifyStateChange();
    return { ok: true, localOnly: true };
  }
  if (hasPulledRemote && typeof window.pedsGetProgress === 'function') {
    const answers = sanitizeAnswersMap(window.pedsGetProgress().answers);
    await pushLeaderboardNow(answers, Date.now());
    await fetchLeaderboard();
  }
  notifyStateChange();
  return { ok: true };
};

async function init() {
  if (!/^https?:$/.test(window.location.protocol)) return;
  let cfg;
  try {
    const res = await fetch('./firebase-applet-config.json', { cache: 'no-cache' });
    if (!res.ok) return;
    cfg = await res.json();
  } catch (_) {
    return;
  }
  if (!cfg || !cfg.projectId || !cfg.apiKey) return;

  try {
    app = initializeApp(cfg);
    auth = getAuth(app);
    db = cfg.firestoreDatabaseId ? getFirestore(app, cfg.firestoreDatabaseId) : getFirestore(app);
    window.PEDS_CLOUD_CONFIG = { enabled: true };
  } catch (_) {
    return;
  }

  if (unsubReady) return;
  unsubReady = true;

  const isEmbedded = (() => {
    try { return window.self !== window.top; } catch (_) { return true; }
  })();

  onAuthStateChanged(auth, (user) => {
    currentUser = user || null;
    hasCreatedRemoteDoc = false;
    hasCreatedLeaderboardDoc = false;
    hasPulledRemote = false;
    if (user) {
      savedNickname = defaultNickname(user);
      updateCloudUI('جاري مزامنة تقدمك...', true);
      notifyStateChange();
      pullAndMerge(user);
    } else {
      cachedLeaderboard = [];
      leaderboardError = '';
      updateCloudUI(
        'التسجيل اختياري: سجّل الدخول بـ Google لمزامنة تقدمك والظهور باسم مستعار في لوحة المتصدرين.',
        false,
        isEmbedded ? buildOpenInBrowserLink() : ''
      );
      notifyStateChange();
    }
  });
}

init();
