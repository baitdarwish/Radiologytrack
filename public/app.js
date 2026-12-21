import {
  initializeApp, initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, browserPopupRedirectResolver, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  sendPasswordResetEmail, signOut, updateProfile, GoogleAuthProvider, signInWithPopup,
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  doc, getDoc, setDoc, updateDoc, addDoc, deleteDoc, collection, onSnapshot, query, orderBy, limit,
  serverTimestamp, writeBatch, getDocs, where,
} from './fb.js';
import { firebaseConfig, ADMIN_EMAIL, ROTA_URL } from './firebase-config.js';
import { createHics } from './hics.js';
import { createRota } from './rota.js';

/* ---------- Setup ---------- */
const fbApp = initializeApp(firebaseConfig);
// initializeAuth without a popup resolver avoids loading the sign-in iframe on every start;
// the resolver is passed only when someone actually signs in with Google.
const auth = initializeAuth(fbApp, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });
const db = initializeFirestore(fbApp, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
});

const STATUSES = ['Not checked', 'Ready', 'Problem', 'Not needed'];
const ROLES = { admin: 'Admin', editor: 'Editor', viewer: 'Viewer', pending: 'Waiting for approval', disabled: 'No access' };
const DONE = new Set(['Ready', 'Not needed']);

/* Risk scoring: score = impact (1-5) x likelihood (1-5). */
const IMPACT = ['', 'Minimal', 'Minor', 'Moderate', 'Major', 'Severe'];
const LIKELIHOOD = ['', 'Rare', 'Unlikely', 'Possible', 'Likely', 'Almost certain'];
const DEFAULT_LIK = { Ready: 1, 'Not needed': 1, 'Not checked': 3, Problem: 4 };
const BANDS = ['Critical', 'High', 'Medium', 'Low'];
const FINDING_STATUSES = ['Open', 'In progress', 'Resolved'];
const RATING_DEFAULTS = { Critical: [5, 4], High: [4, 4], Medium: [3, 3], Low: [2, 2] };
const band = (score) => (score >= 20 ? 'Critical' : score >= 10 ? 'High' : score >= 5 ? 'Medium' : 'Low');
const itemLik = (i) => i.likelihood || DEFAULT_LIK[i.status] || 3;
const itemImpact = (i) => i.impact || 3;
const itemScore = (i) => itemImpact(i) * itemLik(i);
const itemOpen = (i) => !DONE.has(i.status);
const findingOpen = (f) => f.status !== 'Resolved';
const findingScore = (f) => (f.impact || 3) * (f.likelihood || 3);
function riskChip(score, label) {
  const b = band(score);
  return `<span class="tag risk risk-${b}" title="Risk score ${score} (${b})">${label ?? b} · ${score}</span>`;
}
const areaKey = (a) => a.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const state = {
  user: null, profile: null,
  items: [], itemsLoaded: false, activity: [], users: [], findings: [], riskCell: null,
  equipment: [], training: [], policies: [], rooms: [], standards: [], updates: [], updFilter: 'all', seedVersion: null, eqTab: 'machines', polFilter: 'All',
  allItems: [], deletedItems: [], notes: [], staff: [], areaTab: 'room', showDeleted: false,
  filters: { q: '', area: 'All', status: 'All', level: 'All', risk: 'All', domain: 'All' },
  unsub: [], authMode: 'signin', menuOpen: false, rota: { checked: false, member: false },
};

/* ---------- Helpers ---------- */
const $ = (sel, root = document) => root.querySelector(sel);
const app = $('#app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const stCls = (s) => 'st-' + String(s).replace(/\s+/g, '-');
const canEdit = () => ['admin', 'editor'].includes(state.profile?.role);
const isAdmin = () => state.profile?.role === 'admin';
const initials = (n) => (n || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);
const displayName = () => state.profile?.name || state.user?.displayName || state.user?.email || 'Unknown';

/* ---------- Mini apps ---------- */
const hics = createHics({
  db, state, esc, toast, canEdit, displayName, friendlyError, fmtTime,
  fb: { doc, collection, onSnapshot, setDoc, writeBatch, serverTimestamp, addDoc },
});
const rota = createRota({ db, state, esc, rotaUrl: ROTA_URL, fb: { doc, collection, onSnapshot, query, where } });
// The Duty rota's data lives in the same Firebase project (the Radiology Rota app). A login can see it when
// it has a rota membership: members/{uid}, or an invitation members/{email} that an admin made for its email,
// which is linked here the same way the Rota app links it on first sign-in.
async function checkRotaAccess(user) {
  state.rota = { checked: false, member: false, doc: null };
  try {
    let m = await getDoc(doc(db, 'members', user.uid));
    if (!m.exists() && user.email && user.emailVerified) {
      const inv = await getDoc(doc(db, 'members', user.email.toLowerCase()));
      if (inv.exists()) {
        const x = inv.data();
        await setDoc(doc(db, 'members', user.uid), { role: x.role, staffId: x.staffId || '', name: x.name || '', email: user.email.toLowerCase() });
        m = await getDoc(doc(db, 'members', user.uid));
      }
    }
    if (m.exists()) { state.rota.member = true; state.rota.doc = m.data(); }
  } catch (e) { /* no rota access */ }
  state.rota.checked = true;
  if (state.user !== user) return;
  if (!state.profile || !ACTIVE.includes(state.profile.role)) { if (state.profile) renderPending(); }
  else if ($('#main')) { if (state.rota.member) { app.innerHTML = ''; } route(true); }
}

function nowStamp() {
  const d = new Date();
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()];
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getDate()} ${m} ${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function fmtTime(ts) {
  if (!ts) return '';
  const d = ts.toDate ? ts.toDate() : new Date(ts);
  if (isNaN(d)) return String(ts);
  return d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function fmtDate(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v || '')) return v || '';
  return new Date(v + 'T00:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2600);
}
function friendlyError(e) {
  const code = e?.code || '';
  const map = {
    'auth/invalid-credential': 'Email or password is not correct.',
    'auth/wrong-password': 'Email or password is not correct.',
    'auth/user-not-found': 'No account with that email.',
    'auth/email-already-in-use': 'An account with that email already exists. Sign in instead.',
    'auth/weak-password': 'Use a password of at least 8 characters.',
    'auth/invalid-email': 'That email address does not look right.',
    'auth/too-many-requests': 'Too many attempts. Wait a minute and try again.',
    'auth/popup-closed-by-user': 'Sign-in window was closed.',
    'permission-denied': 'You do not have permission to do that.',
  };
  return map[code] || e?.message || 'Something went wrong.';
}

const ICONS = {
  home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/></svg>',
  list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6h11M9 12h11M9 18h11"/><path d="m3.5 6 1.5 1.5L7.5 5M3.5 12l1.5 1.5L7.5 11M3.5 18l1.5 1.5L7.5 17"/></svg>',
  alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/></svg>',
  shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6z"/><path d="M12 8v5M12 16h.01"/></svg>',
  cpu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/><circle cx="12" cy="10" r="3"/></svg>',
  book: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/></svg>',
  more: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>',
  news: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h12a2 2 0 0 1 2 2v13a1 1 0 0 0 2 0V8h-2"/><path d="M4 4v15a1 1 0 0 0 1 1h15"/><path d="M8 8h6M8 12h6M8 16h3"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
  grid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/></svg>',
  clipboard: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V3h6v1M9 11l2 2 4-4M9 17h6"/></svg>',
  calendar: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4M8 14h2M14 14h2M8 18h2"/></svg>',
  download: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m0 0-4-4m4 4 4-4M4 17v3h16v-3"/></svg>',
};

/* ---------- Auth screens ---------- */
function renderAuth(message = '') {
  const mode = state.authMode;
  const titles = {
    signin: ['Welcome back', 'Sign in to track department readiness.'],
    signup: ['Request access', 'Create an account. An admin approves it before you can see the data.'],
    reset: ['Reset password', 'We will email you a link to set a new password.'],
  };
  const [h, sub] = titles[mode];
  app.innerHTML = `
  <div class="auth-wrap"><div class="auth-card">
    <div class="logo"><img src="icon.svg" alt="">Radiologytrack</div>
    <h1>${h}</h1><p class="sub">${sub}</p>
    <form id="auth-form" novalidate>
      ${mode === 'signup' ? `<div class="field"><label for="name">Full name</label><input class="input" id="name" autocomplete="name" required></div>` : ''}
      <div class="field"><label for="email">Email</label><input class="input" id="email" type="email" autocomplete="email" required></div>
      ${mode !== 'reset' ? `<div class="field"><label for="pw">Password</label><input class="input" id="pw" type="password" autocomplete="${mode === 'signup' ? 'new-password' : 'current-password'}" minlength="8" required></div>` : ''}
      <div class="error" id="auth-error">${esc(message)}</div>
      <button class="btn primary block" type="submit">${mode === 'signin' ? 'Sign in' : mode === 'signup' ? 'Create account' : 'Send reset link'}</button>
    </form>
    ${mode !== 'reset' ? `<div class="divider">or</div><button class="btn block" id="google">
      <svg width="18" height="18" viewBox="0 0 48 48"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>
      Continue with Google</button>` : ''}
    <div class="auth-switch">
      ${mode === 'signin' ? `New here? <button class="link-btn" data-mode="signup">Request access</button><br><button class="link-btn" data-mode="reset" style="margin-top:8px">Forgot password?</button>` : `<button class="link-btn" data-mode="signin">Back to sign in</button>`}
    </div>
  </div></div>`;

  app.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => { state.authMode = b.dataset.mode; renderAuth(); }));
  $('#google')?.addEventListener('click', async () => {
    try { await signInWithPopup(auth, new GoogleAuthProvider(), browserPopupRedirectResolver); } catch (e) { $('#auth-error').textContent = friendlyError(e); }
  });
  $('#auth-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = ev.submitter || $('#auth-form button[type=submit]');
    const email = $('#email').value.trim();
    const pw = $('#pw')?.value || '';
    const err = $('#auth-error');
    err.textContent = '';
    btn.disabled = true;
    try {
      if (mode === 'signin') await signInWithEmailAndPassword(auth, email, pw);
      else if (mode === 'signup') {
        const name = $('#name').value.trim();
        if (!name) throw new Error('Please enter your name.');
        if (pw.length < 8) throw { code: 'auth/weak-password' };
        state.pendingName = name;
        const cred = await createUserWithEmailAndPassword(auth, email, pw);
        await updateProfile(cred.user, { displayName: name });
      } else {
        await sendPasswordResetEmail(auth, email);
        state.authMode = 'signin';
        renderAuth('Reset link sent. Check your email.');
        return;
      }
    } catch (e) {
      err.textContent = friendlyError(e);
    } finally { btn.disabled = false; }
  });
}

function renderPending() {
  const disabled = state.profile?.role === 'disabled';
  if (currentRoute().page === 'rota' && state.rota.member) {
    if (rota.isMounted($('#rota-solo') || app)) return;
    app.innerHTML = `<div class="solo"><header class="topbar" style="position:sticky"><a class="btn small" href="#/apps">← Back</a><div class="logo"><img src="icon.svg" alt="">Radiologytrack</div><span></span></header><main id="rota-solo"></main></div>`;
    rota.mount($('#rota-solo'));
    return;
  }
  rota.stop();
  app.innerHTML = `
  <div class="auth-wrap"><div class="auth-card">
    <div class="logo"><img src="icon.svg" alt="">Radiologytrack</div>
    <h1>${disabled ? 'Access removed' : 'Waiting for approval'}</h1>
    <p class="sub">${disabled
      ? 'An admin has removed your access. Contact the department admin if this is a mistake.'
      : `Thanks, ${esc(displayName())}. Your account (${esc(state.user.email)}) has been created. An admin needs to approve it before you can see the readiness data and the HICS assessment. This page updates by itself once you are approved.`}</p>
    ${state.rota.member ? `<div class="apps-grid single" style="margin:0 0 14px">${rotaTile()}</div>` : state.rota.checked ? '' : '<div class="meta-line" style="margin-bottom:14px">Checking your Duty rota access…</div>'}
    <button class="btn block" id="out">Sign out</button>
  </div></div>`;
  $('#out').addEventListener('click', () => signOut(auth));
}

/* ---------- Profile bootstrap ---------- */
async function createProfile(user) {
  const ref = doc(db, 'rt_users', user.uid);
  const name = state.pendingName || user.displayName || user.email.split('@')[0];
  const base = { email: user.email, name, createdAt: serverTimestamp() };
  if (user.email?.toLowerCase() === ADMIN_EMAIL && user.emailVerified) {
    try { await setDoc(ref, { ...base, role: 'admin' }); return; } catch (e) { /* fall through */ }
  }
  await setDoc(ref, { ...base, role: 'pending' });
}

function stopListeners() { state.unsub.forEach((u) => u()); state.unsub = []; rota.stop(); }
const ACTIVE = ['admin', 'editor', 'viewer'];

onAuthStateChanged(auth, (user) => {
  stopListeners();
  state.user = user;
  state.profile = null;
  state.items = []; state.itemsLoaded = false; state.activity = []; state.users = [];
  if (!user) { localStorage.removeItem('rt_last'); state.rota = { checked: false, member: false }; renderAuth(); return; }
  checkRotaAccess(user);
  // Show the app frame straight away using the last known profile, while data loads.
  const cached = JSON.parse(localStorage.getItem('rt_last') || 'null');
  let started = false;
  let creating = false;
  if (cached && cached.uid === user.uid && ACTIVE.includes(cached.role)) {
    state.profile = cached; started = true; startData();
  } else {
    app.innerHTML = '<div class="boot"><div class="spinner"></div></div>';
  }
  state.unsub.push(onSnapshot(doc(db, 'rt_users', user.uid), { includeMetadataChanges: false }, async (snap) => {
    if (!snap.exists()) {
      if (snap.metadata.fromCache || creating) return;
      creating = true;
      try { await createProfile(user); } catch (e) { renderAuth(friendlyError(e)); }
      return;
    }
    const prevRole = state.profile?.role;
    state.profile = snap.data();
    const role = state.profile.role;
    localStorage.setItem('rt_last', JSON.stringify({ uid: user.uid, role, name: state.profile.name, email: state.profile.email }));
    if (!ACTIVE.includes(role)) {
      if (started) { location.reload(); return; }
      renderPending();
      return;
    }
    if (!started) { started = true; startData(); }
    else if (prevRole !== role) location.reload();
  }, (e) => { if (!started) renderAuth(friendlyError(e)); }));
});

function startData() {
  state.unsub.push(onSnapshot(collection(db, 'rt_items'), (snap) => {
    state.allItems = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
    state.items = state.allItems.filter((i) => !i.deleted);
    state.deletedItems = state.allItems.filter((i) => i.deleted);
    state.itemsLoaded = true;
    route(true);
  }, (e) => toast(friendlyError(e))));
  state.unsub.push(onSnapshot(collection(db, 'rt_risks'), (snap) => {
    state.findings = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => findingScore(b) - findingScore(a) || (a.fid || a.id).localeCompare(b.fid || b.id));
    const pg = currentRoute().page;
    if (pg === 'risks' || pg === 'home') route(true);
    if (openFindingId) refreshFindingSheet();
  }, () => {}));
  const sub = (name, key, sortFn, pages) => state.unsub.push(onSnapshot(collection(db, name), (snap) => {
    state[key] = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort(sortFn);
    if (pages.includes(currentRoute().page)) route(true);
    if (openSheetRefresh) openSheetRefresh();
  }, () => {}));
  sub('rt_notes', 'notes', (a, b) => (b.date || '').localeCompare(a.date || '') || tsMs(b.createdAt) - tsMs(a.createdAt), ['area', 'home']);
  sub('rt_staff', 'staff', (a, b) => (a.group || '').localeCompare(b.group || '') || (a.order ?? 999) - (b.order ?? 999) || (a.name || '').localeCompare(b.name || ''), ['team']);
  if (isAdmin()) setTimeout(() => syncRotaStaff(true), 3000);
  sub('rt_equipment', 'equipment', (a, b) => (a.order ?? 99) - (b.order ?? 99) || (a.name || '').localeCompare(b.name || ''), ['equipment', 'home']);
  sub('rt_rooms', 'rooms', (a, b) => (a.area || '').localeCompare(b.area || ''), ['area', 'equipment', 'home', 'checklist']);
  sub('rt_updates', 'updates', (a, b) => (b.date || '').localeCompare(a.date || '') || tsMs(b.createdAt) - tsMs(a.createdAt), ['updates', 'home']);
  sub('rt_standards', 'standards', (a, b) => (a.order ?? 9999) - (b.order ?? 9999) || (a.code || '').localeCompare(b.code || '', undefined, { numeric: true }), ['standards', 'home']);
  sub('rt_training', 'training', (a, b) => (b.date || '').localeCompare(a.date || ''), ['equipment', 'home']);
  sub('rt_policies', 'policies', (a, b) => (a.order ?? 999) - (b.order ?? 999) || (a.title || '').localeCompare(b.title || ''), ['policies', 'home']);
  hics.stopList();
  hics.watchList(() => { const pg = currentRoute(); if (pg.page === 'apps' || (pg.page === 'hics' && !pg.arg)) route(true); });
  state.unsub.push(() => hics.stopList());
  state.unsub.push(onSnapshot(doc(db, 'rt_meta', 'seed'), (snap) => {
    state.seedVersion = snap.data()?.version || 0;
    if (currentRoute().page === 'home') route(true);
  }, () => {}));
  state.unsub.push(onSnapshot(query(collection(db, 'rt_activity'), orderBy('at', 'desc'), limit(150)), (snap) => {
    state.activity = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    if (currentRoute().page === 'activity') route(true);
  }, () => {}));
  if (isAdmin()) {
    state.unsub.push(onSnapshot(collection(db, 'rt_users'), (snap) => {
      state.users = snap.docs.map((d) => ({ uid: d.id, ...d.data() }));
      updatePendingBadge();
      if (currentRoute().page === 'team') route(true);
    }, () => {}));
  }
  route();
}

