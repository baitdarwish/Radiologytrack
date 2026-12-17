import {
  initializeApp, getAuth, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  sendPasswordResetEmail, signOut, updateProfile, GoogleAuthProvider, signInWithPopup,
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  doc, getDoc, setDoc, updateDoc, addDoc, deleteDoc, collection, onSnapshot, query, orderBy, limit,
  serverTimestamp, writeBatch, getDocs,
} from './fb.js';
import { firebaseConfig, ADMIN_EMAIL } from './firebase-config.js';

/* ---------- Setup ---------- */
const fbApp = initializeApp(firebaseConfig);
const auth = getAuth(fbApp);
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
  filters: { q: '', area: 'All', status: 'All', level: 'All', risk: 'All' },
  unsub: [], authMode: 'signin', menuOpen: false,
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
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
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
    try { await signInWithPopup(auth, new GoogleAuthProvider()); } catch (e) { $('#auth-error').textContent = friendlyError(e); }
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
  app.innerHTML = `
  <div class="auth-wrap"><div class="auth-card">
    <div class="logo"><img src="icon.svg" alt="">Radiologytrack</div>
    <h1>${disabled ? 'Access removed' : 'Waiting for approval'}</h1>
    <p class="sub">${disabled
      ? 'An admin has removed your access. Contact the department admin if this is a mistake.'
      : `Thanks, ${esc(displayName())}. Your account (${esc(state.user.email)}) has been created. An admin needs to approve it before you can see the readiness data. This page updates by itself once you are approved.`}</p>
    <button class="btn block" id="out">Sign out</button>
  </div></div>`;
  $('#out').addEventListener('click', () => signOut(auth));
}

/* ---------- Profile bootstrap ---------- */
async function ensureProfile(user) {
  const ref = doc(db, 'rt_users', user.uid);
  const snap = await getDoc(ref);
  if (snap.exists()) return;
  const name = state.pendingName || user.displayName || user.email.split('@')[0];
  const base = { email: user.email, name, createdAt: serverTimestamp() };
  if (user.email?.toLowerCase() === ADMIN_EMAIL && user.emailVerified) {
    try { await setDoc(ref, { ...base, role: 'admin' }); return; } catch (e) { /* fall through */ }
  }
  await setDoc(ref, { ...base, role: 'pending' });
}

function stopListeners() { state.unsub.forEach((u) => u()); state.unsub = []; }

onAuthStateChanged(auth, async (user) => {
  stopListeners();
  state.user = user;
  state.profile = null;
  state.items = []; state.itemsLoaded = false; state.activity = []; state.users = [];
  if (!user) { renderAuth(); return; }
  app.innerHTML = '<div class="boot"><div class="spinner"></div></div>';
  try { await ensureProfile(user); } catch (e) { renderAuth(friendlyError(e)); return; }
  let started = false;
  state.unsub.push(onSnapshot(doc(db, 'rt_users', user.uid), (snap) => {
    const prevRole = state.profile?.role;
    state.profile = snap.data() || null;
    const role = state.profile?.role;
    if (!['admin', 'editor', 'viewer'].includes(role)) {
      if (started) { stopListeners(); started = false; state.unsub.push(onSnapshot(doc(db, 'rt_users', user.uid), (s) => { if (['admin', 'editor', 'viewer'].includes(s.data()?.role)) location.reload(); })); }
      renderPending();
      return;
    }
    if (!started) { started = true; startData(); }
    else if (prevRole !== role) location.reload();
  }, (e) => renderAuth(friendlyError(e))));
});

