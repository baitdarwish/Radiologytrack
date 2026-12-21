// Duty rota mini app: read the Radiology Rota app's data (same Firebase project) and show it inside
// Radiologytrack. Read-only; supervisors edit the rota in the Rota app itself.
//
// Rota data (owned by the Rota app, see its firestore.rules):
//   config/app            layout template, weekend days, holidays, leave codes, default hours
//   staff/{id}            name, group, order, show
//   rotas/{YYYY-MM}       postings: { dN: { `${areaId}_${slot}` | `pool${shift}_x`: staffId } }, leave: { staffId: { dN: code } }, published
//   leavePlans/{year}     days: { staffId: { dMMDD: code } }
//   members/{uid}         role (staff | supervisor | admin), staffId
import { SHIFTS, DEFAULT_TEMPLATE, DEFAULT_HOURS, DEFAULT_LEAVE_CODES, DEFAULT_WEEKEND } from './rota-template.js';

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DOWL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const SHIFT_NAME = Object.fromEntries(SHIFTS.map((s) => [s.code, s.name]));
const OFF = { code: 'O', label: 'Off', hours: 0, kind: 'off' };
const REST = { code: 'R', label: 'Rest after night', hours: 0, kind: 'off' };

const mInfo = (k) => { const [y, m] = k.split('-').map(Number); return { y, m, n: new Date(y, m, 0).getDate() }; };
const dateOf = (k, d) => { const { y, m } = mInfo(k); return new Date(y, m - 1, d); };
const keyOf = (dt) => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
const monthLabel = (k) => { const { y, m } = mInfo(k); return `${MONTHS[m - 1]} ${y}`; };
const todayKey = () => keyOf(new Date());

