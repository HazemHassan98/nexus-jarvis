/* NEXUS client — vanilla JS, no build step. All user/remote text goes through esc(). */
(() => {
'use strict';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const view = $('#view');
const TYPE_LABEL = { project: 'Project', task: 'Task', note: 'Note', idea: 'Idea', decision: 'Decision', inbox_item: 'Inbox', source_record: 'Source' };
const TYPE_ICON = { project: '▤', task: '☐', note: '✎', idea: '✦', decision: '⚖', inbox_item: '⇣', source_record: '✉' };
const PLURAL = { project: 'projects', task: 'tasks', note: 'notes', decision: 'decisions' };
// Calendar dates are local: never derive "today" from toISOString() (that is the UTC day).
const ymd = x => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
const today = () => ymd(new Date());
const asLocalDate = d => { const s = String(d); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) : new Date(d); };
const fmtDate = d => { if (!d) return ''; const x = asLocalDate(d); const t = asLocalDate(today()); const diff = Math.round((Date.UTC(x.getFullYear(), x.getMonth(), x.getDate()) - Date.UTC(t.getFullYear(), t.getMonth(), t.getDate())) / 864e5);
  if (diff === 0) return 'Today'; if (diff === 1) return 'Tomorrow'; if (diff === -1) return 'Yesterday';
  return x.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: x.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined }); };
const ago = d => { const s = (Date.now() - new Date(d)) / 1000; if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + 'm ago'; if (s < 86400) return Math.floor(s / 3600) + 'h ago'; return Math.floor(s / 86400) + 'd ago'; };
const pri = p => `<span class="pri p${p}">P${p}</span>`;
const dueCls = d => !d ? '' : String(d).slice(0, 10) < today() ? 'red' : String(d).slice(0, 10) === today() ? 'amber' : '';

// ---------- API ----------
async function api(method, path, body) {
  let res;
  try {
    res = await fetch('/api' + path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
  } catch { throw new Error('Network error — is the NEXUS server running?'); }
  if (res.status === 401) { showLogin(); throw new Error('Sign in required'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = data.issues ? ': ' + data.issues.map(i => `${i.path || 'value'} ${i.message}`).join('; ') : '';
    throw Object.assign(new Error((data.error || `Request failed (${res.status})`) + detail), { status: res.status, issues: data.issues });
  }
  return data;
}
function toast(msg, err = false, action = null) {
  const t = document.createElement('div'); t.className = 'toast' + (err ? ' err' : ''); t.setAttribute('role', err ? 'alert' : 'status');
  const span = document.createElement('span'); span.textContent = msg; t.append(span);
  if (action) { $$('#toasts .toast.has-action').forEach(x => x.remove()); t.classList.add('has-action'); const b = document.createElement('button'); b.textContent = action.label; b.onclick = () => { t.remove(); action.run(); }; t.append(b); }
  $('#toasts').append(t); setTimeout(() => t.remove(), action ? 7000 : err ? 6000 : 2800);
}
/** Mark fields invalid from a 400 response's zod issues; returns true if any field was marked. */
function showFieldErrors(form, err) {
  $$('.field-error', form).forEach(x => x.remove()); $$('.invalid', form).forEach(x => x.classList.remove('invalid'));
  let any = false;
  for (const i of err.issues || []) { const el = form.elements[i.path]; if (!el) continue; any = true; el.classList.add('invalid');
    const m = document.createElement('span'); m.className = 'field-error'; m.textContent = i.message; el.after(m); }
  return any;
}
/** Run an async submit with the button disabled (prevents duplicate records from double clicks). */
async function busy(btn, fn) { if (btn?.getAttribute('aria-busy') === 'true') return; btn?.setAttribute('aria-busy', 'true'); try { return await fn(); } finally { btn?.removeAttribute('aria-busy'); } }
const safe = fn => async (...a) => { try { return await fn(...a); } catch (e) { if (e.message !== 'Sign in required') toast(e.message, true); } };

let projectsCache = [];
async function loadProjects() { projectsCache = await api('GET', '/projects'); return projectsCache; }
const projectName = id => projectsCache.find(p => p.id === id)?.name;
const projectOptions = (sel, allowNone = true) => (allowNone ? `<option value="">No project</option>` : '') + projectsCache.filter(p => p.status !== 'archived').map(p => `<option value="${p.id}" ${p.id === sel ? 'selected' : ''}>${esc(p.name)}</option>`).join('');

// ---------- Theme ----------
const applyTheme = t => { if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; };
try { applyTheme(localStorage.getItem('nexus-theme')); } catch {}
function toggleTheme() {
  const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  const next = dark ? 'light' : 'dark'; applyTheme(next); try { localStorage.setItem('nexus-theme', next); } catch {}
}

// ---------- Modal helpers ----------
function modal(html, { onMount, cls = '' } = {}) {
  closeModal();
  const o = document.createElement('div'); o.className = 'overlay'; o.innerHTML = `<div class="modal ${cls}" role="dialog" aria-modal="true">${html}</div>`;
  o.addEventListener('mousedown', e => { if (e.target === o) closeModal(); });
  $('#modal-root').append(o); onMount?.(o.firstElementChild);
  return o.firstElementChild;
}
function closeModal() { $('#modal-root').innerHTML = ''; }
const modalOpen = () => !!$('#modal-root .overlay');

function showLogin() {
  if ($('#login-form')) return;
  modal(`<form id="login-form"><div class="modal-h">Sign in to NEXUS</div><div class="modal-b">
    <p class="muted small" style="margin:0">This instance is protected. Enter the access token from your <span class="mono">NEXUS_TOKEN</span> setting.</p>
    <input type="password" name="token" placeholder="Access token" autocomplete="current-password" required></div>
    <div class="modal-f"><span></span><button class="btn primary">Sign in</button></div></form>`, {
    onMount: m => { $('input', m).focus(); $('form', m).addEventListener('submit', safe(async e => {
      e.preventDefault(); await api('POST', '/login', { token: new FormData(e.target).get('token') }); closeModal(); route(); })); },
  });
}

// ---------- Quick capture ----------
/** Capture syntax: "task: …" / "note: …" / "idea: …" / "decision: …" / "project: …", "@Project", "!1".."!4". Dates in a task ("by Friday") are parsed server-side. */
// "Idea:" is deliberately NOT a command: people start thoughts that way and expect them to land in the Inbox.
const PREFIX = { task: 'task', t: 'task', todo: 'task', note: 'note', n: 'note', decision: 'decision', d: 'decision', project: 'project', p: 'project' };
function parseCapture(raw) {
  let text = raw.trim(), target = null, kind, project = null, priority;
  const m = /^(task|todo|t|note|n|decision|d|project|p):\s*/i.exec(text);
  if (m) { target = PREFIX[m[1].toLowerCase()]; text = text.slice(m[0].length); }
  const pm = /(^|\s)@([\p{L}\p{N}_-]+)/u.exec(text);
  if (pm) { const name = pm[2].toLowerCase(); project = projectsCache.find(p => p.status !== 'archived' && p.name.toLowerCase().replace(/\s+/g, '').startsWith(name)) || null; if (project) text = (text.slice(0, pm.index) + text.slice(pm.index + pm[0].length)).trim(); }
  const pr = /(^|\s)!([1-4])(?=\s|$)/.exec(text);
  if (pr) { priority = Number(pr[2]); text = (text.slice(0, pr.index) + text.slice(pr.index + pr[0].length)).trim(); if (!target) target = 'task'; }
  return { text, target, kind, project, priority };
}
function openCapture(prefill = '') {
  loadProjects().catch(() => {});
  modal(`<form class="capture"><div class="modal-h"><span>Quick capture</span><span class="muted small">Enter saves to Inbox · ⇧Enter new line</span></div>
    <textarea name="content" aria-label="Capture" placeholder="Type anything. Optional: task: / note: / decision:  ·  @Project  ·  !1–!4  ·  “by Friday”" maxlength="20000">${esc(prefill)}</textarea>
    <div class="capture-hint" id="cap-hint"></div>
    <div class="modal-f"><span class="muted small"><kbd>Enter</kbd> save · <kbd>⌘</kbd><kbd>Enter</kbd> save as task</span>
    <span class="row"><button type="button" class="btn" data-as="task">Save as task</button><button class="btn primary">Save</button></span></div></form>`, {
    onMount: m => {
      const ta = $('textarea', m), hint = $('#cap-hint', m); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
      const draw = () => { const c = parseCapture(ta.value);
        hint.innerHTML = ta.value.trim() ? `→ <span class="pill accent">${esc(c.target ? (c.kind === 'idea' ? 'Idea' : TYPE_LABEL[c.target]) : 'Inbox')}</span>${c.project ? `<span class="pill">▤ ${esc(c.project.name)}</span>` : ''}${c.priority ? pri(c.priority) : ''}` : ''; };
      ta.addEventListener('input', draw); draw();
      const save = asTask => busy($('button.primary', m), safe(async () => {
        const c = parseCapture(ta.value); if (!c.text) { ta.classList.add('invalid'); ta.focus(); return toast('Type something to capture', true); }
        const target = asTask ? 'task' : c.target;
        const item = await api('POST', '/inbox', { content: c.text });
        closeModal(); refreshBadges();
        if (!target) { toast('Captured to Inbox', false, { label: 'Undo', run: safe(async () => { await api('DELETE', `/inbox/${item.id}`); toast('Removed'); refreshBadges(); route(); }) }); return route(); }
        const r = await api('POST', `/inbox/${item.id}/convert`, { target, project_id: c.project?.id, priority: target === 'task' ? c.priority : undefined, kind: c.kind });
        toast(`${c.kind === 'idea' ? 'Idea' : TYPE_LABEL[target]} created${c.project ? ' in ' + c.project.name : ''}${r.parsed ? ` · due ${fmtDate(r.parsed.due_date)} (from “${r.parsed.from_text}”)` : ''}`, false,
          { label: 'Open', run: () => openRecord(target, r.record.id) });
        route();
      }));
      $('form', m).addEventListener('submit', e => { e.preventDefault(); save(false); });
      $('[data-as=task]', m).addEventListener('click', () => save(true));
      ta.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save(e.metaKey || e.ctrlKey); } });
    },
  });
}