function startData() {
  state.unsub.push(onSnapshot(collection(db, 'rt_items'), (snap) => {
    state.items = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
    state.itemsLoaded = true;
    route(true);
  }, (e) => toast(friendlyError(e))));
  state.unsub.push(onSnapshot(collection(db, 'rt_risks'), (snap) => {
    state.findings = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => findingScore(b) - findingScore(a) || (a.fid || a.id).localeCompare(b.fid || b.id));
    const pg = currentRoute().page;
    if (pg === 'risks' || pg === 'home') route(true);
    if (openFindingId) refreshFindingSheet();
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
  return { page: page || 'home', arg: decodeURIComponent(rest.join('/') || '') };
}
window.addEventListener('hashchange', () => route());

function navLinks() {
  const items = [
    ['home', 'Overview', ICONS.home],
    ['checklist', 'Checklist', ICONS.list],
    ['risks', 'Risks', ICONS.shield],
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
    <nav class="bottom-nav">${links('')}</nav>
  </div>`;
  $('#avatar').addEventListener('click', toggleMenu);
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
    <button data-act="name">Change display name</button>
    <button data-act="csv">Export checklist (CSV)</button>
    <button data-act="out">Sign out</button>`;
  document.body.appendChild(m);
  m.addEventListener('click', async (e) => {
    const act = e.target.dataset.act;
    if (!act) return;
    m.remove();
    if (act === 'out') signOut(auth);
    if (act === 'csv') exportCsv();
    if (act === 'name') {
      const n = prompt('Your name as it should appear on checks and comments', displayName());
      if (n && n.trim()) { await updateDoc(doc(db, 'rt_users', state.user.uid), { name: n.trim() }); toast('Name updated'); location.reload(); }
    }
  });
  setTimeout(() => document.addEventListener('click', function close(e) { if (!m.contains(e.target)) { m.remove(); document.removeEventListener('click', close); } }), 0);
}

function updatePendingBadge() {
  const n = state.users.filter((u) => u.role === 'pending').length;
  document.querySelectorAll('[data-badge="team"]').forEach((el) => { if (n) el.dataset.count = n; else delete el.dataset.count; });
}

let lastRouteKey = '';
function route(dataChanged = false) {
  if (!state.profile || !['admin', 'editor', 'viewer'].includes(state.profile.role)) return;
  renderShell();
  const { page, arg } = currentRoute();
  document.querySelectorAll('.nav-item').forEach((a) => a.classList.toggle('active', a.dataset.page === page));
  const main = $('#main');
  const key = page + '|' + arg;
  // Keep scroll + search focus when only data changed on the checklist page.
  const keepScroll = dataChanged && key === lastRouteKey;
  const y = window.scrollY;
  lastRouteKey = key;
  if (page === 'home') main.innerHTML = viewHome();
  else if (page === 'checklist') { viewChecklist(main, keepScroll); }
  else if (page === 'problems') main.innerHTML = viewProblems();
  else if (page === 'activity') main.innerHTML = viewActivity();
  else if (page === 'risks') main.innerHTML = viewRisks();
  else if (page === 'team' && isAdmin()) main.innerHTML = viewTeam();
  else { location.hash = '#/home'; return; }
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
    state.filters = { q: '', area: el.dataset.area, status: el.dataset.status || 'All', level: el.dataset.level || 'All', risk: 'All' };
    location.hash = '#/checklist';
  }));
  $('#import-btn', root)?.addEventListener('click', importSeed);
  root.querySelectorAll('[data-role]').forEach((sel) => sel.addEventListener('change', async () => {
    try { await updateDoc(doc(db, 'rt_users', sel.dataset.role), { role: sel.value }); toast('Role updated'); }
    catch (e) { toast(friendlyError(e)); }
  }));
  $('#csv-btn', root)?.addEventListener('click', exportCsv);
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
    state.filters = { q: '', area: 'All', status: 'All', level: 'All', risk: el.dataset.band };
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
  return [...m.entries()];
}
function bar(s) {
  const w = (n) => (s.total ? (100 * n) / s.total : 0);
  return `<div class="bar"><i class="r" style="width:${w(s.ready)}%"></i><i class="n" style="width:${w(s.na)}%"></i><i class="p" style="width:${w(s.problem)}%"></i></div>`;
}