/* ---------- Shell + routing ---------- */
function currentRoute() {
  const h = location.hash.replace(/^#\/?/, '');
  const [page, ...rest] = h.split('/');
  return { page: page || 'apps', arg: decodeURIComponent(rest.join('/') || '') };
}
window.addEventListener('hashchange', () => {
  if (state.user && state.profile && !ACTIVE.includes(state.profile.role)) renderPending();
  else route();
});

function navLinks() {
  const items = [
    ['apps', 'Apps', ICONS.grid],
    ['home', 'Overview', ICONS.home],
    ['hics', 'HICS', ICONS.clipboard],
    ...(state.rota.member ? [['rota', 'Duty rota', ICONS.calendar]] : []),
    ['updates', 'Updates', ICONS.news],
    ['checklist', 'Checklist', ICONS.list],
    ['risks', 'Risks', ICONS.shield],
    ['equipment', 'Equipment', ICONS.cpu],
    ['policies', 'Policies', ICONS.book],
    ['standards', 'Standards', ICONS.shield],
    ['problems', 'Problems', ICONS.alert],
    ['activity', 'Activity', ICONS.clock],
  ];
  if (isAdmin()) items.push(['team', 'Team', ICONS.users]);
  return items;
}

function renderShell() {
  if ($('#main')) return;
  const links = (cls) => navLinks().map(([k, label, icon]) =>
    `<a class="nav-item ${cls}" data-page="${k}" href="#/${k}"><span class="badge-dot" data-badge="${k}">${icon}</span><span>${label}</span></a>`).join('');
  app.innerHTML = `
  <div class="shell">
    <aside class="sidebar">
      <div class="logo"><img src="icon.svg" alt="">Radiologytrack</div>
      ${links('')}
      <div class="spacer"></div>
      <div class="meta-line" style="padding:0 12px">Signed in as<br><b>${esc(displayName())}</b> · ${ROLES[state.profile.role]}</div>
    </aside>
    <div>
      <header class="topbar">
        <div class="logo"><img src="icon.svg" alt="">Radiologytrack</div>
        <button class="avatar" id="avatar" aria-label="Account">${esc(initials(displayName()))}</button>
      </header>
      <main id="main"></main>
    </div>
    <nav class="bottom-nav">${navLinks().slice(0, 4).map(([k, label, icon]) =>
      `<a class="nav-item" data-page="${k}" href="#/${k}"><span class="badge-dot">${icon}</span><span>${label}</span></a>`).join('')}
      <button class="nav-item more-btn" id="more-btn" data-page="more"><span class="badge-dot" data-badge="more">${ICONS.more}</span><span>More</span></button></nav>
  </div>`;
  $('#avatar').addEventListener('click', toggleMenu);
  $('#more-btn').addEventListener('click', openMore);
  updatePendingBadge();
}

function toggleMenu(ev) {
  ev?.stopPropagation();
  const existing = $('.menu');
  if (existing) { existing.remove(); return; }
  const m = document.createElement('div');
  m.className = 'menu';
  m.innerHTML = `
    <div class="who"><b>${esc(displayName())}</b><small>${esc(state.user.email)}</small><small>${ROLES[state.profile.role]}</small></div>
    <button data-act="apps">All apps</button>
    <button data-act="name">Change display name</button>
    <button data-act="pdf">Export PDF report</button>
    <button data-act="csv">Export checklist (CSV)</button>
    <button data-act="out">Sign out</button>`;
  document.body.appendChild(m);
  m.addEventListener('click', async (e) => {
    const act = e.target.dataset.act;
    if (!act) return;
    m.remove();
    if (act === 'out') signOut(auth);
    if (act === 'apps') location.hash = '#/apps';
    if (act === 'csv') exportCsv();
    if (act === 'pdf') exportPdf();
    if (act === 'name') {
      const n = prompt('Your name as it should appear on checks and comments', displayName());
      if (n && n.trim()) { await updateDoc(doc(db, 'rt_users', state.user.uid), { name: n.trim() }); toast('Name updated'); location.reload(); }
    }
  });
  setTimeout(() => document.addEventListener('click', function close(e) { if (!m.contains(e.target)) { m.remove(); document.removeEventListener('click', close); } }), 0);
}

function updatePendingBadge() {
  const n = state.users.filter((u) => u.role === 'pending').length;
  document.querySelectorAll('[data-badge="team"], [data-badge="more"]').forEach((el) => { if (n) el.dataset.count = n; else delete el.dataset.count; });
}

let lastRouteKey = '';
function route(dataChanged = false) {
  if (!state.profile || !['admin', 'editor', 'viewer'].includes(state.profile.role)) return;
  renderShell();
  const { page, arg } = currentRoute();
  const navPage = page === 'area' ? 'home' : page;
  if (page !== 'hics' || !arg) hics.unmount();
  if (page !== 'rota') rota.stop();
  document.querySelectorAll('.nav-item').forEach((a) => a.classList.toggle('active', a.dataset.page === navPage
    || (a.dataset.page === 'more' && !navLinks().slice(0, 4).some(([k]) => k === navPage))));
  const main = $('#main');
  const key = page + '|' + arg;
  // Keep scroll + search focus when only data changed on the checklist page.
  const keepScroll = dataChanged && key === lastRouteKey;
  // The HICS sheet updates itself field by field, so a data change elsewhere must not redraw it.
  if (page === 'hics' && arg && keepScroll) return;
  if (page === 'rota' && !state.rota.checked) { main.innerHTML = '<div class="boot" style="min-height:40vh"><div class="spinner"></div></div>'; return; }
  if (page === 'rota' && state.rota.member) { if (!(keepScroll && rota.isMounted(main))) { rota.mount(main); window.scrollTo(0, 0); } return; }
  const y = window.scrollY;
  lastRouteKey = key;
  if (page === 'apps') main.innerHTML = viewApps();
  else if (page === 'hics') { if (arg) hics.mount(main, arg); else main.innerHTML = hics.viewList(); }
  else if (page === 'home') main.innerHTML = viewHome();
  else if (page === 'checklist') { viewChecklist(main, keepScroll); }
  else if (page === 'problems') main.innerHTML = viewProblems();
  else if (page === 'activity') main.innerHTML = viewActivity();
  else if (page === 'risks') main.innerHTML = viewRisks();
  else if (page === 'team' && isAdmin()) main.innerHTML = viewTeam();
  else if (page === 'equipment') main.innerHTML = viewEquipment();
  else if (page === 'area') { main.innerHTML = viewArea(arg); bindArea(main, arg); }
  else if (page === 'policies') main.innerHTML = viewPolicies();
  else if (page === 'standards') main.innerHTML = viewStandards();
  else if (page === 'updates') main.innerHTML = viewUpdates();
  else { location.hash = '#/apps'; return; }
  bindCommon(main);
  if (keepScroll) window.scrollTo(0, y); else if (!dataChanged) window.scrollTo(0, 0);
  if (page !== 'checklist' || !keepScroll) {
    const openId = sessionStorage.getItem('openItem');
    if (openId && $('#sheet-root').childElementCount === 0) openItem(openId);
  }
}

function bindCommon(root) {
  root.querySelectorAll('[data-item]').forEach((el) => el.addEventListener('click', () => openItem(el.dataset.item)));
  root.querySelectorAll('[data-area]').forEach((el) => el.addEventListener('click', () => {
    state.filters = { q: '', area: el.dataset.area, status: el.dataset.status || 'All', level: el.dataset.level || 'All', risk: 'All', domain: 'All' };
    location.hash = '#/checklist';
  }));
  $('#import-btn', root)?.addEventListener('click', importSeed);
  root.querySelectorAll('[data-role]').forEach((sel) => sel.addEventListener('change', async () => {
    try { await updateDoc(doc(db, 'rt_users', sel.dataset.role), { role: sel.value }); toast('Role updated'); }
    catch (e) { toast(friendlyError(e)); }
  }));
  $('#csv-btn', root)?.addEventListener('click', exportCsv);
  $('#show-deleted', root)?.addEventListener('click', () => { state.showDeleted = !state.showDeleted; route(); });
  $('#add-item', root)?.addEventListener('click', () => openItemEditor(null, state.filters.area !== 'All' ? state.filters.area : undefined));
  $('#sync-rota', root)?.addEventListener('click', () => { rotaSynced = false; syncRotaStaff(false); });
  root.querySelectorAll('[data-domain]').forEach((el) => el.addEventListener('click', () => { state.filters = { q: '', area: 'All', status: 'All', level: 'All', risk: 'All', domain: el.dataset.domain }; location.hash = '#/checklist'; }));
  root.querySelectorAll('[data-qs]').forEach((el) => el.addEventListener('click', () => { state.filters = { q: '', area: 'All', status: el.dataset.qs, level: 'All', risk: 'All', domain: 'All' }; }));
  root.querySelectorAll('[data-restore]').forEach((el) => el.addEventListener('click', () => restoreItem(el.dataset.restore)));
  $('#pdf-btn', root)?.addEventListener('click', exportPdf);
  $('#sync-btn', root)?.addEventListener('click', syncSeed);
  root.querySelectorAll('[data-eq]').forEach((el) => el.addEventListener('click', () => openEquipment(el.dataset.eq)));
  root.querySelectorAll('[data-pol]').forEach((el) => el.addEventListener('click', () => openPolicy(el.dataset.pol)));
  root.querySelectorAll('[data-tr]').forEach((el) => el.addEventListener('click', () => openTraining(el.dataset.tr)));
  $('#new-eq', root)?.addEventListener('click', () => openEquipment(null));
  root.querySelectorAll('[data-acc]').forEach((el) => el.addEventListener('click', () => openEquipment(el.dataset.acc)));
  $('#add-area', root)?.addEventListener('click', openAreaCreator);
  root.querySelectorAll('[data-href]').forEach((el) => { el.addEventListener('click', () => { location.hash = el.dataset.href; }); el.addEventListener('keydown', (e) => { if (e.key === 'Enter') location.hash = el.dataset.href; }); });
  root.querySelectorAll('#add-upd, #add-upd-home').forEach((el) => el.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openUpdate(null); }));
  root.querySelectorAll('[data-upd]').forEach((el) => el.addEventListener('click', () => openUpdate(el.dataset.upd)));
  root.querySelectorAll('[data-updf]').forEach((el) => el.addEventListener('click', () => { state.updFilter = el.dataset.updf; route(true); }));
  $('#upd-person', root)?.addEventListener('change', (e) => { state.updFilter = e.target.value ? 'person:' + e.target.value : 'all'; route(true); });
  $('#copy-summary', root)?.addEventListener('click', shareSummary);
  root.querySelectorAll('[data-upd-done]').forEach((el) => el.addEventListener('click', (e) => { e.stopPropagation(); setUpdateStatus(el.dataset.updDone, 'Done'); }));
  $('#new-std', root)?.addEventListener('click', openStandardsImport);
  root.querySelectorAll('[data-std]').forEach((el) => el.addEventListener('click', () => openStandard(el.dataset.std)));
  $('#new-acc', root)?.addEventListener('click', () => openEquipment(null, { kind: 'Accessory' }));
  $('#new-pol', root)?.addEventListener('click', () => openPolicy(null));
  $('#new-tr', root)?.addEventListener('click', () => openTraining(null));
  root.querySelectorAll('[data-eqtab]').forEach((el) => el.addEventListener('click', () => { state.eqTab = el.dataset.eqtab; route(true); }));
  root.querySelectorAll('[data-polf]').forEach((el) => el.addEventListener('click', () => { state.polFilter = el.dataset.polf; route(true); }));
  $('#risk-load-btn', root)?.addEventListener('click', loadRiskData);
  $('#new-finding', root)?.addEventListener('click', () => openFinding(null));
  root.querySelectorAll('[data-finding]').forEach((el) => el.addEventListener('click', () => openFinding(el.dataset.finding)));
  root.querySelectorAll('[data-cell]').forEach((el) => el.addEventListener('click', () => {
    const [l, i] = el.dataset.cell.split(',').map(Number);
    state.riskCell = state.riskCell && state.riskCell.l === l && state.riskCell.i === i ? null : { l, i };
    route(true);
    $('#cell-list')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
  root.querySelectorAll('[data-band]').forEach((el) => el.addEventListener('click', () => {
    state.filters = { q: '', area: 'All', status: 'All', level: 'All', risk: el.dataset.band, domain: 'All' };
    location.hash = '#/checklist';
  }));
}

/* ---------- Stats ---------- */
function stats(items) {
  const s = { total: items.length, must: 0, mustDone: 0, done: 0, ready: 0, na: 0, problem: 0, notChecked: 0, mustProblem: 0 };
  for (const i of items) {
    const done = DONE.has(i.status);
    if (i.level === 'Must') { s.must++; if (done) s.mustDone++; if (i.status === 'Problem') s.mustProblem++; }
    if (done) s.done++;
    if (i.status === 'Ready') s.ready++;
    if (i.status === 'Not needed') s.na++;
    if (i.status === 'Problem') s.problem++;
    if (i.status === 'Not checked') s.notChecked++;
  }
  return s;
}
function areas() {
  const m = new Map();
  for (const i of state.items) { if (!m.has(i.area)) m.set(i.area, []); m.get(i.area).push(i); }
  customAreas().forEach((a) => { if (!m.has(a)) m.set(a, []); });
  return [...m.entries()];
}
const customAreas = () => state.rooms.filter((r) => r.custom && r.area && !r.removed).sort((a, b) => tsMs(a.createdAt) - tsMs(b.createdAt)).map((r) => r.area);
const allAreaNames = (extra) => [...new Set([...state.allItems.map((i) => i.area), ...customAreas(), ...(extra ? [extra] : [])])];
function bar(s) {
  const w = (n) => (s.total ? (100 * n) / s.total : 0);
  return `<div class="bar"><i class="r" style="width:${w(s.ready)}%"></i><i class="n" style="width:${w(s.na)}%"></i><i class="p" style="width:${w(s.problem)}%"></i></div>`;
}

/* ---------- Views ---------- */
/* ---------- Apps (mini apps inside Radiologytrack) ---------- */
function rotaTile() {
  return `<a class="app-tile rota" href="#/rota">
    <span class="app-ic">${ICONS.calendar}</span>
    <span class="app-body"><b>Duty rota</b><small>Who is posted where today, your own duties for the month, and the full month rota. Supervisors edit it in the Rota app.</small></span>
    <span class="app-go">Open</span></a>`;
}
function viewApps() {
  const s = state.itemsLoaded && state.items.length ? stats(state.items) : null;
  const hm = hics.sheetMeta[hics.sheets[0].id];
  const hc = hm?.counts;
  return `
  <div class="page-head"><div><h1>Apps</h1><p>Everything your login can open</p></div></div>
  <div class="apps-grid">
    <a class="app-tile ready" href="#/home">
      <span class="app-ic">${ICONS.list}</span>
      <span class="app-body"><b>Readiness checklist</b><small>Rooms, equipment, policies, risks and daily updates for opening the new department.</small>
        ${s ? `<span class="bar"><span style="width:${pct(s.mustDone, s.must)}%"></span></span><small>${s.mustDone} of ${s.must} must-have items ready</small>` : ''}</span>
      <span class="app-go">Open</span></a>
    <a class="app-tile hics" href="#/hics">
      <span class="app-ic">${ICONS.clipboard}</span>
      <span class="app-body"><b>HICS assessment</b><small>Score the HICS team's relocation assessment sheets with status, evidence and comments.</small>
        ${hc ? `<span class="bar"><span style="width:${hc.pct || 0}%"></span></span><small>${hc.Met} of ${hc.total - hc['N/A']} checks met · ${hc.pct ?? 0}% complete</small>` : ''}</span>
      <span class="app-go">Open</span></a>
    ${state.rota.member ? rotaTile() : `<div class="app-tile off">
      <span class="app-ic">${ICONS.calendar}</span>
      <span class="app-body"><b>Duty rota</b><small>${state.rota.checked ? 'This login is not on the Duty rota yet. Ask a rota supervisor to add your email on the rota Staff page.' : 'Checking your rota access…'}</small></span></div>`}
  </div>`;
}

function viewHome() {
  if (!state.itemsLoaded) return '<div class="boot" style="min-height:40vh"><div class="spinner"></div></div>';
  if (!state.items.length) {
    return `<div class="page-head"><div><h1>Overview</h1></div></div>
    <div class="card empty"><div class="big">📋</div><p>The checklist is empty.</p>
    ${isAdmin() ? `<p>Load the 606 readiness items (and Dr Aymen's 17 Dec checks) to get started.</p><button class="btn primary" id="import-btn">Load checklist</button>` : '<p>Ask an admin to load the checklist.</p>'}</div>`;
  }
  const s = stats(state.items);
  const p = pct(s.mustDone, s.must);
  const go = s.mustDone === s.must && s.must > 0;
  const recentProblems = state.items.filter((i) => i.status === 'Problem').slice(0, 5);
  const hour = new Date().getHours();
  const greet = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  return `
  <section class="hero-xl ${go ? 'go' : ''}">
    <div class="hero-top">
      <div><div class="hero-kicker">${greet}, ${esc(displayName().split(' ')[0])}</div>
        <h1>${go ? 'The department is ready to open' : 'Department readiness'}</h1>
        <p>${s.mustDone} of ${s.must} must-have items ready${s.mustProblem ? ` · ${s.mustProblem} must-have problem${s.mustProblem > 1 ? 's' : ''}` : ''}</p></div>
      <div class="ring big" style="--p:${p}"><span>${p}<small>%</small></span></div>
    </div>
    <div class="hero-stats">
      <a href="#/checklist" data-qs="Ready"><b>${s.ready}</b><span>Ready</span></a>
      <a href="#/problems"><b>${s.problem}</b><span>Problems</span></a>
      <a href="#/checklist" data-qs="Not checked"><b>${s.notChecked}</b><span>To check</span></a>
      <a href="#/checklist"><b>${pct(s.done, s.total)}%</b><span>All items</span></a>
    </div>
    <div class="hero-actions"><button class="btn glass" id="pdf-btn">${ICONS.download} PDF report</button><button class="btn glass" id="csv-btn">CSV</button></div>
  </section>
  ${updatesTile()}
  ${updateNotice()}
  <div class="section-title">Areas${isAdmin() ? '<button class="btn small" id="add-area" style="margin-left:auto">+ Room or area</button>' : ''}</div>
  <div class="grid areas">
    ${areas().map(([area, its]) => areaCard(area, its)).join('')}
  </div>
  ${domainSection()}
  ${recentProblems.length ? `<div class="section-title">Open problems</div>${recentProblems.map(itemRow).join('')}
    ${s.problem > 5 ? `<a class="btn small" href="#/problems">See all ${s.problem} problems</a>` : ''}` : ''}
  ${effortSection()}
  ${riskSummaryCard()}`;
}

const AREA_STYLE = [
  [/^CT/, 'CT', '#0ea5e9'], [/^MRI/, 'MR', '#8b5cf6'], [/^X-ray/, 'XR', '#14b8a6'], [/^Mobile/, 'MX', '#06b6d4'],
  [/^Ultrasound/, 'US', '#f59e0b'], [/^Mammo/, 'MG', '#ec4899'], [/^Bone|DEXA/, 'DX', '#84cc16'], [/^Crash/, '✚', '#ef4444'], [/^Department/, '🏥', '#6366f1'],
];
function areaBadge(area) {
  const m = AREA_STYLE.find(([re]) => re.test(area));
  const [abbr, color] = m ? [m[1], m[2]] : [area.slice(0, 2).toUpperCase(), '#64748b'];
  const num = (area.match(/\d+$/) || [''])[0];
  return `<span class="area-badge" style="--ac:${color}">${abbr}${num ? `<sub>${num}</sub>` : ''}</span>`;
}
function areaCard(area, its) {
  const a = stats(its);
  const ap = pct(a.mustDone, a.must);
  const nNotes = state.notes.filter((n) => n.area === area).length;
  return `<a class="card area-card" href="#/area/${encodeURIComponent(area)}">
    <div class="ac-top">${areaBadge(area)}<div class="ac-title"><h3>${esc(area)}</h3>
      <div class="meta"><span>${a.mustDone}/${a.must} must-haves</span>${a.problem ? `<span class="warn-txt">${a.problem} problem${a.problem > 1 ? 's' : ''}</span>` : ''}</div></div>
      <div class="ring small ${ap === 100 ? 'done' : ''}" style="--p:${ap}"><span>${ap}%</span></div></div>
    ${bar(a)}
    <div class="meta ac-foot"><span>${a.notChecked} to check</span><span>💬 ${nNotes} note${nNotes === 1 ? '' : 's'}</span></div>
  </a>`;
}

function itemRow(i) {
  return `<div class="item ${stCls(i.status)}" data-item="${esc(i.id)}" role="button" tabindex="0">
    <span class="dot"></span>
    <span class="body"><span class="title">${esc(i.item)}</span>
      <span class="sub"><span>${esc(i.id)}</span><span class="tag ${i.level === 'Must' ? 'must' : 'should'}">${esc(i.level)}</span>
      <span class="tag dom" style="--dc:${domainColor(domainOf(i))}">${esc(domainOf(i))}</span>${(i.standards || []).map((c) => `<span class="tag std">${esc(c)}</span>`).join('')}<span class="tag status">${esc(i.status)}</span>${itemOpen(i) ? riskChip(itemScore(i)) : ''}${i.checked_by ? `<span>${esc(i.checked_by)} · ${esc(i.date_checked || '')}</span>` : ''}
      ${i.status === 'Problem' && i.fix_owner ? `<span>Fix: ${esc(i.fix_owner)}${i.fix_due ? ' by ' + esc(fmtDate(i.fix_due)) : ''}</span>` : ''}</span>
    </span>${canEdit() ? `<span class="qa">
      <button class="qa-btn ok ${i.status === 'Ready' ? 'on' : ''}" data-quick="Ready" data-qid="${esc(i.id)}" aria-label="${i.status === 'Ready' ? 'Undo ready' : 'Mark ready'}" title="${i.status === 'Ready' ? 'Ready (tap to undo)' : 'Mark ready'}">✓</button>
      <button class="qa-btn bad ${i.status === 'Problem' ? 'on' : ''}" data-quick="Problem" data-qid="${esc(i.id)}" aria-label="Mark problem" title="Mark problem">!</button></span>` : ''}</div>`;
}

function filtered() {
  const f = state.filters;
  const q = f.q.trim().toLowerCase();
  return state.items.filter((i) =>
    (f.area === 'All' || i.area === f.area) &&
    (f.status === 'All' || i.status === f.status) &&
    (f.level === 'All' || i.level === f.level) &&
    (f.risk === 'All' || (itemOpen(i) && band(itemScore(i)) === f.risk)) &&
    (!f.domain || f.domain === 'All' || domainOf(i) === f.domain) &&
    (!f.std || f.std === 'All' || (f.std === 'None' ? !(i.standards || []).length : (i.standards || []).includes(f.std))) &&
    (!q || `${i.id} ${i.item} ${i.expected} ${i.category} ${i.checked_by || ''} ${i.fix_owner || ''} ${i.risk || ''} ${i.dept || ''} ${domainOf(i)} ${(i.standards || []).join(' ')}`.toLowerCase().includes(q)));
}

function viewChecklist(main, keep) {
  if (!state.itemsLoaded) { main.innerHTML = '<div class="boot" style="min-height:40vh"><div class="spinner"></div></div>'; return; }
  const f = state.filters;
  const areaNames = ['All', ...areas().map(([a]) => a)];
  if (state.showDeleted && isAdmin()) {
    main.innerHTML = `<div class="page-head"><div><h1>Deleted items</h1><p>Removed from the checklist and the figures, kept for the record</p></div>
      <button class="btn small" id="show-deleted">Back to checklist</button></div>
      ${state.deletedItems.length ? state.deletedItems.map((i) => `<div class="item st-Not-checked"><span class="dot"></span><span class="body"><span class="title">${esc(i.item)}</span>
        <span class="sub"><span>${esc(i.id)} · ${esc(i.area)}</span><span>Deleted by ${esc(i.deletedBy || '')} ${esc(fmtTime(i.deletedAt))}</span></span></span>
        <button class="btn small" data-restore="${esc(i.id)}">Restore</button></div>`).join('') : '<div class="card empty">No deleted items.</div>'}`;
    return;
  }
  if (!keep || !$('#cl-list')) {
    main.innerHTML = `
    <div class="page-head"><div><h1>Checklist</h1><p>${canEdit() ? 'Tap ✓ to mark ready, ! for a problem, or the item for details' : 'Tap an item to see its details'}</p></div>
      ${isAdmin() ? `<div style="display:flex;gap:8px"><button class="btn small" id="show-deleted">${state.showDeleted ? 'Back to checklist' : `Deleted items (${state.deletedItems.length})`}</button><button class="btn small primary" id="add-item">+ Item</button></div>` : ''}</div>
    <div class="toolbar">
      <div class="search">${ICONS.search}<input class="input" id="q" placeholder="Search items, IDs, names…" value="${esc(f.q)}" autocomplete="off"></div>
      <div class="chips" id="status-chips">${['All', ...STATUSES].map((s) => `<button class="chip ${f.status === s ? 'on' : ''}" data-s="${esc(s)}">${esc(s)}</button>`).join('')}</div>
      <div class="filters-row">
        <select class="input" id="f-domain">${['All', ...DOMAINS].map((d) => `<option value="${esc(d)}" ${(f.domain || 'All') === d ? 'selected' : ''}>${d === 'All' ? 'All domains' : esc(d)}</option>`).join('')}</select>
        ${state.standards.length ? `<select class="input" id="f-std"><option value="All">Any standard</option><option value="None" ${f.std === 'None' ? 'selected' : ''}>Not linked to a standard</option>${state.standards.map((x) => `<option value="${esc(x.code)}" ${f.std === x.code ? 'selected' : ''}>${esc(x.code)} · ${esc((x.title || '').slice(0, 50))}</option>`).join('')}</select>` : ''}
        <select class="input" id="f-area">${areaNames.map((a) => `<option value="${esc(a)}" ${f.area === a ? 'selected' : ''}>${a === 'All' ? 'All areas' : esc(a)}</option>`).join('')}</select>
        <select class="input" id="f-risk">${['All', ...BANDS].map((b) => `<option value="${b}" ${f.risk === b ? 'selected' : ''}>${b === 'All' ? 'Any risk level' : b + ' risk (open)'}</option>`).join('')}</select>
        <select class="input" id="f-level">${['All', 'Must', 'Should'].map((l) => `<option value="${l}" ${f.level === l ? 'selected' : ''}>${l === 'All' ? 'Must + Should' : l + ' only'}</option>`).join('')}</select>
      </div>
    </div>
    <div id="area-notes"></div>
    <div class="count-line" id="cl-count"></div>
    <div id="cl-list"></div>`;
    $('#q').addEventListener('input', (e) => { f.q = e.target.value; drawList(); });
    $('#status-chips').addEventListener('click', (e) => {
      const s = e.target.dataset.s; if (!s) return;
      f.status = s; main.querySelectorAll('#status-chips .chip').forEach((c) => c.classList.toggle('on', c.dataset.s === s)); drawList();
    });
    $('#f-area').addEventListener('change', (e) => { f.area = e.target.value; drawList(); });
    $('#f-level').addEventListener('change', (e) => { f.level = e.target.value; drawList(); });
    $('#f-domain').addEventListener('change', (e) => { f.domain = e.target.value; drawList(); });
    $('#f-std')?.addEventListener('change', (e) => { f.std = e.target.value; drawList(); });
    $('#f-risk').addEventListener('change', (e) => { f.risk = e.target.value; drawList(); });
    $('#f-area').addEventListener('change', () => drawAreaNotes());
  }
  drawList();
  drawAreaNotes();
}

function drawList() {
  const list = $('#cl-list');
  if (!list) return;
  const rows = filtered();
  $('#cl-count').innerHTML = `<span>${rows.length} item${rows.length === 1 ? '' : 's'}</span>`;
  if (!rows.length) { list.innerHTML = '<div class="empty"><div class="big">🔍</div>No items match these filters.</div>'; return; }
  const groups = new Map();
  for (const i of rows) { const k = `${i.area} · ${i.category}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); }
  list.innerHTML = [...groups.entries()].map(([k, its]) => {
    const s = stats(its);
    return `<div class="group-title"><span>${esc(k)}</span><span>${s.done}/${s.total}</span></div>${its.map(itemRow).join('')}`;
  }).join('');
  list.querySelectorAll('[data-item]').forEach((el) => el.addEventListener('click', () => openItem(el.dataset.item)));
}

function viewProblems() {
  const probs = state.items.filter((i) => i.status === 'Problem');
  const unchecked = state.items.filter((i) => i.level === 'Must' && i.status === 'Not checked');
  return `
  <div class="page-head"><div><h1>Problems</h1><p>Items that need a fix before opening</p></div></div>
  ${probs.length ? probs.map(itemRow).join('') : '<div class="card empty"><div class="big">✅</div>No open problems.</div>'}
  <div class="section-title">Must-have items not checked yet (${unchecked.length})</div>
  ${unchecked.length ? `<div class="grid areas">${areas().map(([a, its]) => {
    const n = its.filter((i) => i.level === 'Must' && i.status === 'Not checked').length;
    return n ? `<button class="card area-card" data-area="${esc(a)}" data-status="Not checked" data-level="Must"><div class="top"><h3>${esc(a)}</h3><span class="pct">${n}</span></div><div class="meta">must-have items still to check</div></button>` : '';
  }).join('')}</div>` : '<div class="card empty">All must-have items have been checked.</div>'}`;
}

function viewActivity() {
  const rows = state.activity;
  return `
  <div class="page-head"><div><h1>Activity</h1><p>Latest updates by the team</p></div></div>
  <div class="card">${rows.length ? rows.map((a) => `
    <div class="list-row" ${a.itemId ? `data-item="${esc(a.itemId)}" style="cursor:pointer"` : ''}>
      <div class="avatar" style="flex:none">${esc(initials(a.name))}</div>
      <div class="grow"><div class="name">${esc(a.name)} <span style="font-weight:400">${esc(a.text)}</span></div>
      <div class="small">${esc(a.itemId || '')}${a.itemTitle ? ' · ' + esc(a.itemTitle) : ''}</div></div>
      <div class="small" style="text-align:right;flex:none">${esc(fmtTime(a.at))}</div>
    </div>`).join('') : '<div class="empty">No activity yet.</div>'}</div>`;
}

function viewTeam() {
  const order = { pending: 0, admin: 1, editor: 2, viewer: 3, disabled: 4 };
  const users = [...state.users].sort((a, b) => (order[a.role] ?? 9) - (order[b.role] ?? 9) || (a.name || '').localeCompare(b.name || ''));
  const pending = users.filter((u) => u.role === 'pending').length;
  return `
  <div class="page-head"><div><h1>Team</h1><p>Approve people and set what they can do</p></div></div>
  ${pending ? `<div class="notice">${pending} ${pending > 1 ? 'people are' : 'person is'} waiting for approval. Set their role to Editor or Viewer.</div>` : ''}
  <div class="card" style="margin-bottom:12px"><div class="small meta-line">
    <b>Admin</b>: everything, including approving people. <b>Editor</b>: update statuses, owners and comments. <b>Viewer</b>: read only.
    New people sign up at this same web address using <i>Request access</i>.</div></div>
  <div class="card" style="margin-bottom:12px"><div class="list-row"><div class="grow"><div class="name">Staff from the Duty rota</div>
    <div class="small">${rotaNames().length} active staff available for training records. Synced automatically when you open the app.</div></div>
    <button class="btn small" id="sync-rota">Sync now</button></div></div>
  <div class="card">${users.map((u) => `
    <div class="list-row">
      <div class="avatar" style="flex:none">${esc(initials(u.name))}</div>
      <div class="grow"><div class="name">${esc(u.name)}${u.uid === state.user.uid ? ' (you)' : ''}</div><div class="small">${esc(u.email)}</div></div>
      <select class="input" style="width:auto;padding:8px 10px" data-role="${esc(u.uid)}" ${u.uid === state.user.uid ? 'disabled' : ''}>
        ${['pending', 'viewer', 'editor', 'admin', 'disabled'].map((r) => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${r === 'pending' ? 'Pending' : r === 'disabled' ? 'No access' : ROLES[r]}</option>`).join('')}
      </select>
    </div>`).join('')}</div>`;
}

/* ---------- Item sheet ---------- */
let commentUnsub = null;
function closeSheet() {
  $('#sheet-root').innerHTML = '';
  sessionStorage.removeItem('openItem');
  openFindingId = null;
  openSheetRefresh = null;
  if (commentUnsub) { commentUnsub(); commentUnsub = null; }
  document.body.style.overflow = '';
}

function openItem(id) {
  const it = state.items.find((i) => i.id === id);
  if (!it) return;
  sessionStorage.setItem('openItem', id);
  const editable = canEdit();
  const root = $('#sheet-root');
  document.body.style.overflow = 'hidden';
  root.innerHTML = `
  <div class="sheet-backdrop"></div>
  <div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(it.item)}">
    <div class="grab"></div>
    <div class="sheet-head">
      <div><div class="meta-line">${esc(it.id)} · ${esc(it.area)} · ${esc(it.category)}${it.source ? ` · from the ${esc(it.source.toLowerCase())}` : ''} <span class="tag dom" style="--dc:${domainColor(domainOf(it))}">${esc(domainOf(it))}</span> <span class="tag ${it.level === 'Must' ? 'must' : 'should'}">${esc(it.level)}</span></div>
      <h2>${esc(it.item)}</h2>
      ${isAdmin() ? `<div class="sheet-actions"><button class="btn small" id="it-edit">✏️ Edit item</button><button class="btn small danger" id="it-del">Delete</button></div>` : ''}</div>
      <button class="close" aria-label="Close">✕</button>
    </div>
    <div class="expected"><b>What ready looks like</b>${esc(it.expected)}</div>
    ${(it.standards || []).length ? `<div class="meta-line" style="margin:-4px 0 10px">OHAS standards: ${it.standards.map((c) => `<a href="#/standards" data-std-link="${esc(c)}" class="tag std">${esc(c)}</a>`).join(' ')}</div>` : ''}
    ${it.risk ? `<div class="expected risk-box risk-${band(itemScore(it))}"><b>Possible risk if not met</b>${esc(it.risk)}</div>` : ''}
    <div class="risk-grid">
      <div class="field"><label for="imp">Impact</label><select class="input" id="imp" ${editable ? '' : 'disabled'}>${[1, 2, 3, 4, 5].map((n) => `<option value="${n}" ${itemImpact(it) === n ? 'selected' : ''}>${n} · ${IMPACT[n]}</option>`).join('')}</select></div>
      <div class="field"><label for="lik" id="lik-label">Likelihood${it.likelihood ? '' : ' (from status)'}</label><select class="input" id="lik" ${editable ? '' : 'disabled'}>${[1, 2, 3, 4, 5].map((n) => `<option value="${n}" ${itemLik(it) === n ? 'selected' : ''}>${n} · ${LIKELIHOOD[n]}</option>`).join('')}</select></div>
      <div class="field"><label>Risk score</label><div id="score-box" class="score-box">${itemOpen(it) ? riskChip(itemScore(it)) : '<span class="tag status st-Ready">Closed</span>'}</div></div>
    </div>
    <div class="field"><label for="dept">Suggested department to follow up</label>
      <div class="dept-row"><input class="input" id="dept" list="dept-list" value="${esc(it.dept || '')}" ${editable ? '' : 'disabled'} placeholder="e.g. Biomedical Engineering">
      ${editable ? '<button class="btn small" id="save-dept">Save</button>' : ''}</div>
      ${deptDatalist()}</div>
    <div class="field"><label>Status</label>
      <div class="seg">${STATUSES.map((s) => `<button class="${stCls(s)} ${it.status === s ? 'on' : ''}" data-st="${esc(s)}" ${editable ? '' : 'disabled'}>${esc(s)}</button>`).join('')}</div>
    </div>
    <div class="meta-line" id="checked-line">${it.checked_by ? `Last checked by <b>${esc(it.checked_by)}</b> on ${esc(it.date_checked || '')}` : 'Not checked yet'}</div>
    <div id="fix-box" class="${it.status === 'Problem' ? '' : 'hidden'}" style="margin-top:14px">
      <div class="two">
        <div class="field"><label for="fix-owner">Who fixes it</label><input class="input" id="fix-owner" value="${esc(it.fix_owner || '')}" ${editable ? '' : 'disabled'} placeholder="e.g. Biomedical"></div>
        <div class="field"><label for="fix-due">Fix due</label><input class="input" id="fix-due" type="date" value="${esc(/^\d{4}-\d{2}-\d{2}$/.test(it.fix_due || '') ? it.fix_due : '')}" ${editable ? '' : 'disabled'}></div>
      </div>
      ${it.fix_due && !/^\d{4}-\d{2}-\d{2}$/.test(it.fix_due) ? `<div class="meta-line">Recorded due: ${esc(it.fix_due)}</div>` : ''}
      ${editable ? '<button class="btn small" id="save-fix">Save fix details</button>' : ''}
    </div>
    <div class="section-title" style="margin-top:18px">Comments</div>
    <div class="comments" id="comments"><div class="meta-line">Loading…</div></div>
    ${editable ? `<form class="comment-form" id="comment-form"><textarea class="input" id="comment-text" placeholder="Add a comment" rows="1"></textarea><button class="btn primary" type="submit">Post</button></form>` : ''}
    <details class="history-box" id="hist-box"><summary>🕘 Change history</summary><div id="hist-list" class="timeline"><div class="meta-line">Loading…</div></div></details>
  </div>`;
  root.querySelector('.sheet-backdrop').addEventListener('click', closeSheet);
  root.querySelector('.close').addEventListener('click', closeSheet);
  $('#it-edit')?.addEventListener('click', () => openItemEditor(it.id));
  $('#it-del')?.addEventListener('click', () => deleteItem(it));
  $('#hist-box').addEventListener('toggle', (e) => { if (e.target.open) loadItemHistory(it); }, { once: true });
  document.addEventListener('keydown', function onEsc(e) { if (e.key === 'Escape') { closeSheet(); document.removeEventListener('keydown', onEsc); } });

  if (editable) {
    root.querySelectorAll('[data-st]').forEach((b) => b.addEventListener('click', () => setStatus(it, b.dataset.st)));
    $('#imp').addEventListener('change', (e) => saveRisk(it, { impact: Number(e.target.value) }));
    $('#lik').addEventListener('change', (e) => saveRisk(it, { likelihood: Number(e.target.value) }));
    $('#save-dept').addEventListener('click', () => saveRisk(it, { dept: $('#dept').value.trim() || null }, 'set follow-up department to ' + ($('#dept').value.trim() || 'none')));
    $('#save-fix')?.addEventListener('click', () => saveFix(it));
    $('#comment-form').addEventListener('submit', (e) => { e.preventDefault(); addComment(it); });
  }

  commentUnsub = onSnapshot(query(collection(db, 'rt_items', id, 'comments'), orderBy('createdAt', 'asc')), (snap) => {
    const box = $('#comments');
    if (!box) return;
    const cs = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    box.innerHTML = cs.length ? cs.map((c) => `<div class="comment"><div class="who">${esc(c.author)} · ${esc(c.createdLabel || fmtTime(c.createdAt))}
      ${isAdmin() ? `<button class="link-btn" style="float:right;font-size:12px;color:var(--muted)" data-del="${esc(c.id)}">Delete</button>` : ''}</div>${esc(c.text)}</div>`).join('')
      : '<div class="meta-line">No comments yet.</div>';
    box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Delete this comment?')) return;
      try { await deleteDoc(doc(db, 'rt_items', id, 'comments', b.dataset.del)); } catch (e) { toast(friendlyError(e)); }
    }));
  }, () => { const box = $('#comments'); if (box) box.innerHTML = '<div class="meta-line">Could not load comments.</div>'; });
}

async function logActivity(it, text) {
  try {
    await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), itemId: it.id || null, itemTitle: it.item || null, area: it.area || null, text, at: serverTimestamp() });
  } catch (e) { /* activity is best-effort */ }
}