// ---------- Command palette ----------
const COMMANDS = [
  { label: 'Capture to Inbox', hint: 'C', run: () => openCapture() },
  { label: 'New project', run: () => openCreate('project') }, { label: 'New task', run: () => openCreate('task') },
  { label: 'New note', run: () => openCreate('note') }, { label: 'Record a decision', run: () => openCreate('decision') },
  { label: 'Generate daily briefing', run: () => { location.hash = '#/briefing'; setTimeout(() => $('[data-act=gen-brief]')?.click(), 300); } },
  { label: 'Run Opportunity Radar', run: safe(async () => { const r = await api('POST', '/recommendations/run'); toast(`Radar: ${r.active} active, ${r.created} new`); location.hash = '#/radar'; route(); }) },
  { label: 'Toggle theme', hint: '⇧T', run: toggleTheme },
  ...[['Command Center', ''], ['Inbox', 'inbox'], ['Tasks', 'tasks'], ['Projects', 'projects'], ['Knowledge', 'notes'], ['Decisions', 'decisions'], ['Briefing', 'briefing'], ['Opportunity Radar', 'radar'], ['Context Graph', 'graph'], ['Activity log', 'activity']]
    .map(([l, r]) => ({ label: 'Go to ' + l, run: () => { location.hash = '#/' + r; } })),
];
function openPalette() {
  modal(`<div class="palette"><input type="search" placeholder="Search everything or type a command…" aria-label="Search"><div class="results"></div></div>`, {
    onMount: m => {
      const input = $('input', m), box = $('.results', m); let items = [], sel = 0, timer;
      const draw = () => {
        box.innerHTML = items.length ? items.map((it, i) => (it.group ? `<div class="group">${esc(it.group)}</div>` : '') +
          `<div class="item ${i === sel ? 'sel' : ''}" data-i="${i}"><span class="type-${it.type || ''}">${it.icon || '›'}</span><span class="stack"><span class="t">${esc(it.label)}</span>${it.sub ? `<span class="sub t">${esc(it.sub)}</span>` : ''}</span>${it.hint ? `<kbd>${esc(it.hint)}</kbd>` : ''}</div>`).join('')
          : `<div class="empty">No matches. Press <kbd>Enter</kbd> to capture “${esc(input.value)}” to Inbox.</div>`;
        $('.item.sel', box)?.scrollIntoView({ block: 'nearest' });
      };
      const update = async () => {
        const q = input.value.trim().toLowerCase();
        const cmds = COMMANDS.filter(c => !q || c.label.toLowerCase().includes(q)).slice(0, q ? 5 : 12).map((c, i) => ({ ...c, group: i === 0 ? 'Commands' : null }));
        let res = [];
        if (q.length >= 2) { try { res = await api('GET', '/search?q=' + encodeURIComponent(q)); } catch {} }
        items = [...res.slice(0, 12).map((r, i) => ({ group: i === 0 ? 'Records' : null, type: r.type, icon: TYPE_ICON[r.type], label: r.label, sub: `${TYPE_LABEL[r.type]} · ${r.snippet || ''}`, run: () => openRecord(r.type, r.id) })), ...cmds];
        sel = 0; draw();
      };
      const exec = i => { const it = items[i]; if (!it) { if (input.value.trim()) { closeModal(); openCapture(input.value.trim()); } return; } closeModal(); it.run(); };
      input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(update, 140); });
      input.addEventListener('keydown', e => {
        if (e.key === 'ArrowDown') { sel = Math.min(items.length - 1, sel + 1); draw(); e.preventDefault(); }
        else if (e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); draw(); e.preventDefault(); }
        else if (e.key === 'Enter') { e.preventDefault(); exec(sel); }
      });
      box.addEventListener('click', e => { const el = e.target.closest('[data-i]'); if (el) exec(+el.dataset.i); });
      input.focus(); update();
    },
  });
}

// ---------- Create forms ----------
const FORMS = {
  project: p => `<label class="field">Name<input type="text" name="name" required maxlength="200" value="${esc(p.name)}"></label>
    <label class="field">Description<textarea name="description" maxlength="20000">${esc(p.description)}</textarea></label>
    <div class="form-grid"><label class="field">Priority<select name="priority">${[1, 2, 3, 4].map(n => `<option ${n === (p.priority || 3) ? 'selected' : ''} value="${n}">P${n}</option>`).join('')}</select></label>
    <label class="field">Target date<input type="date" name="due_date" value="${esc(p.due_date ? String(p.due_date).slice(0, 10) : '')}"></label>
    ${p.id ? `<label class="field">Status<select name="status">${['active', 'paused', 'done', 'archived'].map(s => `<option ${s === p.status ? 'selected' : ''}>${s}</option>`).join('')}</select></label>` : ''}</div>`,
  task: t => `<label class="field">Title<input type="text" name="title" required maxlength="500" value="${esc(t.title)}"></label>
    <label class="field">Description<textarea name="description" maxlength="20000">${esc(t.description)}</textarea></label>
    <div class="form-grid"><label class="field">Project<select name="project_id">${projectOptions(t.project_id)}</select></label>
    <label class="field">Due<input type="date" name="due_date" value="${esc(t.due_date ? String(t.due_date).slice(0, 10) : '')}"></label>
    <label class="field">Priority<select name="priority">${[1, 2, 3, 4].map(n => `<option ${n === (t.priority || 3) ? 'selected' : ''} value="${n}">P${n}</option>`).join('')}</select></label>
    ${t.id ? `<label class="field">Status<select name="status">${['todo', 'in_progress', 'blocked', 'done', 'dropped'].map(s => `<option ${s === t.status ? 'selected' : ''}>${s}</option>`).join('')}</select></label>` : ''}</div>`,
  note: n => `<label class="field">Title<input type="text" name="title" required maxlength="500" value="${esc(n.title)}"></label>
    <div class="form-grid"><label class="field">Kind<select name="kind">${['note', 'idea', 'solution', 'reference'].map(s => `<option ${s === (n.kind || 'note') ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
    <label class="field">Project<select name="project_id">${projectOptions(n.project_id)}</select></label></div>
    <label class="field">Body<textarea name="body" style="min-height:180px" maxlength="100000">${esc(n.body)}</textarea></label>`,
  decision: d => `<label class="field">Decision to make<input type="text" name="title" required maxlength="500" value="${esc(d.title)}" placeholder="e.g. Accept the migration story as scoped, or push back?"></label>
    <label class="field">Context<textarea name="context">${esc(d.context)}</textarea></label>
    <label class="field">Options considered<textarea name="options" style="min-height:60px">${esc(d.options)}</textarea></label>
    <label class="field">Outcome <span class="muted">(required to mark decided)</span><textarea name="outcome" style="min-height:60px">${esc(d.outcome)}</textarea></label>
    <label class="field">Reasoning<textarea name="reasoning" style="min-height:60px">${esc(d.reasoning)}</textarea></label>
    <div class="form-grid"><label class="field">Status<select name="status">${['open', 'decided', 'revisit'].map(s => `<option ${s === (d.status || 'open') ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
    <label class="field">Review by<input type="date" name="review_by" value="${esc(d.review_by ? String(d.review_by).slice(0, 10) : '')}"></label>
    <label class="field">Project<select name="project_id">${projectOptions(d.project_id)}</select></label></div>`,
};
/** Decided decisions need an outcome: make the field required in the form itself. */
function wireDecisionForm(f) {
  const st = f.elements.status, out = f.elements.outcome; if (!st || !out) return;
  const sync = () => { out.required = st.value === 'decided'; out.placeholder = out.required ? 'Required: what did you decide?' : ''; };
  st.addEventListener('change', sync); sync();
}
function formData(form) {
  const o = {};
  for (const [k, v] of new FormData(form)) {
    if (k === 'priority') o[k] = Number(v);
    else if (['due_date', 'review_by', 'project_id'].includes(k)) o[k] = v || null;
    else o[k] = v;
  }
  return o;
}
async function openCreate(type, defaults = {}) {
  await loadProjects();
  modal(`<form><div class="modal-h">New ${TYPE_LABEL[type].toLowerCase()}</div><div class="modal-b">${FORMS[type](defaults)}</div>
    <div class="modal-f"><span class="muted small"><kbd>⌘</kbd>+<kbd>Enter</kbd> to save</span><button class="btn primary">Create</button></div></form>`, {
    onMount: m => {
      const f = $('form', m); $('input,textarea', f).focus(); wireDecisionForm(f);
      const submit = () => busy($('button.primary', f), async () => {
        if (!f.reportValidity()) return;
        try { const r = await api('POST', `/${PLURAL[type]}`, formData(f)); toast(`${TYPE_LABEL[type]} created`); closeModal(); await route(); openRecord(type, r.id); }
        catch (e) { if (!showFieldErrors(f, e)) toast(e.message, true); }
      });
      f.addEventListener('submit', e => { e.preventDefault(); submit(); });
      f.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); } });
    },
  });
}