export function createRota(ctx) {
  const { db, fb, state, esc, rotaUrl } = ctx;
  const { doc, collection, onSnapshot, query, where } = fb;
  const R = { config: undefined, staff: [], months: [], plans: {}, monthKey: null, day: new Date().getDate(), tab: 'day', unsub: [], planUnsub: {}, mounted: null, error: '' };

  const member = () => state.rota.doc || {};
  const isSup = () => ['supervisor', 'admin'].includes(member().role);
  const meId = () => member().staffId || '';
  const rota = () => R.months.find((r) => r.id === R.monthKey) || null;
  const template = () => R.config?.template || DEFAULT_TEMPLATE;
  const areaById = () => Object.fromEntries(template().map((a) => [a.id, a]));
  const weekend = () => R.config?.weekend || DEFAULT_WEEKEND;
  const holidays = () => R.config?.holidays || [];
  const iso = (k, d) => { const { y, m } = mInfo(k); return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; };
  const holidayName = (k, d) => holidays().find((h) => h.date === iso(k, d))?.name || '';
  const isWE = (k, d) => weekend().includes(dateOf(k, d).getDay());
  const isOffDay = (k, d) => isWE(k, d) || !!holidayName(k, d);
  const isToday = (k, d) => k === todayKey() && d === new Date().getDate();
  const hours = () => ({ ...DEFAULT_HOURS, ...(R.config?.defaultHours || {}), ...(rota()?.hours || {}) });
  const leaveCodes = () => { let l = R.config?.leaveCodes || DEFAULT_LEAVE_CODES; for (const c of [OFF, REST]) if (!l.some((x) => x.code === c.code)) l = [...l, c]; return l; };
  const codeKind = (code) => leaveCodes().find((x) => x.code === code)?.kind || (code === 'L' ? 'leave' : code === 'R' || code === 'O' ? 'off' : 'duty');
  const staffName = (id) => R.staff.find((s) => s.id === id)?.name || '—';
  const isPool = (k) => /^pool[MAEN]_/.test(k);
  const areaOfKey = (k) => (isPool(k) ? { id: 'pool' + k[4], shift: k[4], site: 'Location not set yet', label: 'Shift only', pool: true } : areaById()[k.slice(0, k.lastIndexOf('_'))]);
  const areaLabel = (a) => (a.pool ? `${SHIFT_NAME[a.shift]} (location not set)` : `${a.site}${a.label && a.label !== a.site ? ' – ' + a.label : ''}`);

  function postsOf(sid, d) {
    const r = rota(); const out = [];
    for (const [key, v] of Object.entries(r?.postings?.['d' + d] || {})) {
      if (v !== sid) continue;
      const a = areaOfKey(key);
      if (!a || (a.shift === 'E' && !r.evening)) continue;
      if (!a.pool && +key.slice(key.lastIndexOf('_') + 1) >= a.slots) continue;
      out.push(a);
    }
    return out;
  }
  function leaveOf(sid, d) {
    const v = rota()?.leave?.[sid]?.['d' + d];
    if (v === '-') return '';
    if (v) return v;
    const { y, m } = mInfo(R.monthKey);
    return R.plans[y]?.days?.[sid]?.['d' + String(m).padStart(2, '0') + String(d).padStart(2, '0')] || '';
  }
  function codeOf(sid, d) {
    const p = postsOf(sid, d); const lv = leaveOf(sid, d);
    if (lv) return lv;
    if (!p.length) return isOffDay(R.monthKey, d) ? 'O' : '';
    return ['M', 'A', 'E', 'N'].filter((c) => p.some((x) => x.shift === c)).join('');
  }
  const codeClass = (c) => (!c ? 'rc-U' : c === 'O' ? 'rc-O' : /^[MAEN]+$/.test(c) ? (c.length > 1 ? 'rc-X' : 'rc-' + c) : ({ leave: 'rc-L', off: 'rc-R' }[codeKind(c)] || 'rc-D'));
  const codeTitle = (c) => (/^[MAEN]+$/.test(c) ? [...c].map((x) => SHIFT_NAME[x]).join(' + ') : leaveCodes().find((x) => x.code === c)?.label || (c ? c : 'Not assigned'));

  /* ---------- Data ---------- */
  function watchPlan(y) {
    if (R.planUnsub[y]) return;
    R.planUnsub[y] = onSnapshot(doc(db, 'leavePlans', String(y)), (s) => { R.plans[y] = s.exists() ? s.data() : null; draw(); }, () => {});
  }
  function start() {
    if (R.unsub.length) return;
    R.unsub.push(onSnapshot(doc(db, 'config', 'app'), (s) => { R.config = s.exists() ? s.data() : null; draw(); }, (e) => { R.error = e.code; draw(); }));
    R.unsub.push(onSnapshot(collection(db, 'staff'), (s) => {
      R.staff = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.group || '').localeCompare(b.group || '') || (a.order ?? 999) - (b.order ?? 999) || (a.name || '').localeCompare(b.name || ''));
      draw();
    }, (e) => { R.error = e.code; draw(); }));
    const q = isSup() ? collection(db, 'rotas') : query(collection(db, 'rotas'), where('published', '==', true));
    R.unsub.push(onSnapshot(q, (s) => {
      R.months = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => a.id.localeCompare(b.id));
      if (!R.monthKey || !R.months.some((r) => r.id === R.monthKey)) {
        const cur = todayKey(); const ids = R.months.map((r) => r.id);
        R.monthKey = ids.includes(cur) ? cur : ids.find((k) => k > cur) || ids[ids.length - 1] || cur;
        if (R.monthKey !== cur) R.day = 1;
      }
      R.loaded = true;
      watchPlan(mInfo(R.monthKey).y);
      draw();
    }, (e) => { R.error = e.code; draw(); }));
  }
  function stop() {
    R.unsub.forEach((u) => u()); R.unsub = [];
    Object.values(R.planUnsub).forEach((u) => u()); R.planUnsub = {}; R.plans = {};
    R.mounted = null; R.loaded = false;
  }

  /* ---------- Views ---------- */
  function draw() {
    const el = R.mounted;
    if (!el || !el.isConnected) return;
    const y = window.scrollY;
    el.innerHTML = render();
    bind(el);
    window.scrollTo(0, y);
  }
  function render() {
    const head = `<div class="page-head"><div><h1>Duty rota</h1><p>${meId() ? `Signed in as <b>${esc(staffName(meId()))}</b>` : 'Your login is not linked to a name on the rota yet'}${isSup() ? ' · supervisor' : ''}</p></div>
      <a class="btn small" href="${esc(rotaUrl)}" target="_blank" rel="noopener">${isSup() ? 'Edit in the Rota app ↗' : 'Open the Rota app ↗'}</a></div>`;
    if (R.error) return head + `<div class="card empty"><p>${R.error === 'permission-denied' ? 'Your login cannot read the Duty rota. Ask a rota supervisor to add your email on the rota Staff page, then sign in to the Rota app once.' : 'The Duty rota could not be loaded.'}</p></div>`;
    if (!R.loaded || R.config === undefined) return head + '<div class="boot" style="min-height:30vh"><div class="spinner"></div></div>';
    if (!R.months.length) return head + `<div class="card empty"><p>No ${isSup() ? '' : 'published '}rota months yet.</p></div>`;
    const k = R.monthKey; const r = rota(); const { n } = mInfo(k);
    R.day = Math.min(Math.max(1, R.day), n);
    const ids = R.months.map((x) => x.id); const i = ids.indexOf(k);
    const tabs = [['day', 'Day'], ...(meId() ? [['mine', 'My duties']] : []), ['month', 'Month']];
    if (R.tab === 'mine' && !meId()) R.tab = 'day';
    return head + `
    <div class="rt-bar">
      <div class="rt-month"><button class="btn small" data-rm="${esc(ids[i - 1] || '')}" ${i > 0 ? '' : 'disabled'} aria-label="Previous month">‹</button>
        <b>${monthLabel(k)}</b>${r && !r.published ? '<span class="tag status st-Not-checked">Draft</span>' : ''}
        <button class="btn small" data-rm="${esc(ids[i + 1] || '')}" ${i < ids.length - 1 ? '' : 'disabled'} aria-label="Next month">›</button></div>
      <div class="chips">${tabs.map(([t, l]) => `<button class="chip ${R.tab === t ? 'on' : ''}" data-rtab="${t}">${l}</button>`).join('')}</div>
    </div>
    ${R.tab === 'day' ? viewDay() : R.tab === 'mine' ? viewMine() : viewMonth()}`;
  }

  function viewDay() {
    const k = R.monthKey; const d = R.day; const r = rota(); const { n } = mInfo(k); const me = meId();
    const posts = r?.postings?.['d' + d] || {};
    const strip = Array.from({ length: n }, (_, i) => i + 1).map((x) => `<button class="${x === d ? 'on' : ''}${isOffDay(k, x) ? ' we' : ''}${isToday(k, x) ? ' today' : ''}" data-rday="${x}" title="${esc(holidayName(k, x))}"><span>${DOW[dateOf(k, x).getDay()]}</span><b>${x}</b>${me ? `<i class="${codeClass(codeOf(me, x))}">${esc(codeOf(me, x) || '·')}</i>` : ''}</button>`).join('');
    const sections = SHIFTS.filter((s) => s.code !== 'E' || r?.evening).map((sh) => {
      const areas = template().filter((a) => a.shift === sh.code);
      const sites = [...new Set(areas.map((a) => a.site))];
      const pool = Object.entries(posts).filter(([kk, v]) => v && kk.startsWith('pool' + sh.code + '_')).map(([, v]) => v);
      const filled = areas.reduce((t, a) => t + Array.from({ length: a.slots }, (_, j) => posts[a.id + '_' + j]).filter(Boolean).length, 0);
      const total = areas.reduce((t, a) => t + a.slots, 0);
      const who = (v) => `<span class="rt-who ${v === me ? 'me' : ''}">${esc(staffName(v))}</span>`;
      return `<section class="rt-shift rt-s-${sh.code}"><h2><span class="rt-chip rc-${sh.code}">${sh.code}</span>${esc(sh.name)} <small>${filled} of ${total} posts · ${hours()[sh.code] ?? ''} h</small></h2>
        ${pool.length ? `<div class="rt-pool"><b>Location not set yet:</b> ${pool.map(who).join(' ')}</div>` : ''}
        <div class="rt-sites">${sites.map((site) => `<div class="rt-site"><h3>${esc(site)}</h3>${areas.filter((a) => a.site === site).map((a) => `
          <div class="rt-area"><div class="rt-al">${esc(a.label)}${a.lead ? `<small>Lead: ${esc(a.lead)}</small>` : ''}</div>
            <div class="rt-slots">${Array.from({ length: a.slots }, (_, j) => posts[a.id + '_' + j]).map((v) => (v ? who(v) : '<span class="rt-who empty">—</span>')).join('')}</div></div>`).join('')}</div>`).join('')}</div>
      </section>`;
    }).join('');
    const onLeave = R.staff.filter((s) => leaveOf(s.id, d) && codeKind(leaveOf(s.id, d)) === 'leave');
    const other = R.staff.filter((s) => leaveOf(s.id, d) && codeKind(leaveOf(s.id, d)) !== 'leave' && codeKind(leaveOf(s.id, d)) !== 'off');
    const mine = me ? postsOf(me, d) : [];
    const myCode = me ? codeOf(me, d) : '';
    return `
    <div class="rt-strip">${strip}</div>
    <div class="rt-dayhead"><h2>${DOWL[dateOf(k, d).getDay()]} ${d} ${MONTHS[mInfo(k).m - 1]}</h2>
      ${isWE(k, d) ? '<span class="tag should">Weekend</span>' : ''}${holidayName(k, d) ? `<span class="tag std">Public holiday · ${esc(holidayName(k, d))}</span>` : ''}</div>
    ${me ? `<div class="rt-mine card"><b>You today:</b> ${myCode ? `<span class="rt-chip ${codeClass(myCode)}">${esc(myCode)}</span> ${esc(mine.length ? mine.map((a) => (a.pool ? areaLabel(a) : `${SHIFT_NAME[a.shift]} · ${areaLabel(a)}`)).join(', ') : codeTitle(myCode))}` : '<span class="meta-line">Not assigned yet</span>'}</div>` : ''}
    ${!r ? '<div class="card empty"><p>No rota for this month.</p></div>' : sections}
    <div class="rt-two">
      <div class="card"><div class="name">On leave <span class="meta-line">${onLeave.length}</span></div><div class="rt-avail">${onLeave.map((s) => `<span class="rt-who">${esc(s.name)} <i class="rt-chip ${codeClass(leaveOf(s.id, d))}">${esc(leaveOf(s.id, d))}</i></span>`).join('') || '<span class="meta-line">Nobody</span>'}</div></div>
      ${other.length ? `<div class="card"><div class="name">Other duties</div><div class="rt-avail">${other.map((s) => `<span class="rt-who">${esc(s.name)} <i class="rt-chip rc-D">${esc(leaveOf(s.id, d))}</i> ${esc(codeTitle(leaveOf(s.id, d)))}</span>`).join('')}</div></div>` : ''}
    </div>`;
  }

  function viewMine() {
    const k = R.monthKey; const me = meId(); const { n } = mInfo(k); const h = hours();
    const counts = { M: 0, A: 0, E: 0, N: 0, L: 0, hours: 0 };
    const rows = Array.from({ length: n }, (_, i) => i + 1).map((d) => {
      const c = codeOf(me, d); const ps = postsOf(me, d);
      if (/^[MAEN]+$/.test(c)) for (const s of c) { counts[s]++; counts.hours += +h[s] || 0; }
      else if (c && codeKind(c) === 'leave') counts.L++;
      return `<div class="rt-mrow ${isOffDay(k, d) ? 'we' : ''} ${isToday(k, d) ? 'today' : ''}" data-rday="${d}" data-rgo="day">
        <span class="rt-date"><b>${d}</b>${DOW[dateOf(k, d).getDay()]}</span>
        <span class="rt-chip ${codeClass(c)}">${esc(c || '·')}</span>
        <span class="rt-where">${esc(ps.length ? ps.map((a) => (a.pool ? areaLabel(a) : `${SHIFT_NAME[a.shift]} · ${areaLabel(a)}`)).join(', ') : c ? codeTitle(c) : 'Not assigned')}${holidayName(k, d) ? ` <small>${esc(holidayName(k, d))}</small>` : ''}</span></div>`;
    }).join('');
    return `<div class="rt-kpis">${['M', 'A', 'N'].map((s) => `<span class="rt-chip rc-${s}">${SHIFT_NAME[s]} ${counts[s]}</span>`).join('')}${counts.E ? `<span class="rt-chip rc-E">Evening ${counts.E}</span>` : ''}<span class="rt-chip rc-L">Leave ${counts.L}</span><span class="rt-chip rc-O">${counts.hours} h</span></div>
      <div class="card rt-mlist">${rows}</div>`;
  }

  function viewMonth() {
    const k = R.monthKey; const { n } = mInfo(k); const me = meId();
    const staff = R.staff.filter((s) => s.show !== false || s.id === me);
    const days = Array.from({ length: n }, (_, i) => i + 1);
    let lastGroup = null;
    const body = staff.map((s) => {
      const g = s.group || '';
      const gRow = g !== lastGroup ? `<tr class="rt-g"><th colspan="${n + 1}">${esc(g || 'Staff')}</th></tr>` : '';
      lastGroup = g;
      return gRow + `<tr class="${s.id === me ? 'me' : ''}"><th>${esc(s.name)}</th>${days.map((d) => { const c = codeOf(s.id, d); return `<td class="${isOffDay(k, d) ? 'we' : ''}"><span class="rt-c ${codeClass(c)}" title="${esc(codeTitle(c))}">${esc(c)}</span></td>`; }).join('')}</tr>`;
    }).join('');
    return `<div class="card rt-gridwrap"><table class="rt-grid"><thead><tr><th>Staff</th>${days.map((d) => `<th class="${isOffDay(k, d) ? 'we' : ''}${isToday(k, d) ? ' today' : ''}" data-rday="${d}" data-rgo="day"><small>${DOW[dateOf(k, d).getDay()].slice(0, 2)}</small>${d}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>
      <div class="rt-legend">${['M', 'A', 'E', 'N'].map((c) => `<span class="rt-chip rc-${c}">${c}</span> ${SHIFT_NAME[c]}`).join(' ')} ${leaveCodes().map((c) => `<span class="rt-chip ${codeClass(c.code)}">${esc(c.code)}</span> ${esc(c.label)}`).join(' ')}</div>`;
  }

  function bind(el) {
    el.querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', () => { if (!b.dataset.rm) return; R.monthKey = b.dataset.rm; R.day = R.monthKey === todayKey() ? new Date().getDate() : 1; watchPlan(mInfo(R.monthKey).y); draw(); }));
    el.querySelectorAll('[data-rtab]').forEach((b) => b.addEventListener('click', () => { R.tab = b.dataset.rtab; draw(); }));
    el.querySelectorAll('[data-rday]').forEach((b) => b.addEventListener('click', () => { R.day = +b.dataset.rday; if (b.dataset.rgo) R.tab = 'day'; draw(); if (b.dataset.rgo) window.scrollTo(0, 0); }));
    el.querySelector('.rt-strip .on')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }

  function mount(el) {
    R.mounted = el;
    start();
    el.innerHTML = render();
    bind(el);
  }
  // Same screen redrawn by the shell: keep the current DOM if it is already showing the rota.
  const isMounted = (el) => R.mounted === el && el.querySelector('.rt-bar, .page-head');

  return { mount, stop, isMounted };
}