async function setStatus(it, status) {
  if (status === it.status) return;
  const patch = { status, likelihood: null, updatedAt: serverTimestamp(), updatedBy: state.user.uid };
  if (status === 'Not checked') { patch.checked_by = null; patch.date_checked = null; }
  else { patch.checked_by = displayName(); patch.date_checked = nowStamp(); }
  try {
    await updateDoc(doc(db, 'rt_items', it.id), patch);
    logActivity(it, `set status to ${status}`);
    Object.assign(it, patch);
    document.querySelectorAll('.seg [data-st]').forEach((b) => b.classList.toggle('on', b.dataset.st === status));
    $('#fix-box')?.classList.toggle('hidden', status !== 'Problem');
    updateScoreBox(it);
    if ($('#checked-line')) $('#checked-line').innerHTML = patch.checked_by ? `Last checked by <b>${esc(patch.checked_by)}</b> on ${esc(patch.date_checked)}` : 'Not checked yet';
    toast(`${it.id}: ${status}`);
  } catch (e) { toast(friendlyError(e)); }
}

async function saveFix(it) {
  const owner = $('#fix-owner').value.trim();
  const due = $('#fix-due').value;
  try {
    await updateDoc(doc(db, 'rt_items', it.id), { fix_owner: owner || null, fix_due: due || it.fix_due || null, updatedAt: serverTimestamp(), updatedBy: state.user.uid });
    logActivity(it, `set fix owner to ${owner || 'nobody'}${due ? ', due ' + due : ''}`);
    toast('Fix details saved');
  } catch (e) { toast(friendlyError(e)); }
}

async function addComment(it) {
  const ta = $('#comment-text');
  const text = ta.value.trim();
  if (!text) return;
  ta.disabled = true;
  try {
    await addDoc(collection(db, 'rt_items', it.id, 'comments'), { uid: state.user.uid, author: displayName(), text, createdAt: serverTimestamp() });
    logActivity(it, 'commented');
    ta.value = '';
  } catch (e) { toast(friendlyError(e)); }
  ta.disabled = false;
}

/* ---------- Admin: import + export ---------- */
async function importSeed() {
  const btn = $('#import-btn');
  btn.disabled = true; btn.textContent = 'Loading…';
  try {
    const existing = await getDocs(collection(db, 'rt_items'));
    if (!existing.empty) { toast('Checklist already loaded'); return; }
    const seed = await (await fetch('data/seed.json')).json();
    const ops = [];
    seed.items.forEach((i, n) => ops.push([doc(db, 'rt_items', i.id), { ...i, id: undefined, order: n, updatedAt: serverTimestamp() }]));
    seed.comments.forEach((c) => ops.push([doc(db, 'rt_items', c.item_id, 'comments', 'seed-' + c.comment_id),
      { uid: state.user.uid, author: c.author || 'Unknown', text: c.text, createdLabel: c.created_at, createdAt: serverTimestamp() }]));
    for (let k = 0; k < ops.length; k += 400) {
      const b = writeBatch(db);
      ops.slice(k, k + 400).forEach(([ref, data]) => { delete data.id; b.set(ref, data); });
      await b.commit();
      btn.textContent = `Loading… ${Math.min(k + 400, ops.length)}/${ops.length}`;
    }
    for (const f of seed.findings || []) await setDoc(doc(db, 'rt_risks', f.fid), findingFromSeed(f));
    await seedExtras(seed);
    await setDoc(doc(db, 'rt_meta', 'seed'), { version: SEED_VERSION, at: serverTimestamp() });
    await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), text: `loaded the checklist (${seed.items.length} items)`, at: serverTimestamp() });
    toast(`Loaded ${seed.items.length} items`);
  } catch (e) {
    toast(friendlyError(e));
    btn.disabled = false; btn.textContent = 'Load checklist';
  }
}