// ---------- Record drawer ----------
const drawer = $('#drawer');
function closeDrawer() { drawer.hidden = true; drawer.innerHTML = ''; }
const openRecord = safe(async (type, id) => {
  drawer.hidden = false; drawer.innerHTML = '<div class="skel"></div><div class="skel"></div><div class="skel" style="width:60%"></div>';
  const [rec, rel] = await Promise.all([api('GET', `/records/${type}/${id}`), api('GET', `/related/${type}/${id}`), loadProjects()]);
  const editable = !!FORMS[type];
  let body = '';
  if (editable) {
    body = `<form id="rec-form" class="modal-b" style="padding:0">${FORMS[type](rec)}<div class="row"><button class="btn primary">Save changes</button>
      ${type === 'task' && rec.status !== 'done' ? '<button type="button" class="btn" data-act="done">✓ Mark done</button>' : ''}<span class="save-state" id="save-state">Changes save automatically</span>
      <span class="grow"></span><button type="button" class="btn danger" data-act="delete">Delete</button></div></form>`;
  } else if (type === 'source_record') {
    const ex = (await api('GET', '/extractions?status=proposed')).concat(await api('GET', '/extractions?status=accepted')).filter(e => e.source_id === id);
    const full = `${rec.subject || ''}\n${rec.body || ''}`;
    let hl = esc(full);
    const spans = ex.filter(e => e.span_start != null).sort((a, b) => b.span_start - a.span_start);
    if (spans.length) { let s = full; let out = ''; let last = s.length; for (const e of spans) { if (e.span_end > last) continue; out = `<mark title="${esc(e.rule_id)}">${esc(s.slice(e.span_start, e.span_end))}</mark>` + esc(s.slice(e.span_end, last)) + out; last = e.span_start; } hl = esc(s.slice(0, last)) + out; }
    body = `<dl class="kv"><dt>Source</dt><dd>${esc(rec.source)} · ${esc(rec.direction === 'out' ? 'sent' : 'received')}</dd><dt>From</dt><dd>${esc(rec.sender || '—')}</dd>
      <dt>Date</dt><dd>${rec.occurred_at ? esc(new Date(rec.occurred_at).toLocaleString()) : '<span class="muted">not recorded</span>'}</dd><dt>Sender</dt><dd>${esc(rec.sender_class || '?')} <span class="muted">(rule-classified)</span></dd>
      <dt>External id</dt><dd class="mono">${esc(rec.external_id)}</dd></dl>
      <div class="section-t">Content ${spans.length ? '· highlighted = rule evidence' : ''}</div><div class="body-text">${hl}</div>
      ${ex.length ? `<div class="section-t">Extractions</div>${ex.map(e => `<div class="item"><span class="pill accent">${esc(e.type.replace(/_/g, ' '))}</span><span class="t">${esc(e.text)}</span><span class="spec">${esc(e.rule_id)}</span></div>`).join('')}` : ''}`;
  } else if (type === 'inbox_item') {
    body = `<div class="body-text">${esc(rec.content)}</div><div class="row" style="margin-top:10px">${rec.status === 'new' ? ['task', 'note', 'decision', 'project'].map(t => `<button class="btn sm" data-convert="${t}">→ ${TYPE_LABEL[t]}</button>`).join('') : `<span class="pill">${esc(rec.status)}</span>`}</div>`;
  }
  const title = rec.title || rec.name || rec.subject || (rec.content || '').slice(0, 80);
  const linkTargets = ['project', 'task', 'note', 'decision'];
  drawer.innerHTML = `<button class="ghost close" data-act="close" aria-label="Close">✕</button>
    <div class="muted small"><span class="type-${type}">${TYPE_ICON[type]}</span> ${TYPE_LABEL[type]} · created ${esc(ago(rec.created_at || rec.captured_at || rec.imported_at))}</div>
    <h2 class="${editable ? 'sr-only' : ''}">${esc(title)}</h2>${body}
    <div class="section-t">Linked (${rel.linked.length})</div>
    ${rel.linked.length ? `<div class="list">${rel.linked.map(l => `<div class="item" data-open="${l.type}:${l.id}"><span class="type-${l.type}">${TYPE_ICON[l.type]}</span><span class="t">${esc(l.label)}</span><span class="meta"><span class="pill">${esc(l.kind.replace(/_/g, ' '))}</span>${l.edge_id ? `<button class="ghost small" data-unlink="${l.edge_id}" title="Remove link">✕</button>` : ''}</span></div>`).join('')}</div>` : '<div class="muted small">Nothing linked yet.</div>'}
    <form id="link-form" class="row" style="margin-top:8px"><select name="target" class="grow" aria-label="Link to"><option value="">Link to…</option>
      <optgroup label="Projects">${projectsCache.filter(p => !(type === 'project' && p.id === id)).map(p => `<option value="project:${p.id}">${esc(p.name)}</option>`).join('')}</optgroup></select>
      <input type="search" name="q" placeholder="or search a record" style="flex:1"><button class="btn sm">Link</button></form>
    <div id="link-results"></div>
    ${rel.suggestions.length ? `<div class="section-t">Possibly related · word overlap, not confirmed</div><div class="list">${rel.suggestions.map(s => `<div class="item"><span class="type-${s.type}">${TYPE_ICON[s.type]}</span><span class="t" data-open="${s.type}:${s.id}">${esc(s.label)}</span>${linkTargets.includes(s.type) || s.type === 'source_record' ? `<button class="btn sm" data-link="${s.type}:${s.id}">Link</button>` : ''}</div>`).join('')}</div>` : ''}`;
  drawer.dataset.type = type; drawer.dataset.id = id;
  const f = $('#rec-form', drawer);
  if (f) {
    // Title field doubles as the heading; selects/dates save on change, text on blur; button / ⌘Enter saves explicitly.
    const tf = f.elements.title || f.elements.name; if (tf) { tf.classList.add('title-input'); tf.closest('label').replaceWith(tf); }
    wireDecisionForm(f);
    const state = $('#save-state', drawer);
    let last = JSON.stringify(formData(f));
    const persist = async (explicit) => {
      const data = formData(f), j = JSON.stringify(data);
      if (j === last && !explicit) return;
      if (!f.checkValidity()) { if (explicit) f.reportValidity(); return; }
      state.textContent = 'Saving…';
      try { await api('PATCH', `/${PLURAL[type]}/${id}`, data); last = j; showFieldErrors(f, {}); state.textContent = '✓ Synced'; if (explicit) toast('Saved'); route(); }
      catch (e) { state.textContent = 'Not saved'; if (!showFieldErrors(f, e)) toast(e.message, true); }
    };
    f.addEventListener('change', e => { if (e.target.matches('select, input[type=date]')) persist(false); });
    f.addEventListener('focusout', e => { if (e.target.matches('input[type=text], textarea')) persist(false); });
    f.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); persist(true); } });
    f.addEventListener('submit', e => { e.preventDefault(); busy($('button.primary', f), () => persist(true)); });
  }
  const doLink = safe(async (tt, tid) => { await api('POST', '/links', { from_type: type, from_id: id, to_type: tt, to_id: tid }); toast('Linked'); route(); openRecord(type, id); });
  $('#link-form', drawer).addEventListener('submit', safe(async e => {
    e.preventDefault(); const fd = new FormData(e.target);
    if (fd.get('target')) { const [t, i] = fd.get('target').split(':'); return doLink(t, i); }
    const q = String(fd.get('q') || '').trim(); if (!q) return;
    const res = (await api('GET', '/search?q=' + encodeURIComponent(q))).filter(r => r.id !== id && r.type !== 'inbox_item');
    $('#link-results', drawer).innerHTML = res.length ? `<div class="list">${res.slice(0, 8).map(r => `<div class="item"><span class="type-${r.type}">${TYPE_ICON[r.type]}</span><span class="t">${esc(r.label)}</span><button class="btn sm" data-link="${r.type}:${r.id}">Link</button></div>`).join('')}</div>` : '<div class="muted small">No matches.</div>';
  }));
  drawer.onclick = safe(async e => {
    const a = e.target.closest('[data-act],[data-open],[data-link],[data-unlink],[data-convert]'); if (!a) return;
    if (a.dataset.act === 'close') return closeDrawer();
    if (a.dataset.act === 'done') { await completeTask(id, rec.status); return openRecord(type, id); }
    if (a.dataset.act === 'delete') { if (!confirm(`Delete this ${TYPE_LABEL[type].toLowerCase()}? This is logged but cannot be undone.`)) return; await api('DELETE', `/${PLURAL[type]}/${id}`); toast('Deleted'); closeDrawer(); return route(); }
    if (a.dataset.unlink) { e.stopPropagation(); await api('DELETE', `/links/${a.dataset.unlink}`); toast('Link removed'); route(); return openRecord(type, id); }
    if (a.dataset.link) { const [t, i] = a.dataset.link.split(':'); return doLink(t, i); }
    if (a.dataset.convert) { const r = await api('POST', `/inbox/${id}/convert`, { target: a.dataset.convert }); toast(`Converted to ${a.dataset.convert}`); refreshBadges(); route(); return openRecord(a.dataset.convert, r.record.id); }
    if (a.dataset.open) { const [t, i] = a.dataset.open.split(':'); openRecord(t, i); }
  });
});

