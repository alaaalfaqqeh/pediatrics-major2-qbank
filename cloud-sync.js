/**
 * Optional Google Sign-In + Cloud Firestore sync for Pediatrics Major 2 QBank.
 * Runs asynchronously alongside instant local IndexedDB/localStorage so the app
 * never blocks behind a login wall and always works offline.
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
  setDoc,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js';

let app = null;
let auth = null;
let db = null;
let currentUser = null;
let pushTimer = null;
let hasCreatedRemoteDoc = false;
let unsubReady = false;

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

function updateCloudUI(statusText, isSignedIn, extraHtml) {
  const box = document.getElementById('cloudStatusBox');
  if (!box) return;
  if (isSignedIn && currentUser) {
    box.style.background = 'var(--success-soft)';
    box.style.borderColor = 'var(--success-border)';
    box.style.color = 'var(--success-text)';
    box.innerHTML =
      '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">' +
        '<div><strong>مرتبط بحساب Google:</strong> <span class="ltr">' + escapeHtml(currentUser.email || currentUser.displayName || '') + '</span><br><span style="font-size:12px">' + escapeHtml(statusText) + '</span></div>' +
        '<button type="button" class="btn btn-sm btn-secondary" id="btnCloudSignOut">تسجيل الخروج</button>' +
      '</div>' + (extraHtml || '');
    const outBtn = document.getElementById('btnCloudSignOut');
    if (outBtn) {
      outBtn.onclick = () => {
        signOut(auth).catch(() => {});
      };
    }
  } else {
    box.style.background = 'var(--primary-soft)';
    box.style.borderColor = 'var(--primary-border)';
    box.style.color = 'var(--ink)';
    box.innerHTML =
      '<div style="display:flex;flex-direction:column;gap:8px">' +
        '<div style="font-size:12.5px;color:var(--ink-secondary)">' + escapeHtml(statusText || 'سجّل الدخول بحساب Google لمزامنة تقدمك بين الهاتف والكمبيوتر تلقائياً.') + '</div>' +
        '<button type="button" class="btn btn-sm btn-primary" id="btnCloudSignIn">تسجيل الدخول بـ Google للمزامنة</button>' +
        (extraHtml || '') +
      '</div>';
    const inBtn = document.getElementById('btnCloudSignIn');
    if (inBtn) {
      inBtn.onclick = () => handleSignIn();
    }
  }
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
    updateCloudUI('تعذّر تسجيل الدخول حالياً. يعمل التقدم محلياً بدون مشاكل.', false);
  }
}

async function pullAndMerge(user) {
  if (!db || !user) return;
  const path = 'userProgress/' + user.uid;
  const ref = doc(db, 'userProgress', user.uid);
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      hasCreatedRemoteDoc = true;
      const remote = snap.data() || {};
      if (typeof window.pedsCloudMerge === 'function') {
        window.pedsCloudMerge({
          answers: remote.answers || {},
          bookmarks: remote.bookmarks || {},
          history: Array.isArray(remote.history) ? remote.history : [],
          updatedAt: Number(remote.updatedAt || 0)
        });
      }
      updateCloudUI('التقدم متزامن مع السحابة تلقائياً.', true);
    } else {
      hasCreatedRemoteDoc = false;
      // Push local progress on first sign-in so user keeps prior work
      if (typeof window.pedsGetProgress === 'function') {
        await pushProgressNow(window.pedsGetProgress());
      } else {
        updateCloudUI('تم الربط — سيُحفظ تقدمك القادم سحابياً تلقائياً.', true);
      }
    }
  } catch (err) {
    formatFirestoreError(err, 'get', path);
    updateCloudUI('تم تسجيل الدخول، لكن تعذّرت المزامنة مؤقتاً (محفوظ محلياً).', true);
  }
}

async function pushProgressNow(localProg) {
  if (!db || !currentUser || !localProg) return;
  const uid = currentUser.uid;
  const path = 'userProgress/' + uid;
  const ref = doc(db, 'userProgress', uid);

  const answers = localProg.answers && typeof localProg.answers === 'object' ? localProg.answers : {};
  const bookmarks = localProg.bookmarks && typeof localProg.bookmarks === 'object' ? localProg.bookmarks : {};
  const history = Array.isArray(localProg.history) ? localProg.history.slice(-100) : [];
  const updatedAt = Math.max(0, Number(localProg.updatedAt || Date.now()));

  // Guard size bounds to match firestore.rules
  if (Object.keys(answers).length > 1500 || Object.keys(bookmarks).length > 1500) {
    updateCloudUI('حجم البيانات تجاوز الحد المسموح للمزامنة السحابية.', true);
    return;
  }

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
    updateCloudUI('تمت مزامنة آخر تحديث إلى السحابة.', true);
  } catch (err) {
    formatFirestoreError(err, 'write', path);
    updateCloudUI('حُفظ التقدم محلياً — تعذّرت المزامنة السحابية مؤقتاً.', true);
  }
}

window.pedsCloudPush = function (localProg) {
  if (!currentUser || !db) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushProgressNow(localProg);
  }, 600);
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
    if (user) {
      updateCloudUI('جاري مزامنة تقدمك...', true);
      pullAndMerge(user);
    } else {
      updateCloudUI(
        'سجّل الدخول بحساب Google لمزامنة تقدمك بين الهاتف والكمبيوتر تلقائياً.',
        false,
        isEmbedded ? buildOpenInBrowserLink() : ''
      );
    }
  });
}

init();