function exportCsv() {
  const cols = ['id', 'domain', 'area', 'category', 'level', 'item', 'expected', 'status', 'checked_by', 'date_checked', 'fix_owner', 'fix_due', 'risk', 'impact', 'likelihood', 'risk_score', 'risk_level', 'dept'];
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const row = (i) => ({ ...i, domain: domainOf(i), impact: itemImpact(i), likelihood: itemLik(i), risk_score: itemOpen(i) ? itemScore(i) : '', risk_level: itemOpen(i) ? band(itemScore(i)) : 'Closed' });
  const csv = [cols.join(','), ...state.items.map((i) => { const r = row(i); return cols.map((c) => q(r[c])).join(','); })].join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv' }));
  a.download = `radiology-readiness-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ---------- Risks ---------- */
const DEPTS = ['Biomedical Engineering', 'IT / PACS team', 'IT / PACS team (telecom)', 'Medical Physics & Radiation Protection', 'Facilities & Engineering',
  'Facilities & Engineering (medical gases)', 'Infection Prevention & Control', 'Pharmacy', 'Nursing', 'Supply Chain', 'Radiology Management', 'Radiologists',
  'Quality & Patient Safety', 'Safety & Security', 'Training & Education', 'Housekeeping', 'Occupational Health', 'Hospital administration'];
function deptDatalist() {
  const all = new Set(DEPTS);
  state.items.forEach((i) => i.dept && all.add(i.dept));
  return `<datalist id="dept-list">${[...all].sort().map((d) => `<option value="${esc(d)}">`).join('')}</datalist>`;
}

function riskCounts() {
  const c = { Critical: 0, High: 0, Medium: 0, Low: 0 };
  state.items.filter(itemOpen).forEach((i) => c[band(itemScore(i))]++);
  const f = { Critical: 0, High: 0, Medium: 0, Low: 0 };
  state.findings.filter(findingOpen).forEach((x) => f[band(findingScore(x))]++);
  return { c, f };
}

function riskSummaryCard() {
  const { c, f } = riskCounts();
  const openF = state.findings.filter(findingOpen).length;
  return `<div class="section-title">Open risks</div>
  <div class="grid kpis">
    ${BANDS.map((b) => `<button class="card kpi risk-kpi risk-${b}" data-band="${b}"><div class="label">${b}</div><div class="value">${c[b]}</div><div class="meta-line">checklist items${f[b] ? ` · ${f[b]} finding${f[b] > 1 ? 's' : ''}` : ''}</div></button>`).join('')}
  </div>
  ${openF ? `<a class="btn small" href="#/risks" style="margin-top:10px">${openF} open team finding${openF > 1 ? 's' : ''} · see risk matrix</a>` : ''}`;
}

function viewRisks() {
  if (!state.itemsLoaded) return '<div class="boot" style="min-height:40vh"><div class="spinner"></div></div>';
  const needsData = isAdmin() && state.items.length && (state.items.some((i) => !i.risk) || !state.findings.length);
  const openItems = state.items.filter(itemOpen);
  const openFindings = state.findings.filter(findingOpen);
  const cell = (l, i) => ({
    items: openItems.filter((x) => itemLik(x) === l && itemImpact(x) === i),
    finds: openFindings.filter((x) => (x.likelihood || 3) === l && (x.impact || 3) === i),
  });
  let grid = '<div class="matrix"><div class="mx-ylab">Likelihood</div><div class="mx">';
  for (let l = 5; l >= 1; l--) {
    grid += `<div class="mx-rowlab"><b>${l}</b><span>${LIKELIHOOD[l]}</span></div>`;
    for (let i = 1; i <= 5; i++) {
      const c = cell(l, i);
      const n = c.items.length + c.finds.length;
      const sel = state.riskCell && state.riskCell.l === l && state.riskCell.i === i;
      grid += `<button class="mx-cell risk-${band(l * i)} ${n ? '' : 'empty'} ${sel ? 'sel' : ''}" data-cell="${l},${i}" title="Likelihood ${l} × Impact ${i} = ${l * i}">
        <span class="mx-n">${n || ''}</span>${c.finds.length ? `<span class="mx-f">${c.finds.length} finding${c.finds.length > 1 ? 's' : ''}</span>` : ''}</button>`;
    }
  }
  grid += '<div></div>' + [1, 2, 3, 4, 5].map((i) => `<div class="mx-collab"><b>${i}</b><span>${IMPACT[i]}</span></div>`).join('');
  grid += '</div><div class="mx-xlab">Impact</div></div>';

  let cellList = '';
  if (state.riskCell) {
    const { l, i } = state.riskCell;
    const c = cell(l, i);
    cellList = `<div id="cell-list"><div class="section-title">Likelihood ${l} (${LIKELIHOOD[l]}) × Impact ${i} (${IMPACT[i]}) = ${l * i} · ${band(l * i)}</div>
      ${c.finds.map(findingRow).join('')}${c.items.map(itemRow).join('') || (c.finds.length ? '' : '<div class="card empty">Nothing open in this cell.</div>')}</div>`;
  }

  return `
  <div class="page-head"><div><h1>Risks</h1><p>Open checklist items and team findings, scored by impact × likelihood</p></div>
    ${canEdit() ? '<button class="btn small primary" id="new-finding">+ Add finding</button>' : ''}</div>
  ${needsData ? `<div class="notice">The risk assessment (possible risk, impact and suggested department for every item, plus the 13 team findings) is not loaded yet.
    <div style="margin-top:8px"><button class="btn small primary" id="risk-load-btn">Load risk assessment</button></div></div>` : ''}
  <div class="card">
    ${grid}
    <div class="legend">${BANDS.map((b) => `<span><i class="risk-${b}"></i>${b} ${b === 'Critical' ? '20–25' : b === 'High' ? '10–16' : b === 'Medium' ? '5–9' : '1–4'}</span>`).join('')}</div>
    <div class="meta-line" style="margin-top:8px">Tap a square to list what is in it. Likelihood for checklist items follows their status (Problem = Likely, Not checked = Possible) unless someone changes it. Ready and Not needed items are closed and leave the matrix.</div>
  </div>
  ${cellList}
  <div class="section-title">Team findings (${state.findings.length})</div>
  ${state.findings.length ? state.findings.map(findingRow).join('') : '<div class="card empty">No findings recorded yet.</div>'}`;
}

function findingRow(f) {
  const open = findingOpen(f);
  return `<button class="item finding" data-finding="${esc(f.id)}">
    <span class="dot risk-dot risk-${open ? band(findingScore(f)) : 'Low'}"></span>
    <span class="body"><span class="title">${esc(f.title)}</span>
      <span class="sub" style="display:block;margin-top:4px">${esc(f.finding)}</span>
      <span class="sub">${f.rating ? `<span class="tag risk risk-${esc(f.rating)}">Team rating: ${esc(f.rating)}</span>` : ''}
      ${open ? riskChip(findingScore(f), 'Score') : ''}<span class="tag status ${f.status === 'Resolved' ? 'st-Ready' : f.status === 'In progress' ? 'st-Not-needed' : 'st-Problem'}">${esc(f.status || 'Open')}</span>
      ${f.dept ? `<span>Follow up: ${esc(f.dept)}</span>` : ''}${(f.items || []).length ? `<span>${f.items.length} linked item${f.items.length > 1 ? 's' : ''}</span>` : ''}</span>
    </span></button>`;
}

function updateScoreBox(it) {
  const box = $('#score-box');
  if (box) box.innerHTML = itemOpen(it) ? riskChip(itemScore(it)) : '<span class="tag status st-Ready">Closed</span>';
  const lik = $('#lik');
  if (lik) lik.value = String(itemLik(it));
  const lab = $('#lik-label');
  if (lab) lab.textContent = it.likelihood ? 'Likelihood' : 'Likelihood (from status)';
}

async function saveRisk(it, patch, label) {
  try {
    await updateDoc(doc(db, 'rt_items', it.id), { ...patch, updatedAt: serverTimestamp(), updatedBy: state.user.uid });
    Object.assign(it, patch);
    updateScoreBox(it);
    const what = label || Object.entries(patch).map(([k, v]) => `${k} to ${k === 'impact' ? `${v} (${IMPACT[v]})` : k === 'likelihood' ? `${v} (${LIKELIHOOD[v]})` : v}`).join(', ');
    logActivity(it, 'set ' + what.replace(/^set /, ''));
    toast('Saved');
  } catch (e) { toast(friendlyError(e)); }
}

function findingFromSeed(f) {
  const [impact, likelihood] = RATING_DEFAULTS[f.rating] || [3, 3];
  return { fid: f.fid, title: f.title, finding: f.finding, rating: f.rating, impact, likelihood, status: 'Open', dept: f.dept || null,
    owner: null, due: null, items: f.items || [], raisedBy: 'Team review, 17 Dec 2026', uid: state.user.uid, createdAt: serverTimestamp() };
}

async function loadRiskData() {
  const btn = $('#risk-load-btn');
  btn.disabled = true; btn.textContent = 'Loading…';
  try {
    const seed = await (await fetch('data/seed.json', { cache: 'no-store' })).json();
    const byId = new Map(state.items.map((i) => [i.id, i]));
    const ops = [];
    for (const s of seed.items) {
      const cur = byId.get(s.id);
      if (!cur) continue;
      const patch = {};
      if (!cur.risk) patch.risk = s.risk;
      if (!cur.impact) patch.impact = s.impact;
      if (!cur.dept) patch.dept = s.dept;
      if (Object.keys(patch).length) ops.push([doc(db, 'rt_items', s.id), patch]);
    }
    for (let k = 0; k < ops.length; k += 400) {
      const b = writeBatch(db);
      ops.slice(k, k + 400).forEach(([ref, data]) => b.update(ref, data));
      await b.commit();
    }
    const have = new Set(state.findings.map((f) => f.fid || f.id));
    let added = 0;
    for (const f of seed.findings || []) if (!have.has(f.fid)) { await setDoc(doc(db, 'rt_risks', f.fid), findingFromSeed(f)); added++; }
    await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), text: `loaded the risk assessment (${ops.length} items updated, ${added} findings added)`, at: serverTimestamp() });
    toast(`Risk data loaded: ${ops.length} items, ${added} findings`);
  } catch (e) {
    toast(friendlyError(e));
    btn.disabled = false; btn.textContent = 'Load risk assessment';
  }
}

/* ---------- Finding sheet ---------- */
let openFindingId = null;
function refreshFindingSheet() {
  // Only refresh read-only bits to avoid clobbering what someone is typing.
  const f = state.findings.find((x) => x.id === openFindingId);
  const box = $('#f-score');
  if (f && box) box.innerHTML = findingOpen(f) ? riskChip(findingScore(f)) : '<span class="tag status st-Ready">Resolved</span>';
}

function openFinding(id) {
  const f = id ? state.findings.find((x) => x.id === id) : null;
  if (id && !f) return;
  const isNew = !f;
  const editable = canEdit();
  const v = f || { title: '', finding: '', rating: 'High', impact: 4, likelihood: 4, status: 'Open', dept: '', owner: '', due: '', items: [] };
  openFindingId = id;
  document.body.style.overflow = 'hidden';
  const root = $('#sheet-root');
  const sel = (idn, opts, cur, lab) => `<select class="input" id="${idn}" ${editable ? '' : 'disabled'}>${opts.map((o) => `<option value="${esc(o[0])}" ${String(cur) === String(o[0]) ? 'selected' : ''}>${esc(o[1])}</option>`).join('')}</select>`;
  const linked = (v.items || []).map((iid) => state.items.find((i) => i.id === iid)).filter(Boolean);
  root.innerHTML = `
  <div class="sheet-backdrop"></div>
  <div class="sheet" role="dialog" aria-modal="true">
    <div class="grab"></div>
    <div class="sheet-head">
      <div><div class="meta-line">${isNew ? 'New finding' : `Finding ${esc(f.fid || '')}${f.raisedBy ? ' · ' + esc(f.raisedBy) : ''}`}</div>
      <h2>${isNew ? 'Add a finding' : esc(f.title)}</h2></div>
      <button class="close" aria-label="Close">✕</button>
    </div>
    <div class="field"><label for="f-title">Area / topic</label><input class="input" id="f-title" value="${esc(v.title)}" ${editable ? '' : 'disabled'} placeholder="e.g. Oxygen supply"></div>
    <div class="field"><label for="f-text">Finding</label><textarea class="input" id="f-text" ${editable ? '' : 'disabled'} placeholder="What was found">${esc(v.finding)}</textarea></div>
    <div class="risk-grid">
      <div class="field"><label for="f-rating">Team rating</label>${sel('f-rating', BANDS.map((b) => [b, b]), v.rating)}</div>
      <div class="field"><label for="f-status">Status</label>${sel('f-status', FINDING_STATUSES.map((s) => [s, s]), v.status || 'Open')}</div>
      <div class="field"><label>Risk score</label><div id="f-score" class="score-box">${findingOpen(v) ? riskChip(findingScore(v)) : '<span class="tag status st-Ready">Resolved</span>'}</div></div>
    </div>
    <div class="two">
      <div class="field"><label for="f-imp">Impact</label>${sel('f-imp', [1, 2, 3, 4, 5].map((n) => [n, `${n} · ${IMPACT[n]}`]), v.impact || 3)}</div>
      <div class="field"><label for="f-lik">Likelihood</label>${sel('f-lik', [1, 2, 3, 4, 5].map((n) => [n, `${n} · ${LIKELIHOOD[n]}`]), v.likelihood || 3)}</div>
    </div>
    <div class="field"><label for="f-dept">Suggested department to follow up</label><input class="input" id="f-dept" list="dept-list" value="${esc(v.dept || '')}" ${editable ? '' : 'disabled'}>${deptDatalist()}</div>
    <div class="two">
      <div class="field"><label for="f-owner">Person responsible</label><input class="input" id="f-owner" value="${esc(v.owner || '')}" ${editable ? '' : 'disabled'}></div>
      <div class="field"><label for="f-due">Target date</label><input class="input" id="f-due" type="date" value="${esc(v.due || '')}" ${editable ? '' : 'disabled'}></div>
    </div>
    ${editable ? `<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" id="f-save">${isNew ? 'Add finding' : 'Save changes'}</button>
      ${!isNew && isAdmin() ? '<button class="btn danger" id="f-del">Delete</button>' : ''}</div>` : ''}
    ${!isNew ? `<div class="section-title" style="margin-top:18px">Linked checklist items (${linked.length})</div>
      ${linked.length ? linked.map(itemRow).join('') : '<div class="meta-line">No checklist item covers this yet.</div>'}
      <div class="section-title">Comments</div>
      <div class="comments" id="comments"><div class="meta-line">Loading…</div></div>
      ${editable ? `<form class="comment-form" id="comment-form"><textarea class="input" id="comment-text" placeholder="Add a comment" rows="1"></textarea><button class="btn primary" type="submit">Post</button></form>` : ''}` : ''}
  </div>`;
  root.querySelector('.sheet-backdrop').addEventListener('click', closeSheet);
  root.querySelector('.close').addEventListener('click', closeSheet);
  root.querySelectorAll('[data-item]').forEach((el) => el.addEventListener('click', () => { closeSheet(); openItem(el.dataset.item); }));
  $('#f-rating')?.addEventListener('change', (e) => {
    const [imp, lik] = RATING_DEFAULTS[e.target.value];
    $('#f-imp').value = imp; $('#f-lik').value = lik;
  });
  $('#f-save')?.addEventListener('click', async () => {
    const data = {
      title: $('#f-title').value.trim(), finding: $('#f-text').value.trim(), rating: $('#f-rating').value, status: $('#f-status').value,
      impact: Number($('#f-imp').value), likelihood: Number($('#f-lik').value), dept: $('#f-dept').value.trim() || null,
      owner: $('#f-owner').value.trim() || null, due: $('#f-due').value || null, updatedAt: serverTimestamp(), updatedBy: state.user.uid,
    };
    if (!data.title || !data.finding) { toast('Add a topic and the finding'); return; }
    try {
      if (isNew) {
        const ref = await addDoc(collection(db, 'rt_risks'), { ...data, items: [], raisedBy: displayName(), uid: state.user.uid, createdAt: serverTimestamp() });
        await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), text: `added finding: ${data.title}`, at: serverTimestamp() });
        closeSheet(); openFinding(ref.id);
      } else {
        await updateDoc(doc(db, 'rt_risks', id), data);
        await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), text: `updated finding: ${data.title} (${data.status})`, at: serverTimestamp() });
        toast('Finding saved');
      }
    } catch (e) { toast(friendlyError(e)); }
  });
  $('#f-del')?.addEventListener('click', async () => {
    if (!confirm('Delete this finding?')) return;
    try { await deleteDoc(doc(db, 'rt_risks', id)); closeSheet(); toast('Finding deleted'); } catch (e) { toast(friendlyError(e)); }
  });
  if (!isNew) {
    $('#comment-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const ta = $('#comment-text'); const text = ta.value.trim(); if (!text) return;
      try { await addDoc(collection(db, 'rt_risks', id, 'comments'), { uid: state.user.uid, author: displayName(), text, createdAt: serverTimestamp() }); ta.value = ''; }
      catch (err) { toast(friendlyError(err)); }
    });
    commentUnsub = onSnapshot(query(collection(db, 'rt_risks', id, 'comments'), orderBy('createdAt', 'asc')), (snap) => renderComments(snap, ['rt_risks', id, 'comments']),
      () => { const box = $('#comments'); if (box) box.innerHTML = '<div class="meta-line">Could not load comments.</div>'; });
  }
}

function renderComments(snap, pathParts, boxSel = '#comments') {
  const box = $(boxSel);
  if (!box) return;
  const cs = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  box.innerHTML = cs.length ? cs.map((c) => `<div class="comment"><div class="who">${esc(c.author)} · ${esc(c.createdLabel || fmtTime(c.createdAt))}
    ${isAdmin() ? `<button class="link-btn" style="float:right;font-size:12px;color:var(--muted)" data-del="${esc(c.id)}">Delete</button>` : ''}</div>${esc(c.text)}</div>`).join('')
    : '<div class="meta-line">No comments yet.</div>';
  box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Delete this comment?')) return;
    try { await deleteDoc(doc(db, ...pathParts, b.dataset.del)); } catch (e) { toast(friendlyError(e)); }
  }));
}

/* ---------- Area comments ---------- */
let areaUnsub = null; let areaSubKey = null; let areaComments = []; let areaOpen = true;
function drawAreaNotes() {
  const host = $('#area-notes');
  if (!host) return;
  const area = state.filters.area;
  if (area === 'All') { host.innerHTML = ''; return; }
  const n = state.notes.filter((x) => x.area === area).length;
  host.innerHTML = `<a class="card area-link" href="#/area/${encodeURIComponent(area)}">${areaBadge(area)}<span class="grow"><b>${esc(area)}: notes & history</b><br>
    <span class="meta-line">${n} note${n === 1 ? '' : 's'} · progress log, decisions and every change</span></span><span class="chev">›</span></a>`;
}
function paintAreaNotes(area) {
  const host = $('#area-notes');
  if (!host || state.filters.area !== area) return;
  const n = areaComments.docs ? areaComments.docs.length : 0;
  const typing = $('#area-text')?.value || '';
  host.innerHTML = `<details class="card area-notes" ${areaOpen ? 'open' : ''}>
    <summary><b>General comments · ${esc(area)}</b> <span class="meta-line">(${n})</span></summary>
    <div class="comments" id="area-comments"></div>
    ${canEdit() ? `<form class="comment-form" id="area-form"><textarea class="input" id="area-text" placeholder="Add a general comment about ${esc(area)}" rows="1"></textarea><button class="btn primary" type="submit">Post</button></form>` : ''}
  </details>`;
  if (areaComments.docs) renderComments(areaComments, ['rt_areas', areaKey(area), 'comments'], '#area-comments');
  else $('#area-comments').innerHTML = '<div class="meta-line">Loading…</div>';
  const ta = $('#area-text'); if (ta) ta.value = typing;
  host.querySelector('details').addEventListener('toggle', (e) => { areaOpen = e.target.open; });
  $('#area-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('#area-text').value.trim(); if (!text) return;
    try {
      await addDoc(collection(db, 'rt_areas', areaKey(area), 'comments'), { uid: state.user.uid, author: displayName(), area, text, createdAt: serverTimestamp() });
      $('#area-text').value = '';
      await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), text: `commented on ${area}`, at: serverTimestamp() });
    } catch (err) { toast(friendlyError(err)); }
  });
}

/* ---------- Shared seed updates ---------- */
const SEED_VERSION = 5; // bump when data/seed.json gains new things for existing installs
let openSheetRefresh = null;

function openMore() {
  const root = $('#sheet-root');
  document.body.style.overflow = 'hidden';
  const links = navLinks().slice(4);
  const pending = state.users.filter((u) => u.role === 'pending').length;
  root.innerHTML = `<div class="sheet-backdrop"></div>
  <div class="sheet more-sheet"><div class="grab"></div>
    <div class="sheet-head"><h2>More</h2><button class="close" aria-label="Close">✕</button></div>
    <div class="more-grid">
      ${links.map(([k, label, icon]) => `<a class="more-link" href="#/${k}">${icon}<span>${label}${k === 'team' && pending ? ` <b class="pill">${pending}</b>` : ''}</span></a>`).join('')}
      <button class="more-link" data-more="pdf">${ICONS.download}<span>PDF report</span></button>
      <button class="more-link" data-more="csv">${ICONS.download}<span>CSV export</span></button>
    </div></div>`;
  root.querySelector('.sheet-backdrop').addEventListener('click', closeSheet);
  root.querySelector('.close').addEventListener('click', closeSheet);
  root.querySelectorAll('.more-link').forEach((a) => a.addEventListener('click', () => {
    const act = a.dataset.more;
    closeSheet();
    if (act === 'pdf') exportPdf();
    if (act === 'csv') exportCsv();
  }));
}

function updateNotice() {
  if (!isAdmin() || state.seedVersion === null || state.seedVersion >= SEED_VERSION || !state.items.length) return '';
  return `<div class="notice">New content is ready to add: the 37 OHAS radiology measures (SMCS.28 to SMCS.32) with checklist items linked to them, 11 new items for OHAS measures that had no item yet, 50 checklist items from your relocation checklist, a suggested list of accessory equipment for each room (injectors, detectors, coils, probes, monitors, lead aprons and more),
    plus anything from earlier updates that is not loaded yet. Nothing you entered is changed.
    <div style="margin-top:8px"><button class="btn small primary" id="sync-btn">Add new content</button></div></div>`;
}

async function seedExtras(seed, onlyMissing = false) {
  const haveEq = new Set(state.equipment.map((e) => e.eid || e.id));
  const havePol = new Set(state.policies.map((p) => p.pid || p.id));
  let eq = 0; let pol = 0;
  const b = writeBatch(db);
  (seed.equipment || []).forEach((e, n) => {
    if (onlyMissing && haveEq.has(e.eid)) return;
    b.set(doc(db, 'rt_equipment', e.eid), { order: n, status: 'Installed', kind: 'Machine', manufacturer: null, model: null, serial: null, installDate: null,
      warrantyEnd: null, supplier: null, serviceContact: null, specs: '', notes: '', ...e, createdAt: serverTimestamp(), uid: state.user.uid });
    eq++;
  });
  (seed.policies || []).forEach((p, n) => {
    if (onlyMissing && havePol.has(p.pid)) return;
    b.set(doc(db, 'rt_policies', p.pid), { ...p, order: n, status: 'Required', owner: null, dueDate: null, approvedDate: null, reviewDate: null,
      link: null, notes: '', suggested: true, createdAt: serverTimestamp(), uid: state.user.uid });
    pol++;
  });
  const haveStd = new Set(state.standards.map((x) => x.code));
  let std = 0;
  (seed.standards || []).forEach((x) => {
    if (haveStd.has(x.code)) return;
    b.set(doc(db, 'rt_standards', x.code.replace(/[\/\s]/g, '_')), { ...x, source: 'OHAS (Questions related to the OHAS standards, revised 5)', updatedAt: serverTimestamp() });
    std++;
  });
  await b.commit();
  return { eq, pol, std };
}

async function syncSeed() {
  const btn = $('#sync-btn');
  btn.disabled = true; btn.textContent = 'Adding…';
  try {
    const seed = await (await fetch('data/seed.json', { cache: 'no-store' })).json();
    const byId = new Map(state.items.map((i) => [i.id, i]));
    const ops = [];
    let newItems = 0;
    seed.items.forEach((s, n) => {
      const cur = byId.get(s.id);
      if (!cur) { const d = { ...s, order: n, updatedAt: serverTimestamp() }; delete d.id; ops.push(['set', doc(db, 'rt_items', s.id), d]); newItems++; return; }
      const patch = {};
      if (!cur.risk && s.risk) patch.risk = s.risk;
      if (!cur.impact && s.impact) patch.impact = s.impact;
      if (!cur.dept && s.dept) patch.dept = s.dept;
      if (!(cur.standards || []).length && (s.standards || []).length) patch.standards = s.standards;
      if (Object.keys(patch).length) ops.push(['update', doc(db, 'rt_items', s.id), patch]);
    });
    const seedById = new Map(seed.items.map((x) => [x.id, x]));
    state.items.filter((i) => i.copiedFrom && !(i.standards || []).length && (seedById.get(i.copiedFrom)?.standards || []).length)
      .forEach((i) => ops.push(['update', doc(db, 'rt_items', i.id), { standards: seedById.get(i.copiedFrom).standards }]));
    const fById = new Map(state.findings.map((f) => [f.fid || f.id, f]));
    for (const f of seed.findings || []) {
      const cur = fById.get(f.fid);
      if (!cur) ops.push(['set', doc(db, 'rt_risks', f.fid), findingFromSeed(f)]);
      else if (!(cur.items || []).length && f.items.length) ops.push(['update', doc(db, 'rt_risks', cur.id), { items: f.items }]);
    }
    for (let k = 0; k < ops.length; k += 400) {
      const b = writeBatch(db);
      ops.slice(k, k + 400).forEach(([kind, ref, data]) => (kind === 'set' ? b.set(ref, data) : b.update(ref, data)));
      await b.commit();
    }
    const { eq, pol, std } = await seedExtras(seed, true);
    await setDoc(doc(db, 'rt_meta', 'seed'), { version: SEED_VERSION, at: serverTimestamp() });
    await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), text: `added new content: ${newItems} checklist item(s), ${eq} machines and accessories, ${pol} policies, ${std} OHAS measures`, at: serverTimestamp() });
    toast('New content added');
  } catch (e) {
    toast(friendlyError(e));
    btn.disabled = false; btn.textContent = 'Add new content';
  }
}

/* ---------- Effort summary ---------- */
function effortStats() {
  const checked = state.items.filter((i) => i.status !== 'Not checked');
  const checkers = new Set(checked.map((i) => (i.checked_by || '').trim().toLowerCase()).filter(Boolean));
  const people = new Set(state.training.map((t) => (t.staff || '').trim().toLowerCase()).filter(Boolean));
  const hours = state.training.reduce((a, t) => a + (Number(t.hours) || 0), 0);
  const competent = new Set(state.training.filter((t) => t.competent).map((t) => (t.staff || '').trim().toLowerCase()));
  const machines = machinesList().length;
  const inUse = machinesList().filter((e) => e.status === 'In clinical use').length;
  const accessories = accessoriesList().reduce((a, x) => a + (Number(x.qty) || 1), 0);
  const polApproved = state.policies.filter((p) => p.status === 'Approved').length;
  const polNeeded = state.policies.filter((p) => p.status !== 'Not needed').length;
  const fResolved = state.findings.filter((f) => f.status === 'Resolved').length;
  const machinesWithTraining = new Set(state.training.map((t) => t.equipmentId)).size;
  return { checked: checked.length, total: state.items.length, checkers: checkers.size, people: people.size, sessions: state.training.length, hours,
    competent: competent.size, machines, inUse, accessories, machinesWithTraining, polApproved, polNeeded, fResolved, fTotal: state.findings.length };
}

function effortSection() {
  const e = effortStats();
  const tile = (label, value, sub, href) => `<a class="card kpi effort" href="${href}"><div class="label">${label}</div><div class="value">${value}</div><div class="meta-line">${sub}</div></a>`;
  return `<div class="section-title">Preparation effort</div>
  <div class="grid kpis">
    ${tile('Checks done', e.checked, `of ${e.total} items · ${e.checkers} checker${e.checkers === 1 ? '' : 's'}`, '#/checklist')}
    ${tile('Staff trained', e.people, `${e.sessions} session${e.sessions === 1 ? '' : 's'} · ${Math.round(e.hours * 10) / 10} h`, '#/equipment')}
    ${tile('Machines', e.machines, `${e.machinesWithTraining} with training · ${e.inUse} in use · ${e.accessories} accessories`, '#/equipment')}
    ${tile('Policies approved', e.polApproved, `of ${e.polNeeded} needed`, '#/policies')}
  </div>`;
}

/* ---------- Equipment + training ---------- */
const EQ_STATUSES = ['To confirm', 'Not yet received', 'Installed', 'Commissioning', 'In clinical use', 'Out of service'];
const isAcc = (e) => e.kind === 'Accessory';
const machinesList = () => state.equipment.filter((e) => !isAcc(e));
const accessoriesList = () => state.equipment.filter(isAcc);
const eqStCls = (st) => (st === 'In clinical use' || st === 'Installed' ? 'st-Ready' : st === 'Out of service' || st === 'Not yet received' ? 'st-Problem' : 'st-Not-checked');
const STAFF_ROLES = ['Radiographer', 'Radiologist', 'Sonographer', 'Nurse', 'Medical physicist', 'Biomedical engineer', 'Anaesthetist', 'Other'];
const TRAINING_TYPES = ['Application training (supplier)', 'Super-user training', 'In-house training', 'Refresher', 'Emergency drill'];
const trainingFor = (eid) => state.training.filter((t) => t.equipmentId === eid);
const eqName = (eid) => state.equipment.find((e) => e.id === eid)?.name || 'Unknown machine';
function areaReady(area) {
  const its = state.items.filter((i) => i.area === area);
  if (!its.length) return null;
  const s = stats(its);
  return pct(s.mustDone, s.must);
}

function viewEquipment() {
  const tab = state.eqTab;
  const e = effortStats();
  const head = `<div class="page-head"><div><h1>Equipment & training</h1><p>${e.machines} machines · ${e.accessories} accessories · ${e.people} staff trained in ${e.sessions} sessions</p></div>
    ${canEdit() ? `<div style="display:flex;gap:8px">${tab === 'machines' ? '<button class="btn small primary" id="new-eq">+ Machine</button>' : ''}${tab === 'accessories' ? '<button class="btn small primary" id="new-acc">+ Accessory</button>' : ''}<button class="btn small ${tab === 'training' ? 'primary' : ''}" id="new-tr">+ Training</button></div>` : ''}</div>
    <div class="chips" style="margin-bottom:12px"><button class="chip ${tab === 'machines' ? 'on' : ''}" data-eqtab="machines">Machines</button><button class="chip ${tab === 'accessories' ? 'on' : ''}" data-eqtab="accessories">Accessories</button><button class="chip ${tab === 'training' ? 'on' : ''}" data-eqtab="training">Training log</button><button class="chip ${tab === 'staff' ? 'on' : ''}" data-eqtab="staff">By staff member</button></div>`;
  if (tab === 'training') {
    return head + (state.training.length ? `<div class="card">${state.training.map(trainingRow).join('')}</div>` : '<div class="card empty"><div class="big">🎓</div>No training recorded yet.</div>');
  }
  if (tab === 'accessories') {
    const acc = accessoriesList();
    const by = new Map(); acc.forEach((a) => { if (!by.has(a.area)) by.set(a.area, []); by.get(a.area).push(a); });
    return head + (acc.length ? [...by.entries()].map(([ar, list]) => `<div class="group-title"><span>${esc(ar)}</span><a href="#/area/${encodeURIComponent(ar)}">Room card</a></div>
      <div class="card" style="padding:4px 14px">${list.map(accRow).join('')}</div>`).join('')
      : `<div class="card empty"><div class="big">🧰</div>No accessory equipment yet.${isAdmin() ? ' Use "Add new content" on the Overview page to add the suggested list.' : ''}</div>`);
  }
  if (tab === 'staff') {
    const by = new Map();
    state.training.forEach((t) => { const k = (t.staff || '').trim(); if (!k) return; if (!by.has(k.toLowerCase())) by.set(k.toLowerCase(), { name: k, role: t.role, rows: [] }); by.get(k.toLowerCase()).rows.push(t); });
    const people = [...by.values()].sort((a, b) => a.name.localeCompare(b.name));
    return head + (people.length ? `<div class="card">${people.map((p) => `<div class="list-row"><div class="avatar" style="flex:none">${esc(initials(p.name))}</div>
      <div class="grow"><div class="name">${esc(p.name)} <span class="small">${esc(p.role || '')}</span></div>
      <div class="small">${[...new Set(p.rows.map((t) => eqName(t.equipmentId)))].map(esc).join(' · ')}</div></div>
      <div class="small" style="text-align:right">${p.rows.length} session${p.rows.length > 1 ? 's' : ''}<br>${Math.round(p.rows.reduce((a, t) => a + (Number(t.hours) || 0), 0) * 10) / 10} h</div></div>`).join('')}</div>`
      : '<div class="card empty">No training recorded yet.</div>');
  }
  return head + (machinesList().length ? `<div class="grid areas">${machinesList().map((m) => {
    const tr = trainingFor(m.id);
    const ppl = new Set(tr.map((t) => (t.staff || '').toLowerCase())).size;
    const ready = areaReady(m.area);
    return `<button class="card area-card" data-eq="${esc(m.id)}">
      <div class="top"><h3>${esc(m.name)}</h3><span class="tag status ${eqStCls(m.status || 'Installed')}">${esc(m.status || 'Installed')}</span></div>
      <div class="meta"><span>${esc(m.modality || '')}</span>${m.manufacturer || m.model ? `<span>${esc([m.manufacturer, m.model].filter(Boolean).join(' '))}</span>` : '<span>Specs not entered</span>'}</div>
      <div class="meta"><span>🎓 ${ppl} staff trained</span>${ready !== null && m.area !== 'Department-wide' ? `<span>Area readiness ${ready}%</span>` : ''}</div>
    </button>`;
  }).join('')}</div>` : `<div class="card empty"><div class="big">🖥️</div>No machines registered yet.${isAdmin() ? ' Use "Add new content" on the Overview page to add the 11 machines.' : ''}</div>`);
}

function trainingRow(t) {
  return `<div class="list-row" data-tr="${esc(t.id)}" style="cursor:pointer">
    <div class="avatar" style="flex:none">${esc(initials(t.staff))}</div>
    <div class="grow"><div class="name">${esc(t.staff)} <span class="small">${esc(t.role || '')}</span></div>
    <div class="small">${esc(eqName(t.equipmentId))} · ${esc(t.type || '')}${t.trainer ? ' · by ' + esc(t.trainer) : ''}</div></div>
    <div class="small" style="text-align:right;flex:none">${esc(fmtDate(t.date))}<br>${t.hours ? esc(t.hours) + ' h' : ''}${t.competent ? ' · ✅ competent' : ''}</div></div>`;
}

function sheetShell(title, sub, body) {
  document.body.style.overflow = 'hidden';
  const root = $('#sheet-root');
  root.innerHTML = `<div class="sheet-backdrop"></div><div class="sheet" role="dialog" aria-modal="true"><div class="grab"></div>
    <div class="sheet-head"><div><div class="meta-line">${sub}</div><h2>${title}</h2></div><button class="close" aria-label="Close">✕</button></div>${body}</div>`;
  root.querySelector('.sheet-backdrop').addEventListener('click', closeSheet);
  root.querySelector('.close').addEventListener('click', closeSheet);
  return root;
}
const fld = (id, label, val, opts = {}) => `<div class="field"><label for="${id}">${label}</label>${opts.textarea
  ? `<textarea class="input" id="${id}" ${canEdit() ? '' : 'disabled'} placeholder="${esc(opts.ph || '')}">${esc(val || '')}</textarea>`
  : opts.options ? `<select class="input" id="${id}" ${canEdit() ? '' : 'disabled'}>${opts.options.map((o) => `<option value="${esc(o)}" ${String(val) === String(o) ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`
    : `<input class="input" id="${id}" type="${opts.type || 'text'}" ${opts.list ? `list="${opts.list}"` : ''} value="${esc(val || '')}" ${canEdit() ? '' : 'disabled'} placeholder="${esc(opts.ph || '')}" ${opts.step ? `step="${opts.step}" min="0"` : ''}>`}</div>`;
const val = (id) => { const v = $('#' + id)?.value?.trim(); return v ? v : null; };

function openEquipment(id, opts = {}) {
  const m = id ? state.equipment.find((e) => e.id === id) : null;
  if (id && !m) return;
  const v = m || { name: '', area: opts.area || 'Department-wide', modality: '', status: opts.kind === 'Accessory' ? 'To confirm' : 'Installed', kind: opts.kind || 'Machine', qty: 1 };
  if (isAcc(v)) return openAccessory(m, v);
  const areas = allAreaNames(v.area);
  const tr = m ? trainingFor(m.id) : [];
  const root = sheetShell(m ? esc(m.name) : 'Add a machine', m ? esc([m.modality, m.area].filter(Boolean).join(' · ')) : 'Equipment register', `
    <div class="two">${fld('e-name', 'Name', v.name, { ph: 'e.g. CT scanner 1' })}${fld('e-mod', 'Modality', v.modality, { ph: 'e.g. CT' })}</div>
    <div class="two">${fld('e-area', 'Checklist area', v.area, { options: areas })}${fld('e-status', 'Status', v.status || 'Installed', { options: EQ_STATUSES })}</div>
    ${m ? (() => { const acc = accessoriesList().filter((a) => a.parent === m.id || (!a.parent && a.area === m.area)); return acc.length ? `<div class="field"><label>Accessory equipment</label><div class="card" style="padding:4px 14px">${acc.map(accRow).join('')}</div></div>` : ''; })() : ''}
    <div class="two">${fld('e-man', 'Manufacturer', v.manufacturer)}${fld('e-model', 'Model', v.model)}</div>
    <div class="two">${fld('e-serial', 'Serial number', v.serial)}${fld('e-asset', 'Asset number', v.asset)}</div>
    <div class="two">${fld('e-inst', 'Installation date', v.installDate, { type: 'date' })}${fld('e-warr', 'Warranty ends', v.warrantyEnd, { type: 'date' })}</div>
    <div class="two">${fld('e-sup', 'Supplier', v.supplier)}${fld('e-svc', 'Service contact', v.serviceContact, { ph: 'Name and phone' })}</div>
    ${fld('e-specs', 'Specifications', v.specs, { textarea: true, ph: 'e.g. 128-slice, 80 kW generator, 70 cm bore, dual-energy, 1.5 T…' })}
    ${fld('e-notes', 'Notes', v.notes, { textarea: true })}
    ${canEdit() ? `<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" id="e-save">${m ? 'Save machine' : 'Add machine'}</button>${m && isAdmin() ? '<button class="btn danger" id="e-del">Delete</button>' : ''}</div>` : ''}
    ${m ? `<div class="section-title" style="margin-top:18px">Staff trained on this machine (${new Set(tr.map((t) => (t.staff || '').toLowerCase())).size})</div>
      ${canEdit() ? '<button class="btn small" id="e-add-tr" style="margin-bottom:8px">+ Record training</button>' : ''}
      <div class="card" style="padding:4px 14px">${tr.length ? tr.map(trainingRow).join('') : '<div class="empty" style="padding:16px">No training recorded yet.</div>'}</div>` : ''}`);
  root.querySelectorAll('[data-tr]').forEach((el) => el.addEventListener('click', () => openTraining(el.dataset.tr)));
  root.querySelectorAll('[data-acc]').forEach((el) => el.addEventListener('click', () => openEquipment(el.dataset.acc)));
  $('#e-add-tr')?.addEventListener('click', () => openTraining(null, m.id));
  $('#e-save')?.addEventListener('click', async () => {
    const data = { kind: 'Machine', name: val('e-name'), modality: val('e-mod'), area: val('e-area'), status: val('e-status'), manufacturer: val('e-man'), model: val('e-model'),
      serial: val('e-serial'), asset: val('e-asset'), installDate: val('e-inst'), warrantyEnd: val('e-warr'), supplier: val('e-sup'), serviceContact: val('e-svc'),
      specs: $('#e-specs').value.trim(), notes: $('#e-notes').value.trim(), updatedAt: serverTimestamp(), updatedBy: state.user.uid };
    if (!data.name) { toast('Give the machine a name'); return; }
    try {
      if (m) await updateDoc(doc(db, 'rt_equipment', m.id), data);
      else await addDoc(collection(db, 'rt_equipment'), { ...data, uid: state.user.uid, createdAt: serverTimestamp() });
      await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), area: data.area, text: `${m ? 'updated' : 'added'} machine: ${data.name}`, at: serverTimestamp() });
      toast('Machine saved'); if (!m) closeSheet();
    } catch (e) { toast(friendlyError(e)); }
  });
  $('#e-del')?.addEventListener('click', async () => {
    if (!confirm(`Delete ${m.name}? Its training records stay in the log.`)) return;
    try { await deleteDoc(doc(db, 'rt_equipment', m.id)); closeSheet(); toast('Machine deleted'); } catch (e) { toast(friendlyError(e)); }
  });
}

function openTraining(id, presetEq) {
  const t = id ? state.training.find((x) => x.id === id) : null;
  if (id && !t) return;
  if (!state.equipment.length) { toast('Add a machine first'); return; }
  const v = t || { staff: '', role: 'Radiographer', equipmentId: presetEq || state.equipment[0].id, date: new Date().toISOString().slice(0, 10), hours: '', type: TRAINING_TYPES[0], trainer: '', competent: false };
  const names = [...new Set([...rotaNames().map((x) => x.name), ...state.training.map((x) => x.staff).filter(Boolean)])].sort();
  const groups = new Map();
  rotaNames().forEach((x) => { const g = x.group || 'Duty rota'; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(x); });
  const picker = `<div class="field"><label>Attendees <span class="meta-line">(tick everyone who attended)</span></label>
    ${rotaNames().length ? `<input class="input" id="t-search" placeholder="Search the Duty rota…" autocomplete="off" style="margin-bottom:8px">
    <div class="picker" id="t-picker">${[...groups.entries()].map(([g, ppl]) => `<div class="pk-group" data-g="${esc(g)}"><div class="pk-title">${esc(g)}</div>
      ${ppl.map((x) => `<label class="pk-item" data-name="${esc(x.name.toLowerCase())}"><input type="checkbox" value="${esc(x.name)}">${esc(x.name)}</label>`).join('')}</div>`).join('')}</div>`
      : `<div class="meta-line" style="margin-bottom:6px">${isAdmin() ? 'The Duty rota staff list has not been loaded yet. Open Team → "Sync staff from Duty rota".' : 'The Duty rota staff list is not available yet; type names below.'}</div>`}
    <input class="input" id="t-other" list="staff-list" placeholder="Someone not on the rota? Type names, separated by commas" style="margin-top:8px">
    <div class="meta-line" id="t-count" style="margin-top:6px"></div></div>`;
  const root = sheetShell(t ? 'Training record' : 'Record training', t ? `${esc(eqName(t.equipmentId))}` : 'Staff trained on a machine', `
    ${t ? fld('t-staff', 'Staff member', v.staff, { list: 'staff-list', ph: 'Full name' }) : picker}<datalist id="staff-list">${names.map((n) => `<option value="${esc(n)}">`).join('')}</datalist>
    <div class="two">${fld('t-role', t ? 'Role' : 'Role (for all ticked)', v.role, { options: STAFF_ROLES })}
      <div class="field"><label for="t-eq">Machine</label><select class="input" id="t-eq" ${canEdit() ? '' : 'disabled'}>${[...machinesList(), ...accessoriesList()].map((e) => `<option value="${esc(e.id)}" ${e.id === v.equipmentId ? 'selected' : ''}>${esc(e.name)}${isAcc(e) ? ' (' + esc(e.area) + ')' : ''}</option>`).join('')}</select></div></div>
    <div class="two">${fld('t-date', 'Date', v.date, { type: 'date' })}${fld('t-hours', 'Hours', v.hours, { type: 'number', step: '0.5' })}</div>
    <div class="two">${fld('t-type', 'Type', v.type, { options: TRAINING_TYPES })}${fld('t-trainer', 'Trainer', v.trainer, { ph: 'e.g. supplier application specialist' })}</div>
    <label class="check"><input type="checkbox" id="t-comp" ${v.competent ? 'checked' : ''} ${canEdit() ? '' : 'disabled'}> Competency signed off (can use the machine without supervision)</label>
    ${fld('t-notes', 'Notes', v.notes, { textarea: true })}
    ${canEdit() ? `<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" id="t-save">${t ? 'Save' : 'Save training'}</button>${t ? '<button class="btn danger" id="t-del">Delete</button>' : ''}</div>` : ''}
    ${t ? `<div class="meta-line" style="margin-top:10px">Recorded by ${esc(t.recordedBy || '')}</div>` : ''}`);
  const picked = () => {
    const list = [...document.querySelectorAll('#t-picker input:checked')].map((c) => c.value);
    ($('#t-other')?.value || '').split(',').map((x) => x.trim()).filter(Boolean).forEach((x) => list.push(x));
    return [...new Set(list)];
  };
  const updateCount = () => { const c = $('#t-count'); if (c) { const n = picked().length; c.textContent = n ? `${n} selected: ${picked().join(', ')}` : ''; } };
  $('#t-picker')?.addEventListener('change', updateCount);
  $('#t-other')?.addEventListener('input', updateCount);
  $('#t-search')?.addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    document.querySelectorAll('#t-picker .pk-item').forEach((el) => { el.style.display = !q || el.dataset.name.includes(q) ? '' : 'none'; });
    document.querySelectorAll('#t-picker .pk-group').forEach((g) => { g.style.display = [...g.querySelectorAll('.pk-item')].some((el) => el.style.display !== 'none') ? '' : 'none'; });
  });
  $('#t-save')?.addEventListener('click', async () => {
    if (!t) {
      const people = picked();
      if (!people.length) { toast('Tick at least one attendee'); return; }
      const common = { role: val('t-role'), equipmentId: $('#t-eq').value, date: val('t-date'), hours: Number($('#t-hours').value) || null,
        type: val('t-type'), trainer: val('t-trainer'), competent: $('#t-comp').checked, notes: $('#t-notes').value.trim(), updatedAt: serverTimestamp() };
      try {
        const b = writeBatch(db);
        people.forEach((p0) => b.set(doc(collection(db, 'rt_training')), { ...common, staff: p0, fromRota: rotaNames().some((x) => x.name === p0), uid: state.user.uid, recordedBy: displayName(), createdAt: serverTimestamp() }));
        await b.commit();
        const eqArea = state.equipment.find((e) => e.id === common.equipmentId)?.area || null;
        await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), area: eqArea, text: `recorded training on ${eqName(common.equipmentId)} for ${people.length} staff: ${people.join(', ')}`, at: serverTimestamp() });
        toast(`Saved training for ${people.length} staff`); closeSheet();
      } catch (e) { toast(friendlyError(e)); }
      return;
    }
    const data = { staff: val('t-staff'), role: val('t-role'), equipmentId: $('#t-eq').value, date: val('t-date'), hours: Number($('#t-hours').value) || null,
      type: val('t-type'), trainer: val('t-trainer'), competent: $('#t-comp').checked, notes: $('#t-notes').value.trim(), updatedAt: serverTimestamp() };
    if (!data.staff) { toast('Enter the staff member'); return; }
    try {
      if (t) await updateDoc(doc(db, 'rt_training', t.id), data);
      else await addDoc(collection(db, 'rt_training'), { ...data, uid: state.user.uid, recordedBy: displayName(), createdAt: serverTimestamp() });
      await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), text: `recorded training: ${data.staff} on ${eqName(data.equipmentId)}`, at: serverTimestamp() });
      toast('Training saved'); closeSheet();
    } catch (e) { toast(friendlyError(e)); }
  });
  $('#t-del')?.addEventListener('click', async () => {
    if (!confirm('Delete this training record?')) return;
    try { await deleteDoc(doc(db, 'rt_training', t.id)); closeSheet(); toast('Deleted'); } catch (e) { toast(friendlyError(e)); }
  });
}

/* ---------- Policies ---------- */
const POL_STATUSES = ['Required', 'Drafting', 'Under review', 'Approved', 'Not needed'];
const polCls = (s) => (s === 'Approved' ? 'st-Ready' : s === 'Not needed' ? 'st-Not-needed' : s === 'Required' ? 'st-Problem' : 'st-Not-checked');
function viewPolicies() {
  const f = state.polFilter;
  const list = state.policies.filter((p) => f === 'All' || p.status === f);
  const e = effortStats();
  const cats = new Map();
  list.forEach((p) => { const c = p.category || 'Other'; if (!cats.has(c)) cats.set(c, []); cats.get(c).push(p); });
  return `<div class="page-head"><div><h1>Policies & guidelines</h1><p>${e.polApproved} of ${e.polNeeded} needed policies approved</p></div>
    ${canEdit() ? '<button class="btn small primary" id="new-pol">+ Policy</button>' : ''}</div>
    ${state.policies.length ? `<div class="card" style="margin-bottom:12px">${bar({ total: e.polNeeded || 1, ready: e.polApproved, na: 0, problem: 0 })}</div>` : ''}
    <div class="chips" style="margin-bottom:8px">${['All', ...POL_STATUSES].map((s) => `<button class="chip ${f === s ? 'on' : ''}" data-polf="${esc(s)}">${esc(s)}${s !== 'All' ? ` (${state.policies.filter((p) => p.status === s).length})` : ''}</button>`).join('')}</div>
    ${list.length ? [...cats.entries()].map(([c, ps]) => `<div class="group-title"><span>${esc(c)}</span><span>${ps.filter((p) => p.status === 'Approved').length}/${ps.length}</span></div>
      ${ps.map((p) => `<button class="item ${polCls(p.status)}" data-pol="${esc(p.id)}"><span class="dot"></span><span class="body"><span class="title">${esc(p.title)}</span>
        <span class="sub"><span class="tag status">${esc(p.status)}</span>${p.owner ? `<span>Owner: ${esc(p.owner)}</span>` : ''}${p.dueDate && p.status !== 'Approved' ? `<span>Due ${esc(fmtDate(p.dueDate))}</span>` : ''}
        ${p.approvedDate ? `<span>Approved ${esc(fmtDate(p.approvedDate))}</span>` : ''}${p.link ? '<span>📎 document linked</span>' : ''}${p.suggested ? '<span>Suggested</span>' : ''}</span></span></button>`).join('')}`).join('')
      : `<div class="card empty"><div class="big">📚</div>${state.policies.length ? 'No policies with this status.' : `No policies yet.${isAdmin() ? ' Use "Add new content" on the Overview page to add 39 suggested policies.' : ''}`}</div>`}`;
}

function openPolicy(id) {
  const p = id ? state.policies.find((x) => x.id === id) : null;
  if (id && !p) return;
  const v = p || { title: '', category: '', status: 'Required' };
  const cats = [...new Set(state.policies.map((x) => x.category).filter(Boolean))].sort();
  sheetShell(p ? esc(p.title) : 'Add a policy or guideline', p ? esc(p.category || '') : 'Policies & guidelines', `
    ${fld('p-title', 'Title', v.title)}
    <div class="two">${fld('p-cat', 'Category', v.category, { list: 'cat-list' })}<datalist id="cat-list">${cats.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>${fld('p-status', 'Status', v.status, { options: POL_STATUSES })}</div>
    <div class="two">${fld('p-owner', 'Owner', v.owner, { ph: 'Who writes or owns it' })}${fld('p-due', 'Due date', v.dueDate, { type: 'date' })}</div>
    <div class="two">${fld('p-appr', 'Approved on', v.approvedDate, { type: 'date' })}${fld('p-rev', 'Next review', v.reviewDate, { type: 'date' })}</div>
    ${fld('p-link', 'Link to the document', v.link, { type: 'url', ph: 'https://…' })}
    ${v.link && /^https?:\/\//.test(v.link) ? `<p><a href="${esc(v.link)}" target="_blank" rel="noopener">Open document ↗</a></p>` : ''}
    ${fld('p-notes', 'Notes', v.notes, { textarea: true })}
    ${canEdit() ? `<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" id="p-save">${p ? 'Save' : 'Add policy'}</button>${p && isAdmin() ? '<button class="btn danger" id="p-del">Delete</button>' : ''}</div>` : ''}`);
  $('#p-status')?.addEventListener('change', (e) => { if (e.target.value === 'Approved' && !$('#p-appr').value) $('#p-appr').value = new Date().toISOString().slice(0, 10); });
  $('#p-save')?.addEventListener('click', async () => {
    const link = val('p-link');
    if (link && !/^https?:\/\//.test(link)) { toast('The link must start with https://'); return; }
    const data = { title: val('p-title'), category: val('p-cat') || 'Other', status: val('p-status'), owner: val('p-owner'), dueDate: val('p-due'),
      approvedDate: val('p-appr'), reviewDate: val('p-rev'), link, notes: $('#p-notes').value.trim(), updatedAt: serverTimestamp(), updatedBy: state.user.uid };
    if (!data.title) { toast('Enter a title'); return; }
    try {
      if (p) await updateDoc(doc(db, 'rt_policies', p.id), data);
      else await addDoc(collection(db, 'rt_policies'), { ...data, suggested: false, uid: state.user.uid, createdAt: serverTimestamp() });
      await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), text: `${p ? 'updated' : 'added'} policy: ${data.title} (${data.status})`, at: serverTimestamp() });
      toast('Policy saved'); closeSheet();
    } catch (e) { toast(friendlyError(e)); }
  });
  $('#p-del')?.addEventListener('click', async () => {
    if (!confirm('Delete this policy?')) return;
    try { await deleteDoc(doc(db, 'rt_policies', p.id)); closeSheet(); toast('Deleted'); } catch (e) { toast(friendlyError(e)); }
  });
}

/* ---------- PDF report ---------- */
async function exportPdf() {
  if (!state.items.length) { toast('Nothing to export yet'); return; }
  const full = confirm('Include the full checklist (every item) as an appendix?\n\nOK = full report, Cancel = summary only');
  toast('Preparing PDF…');
  let lib;
  try { lib = await import('./vendor/pdf-4.2.1.js'); } catch (e) { toast('Could not load the PDF tool. Check your connection.'); return; }
  const { jsPDF, autoTable } = lib;
  const pdf = new jsPDF({ unit: 'mm', format: 'a4' });
  const W = pdf.internal.pageSize.getWidth();
  const M = 14;
  const BRAND = [15, 118, 110];
  const BANDC = { Critical: [220, 38, 38], High: [234, 88, 12], Medium: [202, 138, 4], Low: [22, 163, 74] };
  const today = new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
  let y = 0;
  const heading = (t) => {
    if (y > 250) { pdf.addPage(); y = 18; }
    pdf.setFont('helvetica', 'bold'); pdf.setFontSize(13); pdf.setTextColor(...BRAND); pdf.text(t, M, y); y += 2;
    pdf.setDrawColor(...BRAND); pdf.setLineWidth(0.4); pdf.line(M, y, W - M, y); y += 5; pdf.setTextColor(20);
  };
  const para = (t, size = 9.5) => {
    pdf.setFont('helvetica', 'normal'); pdf.setFontSize(size); pdf.setTextColor(60);
    const lines = pdf.splitTextToSize(t, W - 2 * M); pdf.text(lines, M, y); y += lines.length * size * 0.42 + 2; pdf.setTextColor(20);
  };
  const table = (head, body, opts = {}) => {
    autoTable(pdf, { startY: y, head: [head], body, margin: { left: M, right: M }, theme: 'grid',
      styles: { fontSize: 8, cellPadding: 1.6, overflow: 'linebreak', lineColor: [226, 232, 240], lineWidth: 0.1 },
      headStyles: { fillColor: BRAND, textColor: 255, fontStyle: 'bold' }, alternateRowStyles: { fillColor: [248, 250, 252] }, ...opts });
    y = pdf.lastAutoTable.finalY + 8;
  };

  // Cover band
  pdf.setFillColor(...BRAND); pdf.rect(0, 0, W, 38, 'F');
  pdf.setTextColor(255); pdf.setFont('helvetica', 'bold'); pdf.setFontSize(20);
  pdf.text('Radiology Department Readiness Report', M, 17);
  pdf.setFont('helvetica', 'normal'); pdf.setFontSize(10);
  pdf.text(`Generated ${today} by ${displayName()} · Radiologytrack`, M, 27);
  y = 50;

  // Summary
  const s = stats(state.items);
  const p = pct(s.mustDone, s.must);
  const go = s.mustDone === s.must && s.must > 0;
  pdf.setFillColor(...(go ? [22, 163, 74] : [234, 88, 12])); pdf.roundedRect(M, y - 7, W - 2 * M, 22, 3, 3, 'F');
  pdf.setTextColor(255); pdf.setFont('helvetica', 'bold'); pdf.setFontSize(15);
  pdf.text(go ? 'Ready to open' : 'Not ready to open yet', M + 5, y + 1);
  pdf.setFont('helvetica', 'normal'); pdf.setFontSize(10);
  pdf.text(`${s.mustDone} of ${s.must} must-have items are ready or not needed (${p}%). ${s.problem} item(s) have a problem; ${s.notChecked} are not checked yet.`, M + 5, y + 9);
  y += 26; pdf.setTextColor(20);

  // Effort
  const e = effortStats();
  heading('Preparation effort');
  table(['Measure', 'Value'], [
    ['Checklist items checked', `${e.checked} of ${e.total} (${pct(e.checked, e.total)}%), by ${e.checkers} ${e.checkers === 1 ? 'person' : 'people'}`],
    ['Staff trained on equipment', `${e.people} ${e.people === 1 ? 'person' : 'people'}, ${e.sessions} training session${e.sessions === 1 ? '' : 's'}, ${Math.round(e.hours * 10) / 10} hours; ${e.competent} signed off as competent`],
    ['Machines in the equipment register', `${e.machines} (${e.machinesWithTraining} with training recorded, ${e.inUse} in clinical use)`],
    ['Policies and guidelines', `${e.polApproved} approved of ${e.polNeeded} needed`],
    ['Team findings', `${e.fResolved} resolved of ${e.fTotal}`],
  ], { columnStyles: { 0: { cellWidth: 65, fontStyle: 'bold' } } });

  // Areas
  heading('Readiness by area');
  table(['Area', 'Must-haves done', 'Ready', 'Problems', 'Not checked', 'Readiness'], areas().map(([a, its]) => {
    const x = stats(its); return [a, `${x.mustDone}/${x.must}`, x.ready, x.problem, x.notChecked, `${pct(x.mustDone, x.must)}%`];
  }), { columnStyles: { 1: { halign: 'center' }, 2: { halign: 'center' }, 3: { halign: 'center' }, 4: { halign: 'center' }, 5: { halign: 'center', fontStyle: 'bold' } } });

  // Risk matrix
  if (y > 190) { pdf.addPage(); y = 18; }
  heading('Risk matrix (open items and findings)');
  const openItems = state.items.filter(itemOpen); const openF = state.findings.filter(findingOpen);
  const cw = 24; const ch = 11; const x0 = M + 30;
  pdf.setFontSize(8);
  for (let l = 5; l >= 1; l--) {
    const yy = y + (5 - l) * ch;
    pdf.setTextColor(80); pdf.setFont('helvetica', 'normal'); pdf.text(`${l} ${LIKELIHOOD[l]}`, M, yy + 7);
    for (let i = 1; i <= 5; i++) {
      const n = openItems.filter((x) => itemLik(x) === l && itemImpact(x) === i).length + openF.filter((x) => (x.likelihood || 3) === l && (x.impact || 3) === i).length;
      const c = BANDC[band(l * i)];
      pdf.setFillColor(...(n ? c : c.map((v) => Math.round(v + (255 - v) * 0.75))));
      pdf.rect(x0 + (i - 1) * cw, yy, cw - 1, ch - 1, 'F');
      if (n) { pdf.setTextColor(255); pdf.setFont('helvetica', 'bold'); pdf.setFontSize(10); pdf.text(String(n), x0 + (i - 1) * cw + cw / 2 - 0.5, yy + 6.5, { align: 'center' }); pdf.setFontSize(8); }
    }
  }
  pdf.setTextColor(80); pdf.setFont('helvetica', 'normal');
  for (let i = 1; i <= 5; i++) pdf.text(`${i} ${IMPACT[i]}`, x0 + (i - 1) * cw + cw / 2 - 0.5, y + 5 * ch + 4, { align: 'center' });
  pdf.text('Rows: likelihood. Columns: impact.', M, y + 5 * ch + 9);
  y += 5 * ch + 15;
  const { c: rc, f: rf } = riskCounts();
  para(`Open checklist items by risk level: ${BANDS.map((b) => `${b} ${rc[b]}`).join(', ')}. Open findings: ${BANDS.map((b) => `${b} ${rf[b]}`).join(', ')}. Score = impact × likelihood (Critical 20–25, High 10–16, Medium 5–9, Low 1–4).`);

  // Findings
  if (state.findings.length) {
    heading('Team findings (risk register)');
    table(['Topic', 'Finding', 'Rating', 'Score', 'Status', 'Follow up', 'Owner / due'], state.findings.map((f) => [f.title, f.finding, f.rating || '', findingScore(f), f.status || 'Open', f.dept || '', [f.owner, f.due && fmtDate(f.due)].filter(Boolean).join(' · ')]),
      { columnStyles: { 0: { cellWidth: 26, fontStyle: 'bold' }, 1: { cellWidth: 55 }, 3: { halign: 'center' } },
        didParseCell: (d) => { if (d.section === 'body' && d.column.index === 2 && BANDC[d.cell.raw]) { d.cell.styles.textColor = BANDC[d.cell.raw]; d.cell.styles.fontStyle = 'bold'; } } });
  }

  // Problems + critical open
  const probs = state.items.filter((i) => i.status === 'Problem');
  heading(`Open problems (${probs.length})`);
  if (probs.length) table(['ID', 'Item', 'Area', 'Risk', 'Follow up', 'Fix by'], probs.map((i) => [i.id, i.item, i.area, `${band(itemScore(i))} ${itemScore(i)}`, i.dept || '', [i.fix_owner, i.fix_due && fmtDate(i.fix_due)].filter(Boolean).join(' · ')]),
    { columnStyles: { 0: { cellWidth: 16 }, 1: { cellWidth: 60 } } });
  else para('No open problems.');
  const crit = openItems.filter((i) => i.status !== 'Problem' && band(itemScore(i)) === 'Critical');
  if (crit.length) {
    heading(`Critical-risk items not yet checked (${crit.length})`);
    table(['ID', 'Item', 'Area', 'Possible risk if not met', 'Follow up'], crit.map((i) => [i.id, i.item, i.area, i.risk || '', i.dept || '']), { columnStyles: { 0: { cellWidth: 16 }, 1: { cellWidth: 52 } } });
  }

  const openUpd = state.updates.filter((u) => u.status !== 'Done');
  if (state.updates.length) {
    heading(`Open issues and follow-up from daily updates (${openUpd.length} open)`);
    if (openUpd.length) table(['Date', 'Issue / action', 'Area', 'Follow-up by', 'Due', 'Status'], openUpd.map((u) => [fmtDate(u.date), u.text, u.area || '', [u.followUp, u.followDept].filter(Boolean).join(' · '), u.due ? fmtDate(u.due) : '', u.status]),
      { columnStyles: { 0: { cellWidth: 20 }, 1: { cellWidth: 70 } } });
    else para('No open issues.');
  }
  if (state.standards.length) {
    heading(`OHAS standards coverage (${state.standards.length})`);
    table(['Code', 'Standard', 'Items linked', 'Ready', 'Problems', 'Readiness'], state.standards.map((x) => { const l = stdItems(x.code); const st = stats(l);
      return [x.code, x.title || '', l.length, st.done, st.problem, l.length ? pct(st.done, st.total) + '%' : 'No items']; }), { columnStyles: { 0: { cellWidth: 20, fontStyle: 'bold' }, 1: { cellWidth: 80 } } });
  }
  // Equipment
  heading(`Equipment register (${machinesList().length})`);
  if (machinesList().length) table(['Machine', 'Modality', 'Make / model', 'Serial', 'Installed', 'Status', 'Staff trained', 'Specifications'], machinesList().map((m) => [m.name, m.modality || '', [m.manufacturer, m.model].filter(Boolean).join(' '), m.serial || '', m.installDate ? fmtDate(m.installDate) : '', m.status || '', new Set(trainingFor(m.id).map((t) => (t.staff || '').toLowerCase())).size, m.specs || '']),
    { columnStyles: { 0: { fontStyle: 'bold', cellWidth: 24 }, 6: { halign: 'center' }, 7: { cellWidth: 42 } } });
  else para('No machines registered.');
  if (accessoriesList().length) {
    heading(`Accessory equipment (${e.accessories})`);
    table(['Room', 'Accessory', 'Qty', 'Make / model', 'Serial', 'Status'], accessoriesList().map((a) => [a.area, a.name, a.qty || 1, [a.manufacturer, a.model].filter(Boolean).join(' '), a.serial || '', a.status || '']),
      { columnStyles: { 0: { cellWidth: 30 }, 1: { cellWidth: 55 }, 2: { halign: 'center' } } });
  }
  const filledRooms = state.rooms.filter((r) => ROOM_FIELDS.some(([k]) => r[k]));
  if (filledRooms.length) {
    heading(`Room details (${filledRooms.length})`);
    table(['Room', ...ROOM_FIELDS.slice(0, 6).map(([, l]) => l)], filledRooms.map((r) => [r.area, ...ROOM_FIELDS.slice(0, 6).map(([k]) => r[k] || '')]), { styles: { fontSize: 7.5 } });
  }

  // Training
  heading(`Staff training log (${state.training.length} session${state.training.length === 1 ? '' : 's'})`);
  if (state.training.length) table(['Staff', 'Role', 'Machine', 'Date', 'Hours', 'Type', 'Trainer', 'Competent'], state.training.map((t) => [t.staff, t.role || '', eqName(t.equipmentId), fmtDate(t.date), t.hours || '', t.type || '', t.trainer || '', t.competent ? 'Yes' : 'No']),
    { columnStyles: { 4: { halign: 'center' }, 7: { halign: 'center' } } });
  else para('No training recorded yet.');

  // Policies
  heading(`Policies and guidelines (${e.polApproved} of ${e.polNeeded} approved)`);
  if (state.policies.length) table(['Category', 'Policy', 'Status', 'Owner', 'Due / approved'], state.policies.map((x) => [x.category || '', x.title, x.status, x.owner || '', x.status === 'Approved' ? (x.approvedDate ? 'Approved ' + fmtDate(x.approvedDate) : 'Approved') : (x.dueDate ? 'Due ' + fmtDate(x.dueDate) : '')]),
    { columnStyles: { 0: { cellWidth: 30 }, 1: { cellWidth: 70 } },
      didParseCell: (d) => { if (d.section === 'body' && d.column.index === 2) { d.cell.styles.fontStyle = 'bold'; d.cell.styles.textColor = d.cell.raw === 'Approved' ? [22, 163, 74] : d.cell.raw === 'Required' ? [220, 38, 38] : [100, 116, 139]; } } });
  else para('No policies recorded.');

  if (full) {
    pdf.addPage(); y = 18;
    heading(`Appendix: full checklist (${state.items.length} items)`);
    const SC = { Ready: [22, 163, 74], Problem: [220, 38, 38], 'Not needed': [124, 58, 237], 'Not checked': [100, 116, 139] };
    table(['ID', 'Area', 'Item', 'Level', 'Status', 'Checked', 'Risk'], state.items.map((i) => [i.id, `${i.area}\n${domainOf(i)}`, i.item, i.level, i.status, [i.checked_by, i.date_checked].filter(Boolean).join(' · '), itemOpen(i) ? `${band(itemScore(i))} ${itemScore(i)}` : 'Closed']),
      { styles: { fontSize: 7, cellPadding: 1.2 }, columnStyles: { 0: { cellWidth: 15 }, 1: { cellWidth: 24 }, 2: { cellWidth: 70 } },
        didParseCell: (d) => { if (d.section === 'body' && d.column.index === 4 && SC[d.cell.raw]) { d.cell.styles.textColor = SC[d.cell.raw]; d.cell.styles.fontStyle = 'bold'; } } });
  }

  const pages = pdf.getNumberOfPages();
  for (let k = 1; k <= pages; k++) {
    pdf.setPage(k); pdf.setFontSize(8); pdf.setTextColor(140); pdf.setFont('helvetica', 'normal');
    pdf.text(`Radiologytrack · ${today}`, M, 290); pdf.text(`Page ${k} of ${pages}`, W - M, 290, { align: 'right' });
  }
  pdf.save(`radiology-readiness-report-${new Date().toISOString().slice(0, 10)}.pdf`);
  logActivity({ id: null, item: null }, 'exported a PDF report');
}

/* ---------- Helpers for history ---------- */
function tsMs(ts) {
  if (!ts) return Date.now();
  if (ts.toMillis) return ts.toMillis();
  if (ts.toDate) return ts.toDate().getTime();
  const d = new Date(ts); return isNaN(d) ? 0 : d.getTime();
}
function timelineHtml(entries) {
  if (!entries.length) return '<div class="meta-line">No history yet.</div>';
  return entries.map((e) => `<div class="tl-row"><span class="tl-dot"></span><div><div class="tl-text"><b>${esc(e.name || '')}</b> ${esc(e.text || '')}</div>
    <div class="meta-line">${esc(fmtTime(e.at))}${e.itemId && e.showItem ? ` · <a href="#" data-item-link="${esc(e.itemId)}">${esc(e.itemId)}</a> ${esc(e.itemTitle || '')}` : ''}</div></div></div>`).join('');
}
async function loadItemHistory(it) {
  const box = $('#hist-list');
  try {
    const snap = await getDocs(query(collection(db, 'rt_activity'), where('itemId', '==', it.id)));
    const rows = snap.docs.map((d) => d.data()).sort((a, b) => tsMs(b.at) - tsMs(a.at));
    if (it.date_checked && !rows.some((r) => /status/.test(r.text || ''))) rows.push({ name: it.checked_by, text: `marked ${it.status} on ${it.date_checked} (from the original checklist)`, at: null });
    if (box) box.innerHTML = timelineHtml(rows);
  } catch (e) { if (box) box.innerHTML = `<div class="meta-line">Could not load history. ${esc(friendlyError(e))}</div>`; }
}

/* ---------- Add / edit / delete checklist items ---------- */
function nextItemId(area) {
  const its = state.allItems.filter((i) => i.area === area);
  const pre = its.length ? its[0].id.split('-')[0] : 'NEW';
  const max = state.allItems.filter((i) => i.id.startsWith(pre + '-')).reduce((m, i) => Math.max(m, Number(i.id.split('-')[1]) || 0), 0);
  return `${pre}-${String(max + 1).padStart(3, '0')}`;
}
function openItemEditor(id, presetArea) {
  if (!isAdmin()) return;
  const it = id ? state.allItems.find((i) => i.id === id) : null;
  const v = it || { area: presetArea || areas()[0]?.[0] || 'Department-wide', category: '', level: 'Must', item: '', expected: '', risk: '', impact: 3, dept: '' };
  const areaNames = allAreaNames();
  const cats = [...new Set(state.allItems.map((i) => i.category))].sort();
  sheetShell(it ? `Edit ${esc(it.id)}` : 'Add a checklist item', it ? esc(it.area) : 'Checklist', `
    <div class="two"><div class="field"><label for="ie-area">Area</label><input class="input" id="ie-area" list="ie-areas" value="${esc(v.area)}"><datalist id="ie-areas">${areaNames.map((a) => `<option value="${esc(a)}">`).join('')}</datalist></div>
      <div class="field"><label for="ie-cat">Category</label><input class="input" id="ie-cat" list="ie-cats" value="${esc(v.category)}"><datalist id="ie-cats">${cats.map((c) => `<option value="${esc(c)}">`).join('')}</datalist></div></div>
    <div class="field"><label for="ie-dom">Domain <span class="meta-line">(suggested: ${esc(suggestDomain(v))})</span></label><select class="input" id="ie-dom">${DOMAINS.map((d) => `<option ${d === (it ? domainOf(it) : suggestDomain(v)) ? 'selected' : ''}>${esc(d)}</option>`).join('')}</select></div>
    <div class="field"><label for="ie-std">OHAS standards (codes, separated by commas)</label><input class="input" id="ie-std" list="std-list" value="${esc((v.standards || []).join(', '))}" placeholder="${state.standards.length ? 'e.g. ' + esc(state.standards[0].code) : 'Add standards on the Standards page first, or type codes'}">
      <datalist id="std-list">${state.standards.map((x) => `<option value="${esc(x.code)}">${esc(x.title || '')}</option>`).join('')}</datalist></div>
    <div class="two">${fld('ie-level', 'Level', v.level, { options: ['Must', 'Should'] })}
      <div class="field"><label for="ie-imp">Impact if not met</label><select class="input" id="ie-imp">${[1, 2, 3, 4, 5].map((n) => `<option value="${n}" ${Number(v.impact || 3) === n ? 'selected' : ''}>${n} · ${IMPACT[n]}</option>`).join('')}</select></div></div>
    ${fld('ie-item', 'Item', v.item, { textarea: true, ph: 'What has to be in place' })}
    ${fld('ie-exp', 'What ready looks like', v.expected, { textarea: true })}
    ${fld('ie-risk', 'Possible risk if not met', v.risk, { textarea: true })}
    <div class="field"><label for="ie-dept">Suggested department to follow up</label><input class="input" id="ie-dept" list="dept-list" value="${esc(v.dept || '')}">${deptDatalist()}</div>
    <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" id="ie-save">${it ? 'Save changes' : 'Add item'}</button>${it ? '<button class="btn" id="ie-back">Cancel</button>' : ''}</div>`);
  $('#ie-back')?.addEventListener('click', () => { closeSheet(); openItem(it.id); });
  $('#ie-save').addEventListener('click', async () => {
    const data = { area: val('ie-area'), category: val('ie-cat') || 'General', level: val('ie-level'), impact: Number($('#ie-imp').value),
      item: val('ie-item'), expected: val('ie-exp') || '', risk: val('ie-risk') || '', dept: val('ie-dept'), domain: $('#ie-dom').value,
      standards: [...new Set(($('#ie-std').value || '').split(/[,;]+/).map((x) => x.trim()).filter(Boolean))] };
    if (!data.area || !data.item) { toast('Enter the area and the item'); return; }
    try {
      if (it) {
        const labels = { area: 'area', category: 'category', level: 'level', impact: 'impact', item: 'item text', expected: '"what ready looks like"', risk: 'risk', dept: 'department', domain: 'domain', standards: 'standards' };
        const before = { ...it, domain: domainOf(it), standards: (it.standards || []).join(', ') };
        data.standards = data.standards.join(', ');
        const changed = Object.keys(data).filter((k) => String(data[k] ?? '') !== String(before[k] ?? ''));
        if (!changed.length) { toast('No changes'); return; }
        await updateDoc(doc(db, 'rt_items', it.id), { ...data, standards: data.standards ? data.standards.split(', ') : [], updatedAt: serverTimestamp(), updatedBy: state.user.uid });
        const detail = changed.map((k) => (['item', 'expected', 'risk'].includes(k) ? labels[k] : `${labels[k]} from "${before[k] ?? ''}" to "${data[k] ?? ''}"`)).join('; ');
        await logActivity({ ...it, ...data }, `edited ${detail}`);
        toast('Item saved'); closeSheet(); openItem(it.id);
      } else {
        const newId = nextItemId(data.area);
        const order = Math.max(0, ...state.allItems.filter((i) => i.area === data.area).map((i) => i.order ?? 0)) + 0.5;
        await setDoc(doc(db, 'rt_items', newId), { ...data, status: 'Not checked', checked_by: null, date_checked: null, fix_owner: null, fix_due: null,
          order, createdBy: displayName(), updatedAt: serverTimestamp(), updatedBy: state.user.uid });
        await logActivity({ id: newId, ...data }, 'added this item');
        toast(`Added ${newId}`); closeSheet();
      }
    } catch (e) { toast(friendlyError(e)); }
  });
}
async function deleteItem(it) {
  if (!confirm(`Delete ${it.id}?\n\n"${it.item}"\n\nIt is removed from the checklist and the readiness figures, but kept in the history. You can restore it from Checklist → Deleted items.`)) return;
  try {
    await updateDoc(doc(db, 'rt_items', it.id), { deleted: true, deletedAt: serverTimestamp(), deletedBy: displayName(), updatedAt: serverTimestamp(), updatedBy: state.user.uid });
    await logActivity(it, 'deleted this item');
    closeSheet(); toast(`${it.id} deleted`);
  } catch (e) { toast(friendlyError(e)); }
}
async function restoreItem(id) {
  const it = state.allItems.find((i) => i.id === id);
  try {
    await updateDoc(doc(db, 'rt_items', id), { deleted: false, updatedAt: serverTimestamp(), updatedBy: state.user.uid });
    await logActivity(it, 'restored this item');
    toast(`${id} restored`);
  } catch (e) { toast(friendlyError(e)); }
}

/* ---------- Area page: notes, items, history ---------- */
const NOTE_KINDS = ['Progress', 'Issue', 'Decision', 'Handover', 'General'];
let areaLegacyUnsub = null; let areaLegacy = []; let areaLegacyKey = null;
function viewArea(area) {
  const its = state.items.filter((i) => i.area === area);
  if (!state.itemsLoaded) return '<div class="boot" style="min-height:40vh"><div class="spinner"></div></div>';
  if (!its.length && !state.notes.some((n) => n.area === area) && !customAreas().includes(area)) return `<div class="card empty">Area not found. <a href="#/home">Back to overview</a></div>`;
  const a = stats(its);
  const ap = pct(a.mustDone, a.must);
  const notes = state.notes.filter((n) => n.area === area);
  const key = areaKey(area);
  if (areaLegacyKey !== key) {
    if (areaLegacyUnsub) areaLegacyUnsub();
    areaLegacyKey = key; areaLegacy = [];
    areaLegacyUnsub = onSnapshot(collection(db, 'rt_areas', key, 'comments'), (snap) => {
      areaLegacy = snap.docs.map((d) => ({ id: d.id, legacy: true, kind: 'General', date: null, ...d.data() }));
      if (currentRoute().page === 'area' && areaLegacy.length) route(true);
    }, () => {});
  }
  const allNotes = [...notes, ...areaLegacy].sort((x, y) => (y.date || '').localeCompare(x.date || '') || tsMs(y.createdAt) - tsMs(x.createdAt));
  const tab = state.areaTab;
  return `
  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><a class="back-link" href="#/home">← Overview</a>
    ${isAdmin() ? '<div style="display:flex;gap:6px"><button class="btn small" id="rename-area">Rename</button><button class="btn small danger" id="remove-area">Remove</button></div>' : ''}</div>
  <section class="area-hero">
    ${areaBadge(area)}
    <div class="grow"><h1>${esc(area)}</h1><p>${a.mustDone}/${a.must} must-haves ready · ${a.problem} problem${a.problem === 1 ? '' : 's'} · ${a.notChecked} to check</p>${bar(a)}</div>
    <div class="ring small ${ap === 100 ? 'done' : ''}" style="--p:${ap}"><span>${ap}%</span></div>
  </section>
  <div class="tabs">
    <button class="tab ${tab === 'room' ? 'on' : ''}" data-atab="room">Room</button>
    <button class="tab ${tab === 'notes' ? 'on' : ''}" data-atab="notes">Notes (${allNotes.length})</button>
    <button class="tab ${tab === 'items' ? 'on' : ''}" data-atab="items">Items (${its.length})</button>
    <button class="tab ${tab === 'history' ? 'on' : ''}" data-atab="history">History</button>
  </div>
  ${tab === 'room' ? roomTab(area, its) : tab === 'notes' ? `
    ${canEdit() ? `<button class="btn primary block" id="add-note" style="margin-bottom:12px">+ Add a note for ${esc(area)}</button>` : ''}
    ${allNotes.length ? `<div class="timeline notes">${allNotes.map((n) => `<div class="note-card kind-${esc(n.kind || 'General')}" ${n.legacy ? '' : `data-note="${esc(n.id)}"`}>
      <div class="note-head"><span class="tag kind">${esc(n.kind || 'General')}</span><span class="meta-line">${n.date ? esc(fmtDate(n.date)) : esc(fmtTime(n.createdAt))} · ${esc(n.author || '')}${n.editedAt ? ' · edited' : ''}</span></div>
      <div class="note-text">${esc(n.text)}</div></div>`).join('')}</div>`
      : '<div class="card empty"><div class="big">📝</div>No notes for this area yet. Use notes to record progress, issues and decisions over time.</div>'}`
  : tab === 'items' ? `
    <div style="display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap"><a class="btn small" href="#/checklist" id="area-filter-link">Open in checklist with filters</a>${isAdmin() ? '<button class="btn small primary" id="area-add-item">+ Add item</button>' : ''}</div>
    ${its.map(itemRow).join('')}`
  : `<div class="card"><div id="area-hist" class="timeline"><div class="meta-line">Loading history…</div></div></div>`}`;
}
function bindArea(main, area) {
  main.querySelectorAll('[data-atab]').forEach((b) => b.addEventListener('click', () => { state.areaTab = b.dataset.atab; route(true); }));
  $('#add-note', main)?.addEventListener('click', () => openNote(null, area));
  main.querySelectorAll('[data-note]').forEach((el) => el.addEventListener('click', () => openNote(el.dataset.note, area)));
  $('#area-add-item', main)?.addEventListener('click', () => openItemEditor(null, area));
  $('#edit-room', main)?.addEventListener('click', () => openRoom(area));
  $('#rename-area', main)?.addEventListener('click', () => renameArea(area));
  $('#remove-area', main)?.addEventListener('click', () => removeArea(area));
  $('#add-acc', main)?.addEventListener('click', () => openEquipment(null, { kind: 'Accessory', area }));
  $('#add-mach', main)?.addEventListener('click', () => openEquipment(null, { area }));
  main.querySelectorAll('[data-domain-area]').forEach((el) => el.addEventListener('click', () => { state.filters = { q: '', area, status: 'All', level: 'All', risk: 'All', domain: el.dataset.domainArea }; location.hash = '#/checklist'; }));
  $('#area-filter-link', main)?.addEventListener('click', () => { state.filters = { q: '', area, status: 'All', level: 'All', risk: 'All', domain: 'All' }; });
  if (state.areaTab === 'history') loadAreaHistory(area);
}
async function loadAreaHistory(area) {
  const box = $('#area-hist');
  try {
    const ids = state.allItems.filter((i) => i.area === area).map((i) => i.id);
    const chunks = []; for (let k = 0; k < ids.length; k += 30) chunks.push(ids.slice(k, k + 30));
    const snaps = await Promise.all([getDocs(query(collection(db, 'rt_activity'), where('area', '==', area))),
      ...chunks.map((c) => getDocs(query(collection(db, 'rt_activity'), where('itemId', 'in', c))))]);
    const seen = new Set(); const rows = [];
    snaps.forEach((sn) => sn.docs.forEach((d) => { if (!seen.has(d.id)) { seen.add(d.id); rows.push({ ...d.data(), showItem: true }); } }));
    rows.sort((x, y) => tsMs(y.at) - tsMs(x.at));
    if (!box || !document.body.contains(box)) return;
    box.innerHTML = timelineHtml(rows);
    box.querySelectorAll('[data-item-link]').forEach((l) => l.addEventListener('click', (e) => { e.preventDefault(); openItem(l.dataset.itemLink); }));
  } catch (e) { if (box) box.innerHTML = `<div class="meta-line">Could not load history. ${esc(friendlyError(e))}</div>`; }
}
function openNote(id, area) {
  const n = id ? state.notes.find((x) => x.id === id) : null;
  const mine = n && n.uid === state.user.uid;
  const editable = !n ? canEdit() : (isAdmin() || (canEdit() && mine));
  const v = n || { kind: 'Progress', date: new Date().toISOString().slice(0, 10), text: '' };
  sheetShell(n ? 'Note' : `New note · ${esc(area)}`, n ? `${esc(n.author || '')} · ${esc(area)}` : 'Progress notes are kept with their date and author', `
    <div class="two"><div class="field"><label for="n-kind">Type</label><select class="input" id="n-kind" ${editable ? '' : 'disabled'}>${NOTE_KINDS.map((k) => `<option ${k === v.kind ? 'selected' : ''}>${k}</option>`).join('')}</select></div>
      <div class="field"><label for="n-date">Date</label><input class="input" type="date" id="n-date" value="${esc(v.date || '')}" ${editable ? '' : 'disabled'}></div></div>
    <div class="field"><label for="n-text">Note</label><textarea class="input" id="n-text" style="min-height:140px" ${editable ? '' : 'disabled'} placeholder="What happened, what was decided, what is still pending…">${esc(v.text)}</textarea></div>
    ${n && n.editedAt ? `<div class="meta-line" style="margin-bottom:8px">Last edited ${esc(fmtTime(n.editedAt))}${n.editedBy ? ' by ' + esc(n.editedBy) : ''}</div>` : ''}
    ${editable ? `<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" id="n-save">${n ? 'Save' : 'Add note'}</button>${n && isAdmin() ? '<button class="btn danger" id="n-del">Delete</button>' : ''}</div>` : ''}`);
  $('#n-save')?.addEventListener('click', async () => {
    const text = $('#n-text').value.trim();
    if (!text) { toast('Write the note first'); return; }
    const data = { kind: $('#n-kind').value, date: $('#n-date').value || new Date().toISOString().slice(0, 10), text };
    try {
      if (n) {
        await updateDoc(doc(db, 'rt_notes', n.id), { ...data, editedAt: serverTimestamp(), editedBy: displayName() });
        await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), area, text: `edited a ${data.kind.toLowerCase()} note: "${text.slice(0, 80)}${text.length > 80 ? '…' : ''}" (was: "${(n.text || '').slice(0, 60)}${(n.text || '').length > 60 ? '…' : ''}")`, at: serverTimestamp() });
      } else {
        await addDoc(collection(db, 'rt_notes'), { ...data, area, uid: state.user.uid, author: displayName(), createdAt: serverTimestamp() });
        await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), area, text: `added a ${data.kind.toLowerCase()} note on ${area}: "${text.slice(0, 80)}${text.length > 80 ? '…' : ''}"`, at: serverTimestamp() });
      }
      toast('Note saved'); closeSheet();
    } catch (e) { toast(friendlyError(e)); }
  });
  $('#n-del')?.addEventListener('click', async () => {
    if (!confirm('Delete this note? A record that it was deleted stays in the area history.')) return;
    try {
      await deleteDoc(doc(db, 'rt_notes', n.id));
      await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), area, text: `deleted a note: "${(n.text || '').slice(0, 80)}"`, at: serverTimestamp() });
      closeSheet(); toast('Note deleted');
    } catch (e) { toast(friendlyError(e)); }
  });
}