const completeTask = safe(async (id, prev) => {
  const to = prev === 'done' ? 'todo' : 'done';
  await api('PATCH', `/tasks/${id}`, { status: to });
  toast(to === 'done' ? 'Done ✓' : 'Reopened', false, { label: 'Undo', run: safe(async () => { await api('PATCH', `/tasks/${id}`, { status: prev || 'todo' }); route(); }) });
  route(); refreshBadges();
});

// ---------- Views ----------
const loading = () => { view.innerHTML = '<div class="skel" style="width:30%;height:22px"></div><div class="grid" style="margin-top:20px">' + '<div class="card span-4"><div class="skel"></div><div class="skel"></div><div class="skel"></div></div>'.repeat(3) + '</div>'; };
const empty = (title, text, btn) => `<div class="empty"><b>${esc(title)}</b>${esc(text)}${btn ? `<br><button class="btn sm" data-action="${btn[1]}">${esc(btn[0])}</button>` : ''}</div>`;
const taskRow = t => `<div class="item" data-open="task:${t.id}"><button class="check ${t.status === 'done' ? 'done' : ''}" data-toggle="${t.id}" data-status="${t.status}" aria-label="Toggle done">${t.status === 'done' ? '✓' : ''}</button>
  <span class="t" style="${t.status === 'done' ? 'text-decoration:line-through;color:var(--text-3)' : ''}">${esc(t.title)}</span>
  <span class="meta">${t.project_id && projectName(t.project_id) ? `<span class="hide-sm">${esc(projectName(t.project_id))}</span>` : ''}${t.status !== 'todo' && t.status !== 'done' ? `<span class="pill">${esc(t.status.replace('_', ' '))}</span>` : ''}${t.due_date ? `<span class="pill ${dueCls(t.due_date)}">${esc(fmtDate(t.due_date))}</span>` : ''}${pri(t.priority)}</span></div>`;
const evidenceLinks = ev => `<div class="evidence">${(ev || []).map(e => `<a href="#" data-open="${e.type}:${e.id}" title="${esc(TYPE_LABEL[e.type])}">${TYPE_ICON[e.type] || ''} ${esc(e.label)}</a>`).join('')}</div>`;
const ROLE_LABEL = { statement: 'states it', open_work: 'open work', decided_constraint: 'decided' };
const primaryAction = r => {
  const work = r.evidence.find(e => e.role === 'open_work'), stmt = r.evidence.find(e => e.role === 'statement');
  if (work) return `<button class="btn sm primary" data-open="task:${work.id}">Open task</button>`;
  if (stmt) return `<button class="btn sm primary" data-newtask="${esc(r.title.replace(/^Unresolved( in [^:]+)?: /, 'Resolve: '))}">Create task</button>`;
  const e = r.evidence[0]; return e ? `<button class="btn sm primary" data-open="${e.type}:${e.id}">Open ${esc((TYPE_LABEL[e.type] || 'record').toLowerCase())}</button>` : '';
};
const recCard = r => `<div class="rec" data-rec="${r.id}"><h4>${pri(r.priority)} ${esc(r.title)} ${r.status !== 'open' ? `<span class="pill">${esc(r.status)}</span>` : ''}</h4>
  <p>${esc(r.explanation)}</p><div class="next"><b>Suggested next action:</b> ${esc(r.suggested_action)}</div>
  <div class="row"><span class="small muted">Evidence:</span><div class="evidence">${(r.evidence || []).map(e => `<a href="#" data-open="${e.type}:${e.id}" title="${esc(TYPE_LABEL[e.type])}">${TYPE_ICON[e.type] || ''} ${esc(e.label)}${e.role ? ` <span class="muted">· ${esc(ROLE_LABEL[e.role] || e.role)}</span>` : ''}</a>`).join('')}</div></div>
  <div class="row"><span class="pill" title="Generated by a rule from your records — an interpretation, not a record">◇ interpretation · <span class="spec">${esc(r.rule_id)}</span></span><span class="grow"></span>
   ${r.status === 'open' ? `${primaryAction(r)}<button class="btn sm" data-fb="accepted">✓ Useful</button><button class="btn sm" data-fb="snoozed">Snooze 7d</button><button class="btn sm" data-fb="dismissed">Dismiss</button>` : `<button class="btn sm" data-fb="open">Reopen</button>`}</div>
  <div class="chips" data-reasons hidden><span class="small muted">Why dismiss?</span>${['Not relevant', 'Wrong / misread', 'Already handled', 'Too noisy'].map(x => `<button class="chip" data-reason="${esc(x)}">${esc(x)}</button>`).join('')}<button class="chip" data-reason="">Skip</button></div></div>`;

const VIEWS = {};

VIEWS[''] = async () => {
  setCrumbs('Command Center', new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }));
  setActions(`<button class="btn" data-action="new-task">New task</button><button class="btn primary" data-action="capture">＋ Capture</button>`);
  const [d] = await Promise.all([api('GET', '/dashboard'), loadProjects()]);
  const b = d.briefing?.content;
  const max = Math.max(1, ...d.week.daily.map(x => x.n));
  const isEmpty = !d.counts.sources && !projectsCache.length && !d.upcoming.length && !d.overdue.length && !d.ideas.length;
  const due = [...d.overdue, ...d.upcoming];
  const stale = d.briefing && new Date(d.briefing.generated_at).toDateString() !== new Date().toDateString();
  // Order = what needs attention first: priorities + radar, then due/decisions, then context. Empty cards collapse to one line.
  view.innerHTML = `${isEmpty ? `<div class="notice" style="margin-bottom:14px"><b>Welcome to NEXUS.</b> Press <kbd>C</kbd> to capture anything — try <span class="mono">task: send deck to the client by Friday !2</span>. Create a project with <kbd>G</kbd><kbd>P</kbd> then <kbd>N</kbd>, or import mail with <span class="mono">npm run import</span>.</div>` : ''}
  <div class="grid">
    <div class="card span-8"><div class="card-h"><h3>☀ Today's priorities</h3><span class="row">${d.briefing ? `<span class="muted small">${stale ? '⚠ from ' + esc(fmtDate(d.briefing.generated_at)) : 'updated ' + esc(ago(d.briefing.generated_at))}</span>` : ''}<button class="btn sm" data-action="gen-brief" title="Regenerate from current records">↻</button><a class="btn sm" href="#/briefing">Briefing →</a></span></div>
      <div class="card-b">${b?.priorities?.length ? b.priorities.map((p, i) => `<div class="item" data-open="${p.type}:${p.id}"><span class="mono muted">${i + 1}</span><span class="stack"><span class="t">${esc(p.label)}</span><span class="why">${esc(p.why)}</span></span><span class="pill hide-sm">${TYPE_LABEL[p.type]}</span></div>`).join('')
        : empty(d.briefing ? 'Nothing qualified as a priority' : 'No briefing yet', d.briefing ? 'NEXUS only lists priorities your records support. Add due dates or capture commitments.' : 'Generate one from your stored records.', d.briefing ? null : ['Generate briefing', 'gen-brief'])}</div></div>
    <div class="card span-4"><div class="card-h"><h3>◎ Radar</h3><a class="btn sm" href="#/radar">${d.counts.open_recs} open →</a></div><div class="card-b list">${d.recs.map(r => `<div class="item" data-href="#/radar"><span>${pri(r.priority)}</span><span class="t">${esc(r.title)}</span></div>`).join('') || '<div class="compact-empty">No open recommendations.</div>'}</div></div>

    <div class="card span-6"><div class="card-h"><h3>Due ${d.overdue.length ? `<span class="pill red">${d.overdue.length} overdue</span>` : ''}</h3><a class="btn sm" href="#/tasks">Tasks →</a></div><div class="card-b list">${due.map(taskRow).join('') || '<div class="compact-empty">Nothing overdue or scheduled. Give a task a date — or write “by Friday” when capturing.</div>'}</div></div>
    <div class="card span-6"><div class="card-h"><h3>Open decisions</h3><a class="btn sm" href="#/decisions">Journal →</a></div><div class="card-b list">${d.decisions.map(x => `<div class="item" data-open="decision:${x.id}"><span class="type-decision">⚖</span><span class="t">${esc(x.title)}</span><span class="meta">${x.review_by ? `<span class="pill ${dueCls(x.review_by)}">review ${esc(fmtDate(x.review_by))}</span>` : esc(ago(x.created_at))}</span></div>`).join('') || '<div class="compact-empty">No open decisions. <a href="#" data-action="new-decision">Record one</a> to keep its reasoning.</div>'}</div></div>

    <div class="card span-6"><div class="card-h"><h3>Active projects</h3><a class="btn sm" href="#/projects">All →</a></div><div class="card-b list">${d.projects.map(p => { const tot = p.open_tasks + p.done_tasks; return `<div class="item" data-open="project:${p.id}"><span class="type-project">▤</span><span class="stack"><span class="t">${esc(p.name)}</span><span class="sub">${p.open_tasks} open · ${p.done_tasks} done · active ${esc(ago(p.last_activity_at))}</span></span><span class="meta"><span style="width:70px;height:5px;background:var(--bg-2);border-radius:4px;overflow:hidden;display:inline-block" title="${tot ? Math.round(p.done_tasks / tot * 100) : 0}% done"><i style="display:block;height:100%;width:${tot ? (p.done_tasks / tot) * 100 : 0}%;background:var(--green)"></i></span></span></div>`; }).join('') || '<div class="compact-empty">No active projects. <a href="#" data-action="new-project">Create one</a> to group tasks, notes and decisions.</div>'}</div></div>
    <div class="card span-6"><div class="card-h"><h3>Inbox</h3><a class="btn sm" href="#/inbox">${d.counts.inbox_new} new${d.counts.proposals ? ` · ${d.counts.proposals} proposals` : ''} →</a></div><div class="card-b list">${d.ideas.map(i => `<div class="item" data-open="inbox_item:${i.id}"><span class="type-inbox_item">⇣</span><span class="t">${esc(i.content)}</span><span class="meta">${esc(ago(i.captured_at))}</span></div>`).join('') || '<div class="compact-empty">Inbox zero. Press <kbd>C</kbd> anywhere to capture.</div>'}</div></div>

    <div class="card span-12"><div class="row" style="padding:12px 16px;gap:28px">
      <span class="small muted">Last 7 days</span><span><b>${d.week.done7}</b> <span class="muted small">done</span></span><span><b>${d.week.created7}</b> <span class="muted small">created</span></span><span><b>${d.week.notes7}</b> <span class="muted small">notes</span></span><span><b>${d.week.decided7}</b> <span class="muted small">decided</span></span>
      <span class="spark" style="width:120px;margin:0" title="Tasks completed per day">${d.week.daily.map(x => `<i style="height:${Math.max(8, (x.n / max) * 100)}%" title="${esc(x.day)}: ${x.n}"></i>`).join('')}</span>
      <span class="grow"></span><span class="small muted">${d.counts.sources} imported records · AI: ${esc(d.ai.provider)}${d.ai.enabled ? '' : ' (rules only)'}</span></div></div>
  </div>`;
};