/* ---------- Views ---------- */
function viewHome() {
  if (!state.itemsLoaded) return '<div class="boot" style="min-height:40vh"><div class="spinner"></div></div>';
  if (!state.items.length) {
    return `<div class="page-head"><div><h1>Overview</h1></div></div>
    <div class="card empty"><div class="big">📋</div><p>The checklist is empty.</p>
    ${isAdmin() ? `<p>Load the 544 readiness items (and Dr Aymen's 17 Dec checks) to get started.</p><button class="btn primary" id="import-btn">Load checklist</button>` : '<p>Ask an admin to load the checklist.</p>'}</div>`;
  }
  const s = stats(state.items);
  const p = pct(s.mustDone, s.must);
  const go = s.mustDone === s.must && s.must > 0;
  const recentProblems = state.items.filter((i) => i.status === 'Problem').slice(0, 5);
  return `
  <div class="page-head"><div><h1>Overview</h1><p>Readiness of the new radiology department</p></div>
    <button class="btn small" id="csv-btn">${ICONS.download} Export</button></div>
  <div class="card hero ${go ? 'go' : ''}">
    <div class="ring" style="--p:${p}"><span>${p}%</span></div>
    <div><h2>${go ? 'Ready to open' : 'Not ready to open yet'}</h2>
    <p>${s.mustDone} of ${s.must} must-have items are ready or not needed.${s.mustProblem ? ` ${s.mustProblem} must-have item${s.mustProblem > 1 ? 's have' : ' has'} a problem.` : ''}</p></div>
  </div>
  <div class="grid kpis" style="margin-top:12px">
    <div class="card kpi ready"><div class="label">Ready</div><div class="value">${s.ready}</div></div>
    <div class="card kpi problem"><div class="label">Problems</div><div class="value">${s.problem}</div></div>
    <div class="card kpi"><div class="label">Not checked</div><div class="value">${s.notChecked}</div></div>
    <div class="card kpi"><div class="label">All items done</div><div class="value">${pct(s.done, s.total)}<small>%</small></div></div>
  </div>
  ${recentProblems.length ? `<div class="section-title">Open problems</div>${recentProblems.map(itemRow).join('')}
    ${s.problem > 5 ? `<a class="btn small" href="#/problems">See all ${s.problem} problems</a>` : ''}` : ''}
  ${riskSummaryCard()}
  <div class="section-title">By area</div>
  <div class="grid areas">
    ${areas().map(([area, its]) => {
      const a = stats(its);
      const ap = pct(a.mustDone, a.must);
      return `<button class="card area-card" data-area="${esc(area)}">
        <div class="top"><h3>${esc(area)}</h3><span class="pct" style="color:${ap === 100 ? 'var(--ready)' : 'inherit'}">${ap}%</span></div>
        ${bar(a)}
        <div class="meta"><span>${a.mustDone}/${a.must} must-haves</span>${a.problem ? `<span style="color:var(--problem);font-weight:700">${a.problem} problem${a.problem > 1 ? 's' : ''}</span>` : ''}<span>${a.notChecked} to check</span></div>
      </button>`;
    }).join('')}
  </div>`;
}

function itemRow(i) {
  return `<button class="item ${stCls(i.status)}" data-item="${esc(i.id)}">
    <span class="dot"></span>
    <span class="body"><span class="title">${esc(i.item)}</span>
      <span class="sub"><span>${esc(i.id)}</span><span class="tag ${i.level === 'Must' ? 'must' : 'should'}">${esc(i.level)}</span>
      <span class="tag status">${esc(i.status)}</span>${itemOpen(i) ? riskChip(itemScore(i)) : ''}${i.checked_by ? `<span>${esc(i.checked_by)} · ${esc(i.date_checked || '')}</span>` : ''}
      ${i.status === 'Problem' && i.fix_owner ? `<span>Fix: ${esc(i.fix_owner)}${i.fix_due ? ' by ' + esc(fmtDate(i.fix_due)) : ''}</span>` : ''}</span>
    </span></button>`;
}

function filtered() {
  const f = state.filters;
  const q = f.q.trim().toLowerCase();
  return state.items.filter((i) =>
    (f.area === 'All' || i.area === f.area) &&
    (f.status === 'All' || i.status === f.status) &&
    (f.level === 'All' || i.level === f.level) &&
    (f.risk === 'All' || (itemOpen(i) && band(itemScore(i)) === f.risk)) &&
    (!q || `${i.id} ${i.item} ${i.expected} ${i.category} ${i.checked_by || ''} ${i.fix_owner || ''} ${i.risk || ''} ${i.dept || ''}`.toLowerCase().includes(q)));
}

function viewChecklist(main, keep) {
  if (!state.itemsLoaded) { main.innerHTML = '<div class="boot" style="min-height:40vh"><div class="spinner"></div></div>'; return; }
  const f = state.filters;
  const areaNames = ['All', ...areas().map(([a]) => a)];
  if (!keep || !$('#cl-list')) {
    main.innerHTML = `
    <div class="page-head"><div><h1>Checklist</h1><p>Tap an item to update it</p></div></div>
    <div class="toolbar">
      <div class="search">${ICONS.search}<input class="input" id="q" placeholder="Search items, IDs, names…" value="${esc(f.q)}" autocomplete="off"></div>
      <div class="chips" id="status-chips">${['All', ...STATUSES].map((s) => `<button class="chip ${f.status === s ? 'on' : ''}" data-s="${esc(s)}">${esc(s)}</button>`).join('')}</div>
      <div class="filters-row">
        <select class="input" id="f-area">${areaNames.map((a) => `<option ${f.area === a ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select>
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
      <div><div class="meta-line">${esc(it.id)} · ${esc(it.area)} · ${esc(it.category)} <span class="tag ${it.level === 'Must' ? 'must' : 'should'}">${esc(it.level)}</span></div>
      <h2>${esc(it.item)}</h2></div>
      <button class="close" aria-label="Close">✕</button>
    </div>
    <div class="expected"><b>What ready looks like</b>${esc(it.expected)}</div>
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
  </div>`;
  root.querySelector('.sheet-backdrop').addEventListener('click', closeSheet);
  root.querySelector('.close').addEventListener('click', closeSheet);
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
    await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), itemId: it.id, itemTitle: it.item, text, at: serverTimestamp() });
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
    $('#checked-line').innerHTML = patch.checked_by ? `Last checked by <b>${esc(patch.checked_by)}</b> on ${esc(patch.date_checked)}` : 'Not checked yet';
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
    await addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), text: `loaded the checklist (${seed.items.length} items)`, at: serverTimestamp() });
    toast(`Loaded ${seed.items.length} items`);
  } catch (e) {
    toast(friendlyError(e));
    btn.disabled = false; btn.textContent = 'Load checklist';
  }
}

function exportCsv() {
  const cols = ['id', 'area', 'category', 'level', 'item', 'expected', 'status', 'checked_by', 'date_checked', 'fix_owner', 'fix_due', 'risk', 'impact', 'likelihood', 'risk_score', 'risk_level', 'dept'];
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const row = (i) => ({ ...i, impact: itemImpact(i), likelihood: itemLik(i), risk_score: itemOpen(i) ? itemScore(i) : '', risk_level: itemOpen(i) ? band(itemScore(i)) : 'Closed' });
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
  const area = state.filters.area;
  if (!host) return;
  if (area === 'All') {
    host.innerHTML = '';
    if (areaUnsub) { areaUnsub(); areaUnsub = null; areaSubKey = null; }
    return;
  }
  const key = areaKey(area);
  if (areaSubKey !== key) {
    if (areaUnsub) areaUnsub();
    areaSubKey = key; areaComments = [];
    areaUnsub = onSnapshot(query(collection(db, 'rt_areas', key, 'comments'), orderBy('createdAt', 'asc')), (snap) => {
      areaComments = snap; paintAreaNotes(area);
    }, () => {});
  }
  paintAreaNotes(area);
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