/* ---------- Staff from the Duty rota ---------- */
let rotaSynced = false;
async function syncRotaStaff(silent) {
  if (!isAdmin() || (silent && rotaSynced)) return;
  rotaSynced = true;
  try {
    const snap = await getDocs(collection(db, 'staff'));
    const seen = new Set();
    const b = writeBatch(db);
    let n = 0;
    snap.docs.forEach((d) => {
      const x = d.data();
      if (!x.name) return;
      seen.add(d.id);
      const cur = state.staff.find((s0) => s0.id === d.id);
      const next = { name: x.name, group: x.group || '', order: x.order ?? 999, active: x.show !== false, source: 'Duty rota' };
      if (!cur || cur.name !== next.name || cur.group !== next.group || cur.active !== next.active || cur.order !== next.order) { b.set(doc(db, 'rt_staff', d.id), { ...next, syncedAt: serverTimestamp() }); n++; }
    });
    state.staff.filter((s0) => s0.source === 'Duty rota' && !seen.has(s0.id) && s0.active).forEach((s0) => { b.update(doc(db, 'rt_staff', s0.id), { active: false, syncedAt: serverTimestamp() }); n++; });
    if (n) await b.commit();
    if (!silent) toast(n ? `Updated ${n} staff from the Duty rota` : 'Staff list already up to date');
  } catch (e) {
    if (!silent) toast(e?.code === 'permission-denied' ? 'Your account cannot read the Duty rota staff list.' : friendlyError(e));
  }
}
const rotaNames = () => state.staff.filter((x) => x.active !== false);