VIEWS.inbox = async (params) => {
  const tab = params.get('tab') || 'capture';
  setCrumbs('Inbox'); setActions(`<button class="btn primary" data-action="capture">＋ Capture</button>`);
  await loadProjects();
  const tabs = `<div class="tabs"><button class="${tab === 'capture' ? 'on' : ''}" data-tab="capture">Captured</button><button class="${tab === 'proposals' ? 'on' : ''}" data-tab="proposals">Rule proposals</button><button class="${tab === 'processed' ? 'on' : ''}" data-tab="processed">Processed</button></div>`;
  if (tab === 'proposals') {
    const ex = await api('GET', '/extractions?status=proposed');
    view.innerHTML = `<div class="view-narrow">${tabs}<p class="muted small" style="margin-top:0">Deterministic rules matched these spans in your imported mail, calendar, notes and captures. Nothing becomes a task until you accept it. Rejections are logged as eval feedback.</p>
    <div class="card"><div class="card-b list">${ex.map(e => `<div class="item" style="align-items:flex-start;cursor:default"><span class="pill accent" style="margin-top:2px">${esc(e.type.replace(/_/g, ' '))}</span>
      <span class="stack"><span class="t" style="white-space:normal">“${esc(e.text)}”</span><span class="sub"><a href="#" data-open="${e.source_type}:${e.source_id}">${TYPE_ICON[e.source_type]} ${esc(e.source_label)}</a>${e.sender ? ' · ' + esc(e.sender) : ''}${e.occurred_at ? ' · ' + esc(fmtDate(e.occurred_at)) : ''}${e.due_date ? ` · <b>due ${esc(fmtDate(e.due_date))}</b>` : ''} · <span class="spec">${esc(e.rule_id)}</span></span></span>
      <span class="row"><button class="btn sm" data-accept="${e.id}">→ Task</button><button class="btn sm" data-reject="${e.id}">Reject</button></span></div>`).join('') || empty('No proposals', 'Import records or capture text containing commitments (“I will…”, “need to…”).')}</div></div></div>`;
    return;
  }
  const items = await api('GET', '/inbox?status=' + (tab === 'processed' ? 'processed' : 'new'));
  view.innerHTML = `<div class="view-narrow">${tabs}
    ${tab === 'capture' ? `<form id="inline-capture" class="row" style="margin-bottom:14px"><input type="text" name="content" placeholder="Capture a thought, idea or todo and press Enter…" maxlength="20000" class="grow" aria-label="Capture"><button class="btn primary">Capture</button></form>` : ''}
    <div class="card"><div class="card-b list">${items.map(i => `<div class="item" data-open="inbox_item:${i.id}"><span class="type-inbox_item">⇣</span><span class="t">${esc(i.content)}</span><span class="meta"><span class="hide-sm">${esc(ago(i.captured_at))}</span>
      ${i.status === 'new' ? `<button class="btn sm" data-convert="${i.id}:task">→ Task</button><button class="btn sm" data-convert="${i.id}:note">→ Note</button><button class="btn sm hide-sm" data-convert="${i.id}:decision">→ Decision</button>` : `<span class="pill">${esc(i.status)}</span>`}</span></div>`).join('')
      || (tab === 'capture' ? empty('Inbox zero', 'Captured ideas land here until you turn them into tasks, notes, decisions or projects.') : empty('Nothing processed yet', ''))}</div></div></div>`;
  $('#inline-capture')?.addEventListener('submit', safe(async e => { e.preventDefault(); const v = e.target.content.value.trim(); if (!v) { e.target.content.classList.add('invalid'); e.target.content.focus(); return toast('Type something to capture', true); } await busy($('button', e.target), () => api('POST', '/inbox', { content: v })); toast('Captured'); refreshBadges(); route(); }));
  $('#inline-capture input')?.focus();
};

VIEWS.tasks = async (params) => {
  const f = params.get('f') || 'open';
  setCrumbs('Tasks'); setActions(`<button class="btn primary" data-action="new-task">＋ New task</button>`);
  const [tasks] = await Promise.all([api('GET', '/tasks'), loadProjects()]);
  const t0 = today();
  const groups = {
    open: [['Overdue', x => x.due_date && String(x.due_date).slice(0, 10) < t0], ['Today', x => String(x.due_date).slice(0, 10) === t0], ['Upcoming', x => x.due_date && String(x.due_date).slice(0, 10) > t0], ['No date', x => !x.due_date]],
    done: [['Completed', () => true]],
  };
  const pool = tasks.filter(t => f === 'done' ? ['done', 'dropped'].includes(t.status) : !['done', 'dropped'].includes(t.status));
  view.innerHTML = `<div class="view-narrow"><div class="tabs"><button class="${f === 'open' ? 'on' : ''}" data-tf="open">Open (${tasks.filter(t => !['done', 'dropped'].includes(t.status)).length})</button><button class="${f === 'done' ? 'on' : ''}" data-tf="done">Done & dropped</button></div>
    ${pool.length ? groups[f].map(([name, fn]) => { const xs = pool.filter(fn); return xs.length ? `<div class="card" style="margin-bottom:12px"><div class="card-h"><h3>${esc(name)}</h3><span class="pill">${xs.length}</span></div><div class="card-b list">${xs.map(taskRow).join('')}</div></div>` : ''; }).join('')
      : `<div class="card">${empty(f === 'open' ? 'No open tasks' : 'Nothing completed yet', f === 'open' ? 'Create a task, convert an inbox item, or accept a rule proposal.' : '', f === 'open' ? ['New task', 'new-task'] : null)}</div>`}</div>`;
};

VIEWS.projects = async () => {
  setCrumbs('Projects'); setActions(`<button class="btn primary" data-action="new-project">＋ New project</button>`);
  const [ps, tasks, notes, decs] = await Promise.all([loadProjects(), api('GET', '/tasks'), api('GET', '/notes'), api('GET', '/decisions')]);
  view.innerHTML = ps.length ? `<div class="grid">${ps.map(p => {
    const pt = tasks.filter(t => t.project_id === p.id), open = pt.filter(t => !['done', 'dropped'].includes(t.status)).length;
    return `<div class="card span-4" data-open="project:${p.id}" style="cursor:pointer"><div class="card-h"><h3 style="text-transform:none;letter-spacing:0;font-size:14px;color:var(--text)"><span class="type-project">▤</span> ${esc(p.name)}</h3>${pri(p.priority)}</div>
      <div class="card-b pad"><p class="muted small" style="margin:0 0 10px;min-height:2.6em;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical">${esc(p.description || 'No description')}</p>
      <div class="row small"><span class="pill ${p.status === 'active' ? 'green' : ''}">${esc(p.status)}</span><span>${open} open tasks</span><span>${notes.filter(n => n.project_id === p.id).length} notes</span><span>${decs.filter(d => d.project_id === p.id).length} decisions</span></div>
      <div class="muted small" style="margin-top:8px">Last activity ${esc(ago(p.last_activity_at))}${p.due_date ? ` · target ${esc(fmtDate(p.due_date))}` : ''}</div></div></div>`; }).join('')}</div>`
    : `<div class="card">${empty('No projects yet', 'A project groups the tasks, notes and decisions that belong together.', ['Create project', 'new-project'])}</div>`;
};

