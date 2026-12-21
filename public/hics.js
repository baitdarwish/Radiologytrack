// HICS assessment mini app: score the HICS team's relocation assessment sheets.
// Each sheet looks like the printed pack: one card per check with Met / Partial / Failed / Untested / N/A,
// evidence and initials, and comments, then findings, the domain review and the final summary.
//
// Firestore:
//   rt_hics/{sheetId}                 header fields, findings, review, summary, decision, counts
//   rt_hics/{sheetId}/checks/{checkId} status, evidence, initials, comments, verified L x I, wave, observed
import { HICS_SHEETS, HICS_STAGES, HICS_STATUSES } from './hics-sheets.js';

const ST_CLASS = { Met: 'met', Partial: 'partial', Failed: 'failed', Untested: 'untested', 'N/A': 'na' };
const DECISIONS = ['Accepted', 'Conditional', 'On hold', 'Not accepted', 'Pending review'];
const FILTERS = [['all', 'All'], ['open', 'Not met'], ['untested', 'Untested'], ['noev', 'Needs evidence']];
const riskBand = (s) => (s >= 20 ? 'Critical' : s >= 15 ? 'Very High' : s >= 10 ? 'High' : s >= 5 ? 'Moderate' : s >= 1 ? 'Low' : '');

export function createHics(ctx) {
  const { db, fb, state, esc, toast, canEdit, displayName, friendlyError, fmtTime } = ctx;
  const { doc, collection, onSnapshot, setDoc, writeBatch, serverTimestamp, addDoc } = fb;
  const hs = { sheetId: null, sheet: null, checks: {}, meta: null, unsub: [], filter: 'all', loaded: { meta: false, checks: false }, seeding: false };
  const sheetMeta = {}; // sheetId -> rt_hics doc, for the list page and the Apps tile

  const sheetById = (id) => HICS_SHEETS.find((s) => s.id === id);
  const ro = () => (canEdit() ? '' : 'disabled');
  const statusOf = (c) => (HICS_STATUSES.includes(c?.status) ? c.status : 'Untested');

  /* ---------- Counts (Completion = Met ÷ (Total − N/A) × 100; blank counts as Untested) ---------- */
  function countsFor(sheet, checks) {
    const rows = {};
    for (const st of [...Object.keys(HICS_STAGES), 'all']) rows[st] = { total: 0, Met: 0, Partial: 0, Failed: 0, Untested: 0, 'N/A': 0, noEvidence: 0 };
    for (const ch of sheet.checks) {
      const c = checks[ch.id] || {};
      const s = statusOf(c);
      for (const r of [rows[ch.stage], rows.all]) {
        r.total++; r[s]++;
        if (s === 'Met' && !String(c.evidence || '').trim()) r.noEvidence++;
      }
    }
    for (const r of Object.values(rows)) r.pct = r.total - r['N/A'] > 0 ? Math.round((100 * r.Met) / (r.total - r['N/A'])) : null;
    return rows;
  }
  const openCritical = (sheet, checks) => (sheet.critical || []).filter((id) => ['Failed', 'Partial', 'Untested'].includes(statusOf(checks[id])));

  /* ---------- Listeners for the list page / Apps tile ---------- */
  let listUnsub = null;
  function watchList(onChange) {
    if (listUnsub) return;
    listUnsub = onSnapshot(collection(db, 'rt_hics'), (snap) => {
      snap.docs.forEach((d) => { sheetMeta[d.id] = d.data(); });
      onChange?.();
    }, () => {});
  }
  function stopList() { if (listUnsub) { listUnsub(); listUnsub = null; } }

  /* ---------- List of sheets ---------- */
  function viewList() {
    return `
    <div class="page-head"><div><h1>HICS assessment</h1><p>Score the HICS team's relocation assessment sheets: status, evidence and comments for each check.</p></div></div>
    <div class="hx-list">${HICS_SHEETS.map((s) => {
      const m = sheetMeta[s.id];
      const c = m?.counts;
      const p = c?.pct ?? null;
      return `<a class="card hx-sheet-card" href="#/hics/${esc(s.id)}">
        <div class="hx-sheet-top"><span class="hx-kicker">${esc(s.hospital)} · ${esc(s.pack)}</span><span class="hx-dom">${esc(s.domain)}</span></div>
        <h2>${esc(s.title)}</h2>
        <div class="meta-line">${s.checks.length} checks · ${Object.keys(HICS_STAGES).map((k) => `${k} ${s.checks.filter((x) => x.stage === k).length}`).join(' · ')}</div>
        ${c ? `<div class="hx-mini-counts">${HICS_STATUSES.map((st) => `<span class="hx-pill ${ST_CLASS[st]}">${st} ${c[st] ?? 0}</span>`).join('')}</div>
          <div class="bar"><span style="width:${p || 0}%"></span></div><div class="meta-line">${p ?? 0}% complete${m.updatedByName ? ` · last update by ${esc(m.updatedByName)} ${esc(fmtTime(m.updatedAt))}` : ''}</div>`
          : `<div class="meta-line" style="margin-top:8px">${canEdit() ? 'Not started. Open it to load the marks already made on the PDF.' : 'Not started yet.'}</div>`}
      </a>`;
    }).join('')}</div>`;
  }

  /* ---------- One sheet ---------- */
  function unmount() {
    hs.unsub.forEach((u) => u()); hs.unsub = [];
    hs.sheetId = null; hs.sheet = null; hs.checks = {}; hs.meta = null; hs.loaded = { meta: false, checks: false };
    document.body.classList.remove('hx-printing');
  }

  function mount(main, sheetId) {
    const sheet = sheetById(sheetId);
    if (!sheet) { main.innerHTML = viewList(); return; }
    if (hs.sheetId !== sheetId) {
      unmount();
      hs.sheetId = sheetId; hs.sheet = sheet;
      hs.unsub.push(onSnapshot(doc(db, 'rt_hics', sheetId), (snap) => {
        hs.meta = snap.exists() ? snap.data() : null;
        hs.loaded.meta = !snap.metadata.fromCache || snap.exists();
        sheetMeta[sheetId] = hs.meta || undefined;
        maybeSeed(); refresh();
      }, (e) => toast(friendlyError(e))));
      hs.unsub.push(onSnapshot(collection(db, 'rt_hics', sheetId, 'checks'), (snap) => {
        hs.checks = Object.fromEntries(snap.docs.map((d) => [d.id, d.data()]));
        hs.loaded.checks = !snap.metadata.fromCache || snap.size > 0;
        maybeSeed(); refresh();
      }, (e) => toast(friendlyError(e))));
    }
    main.innerHTML = renderSheet();
    bind(main);
  }

  // First time an editor opens a sheet: write the header defaults and the marks already made on the PDF.
  async function maybeSeed() {
    const s = hs.sheet;
    if (!s || hs.seeding || !canEdit() || !hs.loaded.meta || !hs.loaded.checks || hs.meta?.seeded) return;
    hs.seeding = true;
    try {
      const b = writeBatch(db);
      for (const ch of s.checks) {
        if (hs.checks[ch.id] || !ch.initial) continue;
        b.set(doc(db, 'rt_hics', s.id, 'checks', ch.id), { status: ch.initial.status || 'Untested', evidence: ch.initial.evidence || '', comments: ch.initial.comments || '', source: 'Marked on the PDF', by: displayName(), uid: state.user.uid, at: serverTimestamp() });
      }
      const checks = { ...hs.checks };
      s.checks.forEach((ch) => { if (!checks[ch.id] && ch.initial) checks[ch.id] = ch.initial; });
      b.set(doc(db, 'rt_hics', s.id), { ...(hs.meta?.site ? {} : { site: s.defaults.site }), ...(hs.meta?.date ? {} : { date: s.defaults.date }), seeded: true, counts: countsFor(s, checks).all, updatedAt: serverTimestamp(), updatedBy: state.user.uid, updatedByName: displayName() }, { merge: true });
      await b.commit();
      toast('Loaded the marks from the PDF');
    } catch (e) { toast(friendlyError(e)); hs.seeding = false; }
  }

  const field = (key, label, value, opts = {}) => `<label class="hx-f ${opts.cls || ''}"><span>${label}</span>${opts.textarea
    ? `<textarea class="input" data-meta="${key}" rows="${opts.rows || 2}" ${ro()} placeholder="${esc(opts.ph || '')}">${esc(value || '')}</textarea>`
    : `<input class="input" data-meta="${key}" type="${opts.type || 'text'}" value="${esc(value || '')}" ${ro()} placeholder="${esc(opts.ph || '')}">`}</label>`;
  const metaVal = (path) => path.split('.').reduce((o, k) => (o == null ? o : o[k]), hs.meta || {});

  function renderSheet() {
    const s = hs.sheet; const m = hs.meta || {};
    const counts = countsFor(s, hs.checks);
    const crit = openCritical(s, hs.checks);
    const notSeeded = hs.loaded.meta && !m.seeded && !canEdit();
    return `
    <div class="hx-toolbar no-print">
      <a class="btn small ghost" href="#/hics">← Sheets</a>
      <div class="chips">${FILTERS.map(([k, l]) => `<button class="chip ${hs.filter === k ? 'on' : ''}" data-hxf="${k}">${l}</button>`).join('')}</div>
      <button class="btn small" id="hx-print">Print / PDF</button>
    </div>
    ${notSeeded ? '<div class="notice no-print">This sheet has not been started. An editor needs to open it once to load the marks from the PDF.</div>' : ''}
    <div class="hx-paper">
      <header class="hx-head">
        <div class="hx-top"><span>${esc(s.hospital)}</span><i>/</i><span>${esc(s.city)}</span><i>•</i><span>${esc(s.pack)}</span></div>
        <div class="hx-title"><h1>${esc(s.title)}</h1><span class="hx-dom">${esc(s.domain)}</span></div>
        <div class="hx-head-fields">
          ${field('assessor', 'Assessor', m.assessor, { ph: 'Name' })}
          ${field('site', 'Site / unit', m.site ?? s.defaults.site)}
          ${field('date', 'Date / time', m.date ?? s.defaults.date, { type: 'date' })}
        </div>
      </header>

      <section class="hx-guide">
        <div class="hx-guide-title">Assessment guide <i>/</i> ${s.checks.length} checks</div>
        ${Object.entries(HICS_STAGES).map(([k, st]) => `<a class="hx-guide-row hx-stage-${k}" href="#hx-sec-${k}" data-jump="hx-sec-${k}"><b>${k}</b><span><strong>${esc(st.name)}</strong><small>${esc(st.blurb)}</small></span><em>${counts[k].total} checks</em></a>`).join('')}
        <details class="hx-rules"><summary>How to score</summary>${s.intro.map((p) => `<p>${esc(p)}</p>`).join('')}
          <div class="hx-risk-key"><b>Risk scoring / likelihood × impact</b>
          <div>Likelihood 1 Rare · 2 Unlikely · 3 Possible · 4 Likely · 5 Almost certain</div>
          <div>Impact 1 Negligible · 2 Minor · 3 Moderate · 4 Major · 5 Catastrophic</div>
          <div class="hx-bands"><span class="b-Low">1–4 Low</span><span class="b-Moderate">5–9 Moderate</span><span class="b-High">10–14 High</span><span class="b-Very-High">15–19 Very High</span><span class="b-Critical">20–25 Critical</span></div></div>
          <p class="meta-line">${esc(s.sourceKey)}</p></details>
      </section>

      <div id="hx-summary">${summaryHtml(counts, crit)}</div>

      ${Object.entries(HICS_STAGES).map(([k, st]) => {
        const timeKey = { A: 'reviewTime', B: 'waveId', C: 'reviewDay' }[k];
        return `<section class="hx-section hx-stage-${k}" id="hx-sec-${k}">
          <div class="hx-sec-bar"><span>Section ${k} <i>/</i> ${esc(st.name)}</span>
            <label>${esc(st.timeLabel)} <input class="input" data-meta="${timeKey}" value="${esc(m[timeKey] || '')}" ${ro()}></label></div>
          ${s.checks.filter((c) => c.stage === k).map((c) => checkHtml(c)).join('')}
        </section>`;
      }).join('')}

      <section class="hx-section hx-plain">
        <div class="hx-sec-bar"><span>Findings and corrective actions</span>${canEdit() ? '<button class="btn small no-print" id="hx-add-finding">+ Add finding</button>' : ''}</div>
        <div id="hx-findings">${findingsHtml()}</div>
        <div class="hx-sub-title">Domain review <i>/</i> Record any remaining restrictions</div>
        <div class="hx-grid2">
          ${field('review.openStop', 'Open stop conditions', metaVal('review.openStop'), { textarea: true, cls: 'span2' })}
          ${field('review.restrictions', 'Restrictions / mitigation', metaVal('review.restrictions'), { textarea: true, cls: 'span2' })}
          ${field('review.time', 'Review time', metaVal('review.time'))}
          ${field('review.ref', 'Decision reference', metaVal('review.ref'))}
          ${field('review.assessor', 'Assessor', metaVal('review.assessor'))}
          ${field('review.lead', 'Domain lead / signature', metaVal('review.lead'))}
        </div>
      </section>

      <section class="hx-section hx-plain">
        <div class="hx-sec-bar"><span>Final Assessment Summary</span></div>
        <div id="hx-final-table">${finalTableHtml(counts)}</div>
        <p class="meta-line">Completion (%) = Met ÷ (Total − N/A) × 100. Count only fully met checks. Count blank items as untested. Review all stop conditions separately. A high percentage cannot override a critical failure or authorize a transfer.</p>
        <div class="hx-sub-title">Critical risks and observations</div>
        <div class="hx-grid2">
          ${field('crit.ids', 'Open critical risks / item IDs', metaVal('crit.ids'), { textarea: true, ph: crit.length ? 'Not yet met: ' + crit.join(', ') : '' })}
          ${field('crit.effect', 'Effect on patients or services', metaVal('crit.effect'), { textarea: true })}
          ${field('crit.evidence', 'Evidence and observations', metaVal('crit.evidence'), { textarea: true })}
          ${field('crit.escalated', 'Escalated to / date and time', metaVal('crit.escalated'), { textarea: true })}
        </div>
        <div class="hx-sub-title">Recommendations and follow-up</div>
        <div class="hx-grid2">
          ${field('rec.action', 'Recommended action', metaVal('rec.action'), { textarea: true, cls: 'span2' })}
          ${field('rec.owner', 'Owner and deadline', metaVal('rec.owner'))}
          ${field('rec.retest', 'Retest result / evidence', metaVal('rec.retest'))}
        </div>
        <div class="hx-sub-title">Final decision and sign-off</div>
        <div class="hx-boxes hx-decision" role="radiogroup" aria-label="Final decision">
          ${DECISIONS.map((d) => `<button type="button" class="hx-box ${m.decision === d ? 'on' : ''}" data-decision="${esc(d)}" ${ro()} aria-pressed="${m.decision === d}"><span class="sq"></span>${esc(d)}</button>`).join('')}
        </div>
        <div class="hx-grid2">
          ${field('sign.conditions', 'Conditions / decision reference', metaVal('sign.conditions'), { textarea: true, cls: 'span2' })}
          ${field('sign.assessor', 'Assessor name and signature', metaVal('sign.assessor'))}
          ${field('sign.lead', 'Authorized lead and signature', metaVal('sign.lead'))}
          ${field('sign.next', 'Decision date / next review', metaVal('sign.next'))}
        </div>
      </section>
      <footer class="hx-foot"><span>${esc(s.footer)}</span>${m.updatedByName ? `<span>Last update ${esc(m.updatedByName)} · ${esc(fmtTime(m.updatedAt))}</span>` : ''}</footer>
    </div>`;
  }

  function summaryHtml(counts, crit) {
    const a = counts.all;
    return `<div class="hx-summary">
      <div class="hx-ring" style="--p:${a.pct || 0}"><span>${a.pct ?? 0}<small>%</small></span></div>
      <div class="hx-sum-body">
        <div class="hx-mini-counts">${HICS_STATUSES.map((st) => `<span class="hx-pill ${ST_CLASS[st]}">${st} <b>${a[st]}</b></span>`).join('')}</div>
        <div class="meta-line">${a.Met} of ${a.total - a['N/A']} checks met${a.noEvidence ? ` · <b class="hx-warn-t">${a.noEvidence} met without evidence</b>` : ''}</div>
        ${crit.length ? `<div class="hx-crit">Stop conditions not yet cleared: ${crit.map((id) => `<a href="#hx-${esc(cssId(id))}" data-jump="hx-${esc(cssId(id))}">${esc(id)}</a>`).join(', ')}</div>` : '<div class="hx-ok">All critical checks are met.</div>'}
      </div></div>`;
  }

  function finalTableHtml(counts) {
    const row = (label, r, strong) => `<tr class="${strong ? 'tot' : ''}"><th>${label}</th><td>${r.total}</td><td>${r.Met}</td><td>${r.Partial}</td><td>${r.Failed}</td><td>${r.Untested}</td><td>${r['N/A']}</td><td><b>${r.pct ?? 'N/A'}${r.pct == null ? '' : '%'}</b></td></tr>`;
    return `<div class="hx-table-wrap"><table class="hx-table"><thead><tr><th>Stage</th><th>Total</th><th>Met</th><th>Partial</th><th>Failed</th><th>Untested</th><th>N/A</th><th>Completion %</th></tr></thead><tbody>
      ${Object.entries(HICS_STAGES).map(([k, st]) => row(`<span class="hx-stage-dot hx-stage-${k}">${k}</span> ${esc(st.short)}`, counts[k])).join('')}
      ${row('Overall', counts.all, true)}</tbody></table></div>`;
  }

  const cssId = (id) => id.replace(/[^A-Za-z0-9-]/g, '_');
  function checkHtml(ch) {
    const c = hs.checks[ch.id] || {};
    const st = statusOf(c);
    const blank = !c.status;
    const L = c.vL || ''; const I = c.vI || ''; const score = L && I ? L * I : '';
    const isCrit = (hs.sheet.critical || []).includes(ch.id);
    const warn = warnings(st, c);
    return `<article class="hx-check st-${ST_CLASS[st]} ${hidden(st, c) ? 'hidden' : ''}" id="hx-${cssId(ch.id)}" data-check="${esc(ch.id)}">
      <div class="hx-check-head"><span class="hx-id">${esc(ch.id)}</span><span class="hx-kind">${esc(ch.kind)}</span>${isCrit ? '<span class="hx-critical">Stop condition</span>' : ''}</div>
      <h3>${esc(ch.title)}</h3>
      <div class="hx-lines">${ch.lines.map(([k, v]) => `<div><b>${esc(k)}</b> ${esc(v)}</div>`).join('')}
        ${ch.trigger ? `<div class="hx-trigger"><b>${esc(ch.trigger[0])}</b> ${esc(ch.trigger[1])}</div>` : ''}</div>
      ${ch.est ? `<div class="hx-est"><b>Source estimates</b> Initial ${esc(ch.est[0])} / Residual ${esc(ch.est[1])} / Verified
        L <select class="input" data-f="vL" ${ro()}>${['', 1, 2, 3, 4, 5].map((n) => `<option ${String(L) === String(n) ? 'selected' : ''}>${n}</option>`).join('')}</select>
        × I <select class="input" data-f="vI" ${ro()}>${['', 1, 2, 3, 4, 5].map((n) => `<option ${String(I) === String(n) ? 'selected' : ''}>${n}</option>`).join('')}</select>
        = <b class="hx-score ${score ? 'b-' + riskBand(score).replace(' ', '-') : ''}">${score ? `${score} ${riskBand(score)}` : '____'}</b></div>` : ''}
      ${ch.wave ? `<div class="hx-wave"><label>Wave / time <input class="input" data-f="wave" value="${esc(c.wave || '')}" ${ro()}></label>
        <label>Control observed or incident reference <input class="input" data-f="observed" value="${esc(c.observed || '')}" ${ro()}></label></div>` : ''}
      <div class="hx-boxes" role="radiogroup" aria-label="Status for ${esc(ch.id)}">
        ${HICS_STATUSES.map((s) => `<button type="button" class="hx-box ${!blank && st === s ? 'on' : ''} ${ST_CLASS[s]}" data-st="${s}" ${ro()} aria-pressed="${!blank && st === s}"><span class="sq"></span>${s}</button>`).join('')}
      </div>
      <div class="hx-ev">
        <label class="hx-f grow"><span>Evidence</span><textarea class="input hx-evtext" data-f="evidence" rows="2" ${ro()} placeholder="What was seen: document, test record, cases, photos…">${esc(c.evidence || '')}</textarea></label>
        <label class="hx-f initials"><span>Initials</span><input class="input" data-f="initials" value="${esc(c.initials || '')}" ${ro()} maxlength="12"></label>
      </div>
      <label class="hx-f"><span>Comments</span><textarea class="input hx-cmtext" data-f="comments" rows="2" ${ro()} placeholder="Gaps, actions, who follows up">${esc(c.comments || '')}</textarea></label>
      <div class="hx-meta"><span class="hx-warns">${warn}</span><span>${c.by ? `${esc(c.by)} · ${esc(fmtTime(c.at))}` : ''}${canEdit() && ['Partial', 'Failed'].includes(st) ? ` <button type="button" class="btn small no-print" data-addf="${esc(ch.id)}">Add finding</button>` : ''}</span></div>
    </article>`;
  }
  function warnings(st, c) {
    const w = [];
    if (st === 'Met' && !String(c.evidence || '').trim()) w.push('Add the evidence for Met');
    if (['Partial', 'Failed'].includes(st) && !String(c.comments || '').trim()) w.push('Say what is missing in Comments');
    return w.map((x) => `<span class="hx-warn">${esc(x)}</span>`).join('');
  }
  function hidden(st, c) {
    if (hs.filter === 'open') return st === 'Met' || st === 'N/A';
    if (hs.filter === 'untested') return st !== 'Untested';
    if (hs.filter === 'noev') return !(st === 'Met' && !String(c.evidence || '').trim()) && !(['Partial', 'Failed'].includes(st) && !String(c.comments || '').trim());
    return false;
  }

  function findingsHtml() {
    const f = hs.meta?.findings || [];
    if (!f.length) return `<div class="meta-line" style="padding:6px 2px">No findings recorded yet.${canEdit() ? ' Use “+ Add finding”, or “Add finding” on a check that is not met.' : ''}</div>`;
    return f.map((x, i) => `<div class="hx-finding" data-fi="${i}">
      <div class="hx-grid2">
        <label class="hx-f"><span>Item ID</span><input class="input" data-ff="itemId" value="${esc(x.itemId || '')}" ${ro()}></label>
        <label class="hx-f"><span>Finding / evidence</span><input class="input" data-ff="finding" value="${esc(x.finding || '')}" ${ro()}></label>
        <label class="hx-f span2"><span>Action</span><input class="input" data-ff="action" value="${esc(x.action || '')}" ${ro()}></label>
        <label class="hx-f"><span>Owner</span><input class="input" data-ff="owner" value="${esc(x.owner || '')}" ${ro()}></label>
        <label class="hx-f"><span>Due</span><input class="input" type="date" data-ff="due" value="${esc(x.due || '')}" ${ro()}></label>
        <label class="hx-f"><span>Escalated to</span><input class="input" data-ff="escalated" value="${esc(x.escalated || '')}" ${ro()}></label>
        <label class="hx-f"><span>Retest result / evidence</span><input class="input" data-ff="retest" value="${esc(x.retest || '')}" ${ro()}></label>
        <label class="hx-f"><span>Verified by / date</span><input class="input" data-ff="verified" value="${esc(x.verified || '')}" ${ro()}></label>
      </div>
      ${canEdit() ? `<button class="btn small danger no-print" data-fdel="${i}">Remove</button>` : ''}
    </div>`).join('');
  }

  /* ---------- Live refresh without losing what someone is typing ---------- */
  function refresh() {
    const main = document.getElementById('main');
    if (!main || !hs.sheet || !main.querySelector('.hx-paper')) return;
    const counts = countsFor(hs.sheet, hs.checks);
    const crit = openCritical(hs.sheet, hs.checks);
    main.querySelector('#hx-summary').innerHTML = summaryHtml(counts, crit);
    main.querySelector('#hx-final-table').innerHTML = finalTableHtml(counts);
    bindJumps(main.querySelector('#hx-summary'));
    const active = document.activeElement;
    for (const ch of hs.sheet.checks) {
      const el = main.querySelector(`#hx-${cssId(ch.id)}`);
      if (!el || el.contains(active)) continue;
      const tmp = document.createElement('div');
      tmp.innerHTML = checkHtml(ch);
      const fresh = tmp.firstElementChild;
      if (fresh.outerHTML !== el.outerHTML) { el.replaceWith(fresh); bindCheck(fresh); }
    }
    const fBox = main.querySelector('#hx-findings');
    if (fBox && !fBox.contains(active)) { fBox.innerHTML = findingsHtml(); bindFindings(fBox); }
    main.querySelectorAll('[data-meta]').forEach((inp) => { if (inp !== active) { const v = metaVal(inp.dataset.meta); if (v !== undefined && inp.value !== v) inp.value = v ?? ''; } });
    main.querySelectorAll('[data-decision]').forEach((b) => { const on = hs.meta?.decision === b.dataset.decision; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
  }

  /* ---------- Saving ---------- */
  async function touchSheet(extra = {}) {
    const checks = hs.checks;
    const counts = countsFor(hs.sheet, checks).all;
    await setDoc(doc(db, 'rt_hics', hs.sheet.id), { ...extra, counts, updatedAt: serverTimestamp(), updatedBy: state.user.uid, updatedByName: displayName() }, { merge: true });
  }
  async function saveCheck(id, patch, label) {
    if (!canEdit()) return;
    const prev = hs.checks[id] || {};
    const next = { ...prev, ...patch };
    hs.checks = { ...hs.checks, [id]: next };
    refreshCard(id);
    try {
      await setDoc(doc(db, 'rt_hics', hs.sheet.id, 'checks', id), { ...patch, by: displayName(), uid: state.user.uid, at: serverTimestamp() }, { merge: true });
      await touchSheet();
      if (label) {
        addDoc(collection(db, 'rt_activity'), { uid: state.user.uid, name: displayName(), itemId: null, itemTitle: `HICS ${hs.sheet.title} ${id}`, text: label, at: serverTimestamp() }).catch(() => {});
      }
    } catch (e) { toast(friendlyError(e)); }
  }
  function refreshCard(id) {
    const el = document.querySelector(`#hx-${cssId(id)}`);
    if (!el) return;
    const c = hs.checks[id] || {};
    const st = statusOf(c);
    el.className = `hx-check st-${ST_CLASS[st]}${hidden(st, c) ? ' hidden' : ''}`;
    el.querySelectorAll('[data-st]').forEach((b) => { const on = !!c.status && b.dataset.st === st; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
    el.querySelector('.hx-warns').innerHTML = warnings(st, c);
    const af = el.querySelector('[data-addf]');
    const wantAf = canEdit() && ['Partial', 'Failed'].includes(st);
    if (wantAf && !af) { el.querySelector('.hx-meta > span:last-child').insertAdjacentHTML('beforeend', ` <button type="button" class="btn small no-print" data-addf="${esc(id)}">Add finding</button>`); el.querySelector('[data-addf]').addEventListener('click', () => addFinding(id)); }
    if (!wantAf && af) af.remove();
    const counts = countsFor(hs.sheet, hs.checks);
    document.querySelector('#hx-summary').innerHTML = summaryHtml(counts, openCritical(hs.sheet, hs.checks));
    document.querySelector('#hx-final-table').innerHTML = finalTableHtml(counts);
    bindJumps(document.querySelector('#hx-summary'));
  }
  async function saveMeta(path, value) {
    if (!canEdit()) return;
    // Build a nested object for dotted paths (setDoc merge keeps sibling fields).
    const parts = path.split('.');
    const obj = {}; let o = obj;
    parts.forEach((p, i) => { if (i === parts.length - 1) o[p] = value; else { o[p] = {}; o = o[p]; } });
    hs.meta = { ...(hs.meta || {}) };
    let t = hs.meta; parts.forEach((p, i) => { if (i === parts.length - 1) t[p] = value; else { t[p] = { ...(t[p] || {}) }; t = t[p]; } });
    try { await touchSheet(obj); } catch (e) { toast(friendlyError(e)); }
  }
  async function saveFindings(list) {
    hs.meta = { ...(hs.meta || {}), findings: list };
    try { await touchSheet({ findings: list }); } catch (e) { toast(friendlyError(e)); }
  }

  /* ---------- Events ---------- */
  function bindJumps(root) {
    root?.querySelectorAll('[data-jump]').forEach((a) => a.addEventListener('click', (e) => {
      e.preventDefault();
      document.getElementById(a.dataset.jump)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }));
  }
  function bindCheck(el) {
    const id = el.dataset.check;
    el.querySelector('[data-addf]')?.addEventListener('click', () => addFinding(id));
    el.querySelectorAll('[data-st]').forEach((b) => b.addEventListener('click', () => {
      const cur = hs.checks[id]?.status;
      if (cur === b.dataset.st) return;
      saveCheck(id, { status: b.dataset.st }, `marked ${id} ${b.dataset.st}`);
      if (['Partial', 'Failed'].includes(b.dataset.st)) setTimeout(() => { const t = el.querySelector('[data-f="comments"]'); if (t && !t.value) t.focus(); }, 50);
      if (b.dataset.st === 'Met') setTimeout(() => { const t = el.querySelector('[data-f="evidence"]'); if (t && !t.value) t.focus(); }, 50);
    }));
    el.querySelectorAll('[data-f]').forEach((inp) => inp.addEventListener('change', () => {
      const f = inp.dataset.f;
      let v = inp.value.trim();
      if (f === 'vL' || f === 'vI') v = v ? Number(v) : null;
      const patch = { [f]: v };
      // Typing evidence or initials on a blank check doesn't set a status; the assessor picks one.
      saveCheck(id, patch);
      if (f === 'vL' || f === 'vI') {
        const c = hs.checks[id]; const sc = c.vL && c.vI ? c.vL * c.vI : 0;
        const out = el.querySelector('.hx-score');
        if (out) { out.textContent = sc ? `${sc} ${riskBand(sc)}` : '____'; out.className = `hx-score ${sc ? 'b-' + riskBand(sc).replace(' ', '-') : ''}`; }
      }
    }));
  }
  function bindFindings(root) {
    root.querySelectorAll('[data-fi]').forEach((row) => row.querySelectorAll('[data-ff]').forEach((inp) => inp.addEventListener('change', () => {
      const list = [...(hs.meta?.findings || [])];
      const i = Number(row.dataset.fi);
      list[i] = { ...list[i], [inp.dataset.ff]: inp.value.trim() };
      saveFindings(list);
    })));
    root.querySelectorAll('[data-fdel]').forEach((b) => b.addEventListener('click', () => {
      if (!confirm('Remove this finding?')) return;
      const list = [...(hs.meta?.findings || [])];
      list.splice(Number(b.dataset.fdel), 1);
      saveFindings(list).then(() => { root.innerHTML = findingsHtml(); bindFindings(root); });
    }));
  }
  function bind(main) {
    main.querySelectorAll('.hx-check').forEach(bindCheck);
    bindJumps(main);
    bindFindings(main.querySelector('#hx-findings'));
    main.querySelectorAll('[data-hxf]').forEach((b) => b.addEventListener('click', () => {
      hs.filter = b.dataset.hxf;
      main.querySelectorAll('[data-hxf]').forEach((x) => x.classList.toggle('on', x === b));
      for (const ch of hs.sheet.checks) {
        const c = hs.checks[ch.id] || {};
        main.querySelector(`#hx-${cssId(ch.id)}`)?.classList.toggle('hidden', hidden(statusOf(c), c));
      }
    }));
    main.querySelectorAll('[data-meta]').forEach((inp) => inp.addEventListener('change', () => saveMeta(inp.dataset.meta, inp.value.trim())));
    main.querySelectorAll('[data-decision]').forEach((b) => b.addEventListener('click', () => {
      main.querySelectorAll('[data-decision]').forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-pressed', x === b); });
      saveMeta('decision', b.dataset.decision);
    }));
    main.querySelector('#hx-add-finding')?.addEventListener('click', () => addFinding(''));
    main.querySelector('#hx-print')?.addEventListener('click', () => {
      document.body.classList.add('hx-printing');
      const all = hs.filter; hs.filter = 'all';
      main.querySelectorAll('.hx-check.hidden').forEach((x) => x.classList.remove('hidden'));
      setTimeout(() => { window.print(); document.body.classList.remove('hx-printing'); hs.filter = all; refresh(); }, 50);
    });
  }
  function addFinding(itemId) {
    const list = [...(hs.meta?.findings || []), { itemId, finding: '', action: '', owner: '', due: '' }];
    saveFindings(list).then(() => {
      const box = document.querySelector('#hx-findings');
      box.innerHTML = findingsHtml(); bindFindings(box);
      box.lastElementChild?.querySelector('[data-ff="finding"]')?.focus();
    });
  }

  return { viewList, mount, unmount, watchList, stopList, sheetMeta, sheets: HICS_SHEETS };
}