/* ---------- Domains ---------- */
const DOMAINS = ['Equipment function and QA', 'Radiation and MRI safety', 'IT, PACS and communication', 'Emergency and resuscitation',
  'Infection prevention and control', 'Patient safety and care', 'Medicines and supplies', 'Facilities and environment', 'Staffing and training', 'Move and service continuity', 'Quality and accreditation'];
const DOMAIN_COLORS = ['#0ea5e9', '#f59e0b', '#6366f1', '#ef4444', '#10b981', '#ec4899', '#8b5cf6', '#64748b', '#14b8a6', '#f97316', '#0891b2'];
const domainColor = (d) => DOMAIN_COLORS[Math.max(0, DOMAINS.indexOf(d))];
const CAT_DOMAIN = {
  'Function': 0, 'Safety and support': 0, 'Small equipment': 0,
  'Radiation safety': 1, 'Magnet safety': 1, 'Licence and records': 1,
  'Connectivity': 2, 'PACS, RIS and reading rooms': 2, 'Computers, phones and printing': 2,
  'Checks and records': 3, 'On top of the trolley': 3, 'Drawer 1: medicines': 3, 'Drawer 2: airway': 3, 'Drawer 3: cannulas and supplies': 3,
  'Drawer 4: fluids and bag-mask': 3, 'Oxygen and suction': 3, 'Fire and emergency': 3, 'If something fails': 3,
  'Hand hygiene': 4, 'Protective equipment (PPE)': 4, 'Cleaning and linen': 4, 'Sharps, waste and spills': 4,
  'Patient safety': 5, 'Patient care in imaging': 5, 'Comfort and dignity': 5,
  'Medicines': 6, 'Small items': 6,
  'Room': 7, 'Rooms and building': 7, 'Water and toilets': 7,
  'Staff and training': 8,
  'The move itself': 9, 'Service on move day': 9, 'Accreditation (OHAS)': 10,
};
function suggestDomain(i) {
  const t = `${i.item || ''} ${i.expected || ''}`.toLowerCase();
  const c = i.category || '';
  if (['Function', 'Safety and support', 'Room'].includes(c)) {
    if (/\btrained\b|\btraining\b|competen/.test(t) && !/emergency stop/.test(t)) return DOMAINS[8];
    if (/emergency trolley|crash|defib|oxygen|suction|resus/.test(t)) return DOMAINS[3];
    if (/contrast|cannula|saline|consumable|spare parts/.test(t) && c !== 'Function') return DOMAINS[6];
    if (/pacs|ris\b|worklist|dicom|network/.test(t)) return DOMAINS[2];
    if (/dose|lead|shield|radiation|magnet|zone/.test(t)) return DOMAINS[1];
  }
  if (c in CAT_DOMAIN) return DOMAINS[CAT_DOMAIN[c]];
  if (/infection|hygiene|clean|ppe|glove|mask|waste|sharps/.test(t)) return DOMAINS[4];
  if (/pacs|network|phone|computer|printer/.test(t)) return DOMAINS[2];
  if (/radiation|dose|lead|magnet/.test(t)) return DOMAINS[1];
  if (/emergency|crash|oxygen|suction|fire/.test(t)) return DOMAINS[3];
  if (/train|staff|rota/.test(t)) return DOMAINS[8];
  if (/medicine|drug|stock|supplies/.test(t)) return DOMAINS[6];
  if (/patient/.test(t)) return DOMAINS[5];
  if (/room|door|air|power|water|light/.test(t)) return DOMAINS[7];
  return DOMAINS[0];
}
const domainOf = (i) => (i.domain && DOMAINS.includes(i.domain) ? i.domain : suggestDomain(i));
function domainSection() {
  const rows = DOMAINS.map((d) => { const its = state.items.filter((i) => domainOf(i) === d); return [d, its, stats(its)]; }).filter(([, its]) => its.length);
  return `<div class="section-title">Readiness by domain</div>
  <div class="card dom-card">${rows.map(([d, its, st]) => `<button class="dom-row" data-domain="${esc(d)}" style="--dc:${domainColor(d)}">
    <span class="dom-dot"></span><span class="grow"><span class="dom-name">${esc(d)}</span>${bar(st)}</span>
    <span class="dom-num"><b>${pct(st.done, st.total)}%</b><small>${st.done}/${st.total}${st.problem ? ` · <span class="warn-txt">${st.problem} problem${st.problem > 1 ? 's' : ''}</span>` : ''}</small></span></button>`).join('')}</div>`;
}