VIEWS.notes = async (params) => {
  const k = params.get('k') || '';
  setCrumbs('Knowledge'); setActions(`<button class="btn primary" data-action="new-note">＋ New note</button>`);
  const [notes] = await Promise.all([api('GET', '/notes'), loadProjects()]);
  const shown = k ? notes.filter(n => n.kind === k) : notes;
  view.innerHTML = `<div class="view-narrow"><div class="tabs">${[['', 'All'], ['note', 'Notes'], ['idea', 'Ideas'], ['solution', 'Solutions'], ['reference', 'References']].map(([v, l]) => `<button class="${k === v ? 'on' : ''}" data-nk="${v}">${l} (${v ? notes.filter(n => n.kind === v).length : notes.length})</button>`).join('')}</div>
    <form id="note-search" class="row" style="margin-bottom:12px"><input type="search" name="q" placeholder="Full-text search across all records…" class="grow"><button class="btn">Search</button></form>
    <div id="note-results"></div>
    <div class="card"><div class="card-b list">${shown.map(n => `<div class="item" data-open="note:${n.id}"><span class="type-${n.kind === 'idea' ? 'idea' : 'note'}">${n.kind === 'idea' ? '✦' : '✎'}</span><span class="stack"><span class="t">${esc(n.title)}</span><span class="sub t">${esc((n.body || '').slice(0, 140))}</span></span><span class="meta"><span class="pill">${esc(n.kind)}</span>${n.project_id ? `<span class="hide-sm">${esc(projectName(n.project_id) || '')}</span>` : ''}<span class="hide-sm">${esc(ago(n.updated_at))}</span></span></div>`).join('')
      || empty('No notes yet', 'Save ideas, technical solutions and references. They become searchable and linkable.', ['New note', 'new-note'])}</div></div></div>`;
  $('#note-search').addEventListener('submit', e => { e.preventDefault(); location.hash = '#/search?q=' + encodeURIComponent(e.target.q.value); });
};

VIEWS.decisions = async () => {
  setCrumbs('Decision Journal'); setActions(`<button class="btn primary" data-action="new-decision">＋ Record decision</button>`);
  const [ds] = await Promise.all([api('GET', '/decisions'), loadProjects()]);
  const sec = (name, xs) => xs.length ? `<div class="card" style="margin-bottom:12px"><div class="card-h"><h3>${name}</h3><span class="pill">${xs.length}</span></div><div class="card-b list">${xs.map(d => `<div class="item" data-open="decision:${d.id}"><span class="type-decision">⚖</span><span class="stack"><span class="t">${esc(d.title)}</span><span class="sub t">${esc(d.outcome ? 'Outcome: ' + d.outcome : d.context || 'No context written')}</span></span><span class="meta">${d.review_by ? `<span class="pill ${dueCls(d.review_by)}">review ${esc(fmtDate(d.review_by))}</span>` : ''}${d.project_id ? `<span class="hide-sm">${esc(projectName(d.project_id) || '')}</span>` : ''}<span class="hide-sm">${esc(ago(d.created_at))}</span></span></div>`).join('')}</div></div>` : '';
  view.innerHTML = `<div class="view-narrow">${ds.length ? sec('Open', ds.filter(d => d.status === 'open')) + sec('Revisit', ds.filter(d => d.status === 'revisit')) + sec('Decided', ds.filter(d => d.status === 'decided'))
    : `<div class="card">${empty('No decisions recorded', 'Write down what you decided and why — future you will want the reasoning.', ['Record decision', 'new-decision'])}</div>`}</div>`;
};

VIEWS.search = async (params) => {
  const q = params.get('q') || '';
  setCrumbs('Search', q ? `“${q}”` : ''); setActions('');
  const ty = params.get('t') || '';
  const res = q ? await api('GET', '/search?q=' + encodeURIComponent(q) + (ty ? '&types=' + ty : '')) : [];
  view.innerHTML = `<div class="view-narrow"><form id="sf" class="row" style="margin-bottom:14px"><input type="search" name="q" value="${esc(q)}" placeholder="Search projects, tasks, notes, decisions, inbox and imported mail…" class="grow" autofocus><button class="btn primary">Search</button></form>
    ${q ? `<div class="chips" style="margin-bottom:10px">${[['', 'All'], ['task', 'Tasks'], ['note', 'Notes'], ['decision', 'Decisions'], ['project', 'Projects'], ['inbox_item', 'Inbox'], ['source_record', 'Mail & calendar']].map(([v, l]) => `<a class="chip ${ty === v ? 'on' : ''}" href="#/search?q=${encodeURIComponent(q)}${v ? '&t=' + v : ''}">${l}</a>`).join('')}</div>
    <div class="card"><div class="card-h"><h3>${res.length} result${res.length === 1 ? '' : 's'}</h3><span class="muted small">Postgres full-text · trigram fallback</span></div><div class="card-b list">${res.map(r => `<div class="item" data-open="${r.type}:${r.id}"><span class="type-${r.type}">${TYPE_ICON[r.type]}</span><span class="stack"><span class="t">${esc(r.label)}</span><span class="sub t">${esc(r.snippet)}</span></span><span class="pill">${TYPE_LABEL[r.type]}</span></div>`).join('') || empty('No matches', 'Try fewer or different words, or remove the type filter.')}</div></div>` : ''}</div>`;
  $('#sf').addEventListener('submit', e => { e.preventDefault(); const h = '#/search?q=' + encodeURIComponent(e.target.q.value.trim()) + (ty ? '&t=' + ty : ''); if (location.hash === h) route(); else location.hash = h; });
};

VIEWS.radar = async (params) => {
  const st = params.get('s') || 'open';
  setCrumbs('Opportunity Radar'); setActions(`<button class="btn primary" data-action="run-radar">↻ Run radar</button>`);
  const [recs, stats] = await Promise.all([api('GET', '/recommendations' + (st === 'all' ? '' : '?status=' + st)), api('GET', '/recommendations/stats')]);
  view.innerHTML = `<div class="grid"><div class="span-8"><div class="tabs">${['open', 'snoozed', 'accepted', 'dismissed', 'resolved'].map(s => `<button class="${st === s ? 'on' : ''}" data-rs="${s}">${s[0].toUpperCase() + s.slice(1)}</button>`).join('')}</div>
    <div class="card">${recs.map(recCard).join('') || empty(st === 'open' ? 'No open recommendations' : `Nothing ${st}`, st === 'open' ? 'The radar only reports what your stored records support. Add data or run it again.' : '', st === 'open' ? ['Run radar', 'run-radar'] : null)}</div></div>
    <div class="span-4"><div class="card"><div class="card-h"><h3>How the radar works</h3></div><div class="card-b pad small muted">Each recommendation comes from a named deterministic rule over your stored records and links to the records it is based on. It is an observation plus a suggestion, not a fact about the world outside NEXUS. Marking a recommendation <b>Useful</b> or <b>Dismiss</b> is recorded per rule so noisy rules can be found and demoted.</div></div>
    <div class="card" style="margin-top:14px"><div class="card-h"><h3>Rule feedback</h3></div><div class="card-b" style="overflow-x:auto" tabindex="0" aria-label="Rule feedback table"><table class="tbl"><tr><th>Rule</th><th>Open</th><th>✓</th><th>✕</th><th>Dismiss %</th></tr>${stats.map(s => `<tr><td class="spec">${esc(s.rule_id)}</td><td>${s.open}</td><td>${s.accepted}</td><td>${s.dismissed}</td><td>${s.dismissal_rate == null ? '—' : Math.round(s.dismissal_rate * 100) + '%'}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No data yet</td></tr>'}</table></div></div></div></div>`;
};

VIEWS.briefing = async () => {
  setCrumbs('Daily Intelligence Briefing'); setActions(`<button class="btn primary" data-act="gen-brief" data-action="gen-brief">↻ Refresh briefing</button>`);
  const b = await api('GET', '/briefing');
  if (!b) { view.innerHTML = `<div class="view-narrow"><div class="card">${empty('No briefing generated yet', 'A briefing is built only from records stored in NEXUS. Press refresh to generate one.', ['Generate briefing', 'gen-brief'])}</div></div>`; return; }
  const c = b.content, list = (xs, fn, e) => xs?.length ? `<div class="card-b list">${xs.map(fn).join('')}</div>` : `<div class="card-b pad muted small">${e}</div>`;
  // Don't repeat what is already a priority.
  const inP = new Set((c.priorities || []).map(p => p.id));
  c.commitments = (c.commitments || []).filter(x => !inP.has(x.source_id));
  c.recommendations = (c.recommendations || []).filter(r => !r.evidence.some(e => inP.has(e.id)));
  view.innerHTML = `<div class="view-narrow">
    <p class="muted small" style="margin-top:0">Generated ${esc(new Date(b.generated_at).toLocaleString())} from ${Object.entries(b.input_counts).map(([k, v]) => `${v} ${k}`).join(', ')}.</p>
    <div class="card" style="margin-bottom:14px"><div class="card-h"><h3>☀ Three suggested priorities</h3></div>
      ${list(c.priorities, (p, i) => `<div class="item" data-open="${p.type}:${p.id}" style="padding:10px 12px"><span style="font-size:18px;font-weight:700;color:var(--accent);width:22px">${i + 1}</span><span class="stack"><span class="t" style="font-weight:600">${esc(p.label)}</span><span class="why">Why: ${esc(p.why)}</span></span><span class="pill">${TYPE_LABEL[p.type]}</span><span class="spec hide-sm" title="Interpretation generated by this rule">${esc(p.provenance?.rule_id || '')}</span></div>`, 'Nothing qualified as a priority from stored data.')}
      ${c.priorities_note ? `<div class="card-b pad small muted" style="border-top:1px solid var(--line)">${esc(c.priorities_note)}</div>` : ''}</div>
    <div class="grid">
      <div class="card span-6"><div class="card-h"><h3>Outstanding commitments</h3><span class="muted small">rule-detected, untracked</span></div>${list(c.commitments, x => `<div class="item" data-open="${x.source_type}:${x.source_id}"><span class="pill accent">${esc(x.type.replace(/_/g, ' '))}</span><span class="stack"><span class="t">${esc(x.label)}</span><span class="sub t">“${esc(x.text)}”</span></span>${x.due_date ? `<span class="pill ${dueCls(x.due_date)}">${esc(fmtDate(x.due_date))}</span>` : ''}</div>`, 'No untracked commitments detected.')}</div>
      ${c.unresolved?.length ? `<div class="card span-12"><div class="card-h"><h3>Unresolved — your records say these are not done</h3><span class="muted small">rule-detected</span></div>${list(c.unresolved, u => `<div class="item" data-open="${u.record_type}:${u.record_id}"><span class="type-${u.record_type}">${TYPE_ICON[u.record_type]}</span><span class="stack"><span class="t">“${esc(u.text)}”</span><span class="sub">${TYPE_LABEL[u.record_type]} · ${esc(u.label)}</span></span></div>`, '')}</div>` : ''}
      <div class="card span-6"><div class="card-h"><h3>Overdue</h3></div>${list(c.overdue, x => `<div class="item" data-open="task:${x.id}"><span class="t">${esc(x.title)}</span><span class="pill red">${esc(fmtDate(x.due_date))}</span>${pri(x.priority)}</div>`, 'Nothing overdue.')}</div>
      <div class="card span-6"><div class="card-h"><h3>Upcoming deadlines (7 days)</h3></div>${list(c.upcoming, x => `<div class="item" data-open="task:${x.id}"><span class="t">${esc(x.title)}</span><span class="pill ${dueCls(x.due_date)}">${esc(fmtDate(x.due_date))}</span>${pri(x.priority)}</div>`, 'No task deadlines in the next 7 days.')}</div>
      <div class="card span-6"><div class="card-h"><h3>Unresolved decisions</h3></div>${list(c.decisions, x => `<div class="item" data-open="decision:${x.id}"><span class="type-decision">⚖</span><span class="t">${esc(x.title)}</span>${x.review_by ? `<span class="pill ${dueCls(x.review_by)}">${esc(fmtDate(x.review_by))}</span>` : ''}</div>`, 'No open decisions.')}</div>
      <div class="card span-12"><div class="card-h"><h3>Other recommendations</h3><a class="btn sm" href="#/radar">Radar →</a></div>${c.recommendations?.length ? c.recommendations.map(r => `<div class="rec"><h4>${pri(r.priority)} ${esc(r.title)}</h4><div class="next"><b>Next:</b> ${esc(r.suggested_action)}</div>${evidenceLinks(r.evidence)}</div>`).join('') : '<div class="card-b pad muted small">Nothing beyond the priorities above.</div>'}</div>
    </div></div>`;
};