/* ---------- Rooms + accessories ---------- */
const ROOM_FIELDS = [
  ['roomNo', 'Room number / name', 'e.g. G-114, CT Room 1'], ['location', 'Location', 'Floor, wing, nearest entrance'],
  ['size', 'Room size', 'e.g. 6 × 7 m, control room 3 × 4 m'], ['shielding', 'Shielding / RF cage', 'e.g. 2 mm Pb walls, lead glass window, RF cage tested'],
  ['power', 'Power and UPS', 'e.g. dedicated 3-phase supply, UPS 30 min, generator backup'], ['hvac', 'Air conditioning', 'e.g. 20–22 °C, 40–60% humidity, chiller'],
  ['gases', 'Medical gases', 'e.g. oxygen, suction, medical air wall points'], ['access', 'Access', 'e.g. door 1.4 m wide, bed access, MR Zone IV'],
  ['phone', 'Phone extension', ''], ['keyHolder', 'Key holder / room lead', ''],
];
const roomOf = (area) => state.rooms.find((r) => r.id === areaKey(area)) || null;
function accRow(a) {
  return `<div class="list-row" data-acc="${esc(a.id)}" style="cursor:pointer">
    <div class="acc-ico">🧰</div>
    <div class="grow"><div class="name">${esc(a.name)}${Number(a.qty) > 1 ? ` <span class="small">× ${esc(a.qty)}</span>` : ''}</div>
    <div class="small">${esc([a.manufacturer, a.model].filter(Boolean).join(' ') || 'Make and model not entered')}${a.serial ? ' · S/N ' + esc(a.serial) : ''}</div></div>
    <span class="tag status ${eqStCls(a.status)}" style="flex:none">${esc(a.status || 'To confirm')}</span></div>`;
}
function machineCard(m) {
  const tr = trainingFor(m.id);
  const ppl = new Set(tr.map((t) => (t.staff || '').toLowerCase())).size;
  const specs = [['Make', m.manufacturer], ['Model', m.model], ['Serial', m.serial], ['Asset', m.asset], ['Installed', m.installDate && fmtDate(m.installDate)],
    ['Warranty to', m.warrantyEnd && fmtDate(m.warrantyEnd)], ['Supplier', m.supplier], ['Service', m.serviceContact]].filter(([, v]) => v);
  return `<button class="card mach-card" data-eq="${esc(m.id)}">
    <div class="ac-top"><div class="mach-ico">🖥️</div><div class="ac-title"><h3>${esc(m.name)}</h3><div class="meta"><span>${esc(m.modality || '')}</span><span>🎓 ${ppl} trained</span></div></div>
      <span class="tag status ${eqStCls(m.status || 'Installed')}">${esc(m.status || 'Installed')}</span></div>
    ${specs.length ? `<dl class="kv">${specs.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>` : '<div class="meta-line" style="margin-top:8px">Make, model and serial not entered yet. Tap to add.</div>'}
    ${m.specs ? `<div class="spec-text">${esc(m.specs)}</div>` : ''}
  </button>`;
}
function roomTab(area, its) {
  const r = roomOf(area) || {};
  const filled = ROOM_FIELDS.filter(([k]) => r[k]);
  const mach = machinesList().filter((m) => m.area === area);
  const acc = accessoriesList().filter((a) => a.area === area);
  const doms = DOMAINS.map((d) => [d, its.filter((i) => domainOf(i) === d)]).filter(([, l]) => l.length);
  return `
  <div class="card room-card">
    <div class="rc-head"><h3>🚪 Room details</h3>${canEdit() ? '<button class="btn small" id="edit-room">✏️ Edit</button>' : ''}</div>
    ${filled.length ? `<dl class="kv">${filled.map(([k, l]) => `<dt>${esc(l)}</dt><dd>${esc(r[k])}</dd>`).join('')}</dl>` : '<div class="meta-line">No room details yet. Add the room number, location, size, shielding, power, air conditioning, gases and access.</div>'}
    ${r.notes ? `<div class="spec-text">${esc(r.notes)}</div>` : ''}
    ${r.updatedByName ? `<div class="meta-line" style="margin-top:8px">Updated ${esc(fmtTime(r.updatedAt))} by ${esc(r.updatedByName)}</div>` : ''}
  </div>
  <div class="section-title">Machines (${mach.length})${canEdit() ? '<button class="btn small" id="add-mach" style="margin-left:auto">+ Machine</button>' : ''}</div>
  ${mach.length ? `<div class="grid">${mach.map(machineCard).join('')}</div>` : '<div class="card empty" style="padding:20px">No machine registered in this area.</div>'}
  <div class="section-title">Accessory equipment (${acc.reduce((s0, a) => s0 + (Number(a.qty) || 1), 0)})${canEdit() ? '<button class="btn small" id="add-acc" style="margin-left:auto">+ Accessory</button>' : ''}</div>
  ${acc.length ? `<div class="card" style="padding:4px 14px">${acc.map(accRow).join('')}</div>` : `<div class="card empty" style="padding:20px">No accessory equipment recorded.${isAdmin() && state.seedVersion < SEED_VERSION ? ' Use "Add new content" on the Overview to load the suggested list.' : ''}</div>`}
  ${doms.length ? `<div class="section-title">Checklist by domain</div><div class="card dom-card">${doms.map(([d, l]) => { const st = stats(l); return `<button class="dom-row" data-domain-area="${esc(d)}" style="--dc:${domainColor(d)}">
    <span class="dom-dot"></span><span class="grow"><span class="dom-name">${esc(d)}</span>${bar(st)}</span><span class="dom-num"><b>${st.done}/${st.total}</b>${st.problem ? `<small class="warn-txt">${st.problem} problem${st.problem > 1 ? 's' : ''}</small>` : ''}</span></button>`; }).join('')}</div>` : ''}`;
}
function openRoom(area) {
  const r = roomOf(area) || {};
  sheetShell(`Room details`, esc(area), `
    ${ROOM_FIELDS.map(([k, l, ph]) => fld('r-' + k, l, r[k], { ph })).join('')}
    ${fld('r-notes', 'Other notes', r.notes, { textarea: true, ph: 'Anything else about the room' })}
    ${canEdit() ? '<button class="btn primary" id="r-save">Save room details</button>' : ''}`);
  $('#r-save')?.addEventListener('click', async () => {
    const data = { area, notes: $('#r-notes').value.trim() };
    ROOM_FIELDS.forEach(([k]) => { data[k] = val('r-' + k); });
    const changed = [...ROOM_FIELDS.map(([k, l]) => [k, l]), ['notes', 'notes']].filter(([k]) => String(data[k] ?? '') !== String(r[k] ?? '')).map(([, l]) => l.toLowerCase());
    if (!changed.length) { closeSheet(); return; }
    try {
      await setDoc(doc(db, 'rt_rooms', areaKey(area)), { ...data, updatedAt: serverTimestamp(), updatedBy: state.user.uid, updatedByName: displayName() });
      await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), area, text: `updated room details for ${area}: ${changed.join(', ')}`, at: serverTimestamp() });
      toast('Room details saved'); closeSheet();
    } catch (e) { toast(friendlyError(e)); }
  });
}
function openAccessory(m, v) {
  const areaNames = allAreaNames(v.area);
  const parents = machinesList().filter((x) => x.area === v.area);
  sheetShell(m ? esc(m.name) : 'Add accessory equipment', esc(v.area), `
    <div class="two">${fld('a-name', 'Name', v.name, { ph: 'e.g. Contrast injector' })}${fld('a-qty', 'Quantity', v.qty || 1, { type: 'number', step: 1 })}</div>
    <div class="two">${fld('a-area', 'Room / area', v.area, { options: areaNames })}${fld('a-status', 'Status', v.status || 'To confirm', { options: EQ_STATUSES })}</div>
    <div class="field"><label for="a-parent">Used with</label><select class="input" id="a-parent" ${canEdit() ? '' : 'disabled'}><option value="">The room in general</option>${parents.map((x) => `<option value="${esc(x.id)}" ${x.id === v.parent ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></div>
    <div class="two">${fld('a-man', 'Manufacturer', v.manufacturer)}${fld('a-model', 'Model', v.model)}</div>
    <div class="two">${fld('a-serial', 'Serial number', v.serial)}${fld('a-asset', 'Asset number', v.asset)}</div>
    ${fld('a-specs', 'Specifications', v.specs, { textarea: true })}
    ${fld('a-notes', 'Notes', v.notes, { textarea: true })}
    ${canEdit() ? `<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" id="a-save">${m ? 'Save' : 'Add accessory'}</button>${m && isAdmin() ? '<button class="btn danger" id="a-del">Delete</button>' : ''}</div>` : ''}`);
  $('#a-save')?.addEventListener('click', async () => {
    const data = { kind: 'Accessory', name: val('a-name'), qty: Number($('#a-qty').value) || 1, area: val('a-area'), status: val('a-status'), parent: $('#a-parent').value || null,
      manufacturer: val('a-man'), model: val('a-model'), serial: val('a-serial'), asset: val('a-asset'), specs: $('#a-specs').value.trim(), notes: $('#a-notes').value.trim(),
      updatedAt: serverTimestamp(), updatedBy: state.user.uid };
    if (!data.name) { toast('Give the accessory a name'); return; }
    try {
      if (m) await updateDoc(doc(db, 'rt_equipment', m.id), data);
      else await addDoc(collection(db, 'rt_equipment'), { ...data, order: 500, uid: state.user.uid, createdAt: serverTimestamp() });
      await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), area: data.area, text: `${m ? 'updated' : 'added'} accessory: ${data.name}${data.qty > 1 ? ' × ' + data.qty : ''} (${data.status})`, at: serverTimestamp() });
      toast('Accessory saved'); closeSheet();
    } catch (e) { toast(friendlyError(e)); }
  });
  $('#a-del')?.addEventListener('click', async () => {
    if (!confirm(`Delete ${m.name}?`)) return;
    try { await deleteDoc(doc(db, 'rt_equipment', m.id)); closeSheet(); toast('Accessory deleted'); } catch (e) { toast(friendlyError(e)); }
  });
}


/* ---------- Quick status buttons on item rows ---------- */
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-quick]');
  if (!b) return;
  e.stopPropagation(); e.preventDefault();
  const it = state.items.find((i) => i.id === b.dataset.qid);
  if (!it || !canEdit() || b.disabled) return;
  const want = b.dataset.quick;
  const next = it.status === want ? 'Not checked' : want;
  const row = b.closest('.item');
  row?.querySelectorAll('.qa-btn').forEach((x) => { x.disabled = true; x.classList.toggle('on', x.dataset.quick === next); });
  await setStatus(it, next);
  row?.querySelectorAll('.qa-btn').forEach((x) => { x.disabled = false; });
  if (next === 'Problem') openItem(it.id);
}, true);
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const row = e.target.closest?.('.item[role="button"]');
  if (row && e.target === row) { e.preventDefault(); row.click(); }
});

/* ---------- Adding, renaming and removing rooms / areas ---------- */
const AREA_TYPES = ['CT', 'MRI', 'X-ray', 'Mobile X-ray', 'Fluoroscopy', 'Ultrasound', 'Mammography', 'Bone density (DEXA)', 'Interventional / angiography',
  'Nuclear medicine', 'Reporting room', 'Reception / waiting area', 'Preparation / recovery', 'Store', 'Staff area', 'Other'];
function areaPrefix(name) {
  const m = AREA_STYLE.find(([re]) => re.test(name));
  const num = (name.match(/\d+$/) || [''])[0];
  let base = (m && /^[A-Z]{2}$/.test(m[1]) ? m[1] : name.replace(/[^A-Za-z ]/g, '').split(/\s+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 3).toUpperCase() || 'AR') + num;
  const used = new Set(state.allItems.map((i) => i.id.split('-')[0]));
  const owner = (pre) => state.allItems.find((i) => i.id.startsWith(pre + '-'))?.area;
  let pre = base; let k = 0;
  while (used.has(pre) && owner(pre) !== name) pre = base + String.fromCharCode(65 + k++);
  return pre;
}
function openAreaCreator() {
  if (!isAdmin()) return;
  const names = allAreaNames();
  sheetShell('Add a room or area', 'Overview', `
    ${fld('na-name', 'Name', '', { ph: 'e.g. X-ray room 4, Fluoroscopy room, Reporting room 2' })}
    <div class="two">${fld('na-type', 'Type', 'Other', { options: AREA_TYPES })}${fld('na-room', 'Room number', '', { ph: 'e.g. G-118' })}</div>
    ${fld('na-loc', 'Location', '', { ph: 'Floor, wing' })}
    <div class="field"><label for="na-copy">Start its checklist from</label><select class="input" id="na-copy"><option value="">An empty checklist</option>${names.map((a) => `<option value="${esc(a)}">A copy of ${esc(a)} (${state.items.filter((i) => i.area === a).length} items)</option>`).join('')}</select>
      <div class="meta-line" style="margin-top:4px">Copied items start as "Not checked". You can add, edit or delete items afterwards.</div></div>
    <button class="btn primary" id="na-save">Add room or area</button>`);
  $('#na-type').addEventListener('change', () => {
    const t = $('#na-type').value; const cur = names.find((a) => a.toLowerCase().startsWith(t.toLowerCase().split(' ')[0].replace('x-ray', 'x-ray')));
    if (cur && !$('#na-copy').value) $('#na-copy').value = cur;
  });
  $('#na-save').addEventListener('click', async () => {
    const name = val('na-name');
    if (!name) { toast('Give the room or area a name'); return; }
    if (names.some((a) => a.toLowerCase() === name.toLowerCase())) { toast('An area with this name already exists'); return; }
    const from = $('#na-copy').value;
    const btn = $('#na-save'); btn.disabled = true; btn.textContent = 'Adding…';
    try {
      await setDoc(doc(db, 'rt_rooms', areaKey(name)), { area: name, custom: true, type: val('na-type'), roomNo: val('na-room'), location: val('na-loc'),
        createdAt: serverTimestamp(), createdBy: displayName(), updatedAt: serverTimestamp(), updatedBy: state.user.uid, updatedByName: displayName() });
      let n = 0;
      if (from) {
        const pre = areaPrefix(name);
        const src = state.items.filter((i) => i.area === from);
        const base = Math.max(0, ...state.allItems.map((i) => i.order ?? 0)) + 1;
        for (let k = 0; k < src.length; k += 400) {
          const b = writeBatch(db);
          src.slice(k, k + 400).forEach((i, j) => {
            const id = `${pre}-${String(k + j + 1).padStart(3, '0')}`;
            const { id: _old, checked_by, date_checked, fix_owner, fix_due, likelihood, updatedAt, updatedBy, deleted, deletedAt, deletedBy, ...rest } = i;
            b.set(doc(db, 'rt_items', id), { ...rest, area: name, status: 'Not checked', checked_by: null, date_checked: null, fix_owner: null, fix_due: null,
              order: base + k + j, copiedFrom: i.id, createdBy: displayName(), updatedAt: serverTimestamp(), updatedBy: state.user.uid });
            n++;
          });
          await b.commit();
        }
      }
      await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), area: name, text: `added the area ${name}${from ? ` with ${n} items copied from ${from}` : ''}`, at: serverTimestamp() });
      closeSheet(); toast(`${name} added`);
      state.areaTab = 'room';
      location.hash = '#/area/' + encodeURIComponent(name);
    } catch (e) { toast(friendlyError(e)); btn.disabled = false; btn.textContent = 'Add room or area'; }
  });
}
async function renameArea(area) {
  const name = (prompt(`New name for "${area}"`, area) || '').trim();
  if (!name || name === area) return;
  if (allAreaNames().some((a) => a.toLowerCase() === name.toLowerCase())) { toast('An area with this name already exists'); return; }
  try {
    const ops = [];
    state.allItems.filter((i) => i.area === area).forEach((i) => ops.push(['u', doc(db, 'rt_items', i.id), { area: name, updatedAt: serverTimestamp(), updatedBy: state.user.uid }]));
    state.equipment.filter((e) => e.area === area).forEach((e) => ops.push(['u', doc(db, 'rt_equipment', e.id), { area: name }]));
    state.notes.filter((n) => n.area === area).forEach((n) => ops.push(['u', doc(db, 'rt_notes', n.id), { area: name }]));
    const r = roomOf(area);
    if (r) { const { id, ...rest } = r; ops.push(['s', doc(db, 'rt_rooms', areaKey(name)), { ...rest, area: name, renamedFrom: area }]); ops.push(['d', doc(db, 'rt_rooms', r.id)]); }
    for (let k = 0; k < ops.length; k += 400) {
      const b = writeBatch(db);
      ops.slice(k, k + 400).forEach(([t, ref, d]) => (t === 'u' ? b.update(ref, d) : t === 's' ? b.set(ref, d) : b.delete(ref)));
      await b.commit();
    }
    await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), area: name, text: `renamed the area "${area}" to "${name}"`, at: serverTimestamp() });
    toast('Area renamed'); location.hash = '#/area/' + encodeURIComponent(name);
  } catch (e) { toast(friendlyError(e)); }
}
async function removeArea(area) {
  const its = state.items.filter((i) => i.area === area);
  const eq = state.equipment.filter((e) => e.area === area);
  if (its.length || eq.length) { alert(`"${area}" still has ${its.length} checklist item(s) and ${eq.length} machine(s) or accessories.\n\nDelete or move them first (open each item and use Edit item), then remove the area.`); return; }
  if (!confirm(`Remove the area "${area}"? Its notes and history stay in the records.`)) return;
  try {
    const r = roomOf(area);
    if (r) await setDoc(doc(db, 'rt_rooms', r.id), { ...r, removed: true, custom: true, removedBy: displayName(), updatedAt: serverTimestamp() });
    else await setDoc(doc(db, 'rt_rooms', areaKey(area)), { area, custom: true, removed: true, removedBy: displayName(), updatedAt: serverTimestamp() });
    await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), area, text: `removed the area ${area}`, at: serverTimestamp() });
    toast('Area removed'); location.hash = '#/home';
  } catch (e) { toast(friendlyError(e)); }
}

/* ---------- OHAS standards ---------- */
const stdItems = (code) => state.items.filter((i) => (i.standards || []).includes(code));
function viewStandards() {
  const list = state.standards;
  const linked = state.items.filter((i) => (i.standards || []).length).length;
  const head = `<div class="page-head"><div><h1>OHAS standards</h1><p>${list.length ? `${list.length} standards · ${linked} of ${state.items.length} checklist items linked` : 'Link checklist items to the accreditation standards they give evidence for'}</p></div>
    ${isAdmin() ? '<button class="btn small primary" id="new-std">+ Add standards</button>' : ''}</div>`;
  if (!list.length) return head + `<div class="card empty"><div class="big">📘</div><p>No standards added yet.</p>
    <p class="meta-line">An admin can paste the OHAS radiology standards here (code, title and chapter, one per line). Each checklist item can then be linked to the standards it gives evidence for, and this page shows how ready the department is for each standard.</p></div>`;
  const chapters = new Map();
  list.forEach((x) => { const c = x.chapter || 'Standards'; if (!chapters.has(c)) chapters.set(c, []); chapters.get(c).push(x); });
  return head + [...chapters.entries()].map(([c, xs]) => `<div class="group-title"><span>${esc(c)}</span><span>${xs.length}</span></div>
    <div class="card dom-card">${xs.map((x) => { const l = stdItems(x.code); const st = stats(l);
      return `<button class="dom-row" data-std="${esc(x.code)}" style="--dc:${l.length ? (st.problem ? 'var(--problem)' : st.done === st.total ? 'var(--ready)' : 'var(--brand-2)') : 'var(--pending)'}">
      <span class="dom-dot"></span><span class="grow"><span class="dom-name">${esc(x.code)} · ${esc(x.title || '')}</span>${l.length ? bar(st) : '<span class="meta-line">No checklist items linked yet</span>'}</span>
      <span class="dom-num"><b>${l.length ? pct(st.done, st.total) + '%' : '–'}</b><small>${st.done}/${st.total}${st.problem ? ` · <span class="warn-txt">${st.problem} problem${st.problem > 1 ? 's' : ''}</span>` : ''}</small></span></button>`; }).join('')}</div>`).join('');
}
function openStandard(code) {
  const x = state.standards.find((s0) => s0.code === code);
  if (!x) return;
  const l = stdItems(code);
  const root = sheetShell(`${esc(x.code)} · ${esc(x.title || '')}`, esc(x.chapter || 'OHAS standard'), `
    ${x.text ? `<div class="expected"><b>Standard</b>${esc(x.text)}</div>` : ''}
    ${isAdmin() ? `<div class="sheet-actions"><button class="btn small" id="std-link">🔗 Link checklist items</button><button class="btn small" id="std-edit">✏️ Edit</button><button class="btn small danger" id="std-del">Delete</button></div>` : ''}
    <div class="section-title" style="margin-top:12px">Linked checklist items (${l.length})</div>
    <div id="std-items">${l.length ? l.map(itemRow).join('') : '<div class="meta-line">No checklist item is linked to this standard yet.</div>'}</div>`);
  root.querySelectorAll('#std-items [data-item]').forEach((el) => el.addEventListener('click', () => { closeSheet(); openItem(el.dataset.item); }));
  $('#std-edit')?.addEventListener('click', () => openStandardEditor(x));
  $('#std-del')?.addEventListener('click', async () => {
    if (!confirm(`Delete standard ${x.code}? It is also removed from ${l.length} linked item(s).`)) return;
    try {
      const b = writeBatch(db);
      l.forEach((i) => b.update(doc(db, 'rt_items', i.id), { standards: (i.standards || []).filter((c) => c !== code) }));
      b.delete(doc(db, 'rt_standards', x.id));
      await b.commit(); closeSheet(); toast('Standard deleted');
    } catch (e) { toast(friendlyError(e)); }
  });
  $('#std-link')?.addEventListener('click', () => openStandardLinker(x));
}
function openStandardEditor(x) {
  sheetShell(`Edit ${esc(x.code)}`, 'OHAS standard', `
    <div class="two">${fld('se-code', 'Code', x.code)}${fld('se-ch', 'Chapter', x.chapter)}</div>
    ${fld('se-title', 'Title', x.title)}${fld('se-text', 'Standard text / measurable elements', x.text, { textarea: true })}
    <button class="btn primary" id="se-save">Save</button>`);
  $('#se-save').addEventListener('click', async () => {
    try { await updateDoc(doc(db, 'rt_standards', x.id), { chapter: val('se-ch'), title: val('se-title'), text: $('#se-text').value.trim() }); toast('Saved'); openStandard(x.code); }
    catch (e) { toast(friendlyError(e)); }
  });
}
function openStandardLinker(x) {
  const start = new Set(stdItems(x.code).map((i) => i.id));
  const sel = new Set(start);
  sheetShell(`Link items to ${esc(x.code)}`, esc(x.title || ''), `
    <div class="search" style="margin-bottom:8px">${ICONS.search}<input class="input" id="sl-q" placeholder="Search checklist items…" autocomplete="off"></div>
    <div class="meta-line" id="sl-count" style="margin-bottom:6px"></div>
    <div class="picker" id="sl-list" style="max-height:50vh"></div>
    <button class="btn primary" id="sl-save" style="margin-top:12px">Save links</button>`);
  const draw = () => {
    const q = $('#sl-q').value.trim().toLowerCase();
    const rows = state.items.filter((i) => sel.has(i.id) || (q.length > 1 && `${i.id} ${i.item} ${i.area} ${i.category} ${domainOf(i)}`.toLowerCase().includes(q))).slice(0, 150);
    $('#sl-list').innerHTML = rows.length ? rows.map((i) => `<label class="pk-item"><input type="checkbox" value="${esc(i.id)}" ${sel.has(i.id) ? 'checked' : ''}><span><b>${esc(i.id)}</b> ${esc(i.item)} <span class="meta-line">· ${esc(i.area)}</span></span></label>`).join('')
      : '<div class="meta-line" style="padding:10px">Type at least two letters to find items, for example "fire", "PACS" or "lead".</div>';
    $('#sl-count').textContent = `${sel.size} item${sel.size === 1 ? '' : 's'} linked`;
  };
  $('#sl-q').addEventListener('input', draw);
  $('#sl-list').addEventListener('change', (e) => { const c = e.target; if (c.checked) sel.add(c.value); else sel.delete(c.value); $('#sl-count').textContent = `${sel.size} item${sel.size === 1 ? '' : 's'} linked`; });
  draw();
  $('#sl-save').addEventListener('click', async () => {
    const add = [...sel].filter((id) => !start.has(id)); const rem = [...start].filter((id) => !sel.has(id));
    if (!add.length && !rem.length) { openStandard(x.code); return; }
    try {
      const b = writeBatch(db);
      add.forEach((id) => { const i = state.items.find((y) => y.id === id); b.update(doc(db, 'rt_items', id), { standards: [...new Set([...(i.standards || []), x.code])] }); });
      rem.forEach((id) => { const i = state.items.find((y) => y.id === id); b.update(doc(db, 'rt_items', id), { standards: (i.standards || []).filter((c) => c !== x.code) }); });
      await b.commit();
      await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), text: `linked ${add.length} and unlinked ${rem.length} checklist item(s) for standard ${x.code}`, at: serverTimestamp() });
      toast('Links saved');
      setTimeout(() => openStandard(x.code), 300);
    } catch (e) { toast(friendlyError(e)); }
  });
}
function parseStandards(text) {
  let chapter = '';
  const out = [];
  text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).forEach((line) => {
    const parts = line.includes('\t') ? line.split('\t') : line.includes('|') ? line.split('|') : null;
    if (parts) {
      const [code, title, ch, txt] = parts.map((x) => x.trim());
      if (code) out.push({ code, title: title || '', chapter: ch || chapter, text: txt || '' });
      return;
    }
    const m = line.match(/^([A-Z]{1,6}[.\-\s]?\d+(?:[.\-]\d+)*[a-z]?)[\s:.\-–]+(.+)$/);
    if (m) out.push({ code: m[1].replace(/\s/g, ''), title: m[2], chapter, text: '' });
    else if (/^(chapter|section|domain)\b/i.test(line) || line.length < 70) chapter = line.replace(/^(chapter|section|domain)\s*:\s*/i, '').replace(/:$/, '');
    else if (out.length) out[out.length - 1].text = (out[out.length - 1].text + ' ' + line).trim();
  });
  return out;
}
function openStandardsImport() {
  sheetShell('Add OHAS standards', 'Paste one standard per line', `
    <div class="meta-line" style="margin-bottom:8px">Paste from the OHAS manual or a spreadsheet. Each line can be <b>code | title | chapter | text</b> (or columns copied from Excel), or simply <b>code then title</b>, such as "RAD.3 Radiation safety program is implemented". A line without a code is taken as a chapter heading. Existing codes are updated.</div>
    <textarea class="input" id="si-text" style="min-height:220px" placeholder="Chapter: Radiology services
RAD.1 | Radiology services are planned and led by a qualified radiologist
RAD.2 | A radiation safety program is implemented"></textarea>
    <div class="meta-line" id="si-prev" style="margin:8px 0"></div>
    <button class="btn primary" id="si-save" disabled>Add standards</button>`);
  const upd = () => { const p = parseStandards($('#si-text').value); $('#si-prev').innerHTML = p.length ? `${p.length} standard(s) found: ${p.slice(0, 6).map((x) => `<b>${esc(x.code)}</b>`).join(', ')}${p.length > 6 ? '…' : ''}` : ''; $('#si-save').disabled = !p.length; };
  $('#si-text').addEventListener('input', upd);
  $('#si-save').addEventListener('click', async () => {
    const p = parseStandards($('#si-text').value);
    try {
      const have = new Map(state.standards.map((x) => [x.code, x]));
      for (let k = 0; k < p.length; k += 400) {
        const b = writeBatch(db);
        p.slice(k, k + 400).forEach((x, j) => {
          const cur = have.get(x.code);
          const { id: _id, ...old } = cur || {};
          b.set(doc(db, 'rt_standards', cur ? cur.id : x.code.replace(/[\/\s]/g, '_')), { ...old, ...x, order: cur?.order ?? state.standards.length + k + j, updatedAt: serverTimestamp() });
        });
        await b.commit();
      }
      await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), text: `added or updated ${p.length} OHAS standard(s)`, at: serverTimestamp() });
      closeSheet(); toast(`${p.length} standard(s) saved`);
    } catch (e) { toast(friendlyError(e)); }
  });
}
document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-std-link]');
  if (!a) return;
  e.preventDefault();
  const code = a.dataset.stdLink;
  closeSheet(); location.hash = '#/standards';
  setTimeout(() => openStandard(code), 250);
});


/* ---------- Daily updates ---------- */
const UPD_KINDS = ['Progress', 'Issue', 'Decision', 'Plan'];
const UPD_STATUSES = ['Open', 'In progress', 'Done'];
const todayIso = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
const updOverdue = (u) => u.status !== 'Done' && u.due && u.due < todayIso();
function updatesTile() {
  const t = todayIso();
  const today = state.updates.filter((u) => u.date === t).length;
  const open = state.updates.filter((u) => u.status !== 'Done').length;
  const late = state.updates.filter(updOverdue).length;
  return `<div class="big-action" data-href="#/updates" role="link" tabindex="0">
    <span class="ba-icon">📝</span>
    <span class="grow"><span class="ba-title">Daily updates</span>
      <span class="ba-sub">${today} today · ${open} open issue${open === 1 ? '' : 's'}${late ? ` · <b>${late} overdue</b>` : ''}</span></span>
    ${canEdit() ? '<button class="btn primary ba-btn" id="add-upd-home">+ Add update</button>' : '<span class="ba-go">›</span>'}
  </div>`;
}
function updCard(u) {
  const st = u.status || 'Open';
  return `<div class="upd-card kind-${esc(u.kind || 'Progress')}" data-upd="${esc(u.id)}" role="button" tabindex="0">
    <div class="note-head"><span class="tag kind">${esc(u.kind || 'Progress')}</span>${u.area ? `<span class="tag">${esc(u.area)}</span>` : ''}
      <span class="tag status ${st === 'Done' ? 'st-Ready' : updOverdue(u) ? 'st-Problem' : 'st-Not-checked'}">${esc(updOverdue(u) ? 'Overdue' : st)}</span></div>
    <div class="note-text">${esc(u.text)}</div>
    <div class="upd-foot"><span>${u.followUp || u.followDept ? `👤 Follow up: <b>${esc([u.followUp, u.followDept].filter(Boolean).join(' · '))}</b>` : '<span class="meta-line">No follow-up named</span>'}${u.due ? ` · due ${esc(fmtDate(u.due))}` : ''}</span>
      ${canEdit() && st !== 'Done' ? `<button class="btn small" data-upd-done="${esc(u.id)}">✓ Done</button>` : ''}</div>
    <div class="meta-line">${esc(u.author || '')}${u.editedAt ? ' · edited' : ''}${u.doneAt && st === 'Done' ? ` · closed ${esc(fmtTime(u.doneAt))}${u.doneBy ? ' by ' + esc(u.doneBy) : ''}` : ''}</div>
  </div>`;
}
function viewUpdates() {
  const t = todayIso();
  const f = state.updFilter;
  const all = state.updates;
  const people = [...new Set(all.map((u) => u.followUp).filter(Boolean))].sort();
  const open = all.filter((u) => u.status !== 'Done');
  const late = all.filter(updOverdue);
  const weekAgo = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
  const doneWeek = all.filter((u) => u.status === 'Done' && (u.doneDate || u.date) >= weekAgo).length;
  const list = f === 'open' ? open : f === 'today' ? all.filter((u) => u.date === t) : f === 'late' ? late : f.startsWith('person:') ? all.filter((u) => u.followUp === f.slice(7)) : all;
  const byDate = new Map();
  list.forEach((u) => { const k = u.date || ''; if (!byDate.has(k)) byDate.set(k, []); byDate.get(k).push(u); });
  const dayLabel = (d) => (d === t ? 'Today' : d === new Date(Date.now() - 864e5 + 0).toISOString().slice(0, 10) ? 'Yesterday' : fmtDate(d));
  return `<div class="page-head"><div><h1>Daily updates</h1><p>Issues and progress in getting the department ready, and who is following up</p></div>
    <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn small" id="copy-summary">Share today's summary</button>${canEdit() ? '<button class="btn small primary" id="add-upd">+ Update</button>' : ''}</div></div>
  <div class="grid kpis" style="margin-bottom:14px">
    <button class="card kpi" data-updf="today"><div class="label">Today</div><div class="value">${all.filter((u) => u.date === t).length}</div></button>
    <button class="card kpi problem" data-updf="open"><div class="label">Open issues</div><div class="value">${open.length}</div></button>
    <button class="card kpi problem" data-updf="late"><div class="label">Overdue</div><div class="value">${late.length}</div></button>
    <button class="card kpi ready" data-updf="all"><div class="label">Done in 7 days</div><div class="value">${doneWeek}</div></button>
  </div>
  <div class="chips" style="margin-bottom:10px">${[['all', 'All'], ['today', 'Today'], ['open', 'Open'], ['late', 'Overdue']].map(([k, l]) => `<button class="chip ${f === k ? 'on' : ''}" data-updf="${k}">${l}</button>`).join('')}
    ${people.length ? `<select class="input" id="upd-person" style="width:auto;padding:6px 10px;border-radius:99px"><option value="">Follow-up by anyone</option>${people.map((n) => `<option ${f === 'person:' + n ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>` : ''}</div>
  ${list.length ? [...byDate.entries()].map(([d, us]) => `<div class="group-title"><span>${esc(dayLabel(d))}</span><span>${us.length}</span></div>${us.map(updCard).join('')}`).join('')
    : `<div class="card empty"><div class="big">📝</div>${all.length ? 'Nothing matches this filter.' : 'No updates yet. Add the first one: what moved forward today, what is blocking, and who is following up.'}</div>`}`;
}
function openUpdate(id) {
  const u = id ? state.updates.find((x) => x.id === id) : null;
  const editable = canEdit();
  const v = u || { kind: 'Issue', date: todayIso(), status: 'Open', area: '', text: '', followUp: '', followDept: '', due: '' };
  const names = [...new Set([...state.staff.filter((x) => x.active !== false).map((x) => x.name), ...state.users.map((x) => x.name).filter(Boolean), ...state.updates.map((x) => x.followUp).filter(Boolean)])].sort();
  const root = sheetShell(u ? 'Daily update' : 'Add a daily update', u ? `${esc(fmtDate(u.date))} · ${esc(u.author || '')}` : 'Progress, issues and who follows up', `
    <div class="two"><div class="field"><label for="u-kind">Type</label><select class="input" id="u-kind" ${editable ? '' : 'disabled'}>${UPD_KINDS.map((k) => `<option ${k === v.kind ? 'selected' : ''}>${k}</option>`).join('')}</select></div>
      ${fld('u-date', 'Date', v.date, { type: 'date' })}</div>
    <div class="field"><label for="u-text">What happened / what is the issue</label><textarea class="input" id="u-text" style="min-height:110px" ${editable ? '' : 'disabled'} placeholder="e.g. CT 2 injector not delivered yet; supplier promised 22 Dec">${esc(v.text)}</textarea></div>
    <div class="field"><label for="u-area">Room or area</label><select class="input" id="u-area" ${editable ? '' : 'disabled'}><option value="">Whole department</option>${allAreaNames().map((a) => `<option ${a === v.area ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select></div>
    <div class="two">${fld('u-follow', 'Who follows up', v.followUp, { list: 'u-names', ph: 'Name' })}
      <div class="field"><label for="u-dept">Department</label><input class="input" id="u-dept" list="dept-list" value="${esc(v.followDept || '')}" ${editable ? '' : 'disabled'}>${deptDatalist()}</div></div>
    <datalist id="u-names">${names.map((n) => `<option value="${esc(n)}">`).join('')}</datalist>
    <div class="two">${fld('u-due', 'Follow up by', v.due, { type: 'date' })}${fld('u-status', 'Status', v.status || 'Open', { options: UPD_STATUSES })}</div>
    ${editable ? `<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" id="u-save">${u ? 'Save' : 'Add update'}</button>${u && (isAdmin() || u.uid === state.user.uid) ? '<button class="btn danger" id="u-del">Delete</button>' : ''}</div>` : ''}
    ${u ? '<details class="history-box" id="u-hist-box"><summary>🕘 History</summary><div id="u-hist" class="timeline"><div class="meta-line">Loading…</div></div></details>' : ''}`);
  $('#u-kind')?.addEventListener('change', () => { if (!u) $('#u-status').value = $('#u-kind').value === 'Progress' ? 'Done' : 'Open'; });
  $('#u-hist-box')?.addEventListener('toggle', async () => {
    try {
      const snap = await getDocs(query(collection(db, 'rt_activity'), where('updateId', '==', u.id)));
      $('#u-hist').innerHTML = timelineHtml(snap.docs.map((d) => d.data()).sort((a, b) => tsMs(b.at) - tsMs(a.at)));
    } catch (e) { $('#u-hist').innerHTML = `<div class="meta-line">${esc(friendlyError(e))}</div>`; }
  }, { once: true });
  $('#u-save')?.addEventListener('click', async () => {
    const data = { kind: $('#u-kind').value, date: $('#u-date').value || todayIso(), text: $('#u-text').value.trim(), area: $('#u-area').value || null,
      followUp: val('u-follow'), followDept: val('u-dept'), due: val('u-due'), status: $('#u-status').value };
    if (!data.text) { toast('Write the update first'); return; }
    try {
      if (u) {
        const changed = ['kind', 'date', 'text', 'area', 'followUp', 'followDept', 'due', 'status'].filter((k) => String(data[k] ?? '') !== String(u[k] ?? ''));
        if (!changed.length) { closeSheet(); return; }
        const extra = data.status === 'Done' && u.status !== 'Done' ? { doneAt: serverTimestamp(), doneBy: displayName(), doneDate: todayIso() } : {};
        await updateDoc(doc(db, 'rt_updates', u.id), { ...data, ...extra, editedAt: serverTimestamp(), editedBy: displayName() });
        const desc = changed.map((k) => (k === 'status' ? `status ${u.status} → ${data.status}` : k === 'followUp' ? `follow-up ${u.followUp || 'none'} → ${data.followUp || 'none'}` : k === 'due' ? `due date → ${data.due ? fmtDate(data.due) : 'none'}` : k)).join(', ');
        await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), area: data.area, updateId: u.id, text: `updated a daily update (${desc}): "${data.text.slice(0, 70)}"`, at: serverTimestamp() });
      } else {
        const ref = await addDoc(collection(db, 'rt_updates'), { ...data, uid: state.user.uid, author: displayName(), createdAt: serverTimestamp(),
          ...(data.status === 'Done' ? { doneAt: serverTimestamp(), doneBy: displayName(), doneDate: todayIso() } : {}) });
        await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), area: data.area, updateId: ref.id, text: `added a daily ${data.kind.toLowerCase()}: "${data.text.slice(0, 80)}"${data.followUp ? ` (follow-up: ${data.followUp})` : ''}`, at: serverTimestamp() });
      }
      toast('Update saved'); closeSheet();
    } catch (e) { toast(friendlyError(e)); }
  });
  $('#u-del')?.addEventListener('click', async () => {
    if (!confirm('Delete this update? A record that it was deleted stays in the activity log.')) return;
    try {
      await deleteDoc(doc(db, 'rt_updates', u.id));
      await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), area: u.area || null, updateId: u.id, text: `deleted a daily update: "${(u.text || '').slice(0, 80)}"`, at: serverTimestamp() });
      closeSheet(); toast('Update deleted');
    } catch (e) { toast(friendlyError(e)); }
  });
  return root;
}
async function setUpdateStatus(id, status) {
  const u = state.updates.find((x) => x.id === id);
  if (!u || !canEdit()) return;
  try {
    await updateDoc(doc(db, 'rt_updates', id), { status, ...(status === 'Done' ? { doneAt: serverTimestamp(), doneBy: displayName(), doneDate: todayIso() } : {}) });
    await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), area: u.area || null, updateId: id, text: `marked done: "${(u.text || '').slice(0, 80)}"`, at: serverTimestamp() });
    toast('Marked done');
  } catch (e) { toast(friendlyError(e)); }
}
async function shareSummary() {
  const t = todayIso();
  const s0 = stats(state.items);
  const today = state.updates.filter((u) => u.date === t);
  const open = state.updates.filter((u) => u.status !== 'Done');
  const line = (u) => `• ${u.area ? u.area + ': ' : ''}${u.text}${u.followUp || u.followDept ? ` (follow-up: ${[u.followUp, u.followDept].filter(Boolean).join(', ')}${u.due ? ', by ' + fmtDate(u.due) : ''})` : ''}`;
  const prog = today.filter((u) => u.kind !== 'Issue');
  const txt = [`Radiology department readiness, ${fmtDate(t)}`,
    `Must-have items ready: ${s0.mustDone} of ${s0.must} (${pct(s0.mustDone, s0.must)}%). Problems: ${s0.problem}.`, '',
    `Progress today (${prog.length}):`, ...(prog.length ? prog.map(line) : ['• None recorded']), '',
    `Open issues (${open.length}):`, ...(open.length ? open.map((u) => line(u) + (updOverdue(u) ? ' – OVERDUE' : '')) : ['• None']), '',
    'Details: ' + location.origin].join('\n');
  try {
    if (navigator.share && matchMedia('(pointer:coarse)').matches) await navigator.share({ title: 'Radiology readiness update', text: txt });
    else { await navigator.clipboard.writeText(txt); toast('Summary copied: paste it into WhatsApp or email'); }
  } catch (e) { if (e?.name !== 'AbortError') { await navigator.clipboard?.writeText(txt).catch(() => {}); toast('Summary copied'); } }
}