VIEWS.graph = async (params) => {
  setCrumbs('Context Graph'); setActions('');
  const g0 = await api('GET', '/graph');
  const pf = params.get('p') || '';
  const g = pf ? (() => { const keep = new Set([pf]); g0.links.forEach(l => { if (l.source === pf) keep.add(l.target); if (l.target === pf) keep.add(l.source); });
    return { nodes: g0.nodes.filter(n => keep.has(n.id)), links: g0.links.filter(l => keep.has(l.source) && keep.has(l.target)) }; })() : g0;
  if (!g.nodes.length) { view.innerHTML = `<div class="card">${empty('Nothing to graph yet', 'Projects, tasks, notes, ideas and decisions appear here once they exist; links and project membership become edges.', ['New project', 'new-project'])}</div>`; return; }
  const COLORS = { project: 'var(--accent)', task: 'var(--blue)', note: 'var(--teal)', idea: 'var(--amber)', decision: 'var(--violet)' };
  const focus = params.get('focus');
  const projs = g0.nodes.filter(n => n.type === 'project');
  view.innerHTML = `<div class="card graph-wrap"><div class="graph-tools"><select id="gproj" aria-label="Focus project"><option value="">All projects</option>${projs.map(p => `<option value="${p.id}" ${p.id === pf ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}</select></div><div class="legend">${Object.entries(COLORS).map(([k, c]) => `<span><i class="dot" style="background:${c}"></i>${TYPE_LABEL[k]}</span>`).join('')}<span class="muted">· click to inspect · hover for labels · drag/scroll</span></div><svg id="gsvg" role="img" aria-label="Context graph of ${g.nodes.length} records"></svg></div>`;
  $('#gproj').addEventListener('change', e => { location.hash = '#/graph' + (e.target.value ? '?p=' + e.target.value : ''); });
  const svg = $('#gsvg'), W = svg.clientWidth || 900, H = svg.clientHeight || 600;
  const N = g.nodes.map((n, i) => ({ ...n, x: W / 2 + Math.cos(i) * (100 + i * 3), y: H / 2 + Math.sin(i) * (100 + i * 3), vx: 0, vy: 0 }));
  const idx = new Map(N.map((n, i) => [n.id, i]));
  const L = g.links.filter(l => idx.has(l.source) && idx.has(l.target)).map(l => ({ ...l, s: idx.get(l.source), t: idx.get(l.target) }));
  // Simple force simulation (repulsion + springs + centering), fixed iterations — no library.
  for (let it = 0; it < 300; it++) {
    const alpha = 1 - it / 300;
    for (let i = 0; i < N.length; i++) for (let j = i + 1; j < N.length; j++) {
      let dx = N[j].x - N[i].x, dy = N[j].y - N[i].y, d2 = dx * dx + dy * dy || 1; const f = 1800 / d2 * alpha;
      const d = Math.sqrt(d2); dx /= d; dy /= d; N[i].vx -= dx * f; N[i].vy -= dy * f; N[j].vx += dx * f; N[j].vy += dy * f;
    }
    for (const l of L) { const a = N[l.s], b = N[l.t]; const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1, f = (d - 90) * 0.02 * alpha; a.vx += dx / d * f; a.vy += dy / d * f; b.vx -= dx / d * f; b.vy -= dy / d * f; }
    for (const n of N) { n.vx += (W / 2 - n.x) * 0.004 * alpha; n.vy += (H / 2 - n.y) * 0.004 * alpha; n.x += n.vx; n.y += n.vy; n.vx *= 0.6; n.vy *= 0.6; }
  }
  const deg = N.map(() => 0); L.forEach(l => { deg[l.s]++; deg[l.t]++; });
  const r = i => N[i].type === 'project' ? 11 + Math.min(deg[i], 10) : 6 + Math.min(deg[i], 4);
  svg.innerHTML = `<g id="gz">${L.map((l, k) => `<line data-k="${k}" x1="${N[l.s].x}" y1="${N[l.s].y}" x2="${N[l.t].x}" y2="${N[l.t].y}" ${l.kind !== 'belongs_to' ? 'stroke-dasharray="4 3"' : ''}/>`).join('')}
    ${N.map((n, i) => `<g data-i="${i}" class="${N.length > 24 && n.type !== 'project' ? 'lbl-off' : ''}"><title>${esc(TYPE_LABEL[n.type])}: ${esc(n.label)}</title><circle cx="${n.x}" cy="${n.y}" r="${r(i)}" fill="${COLORS[n.type]}"/><text x="${n.x + r(i) + 4}" y="${n.y + 4}">${esc(n.label.length > 34 ? n.label.slice(0, 33) + '…' : n.label)}</text></g>`).join('')}</g>`;
  let tx = 0, ty = 0, k = 1; const gz = $('#gz'); const apply = () => gz.setAttribute('transform', `translate(${tx},${ty}) scale(${k})`);
  svg.addEventListener('wheel', e => { e.preventDefault(); const f = e.deltaY < 0 ? 1.1 : 0.9; const rect = svg.getBoundingClientRect(); const mx = e.clientX - rect.left, my = e.clientY - rect.top; tx = mx - (mx - tx) * f; ty = my - (my - ty) * f; k *= f; apply(); }, { passive: false });
  let drag = null; svg.addEventListener('pointerdown', e => { if (e.target.closest('[data-i]')) return; drag = { x: e.clientX - tx, y: e.clientY - ty }; svg.setPointerCapture(e.pointerId); });
  svg.addEventListener('pointermove', e => { if (drag) { tx = e.clientX - drag.x; ty = e.clientY - drag.y; apply(); } });
  svg.addEventListener('pointerup', () => { drag = null; });
  const highlight = i => { const nb = new Set([i]); L.forEach(l => { if (l.s === i) nb.add(l.t); if (l.t === i) nb.add(l.s); });
    $$('g[data-i]', svg).forEach(el => { el.classList.toggle('dim', !nb.has(+el.dataset.i)); el.classList.toggle('lbl-off', !nb.has(+el.dataset.i) && N.length > 24 && N[+el.dataset.i].type !== 'project'); }); $$('line', svg).forEach(el => { const l = L[+el.dataset.k]; el.classList.toggle('hl', l.s === i || l.t === i); }); };
  svg.addEventListener('click', e => { const gEl = e.target.closest('[data-i]'); if (!gEl) { $$('.dim', svg).forEach(x => x.classList.remove('dim')); $$('line.hl', svg).forEach(x => x.classList.remove('hl')); return; }
    const n = N[+gEl.dataset.i]; highlight(+gEl.dataset.i); openRecord(n.type === 'idea' ? 'note' : n.type, n.id); });
  if (focus && idx.has(focus)) highlight(idx.get(focus));
};

VIEWS.activity = async () => {
  setCrumbs('Activity log', 'append-only'); setActions('');
  const ev = await api('GET', '/activity?limit=150');
  view.innerHTML = `<div class="view-narrow"><div class="card"><div class="card-b" style="overflow-x:auto" tabindex="0" aria-label="Activity table"><table class="tbl"><tr><th>When</th><th>Entity</th><th>Action</th><th>Actor</th><th>Details</th></tr>
    ${ev.map(e => `<tr><td class="muted" style="white-space:nowrap">${esc(ago(e.occurred_at))}</td><td>${e.entity_id && TYPE_ICON[e.entity_type] ? `<a href="#" data-open="${e.entity_type}:${e.entity_id}">${esc(e.entity_type)}</a>` : esc(e.entity_type)}</td><td>${esc(e.action)}</td><td class="muted">${esc(e.actor)}</td><td class="spec" style="max-width:380px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(JSON.stringify(e.payload).slice(0, 160))}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No activity yet</td></tr>'}</table></div></div></div>`;
};

// ---------- Router ----------
function setCrumbs(t, sub = '') { $('#crumbs').innerHTML = `${esc(t)}${sub ? `<span class="sub">· ${esc(sub)}</span>` : ''}`; document.title = `${t} · NEXUS`; }
function setActions(h) { $('#top-actions').innerHTML = h; }
async function route() {
  const [p, qs] = (location.hash.slice(2) || '').split('?');
  const name = p.split('/')[0];
  $$('#nav a').forEach(a => a.classList.toggle('active', a.dataset.route === name));
  $('#sidebar').classList.remove('open');
  if (route.last !== undefined && route.last !== name) closeDrawer();
  route.last = name; kbIndex = -1;
  const fn = VIEWS[name];
  if (!fn) { view.innerHTML = `<div class="card">${empty('Page not found', 'That view does not exist.')}</div>`; return; }
  if (!view.dataset.loaded || view.dataset.route !== name) loading();
  view.dataset.route = name;
  try {
    const params = new URLSearchParams(qs || '');
    await fn(params); view.dataset.loaded = '1';
    // Deep link from JARVIS citations: /#/?open=type:id
    const open = params.get('open'); if (open && /^[a-z_]+:[0-9a-f-]{36}$/.test(open)) { const [t, i] = open.split(':'); openRecord(t, i); }
  }
  catch (e) { if (e.message !== 'Sign in required') view.innerHTML = `<div class="error-box"><b>Could not load this view.</b><br>${esc(e.message)}<br><button class="btn sm" data-action="retry" style="margin-top:8px">Retry</button></div>`; }
}
const refreshBadges = async () => { try { const d = await api('GET', '/dashboard'); $('#nav-inbox').textContent = d.counts.inbox_new + d.counts.proposals || ''; $('#nav-radar').textContent = d.counts.open_recs || ''; } catch {} };

// ---------- Global events ----------
const ACTIONS = {
  capture: () => openCapture(), palette: openPalette, theme: toggleTheme, menu: () => $('#sidebar').classList.toggle('open'), retry: route,
  'new-task': () => openCreate('task'), 'new-project': () => openCreate('project'), 'new-note': () => openCreate('note'), 'new-decision': () => openCreate('decision'),
  'run-radar': safe(async () => { const r = await api('POST', '/recommendations/run'); toast(`Radar: ${r.active} active · ${r.created} new · ${r.resolved} resolved`); refreshBadges(); route(); }),
  'gen-brief': safe(async () => { const btn = $('[data-action=gen-brief]'); if (btn) btn.disabled = true; try { await api('POST', '/briefing'); toast('Briefing generated'); if (location.hash !== '#/briefing') location.hash = '#/briefing'; else route(); } finally { if (btn) btn.disabled = false; } }),
  help: () => modal(`<div class="modal-h">Keyboard shortcuts <button class="ghost" data-close>✕</button></div><div class="modal-b"><table class="tbl">${[['⌘K / Ctrl+K', 'Command palette & search'], ['C', 'Quick capture'], ['/', 'Search'], ['G then H/I/T/P/N/D/B/R/G', 'Go to Home/Inbox/Tasks/Projects/Notes/Decisions/Briefing/Radar/Graph'], ['N', 'New item on current page'], ['J / K', 'Move through a list'], ['Enter / O', 'Open selected'], ['X', 'Complete / reopen selected task'], ['⇧T', 'Toggle theme'], ['Esc', 'Close panel / dialog'], ['⌘Enter', 'Save in forms']].map(([k, v]) => `<tr><td><kbd>${esc(k)}</kbd></td><td>${esc(v)}</td></tr>`).join('')}</table></div>`, { onMount: m => $('[data-close]', m).addEventListener('click', closeModal) }),
};
document.addEventListener('click', e => {
  const act = e.target.closest('[data-action]'); if (act && ACTIONS[act.dataset.action]) { e.preventDefault(); return ACTIONS[act.dataset.action](); }
  if (e.target.closest('#drawer')) return;
  const tog = e.target.closest('[data-toggle]');
  if (tog) { e.stopPropagation(); return completeTask(tog.dataset.toggle, tog.dataset.status); }
  const conv = e.target.closest('[data-convert]');
  if (conv) { e.stopPropagation(); const [id, t] = conv.dataset.convert.split(':'); return safe(async () => { const r = await api('POST', `/inbox/${id}/convert`, { target: t }); toast(`Converted to ${t}`); refreshBadges(); await route(); openRecord(t, r.record.id); })(); }
  const acc = e.target.closest('[data-accept]'); if (acc) return safe(async () => { const r = await api('POST', `/extractions/${acc.dataset.accept}/accept`, {}); toast('Task created from proposal'); refreshBadges(); await route(); openRecord('task', r.task.id); })();
  const rej = e.target.closest('[data-reject]'); if (rej) return safe(async () => { await api('POST', `/extractions/${rej.dataset.reject}/reject`, {}); toast('Rejected — logged as eval feedback'); refreshBadges(); route(); })();
  const fb = e.target.closest('[data-fb]');
  if (fb) { const card = fb.closest('[data-rec]'), id = card.dataset.rec, status = fb.dataset.fb;
    if (status === 'dismissed') { const c = $('[data-reasons]', card); c.hidden = !c.hidden; return; }
    return sendFeedback(id, status); }
  const rs = e.target.closest('[data-reason]'); if (rs) { const card = rs.closest('[data-rec]'); return sendFeedback(card.dataset.rec, 'dismissed', rs.dataset.reason); }
  const nt = e.target.closest('[data-newtask]'); if (nt) return openCreate('task', { title: nt.dataset.newtask });
  const tab = e.target.closest('[data-tab],[data-tf],[data-nk],[data-rs]');
  if (tab) { const base = location.hash.split('?')[0]; const [k, v] = Object.entries({ tab: tab.dataset.tab, f: tab.dataset.tf, k: tab.dataset.nk, s: tab.dataset.rs }).find(([, x]) => x !== undefined); location.hash = `${base}?${k}=${encodeURIComponent(v)}`; return; }
  const op = e.target.closest('[data-open]'); if (op) { e.preventDefault(); const [t, i] = op.dataset.open.split(':'); return openRecord(t, i); }
  const hr = e.target.closest('[data-href]'); if (hr) location.hash = hr.dataset.href;
});
const sendFeedback = safe(async (id, status, reason) => {
  const until = status === 'snoozed' ? ymd(new Date(Date.now() + 7 * 864e5)) : undefined;
  await api('POST', `/recommendations/${id}/feedback`, { status, reason: reason || undefined, snoozed_until: until });
  toast(`Marked ${status}`, false, status === 'open' ? null : { label: 'Undo', run: safe(async () => { await api('POST', `/recommendations/${id}/feedback`, { status: 'open' }); refreshBadges(); route(); }) });
  refreshBadges(); route();
});
let gPending = 0, kbIndex = -1;
document.addEventListener('keydown', e => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); return modalOpen() ? closeModal() : openPalette(); }
  if (e.key === 'Escape') { if (modalOpen()) return closeModal(); if (!drawer.hidden) return closeDrawer(); }
  if (typing || modalOpen() || e.metaKey || e.ctrlKey || e.altKey) return;
  if (gPending && Date.now() - gPending < 1200) {
    gPending = 0; const m = { h: '', i: 'inbox', t: 'tasks', p: 'projects', n: 'notes', d: 'decisions', b: 'briefing', r: 'radar', g: 'graph', a: 'activity' }[e.key.toLowerCase()];
    if (m !== undefined) { location.hash = '#/' + m; e.preventDefault(); } return;
  }
  if (e.key === 'g') { gPending = Date.now(); return; }
  if (e.key === 'j' || e.key === 'k') {
    const items = $$('.view .item[data-open]'); if (!items.length) return;
    $$('.item.kb').forEach(x => x.classList.remove('kb'));
    kbIndex = Math.max(0, Math.min(items.length - 1, kbIndex + (e.key === 'k' ? -1 : 1)));
    items[kbIndex].classList.add('kb'); items[kbIndex].scrollIntoView({ block: 'nearest' }); e.preventDefault(); return;
  }
  if ((e.key === 'Enter' || e.key === 'o') && kbIndex >= 0) { const it = $$('.view .item[data-open]')[kbIndex]; if (it) { const [t, i] = it.dataset.open.split(':'); openRecord(t, i); } return; }
  if (e.key === 'x' && kbIndex >= 0) { const tg = $$('.view .item[data-open]')[kbIndex]?.querySelector('[data-toggle]'); if (tg) completeTask(tg.dataset.toggle, tg.dataset.status); return; }
  if (e.key === 'c') { e.preventDefault(); openCapture(); }
  else if (e.key === '/') { e.preventDefault(); openPalette(); }
  else if (e.key === '?') ACTIONS.help();
  else if (e.key === 'T') toggleTheme();
  else if (e.key === 'n') { const r = view.dataset.route; const t = { tasks: 'task', projects: 'project', notes: 'note', decisions: 'decision' }[r]; if (t) { e.preventDefault(); openCreate(t); } }
});
window.addEventListener('hashchange', route);
route(); refreshBadges();
})();
