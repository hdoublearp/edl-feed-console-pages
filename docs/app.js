(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const MAX_URL = 7600; // GitHub rejects very long prefilled-issue URLs

  const ICONS = {
    ok: 'M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2Z',
    bad: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 2a8 8 0 0 1 6.3 12.9L7.1 5.7A8 8 0 0 1 12 4ZM5.7 7.1l11.2 11.2A8 8 0 0 1 5.7 7.1Z',
    dup: 'M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1Zm3 4H8a2 2 0 0 0-2 2v14c0 1.1.9 2 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2Zm0 16H8V7h11v14Z',
    caret: 'M7 10l5 5 5-5H7Z',
  };

  let policy = null;
  let validator = null;
  let state = { accepted: [], rejected: 0, dup: 0 };

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function icon(path) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', path);
    svg.appendChild(p);
    return svg;
  }

  let snackTimer;
  function snack(msg) {
    const s = $('snackbar');
    s.textContent = msg;
    s.classList.add('is-shown');
    clearTimeout(snackTimer);
    snackTimer = setTimeout(() => s.classList.remove('is-shown'), 3800);
  }

  /* ---------- Material dropdown built over a native <select> ---------- */
  function enhanceSelect(select, options) {
    select.hidden = true;
    const wrap = el('div', 'select');
    const btn = el('button', 'select__btn');
    btn.type = 'button';
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    const label = el('span', 'field__label', select.dataset.label);
    label.id = select.id + '-label';
    btn.setAttribute('aria-labelledby', label.id + ' ' + select.id + '-value');
    const value = el('span');
    value.id = select.id + '-value';
    btn.appendChild(value);
    const menu = el('ul', 'select__menu');
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-labelledby', label.id);
    menu.tabIndex = -1;
    const caret = icon(ICONS.caret);
    caret.setAttribute('class', 'select__caret');

    let active = 0;
    const items = options.map((o, i) => {
      const opt = document.createElement('option');
      opt.value = o.value;
      opt.textContent = o.label;
      select.appendChild(opt);
      const li = el('li', 'select__opt');
      li.setAttribute('role', 'option');
      li.id = select.id + '-opt-' + i;
      li.appendChild(el('span', null, o.label));
      if (o.hint) li.appendChild(el('small', null, o.hint));
      li.addEventListener('mousedown', (e) => { e.preventDefault(); choose(i); close(); });
      li.addEventListener('mousemove', () => setActive(i));
      menu.appendChild(li);
      return li;
    });

    function setActive(i) {
      active = (i + items.length) % items.length;
      items.forEach((li, j) => li.classList.toggle('is-active', j === active));
      btn.setAttribute('aria-activedescendant', items[active].id);
      if (wrap.classList.contains('is-open')) items[active].scrollIntoView({ block: 'nearest' });
    }
    function choose(i, silent) {
      select.selectedIndex = i;
      value.textContent = options[i].label;
      items.forEach((li, j) => li.setAttribute('aria-selected', String(j === i)));
      if (!silent) select.dispatchEvent(new Event('change'));
    }
    function open() {
      wrap.classList.add('is-open');
      btn.setAttribute('aria-expanded', 'true');
      setActive(select.selectedIndex);
    }
    function close() {
      wrap.classList.remove('is-open');
      btn.setAttribute('aria-expanded', 'false');
    }
    const isOpen = () => wrap.classList.contains('is-open');

    btn.addEventListener('click', () => (isOpen() ? close() : open()));
    btn.addEventListener('blur', close);
    btn.addEventListener('keydown', (e) => {
      const k = e.key;
      if (k === 'ArrowDown' || k === 'ArrowUp') {
        e.preventDefault();
        if (!isOpen()) open(); else setActive(active + (k === 'ArrowDown' ? 1 : -1));
      } else if (k === 'Home' && isOpen()) { e.preventDefault(); setActive(0); }
      else if (k === 'End' && isOpen()) { e.preventDefault(); setActive(items.length - 1); }
      else if ((k === 'Enter' || k === ' ') && isOpen()) { e.preventDefault(); choose(active); close(); }
      else if (k === 'Escape' && isOpen()) { e.preventDefault(); close(); }
      else if (k.length === 1 && /\S/.test(k)) {
        const i = options.findIndex((o) => o.label.toLowerCase().startsWith(k.toLowerCase()));
        if (i !== -1) { if (isOpen()) setActive(i); else choose(i); }
      }
    });

    wrap.append(btn, label, caret, menu);
    select.after(wrap);
    choose(0, true);
    return { choose: (v) => choose(Math.max(0, options.findIndex((o) => o.value === String(v))), true) };
  }

  /* ---------- Validation ---------- */
  function runValidation() {
    const tokens = EDLValidate.tokenize($('ips').value);
    const list = $('results');
    list.textContent = '';
    const seen = new Set();
    const accepted = [];
    const hits = new Set();   // never-block entries that an entered indicator ran into
    let rejected = 0, dup = 0;
    const frag = document.createDocumentFragment();

    tokens.forEach((t) => {
      const r = validator.validate(t, $('feed').value);
      let kind, shown, msg;
      if (!r.ok) { kind = 'bad'; shown = t; msg = r.message; rejected++; if (r.match) hits.add(r.match); }
      else if (seen.has(r.value)) { kind = 'dup'; shown = r.value; msg = 'Duplicate, sent once'; dup++; }
      else { seen.add(r.value); accepted.push(r.value); kind = 'ok'; shown = r.value; msg = r.value.includes('/') ? 'Range' : 'Host'; }
      const li = el('li', 'result result--' + kind);
      li.append(icon(ICONS[kind]), el('span', 'result__ip', shown.slice(0, 80)), el('span', 'result__msg', msg));
      frag.appendChild(li);
    });
    list.appendChild(frag);
    // Light up the never-block entries that caused a rejection.
    $('policy').querySelectorAll('.chip').forEach((c) => c.classList.toggle('chip--hit', hits.has(c.dataset.cidr)));

    state = { accepted, rejected, dup };
    $('nOk').textContent = accepted.length;
    $('nBad').textContent = rejected;
    $('nDup').textContent = dup;
    $('empty').hidden = tokens.length > 0;
    $('stripBtn').hidden = rejected === 0;
    updateSubmit();
  }

  function stripRejected() {
    $('ips').value = state.accepted.join('\n') + (state.accepted.length ? '\n' : '');
    runValidation();
    $('ips').focus();
  }

  /* ---------- Form state ---------- */
  const currentFeed = () => policy.feeds.find((f) => f.id === $('feed').value);

  function problems() {
    const out = [];
    const reason = $('reason').value.trim();
    if (!state.accepted.length) out.push('Add at least one valid indicator');
    if (state.rejected) out.push('Remove the rejected entries');
    if (state.accepted.length > policy.max_entries) out.push('At most ' + policy.max_entries + ' entries per request');
    if (!reason) out.push('Give a reason');
    if (reason.length > policy.max_reason_length) out.push('Reason is too long');
    if (!currentFeed().ttl && !$('permConfirm').checked) out.push('Confirm the permanent block');
    const targets = currentFeed().targets || [];
    if (targets.length && !chosenTargets().length) out.push('Choose ' + targets.map((t) => t.label).join(' or '));
    return out;
  }

  function updateSubmit() {
    if (!policy) return;
    const p = problems();
    $('reviewBtn').disabled = p.length > 0;
    $('reviewBtn').title = p.join(' · ');
    const len = $('reason').value.trim().length;
    $('reasonCount').textContent = len ? len + '/' + policy.max_reason_length : '';
    $('reasonCount').classList.toggle('is-over', len > policy.max_reason_length);
  }

  function onFeedChange() {
    const feed = currentFeed();
    $('ttlField').classList.toggle('is-disabled', !feed.ttl);
    $('permConfirmRow').hidden = feed.ttl;
    if (feed.ttl) $('permConfirm').checked = false;
    renderTargets(feed);
    $('feedTag').textContent = feed.id.toUpperCase();
    $('feedTag').classList.toggle('is-perm', !feed.ttl);
    $('feedTag').classList.toggle('is-isolation', (feed.exempt || []).length > 0);
    markExempt(feed);
    runValidation();
  }

  // Optional extra lists a feed offers (Isolation: inbound / outbound), as checkboxes.
  function renderTargets(feed) {
    const targets = feed.targets || [];
    const box = $('targets');
    $('targetsRow').hidden = targets.length === 0;
    if (box.dataset.feed === feed.id) return;
    box.dataset.feed = feed.id;
    box.textContent = '';
    targets.forEach((t) => {
      const label = el('label', 'check check--opt');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = t.id;
      input.addEventListener('change', updateSubmit);
      const mark = el('span', 'check__box');
      mark.setAttribute('aria-hidden', 'true');
      label.append(input, mark, el('span', null, t.label));
      box.appendChild(label);
    });
    $('targetsHelp').textContent = targets.length
      ? 'Required. Tick one or both; the entries are written to each list you tick.'
      : '';
  }

  function chosenTargets() {
    return Array.from($('targets').querySelectorAll('input:checked')).map((i) => i.value);
  }

  /* ---------- Request ---------- */
  function buildRequest() {
    const feed = currentFeed();
    const req = {
      v: 1,
      feed: feed.id,
      ttl_hours: feed.ttl ? Number($('ttl').value) : null,
      category: $('category').value,
      source: $('source').value,
      ticket: $('ticket').value.trim(),
      reason: $('reason').value.trim(),
      entries: state.accepted,
    };
    const targets = feed.targets || [];
    if (targets.length) req.directions = chosenTargets();
    const targetLabels = targets.filter((t) => (req.directions || []).includes(t.id)).map((t) => t.label);
    const ttlLabel = feed.ttl ? policy.ttl_hours.find((t) => t.hours === req.ttl_hours).label : 'Permanent';
    const n = req.entries.length;
    const title = '[EDL] ' + feed.label + ' · ' + n + (n === 1 ? ' entry' : ' entries') + ' · ' + ttlLabel;
    const body = [
      policy.marker,
      '**Feed:** ' + feed.label + ' · **Duration:** ' + ttlLabel + ' · **Entries:** ' + n
        + (targets.length ? ' · **Listed in:** ' + targetLabels.join(', ') : ''),
      '',
      '```json',
      JSON.stringify(req, null, 1),
      '```',
      '',
      '_Submitted from the EDL Feed Console and processed automatically; edits after creation are ignored._',
    ].join('\n');
    return { req, title, body, url: issueUrl(title, body), ttlLabel, feed, targetLabels };
  }

  let pending = null;
  function review() {
    if (problems().length) return;
    pending = buildRequest();
    if (!token && pending.url.length > MAX_URL) {
      pending = null;
      snack('Too many entries for one request. Split the list and submit in batches.');
      return;
    }
    const label = (list, id) => (list.find((x) => x.id === id) || {}).label || id;
    const rows = [
      ['Feed', pending.feed.label],
      ['Duration', pending.ttlLabel],
      ...((pending.feed.targets || []).length ? [['Listed in', pending.targetLabels.join(', ')]] : []),
      ['Category', label(policy.categories, pending.req.category)],
      ['Source', label(policy.sources, pending.req.source)],
      ['Ticket', pending.req.ticket || 'None'],
      ['Reason', pending.req.reason],
      ['Entries', String(pending.req.entries.length)],
    ];
    const dl = $('summary');
    dl.textContent = '';
    rows.forEach(([k, v]) => dl.append(el('dt', null, k), el('dd', null, v)));
    $('preview').textContent = pending.req.entries.join('\n');
    $('reviewDialog').showModal();
  }

  function submit() {
    if (!pending) return;
    const req = pending;
    $('reviewDialog').close();
    sendRequest(req.title, req.body, req.url, clearAll);
  }

  async function copyRequest() {
    if (!pending) return;
    try {
      await navigator.clipboard.writeText(pending.body);
      snack('Request copied. Paste it as the body of a new issue in ' + policy.repo + '.');
    } catch (e) {
      snack('Copy was blocked by the browser.');
    }
  }

  function clearAll() {
    ['ips', 'reason', 'ticket'].forEach((id) => { $(id).value = ''; });
    $('permConfirm').checked = false;
    $('targets').querySelectorAll('input').forEach((i) => { i.checked = false; });
    runValidation();
  }

  /* ---------- Purge stale ---------- */
  function purgeRequest() {
    const title = '[EDL] Purge stale entries';
    const body = [
      policy.marker,
      '**Action:** purge stale entries',
      '',
      '```json',
      JSON.stringify({ v: 1, action: 'purge' }),
      '```',
      '',
      '_Submitted from the EDL Feed Console and processed automatically; edits after creation are ignored._',
    ].join('\n');
    return { title, body, url: issueUrl(title, body) };
  }

  function purge() {
    const r = purgeRequest();
    $('purgeDialog').close();
    sendRequest(r.title, r.body, r.url);
  }

  // Highlight protected ranges that the selected feed is allowed to contain.
  function markExempt(feed) {
    const exempt = new Set(feed.exempt || []);
    document.querySelectorAll('#policy .chip').forEach((c) => {
      c.classList.toggle('chip--exempt', exempt.has(c.dataset.cidr));
    });
    $('exemptNote').hidden = exempt.size === 0;
  }

  /* ---------- Policy panel ---------- */
  function renderPolicy() {
    const groups = new Map();
    policy.protected.forEach((p) => {
      if (!groups.has(p.group)) groups.set(p.group, []);
      groups.get(p.group).push(p);
    });
    const root = $('policy');
    groups.forEach((items, name) => {
      const box = el('div');
      box.appendChild(el('h3', null, name));
      const chips = el('div', 'chips');
      items.forEach((p) => {
        const c = el('span', 'chip', p.cidr.replace(p.cidr.includes(':') ? /\/128$/ : /\/32$/, ''));
        c.title = p.label;
        c.dataset.cidr = p.cidr;
        chips.appendChild(c);
      });
      box.appendChild(chips);
      root.appendChild(box);
    });
    $('polMeta').textContent = policy.protected.length + ' ranges · widest block /' +
      policy.min_prefix.v4 + ' (IPv4), /' + policy.min_prefix.v6 + ' (IPv6)';
  }

  /* ---------- GitHub connection ---------- */
  const TOKEN_KEY = 'edl.github.token';
  let token = '';
  let login = '';
  try { token = localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { /* storage blocked */ }

  const issueUrl = (title, body) => 'https://github.com/' + policy.repo + '/issues/new?title=' +
    encodeURIComponent(title) + '&body=' + encodeURIComponent(body);

  function api(path, opts) {
    opts = opts || {};
    const headers = {
      Authorization: 'Bearer ' + (opts.token || token),
      Accept: opts.accept || 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (opts.body) headers['Content-Type'] = 'application/json';
    return fetch('https://api.github.com' + path, {
      method: opts.method || 'GET', headers, cache: 'no-store',
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  }

  function showConnection() {
    const on = Boolean(token);
    $('connectBtn').textContent = on ? (login ? '@' + login : 'Connected') : 'Connect GitHub';
    $('connectBtn').classList.toggle('is-connected', on);
    $('disconnectBtn').hidden = !on;
    $('dlgSubmit').textContent = on ? 'Submit' : 'Open GitHub to submit';
    $('dlgHelp').textContent = on
      ? 'The request is submitted as @' + (login || 'you') + ' and applied automatically; the result appears here.'
      : 'Not connected: GitHub opens in a new tab with the request filled in, and you press Create there. Connect GitHub to skip that step.';
    $('purgeSubmit').textContent = on ? 'Purge now' : 'Open GitHub to purge';
  }

  // The token is valid but GitHub will not show it the repository: say which setting is the likely cause.
  function explainNoAccess(value, who, res) {
    const org = policy.repo.split('/')[0];
    const as = who ? 'That token works for @' + who + ' but ' : 'That token ';
    if (res.headers.get('x-github-sso')) {
      return as + 'is not authorized for ' + org + '. On your tokens page choose Configure SSO for it and authorize ' + org + '.';
    }
    if (value.startsWith('github_pat_')) {
      return as + 'has no access to ' + policy.repo + '. When creating it, set Resource owner to ' + org +
        ' (not your own account) and select this repository. If ' + org + ' requires approval for tokens, it stays inactive until an owner approves it.';
    }
    return as + 'cannot see ' + policy.repo + ' (HTTP ' + res.status + '). A classic token needs the repo scope and SSO authorization for ' + org + '.';
  }

  async function connect() {
    const value = $('tokenInput').value.trim();
    const status = $('connectStatus');
    if (!value) { status.textContent = 'Paste a token first.'; return; }
    status.textContent = 'Checking…';
    try {
      const repo = await api('/repos/' + policy.repo, { token: value });
      if (repo.status === 401) { status.textContent = 'GitHub rejected that token.'; return; }
      const user = await api('/user', { token: value });
      const who = user.ok ? (await user.json()).login : '';
      if (!repo.ok) { status.textContent = explainNoAccess(value, who, repo); return; }
      login = who;
    } catch (e) { status.textContent = 'Could not reach api.github.com.'; return; }
    token = value;
    try { localStorage.setItem(TOKEN_KEY, token); } catch (e) { /* kept for this visit only */ }
    $('tokenInput').value = '';
    status.textContent = 'Connected' + (login ? ' as @' + login : '') + '.';
    showConnection();
    $('connectDialog').close();
    snack('Connected' + (login ? ' as @' + login : '') + '. Requests now submit automatically.');
  }

  function disconnect() {
    token = ''; login = '';
    try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* nothing stored */ }
    $('connectStatus').textContent = 'Disconnected. The token was removed from this browser.';
    showConnection();
  }

  async function restoreConnection() {
    if (!token) return;
    try {
      const user = await api('/user');
      if (user.status === 401) { disconnect(); snack('The saved GitHub token is no longer valid. Connect again.'); return; }
      if (user.ok) login = (await user.json()).login;
    } catch (e) { /* offline; keep the token and try on use */ }
    showConnection();
  }

  /* ---------- Submitting a request and following it ---------- */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function progress(steps, active, failed) {
    const ol = $('progressSteps');
    ol.textContent = '';
    steps.forEach((text, i) => {
      const li = el('li', i < active ? 'is-done' : i === active ? (failed ? 'is-failed' : 'is-active') : '', text);
      ol.appendChild(li);
    });
  }

  // Creates the request issue as the connected user and waits for the workflow's verdict.
  // Without a connection it falls back to opening the prefilled issue for a manual Create.
  async function sendRequest(title, body, fallbackUrl, onApplied) {
    if (!token) {
      if (fallbackUrl.length > MAX_URL) { snack('Connect GitHub to submit a request this large.'); return; }
      window.open(fallbackUrl, '_blank', 'noopener');
      snack('GitHub opened in a new tab. Press Create there to send the request.');
      return;
    }
    const steps = ['Submitting request', 'Workflow authorizing and validating', 'Writing to storage', 'Done'];
    const result = $('progressResult');
    const link = $('progressLink');
    result.hidden = true; result.classList.remove('is-bad'); link.hidden = true;
    $('progressTitle').textContent = title.replace(/^\[EDL\]\s*/, '');
    progress(steps, 0);
    $('progressDialog').showModal();
    const fail = (i, msg) => { progress(steps, i, true); result.textContent = msg; result.classList.add('is-bad'); result.hidden = false; };

    let issue;
    try {
      const res = await api('/repos/' + policy.repo + '/issues', { method: 'POST', body: { title, body } });
      if (!res.ok) { fail(0, 'GitHub refused the request (HTTP ' + res.status + '). The token needs Issues: Read and write on ' + policy.repo + '.'); return; }
      issue = await res.json();
    } catch (e) { fail(0, 'Could not reach api.github.com.'); return; }
    link.href = issue.html_url; link.hidden = false;
    progress(steps, 1);

    const base = '/repos/' + policy.repo + '/issues/' + issue.number;
    const started = Date.now();
    let closed = null;
    while (Date.now() - started < 12 * 60 * 1000) {
      await sleep(4000);
      if (Date.now() - started > 25000) progress(steps, 2);
      try {
        const res = await api(base);
        if (res.ok) { const cur = await res.json(); if (cur.state === 'closed') { closed = cur; break; } }
      } catch (e) { /* transient; keep polling */ }
    }
    if (!closed) { fail(2, 'No result after 12 minutes. Open the request to see the workflow run.'); return; }

    let comment = '';
    try {
      const res = await api(base + '/comments?per_page=100');
      if (res.ok) { const all = await res.json(); comment = all.length ? all[all.length - 1].body : ''; }
    } catch (e) { /* show the outcome without the detail */ }
    const labels = (closed.labels || []).map((l) => l.name);
    const ok = labels.some((l) => ['edl:applied', 'edl:edited', 'edl:purged'].includes(l));
    const text = comment.replace(/^#+\s*/gm, '').replace(/\*\*/g, '').replace(/```/g, '').replace(/\n{3,}/g, '\n\n').trim();
    if (ok) {
      progress(steps, steps.length);
      result.textContent = text || 'Applied.';
      result.hidden = false;
      if (onApplied) onApplied();
    } else {
      fail(1, text || 'The request was refused.');
    }
  }

  /* ---------- IOC viewer ---------- */
  const viewer = { feed: null, state: null, rows: {}, filter: '' };

  const fmtDate = (iso) => (iso ? iso.slice(0, 16).replace('T', ' ') : '');
  function fmtExpiry(row, feed) {
    if (!feed.ttl) return 'never';
    if (!row.orig) return 'default (' + policy.ttl_hours.find((t) => t.hours === policy.default_ttl_hours).label + ')';
    if (!row.orig.expires_at) return row.orig.tracked ? 'never' : 'untracked';
    const ms = new Date(row.orig.expires_at) - Date.now();
    if (ms <= 0) return 'expired';
    const h = ms / 3600000;
    return 'in ' + (h < 1 ? Math.max(1, Math.round(h * 60)) + ' min' : h < 48 ? Math.round(h) + ' h' : Math.round(h / 24) + ' d');
  }

  function loadRows() {
    viewer.rows = {};
    policy.feeds.forEach((f) => {
      viewer.rows[f.id] = ((viewer.state && viewer.state.feeds[f.id]) || [])
        .map((o) => ({ orig: o, ip: o.ip, reason: o.reason || '', deleted: false }));
    });
  }

  // What Save would send for one feed, plus anything that blocks saving.
  function diffFeed(feedId) {
    const remove = [], add = [], reasons = [], errors = new Map();
    const seen = new Set();
    viewer.rows[feedId].forEach((row) => {
      const o = row.orig;
      if (row.deleted) { if (o) remove.push(o.ip); return; }
      const ip = row.ip.trim(), reason = row.reason.trim();
      if (o && ip === o.ip) {
        seen.add(o.ip);
        if (reason !== (o.reason || '')) {
          if (reason.length > policy.max_reason_length) errors.set(row, { reason: 'Reason is too long' });
          else reasons.push({ ip: o.ip, reason });
        }
        return;
      }
      if (!o && !ip && !reason) return; // untouched blank row
      const r = validator.validate(ip, feedId);
      const err = {};
      if (!r.ok) err.ip = r.message;
      else if (seen.has(r.value)) err.ip = 'Already in this feed';
      if (!reason) err.reason = 'A reason is required';
      else if (reason.length > policy.max_reason_length) err.reason = 'Reason is too long';
      if (err.ip || err.reason) { errors.set(row, err); return; }
      seen.add(r.value);
      if (o) remove.push(o.ip);
      add.push({ ip: r.value, reason });
    });
    return { remove, add, reasons, errors, count: remove.length + add.length + reasons.length };
  }

  function renderViewerChrome() {
    const tabs = $('viewerTabs');
    tabs.textContent = '';
    policy.feeds.forEach((f) => {
      const d = diffFeed(f.id);
      const b = el('button', 'tab' + (d.count || d.errors.size ? ' is-dirty' : ''), f.label);
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(f.id === viewer.feed));
      b.appendChild(el('small', null, String(viewer.rows[f.id].filter((r) => r.orig).length)));
      b.addEventListener('click', () => { viewer.feed = f.id; renderViewer(); });
      tabs.appendChild(b);
    });
    const d = diffFeed(viewer.feed);
    const parts = [];
    if (d.remove.length) parts.push(d.remove.length + ' removed');
    if (d.add.length) parts.push(d.add.length + ' added');
    if (d.reasons.length) parts.push(d.reasons.length + ' reason' + (d.reasons.length === 1 ? '' : 's') + ' changed');
    if (d.errors.size) parts.push(d.errors.size + ' row' + (d.errors.size === 1 ? '' : 's') + ' to fix');
    $('viewerChanges').textContent = parts.join(' · ');
    const tooMany = d.count > 300;
    $('viewerSave').disabled = !d.count || d.errors.size > 0 || tooMany;
    $('viewerSave').title = tooMany ? 'At most 300 changes per save' : '';
    $('viewerDiscard').disabled = !d.count && !d.errors.size && !viewer.rows[viewer.feed].some((r) => !r.orig);
    return d;
  }

  function markRow(tr, row, d) {
    const o = row.orig;
    const err = d.errors.get(row) || {};
    const changed = o && !row.deleted && (row.ip.trim() !== o.ip || row.reason.trim() !== (o.reason || ''));
    tr.className = row.deleted ? 'is-deleted' : !o ? 'is-new' : changed ? 'is-changed' : '';
    const cells = tr.querySelectorAll('td.cell');
    cells[0].classList.toggle('is-invalid', Boolean(err.ip));
    cells[0].title = err.ip || '';
    cells[1].classList.toggle('is-invalid', Boolean(err.reason));
    cells[1].title = err.reason || '';
  }

  function renderViewer() {
    const feed = policy.feeds.find((f) => f.id === viewer.feed);
    const targets = feed.targets || [];
    $('viewerDirHead').hidden = targets.length === 0;
    $('viewerAdd').hidden = targets.length > 0;
    const dirCell = (o) => el('td', null, !o ? '' : targets.filter((t) => (o.directions || []).includes(t.id)).map((t) => t.label).join(', '));
    const d = renderViewerChrome();
    const body = $('viewerBody');
    body.textContent = '';
    const q = viewer.filter.toLowerCase();
    const frag = document.createDocumentFragment();
    let shown = 0;
    viewer.rows[viewer.feed].forEach((row, i) => {
      const o = row.orig;
      if (q && !(row.ip + ' ' + row.reason + ' ' + ((o && o.added_by) || '')).toLowerCase().includes(q)) return;
      shown++;
      const tr = document.createElement('tr');
      const input = (key, label) => {
        const td = el('td', 'cell cell--' + (key === 'ip' ? 'ip' : 'reason'));
        const inp = document.createElement('input');
        inp.value = row[key];
        inp.spellcheck = false;
        inp.setAttribute('aria-label', label + ', row ' + (i + 1));
        inp.disabled = row.deleted;
        inp.addEventListener('input', () => { row[key] = inp.value; markRow(tr, row, renderViewerChrome()); });
        td.appendChild(inp);
        return td;
      };
      const expiry = el('td', null, fmtExpiry(row, feed));
      if (expiry.textContent === 'expired') expiry.className = 'expired';
      const req = el('td');
      if (o && o.issue) {
        const a = el('a', null, '#' + o.issue);
        a.href = 'https://github.com/' + policy.repo + '/issues/' + o.issue;
        a.target = '_blank'; a.rel = 'noopener';
        req.appendChild(a);
      }
      const del = el('button', 'rowbtn', row.deleted ? '↺' : '✕');
      del.type = 'button';
      del.title = row.deleted ? 'Restore row' : 'Remove row';
      del.setAttribute('aria-label', del.title + ' ' + (i + 1));
      del.addEventListener('click', () => {
        if (!o) viewer.rows[viewer.feed].splice(viewer.rows[viewer.feed].indexOf(row), 1);
        else row.deleted = !row.deleted;
        renderViewer();
      });
      const last = el('td'); last.appendChild(del);
      tr.append(el('td', 'num', String(i + 1)), input('ip', 'Indicator'), input('reason', 'Reason'),
        ...(targets.length ? [dirCell(o)] : []), expiry,
        el('td', null, o ? (o.added_by || (o.tracked ? '' : 'manual')) : (login || 'you')),
        el('td', null, o ? fmtDate(o.added_at) : 'new'), req, last);
      markRow(tr, row, d);
      frag.appendChild(tr);
    });
    body.appendChild(frag);
    $('viewerEmpty').hidden = shown > 0;
    $('viewerEmptyText').textContent = !viewer.state ? 'No snapshot has been published yet. It appears after the first request or hourly cleanup.'
      : q ? 'No rows match the filter.' : 'This feed is empty.';
    $('viewerNote').textContent = (targets.length
      ? 'Add ' + feed.label + ' entries from the request form, where the direction is chosen. '
      : feed.ttl ? 'Rows added here expire after the default duration; use the request form to choose another. ' : '')
      + 'Removing a row deletes it from the feed. Changes are sent only when you press Save.';
  }

  async function loadViewer() {
    $('viewerMeta').textContent = 'Loading…';
    try {
      const res = await api('/repos/' + policy.repo + '/contents/state.json?ref=edl-state', { accept: 'application/vnd.github.raw+json' });
      if (res.status === 404) { viewer.state = null; $('viewerMeta').textContent = 'No snapshot yet'; }
      else if (!res.ok) { viewer.state = null; $('viewerMeta').textContent = 'Could not load (HTTP ' + res.status + '); the token needs Contents: Read-only'; }
      else { viewer.state = await res.json(); $('viewerMeta').textContent = 'Feeds last changed ' + fmtDate(viewer.state.generated_at) + ' UTC'; }
    } catch (e) { viewer.state = null; $('viewerMeta').textContent = 'Could not reach api.github.com'; }
    loadRows();
    renderViewer();
  }

  function openViewer() {
    if (!token) { $('connectDialog').showModal(); snack('Connect GitHub to load the IOC viewer.'); return; }
    viewer.feed = viewer.feed || $('feed').value;
    viewer.filter = ''; $('viewerFilter').value = '';
    loadRows(); renderViewer();
    $('viewerDialog').showModal();
    loadViewer();
  }

  function saveViewer() {
    const feed = policy.feeds.find((f) => f.id === viewer.feed);
    const d = diffFeed(feed.id);
    if (!d.count || d.errors.size) return;
    const title = '[EDL] Edit ' + feed.label + ' · ' + d.count + ' change' + (d.count === 1 ? '' : 's');
    const body = [
      policy.marker,
      '**Action:** edit ' + feed.label + ' · **Removed:** ' + d.remove.length + ' · **Added:** ' + d.add.length +
        ' · **Reasons changed:** ' + d.reasons.length,
      '',
      '```json',
      JSON.stringify({ v: 1, action: 'edit', feed: feed.id, remove: d.remove, add: d.add, reasons: d.reasons }, null, 1),
      '```',
      '',
      '_Submitted from the EDL Feed Console and processed automatically; edits after creation are ignored._',
    ].join('\n');
    if (body.length > 60000) { snack('Too many changes for one save. Save in smaller batches.'); return; }
    $('viewerDialog').close();
    sendRequest(title, body, issueUrl(title, body), () => { loadViewer(); });
  }

  function downloadCsv() {
    const feed = policy.feeds.find((f) => f.id === viewer.feed);
    const q = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const withDirs = (feed.targets || []).length > 0;
    const lines = [['indicator', 'reason', ...(withDirs ? ['listed_in'] : []), 'expires_at', 'added_by', 'added_at', 'request'].join(',')];
    viewer.rows[feed.id].forEach((r) => {
      if (!r.orig) return;
      const o = r.orig;
      lines.push([o.ip, o.reason, ...(withDirs ? [(o.directions || []).join(' ')] : []), o.expires_at, o.added_by, o.added_at, o.issue].map(q).join(','));
    });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/csv' }));
    a.download = feed.id + '-feed.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /* ---------- Boot ---------- */
  async function init() {
    const status = $('policyStatus');
    try {
      const res = await fetch('policy.json', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      policy = await res.json();
      validator = EDLValidate.createValidator(policy);
    } catch (e) {
      status.classList.add('is-bad');
      $('policyStatusText').textContent = 'Policy failed to load';
      snack('Could not load the never-block policy; submissions are disabled.');
      return;
    }
    status.classList.add('is-ok');
    $('policyStatusText').textContent = 'Policy v' + policy.version + ' active';
    $('repoName').textContent = policy.repo;
    $('logLink').href = 'https://github.com/' + policy.repo + '/issues?q=' + encodeURIComponent('is:issue in:title "[EDL]"');

    enhanceSelect($('feed'), policy.feeds.map((f) => ({ value: f.id, label: f.label, hint: f.hint })));
    enhanceSelect($('ttl'), policy.ttl_hours.map((t) => ({ value: String(t.hours), label: t.label })))
      .choose(policy.default_ttl_hours);
    enhanceSelect($('category'), policy.categories.map((c) => ({ value: c.id, label: c.label })));
    enhanceSelect($('source'), policy.sources.map((s) => ({ value: s.id, label: s.label })));

    $('feed').addEventListener('change', onFeedChange);
    $('ips').addEventListener('input', runValidation);
    $('reason').addEventListener('input', updateSubmit);
    $('permConfirm').addEventListener('change', updateSubmit);
    $('stripBtn').addEventListener('click', stripRejected);
    $('clearBtn').addEventListener('click', clearAll);
    $('reviewBtn').addEventListener('click', review);
    $('dlgCancel').addEventListener('click', () => $('reviewDialog').close());
    $('dlgCopy').addEventListener('click', copyRequest);
    $('dlgSubmit').addEventListener('click', submit);
    $('purgeFeeds').textContent = policy.feeds.filter((f) => f.ttl).map((f) => f.label).join(', ');
    $('purgeBtn').disabled = false;
    $('purgeBtn').addEventListener('click', () => $('purgeDialog').showModal());
    $('purgeCancel').addEventListener('click', () => $('purgeDialog').close());
    $('purgeSubmit').addEventListener('click', purge);

    // Opens GitHub's token form with the owner and permissions already chosen.
    $('tokenLink').href = 'https://github.com/settings/personal-access-tokens/new?name=' +
      encodeURIComponent('EDL Feed Console') + '&target_name=' + encodeURIComponent(policy.repo.split('/')[0]) +
      '&description=' + encodeURIComponent('Submit EDL requests and read the feed snapshot') +
      '&issues=write&contents=read';
    $('tokenOwner').textContent = policy.repo.split('/')[0];
    $('tokenRepo').textContent = policy.repo.split('/')[1];
    $('connectBtn').disabled = false;
    $('connectBtn').addEventListener('click', () => $('connectDialog').showModal());
    $('connectCancel').addEventListener('click', () => $('connectDialog').close());
    $('connectSave').addEventListener('click', connect);
    $('tokenInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') connect(); });
    $('disconnectBtn').addEventListener('click', disconnect);
    $('progressClose').addEventListener('click', () => $('progressDialog').close());

    $('viewerBtn').disabled = false;
    $('viewerBtn').addEventListener('click', openViewer);
    $('viewerClose').addEventListener('click', () => $('viewerDialog').close());
    $('viewerRefresh').addEventListener('click', loadViewer);
    $('viewerCsv').addEventListener('click', downloadCsv);
    $('viewerSave').addEventListener('click', saveViewer);
    $('viewerDiscard').addEventListener('click', () => { loadRows(); renderViewer(); });
    $('viewerFilter').addEventListener('input', (e) => { viewer.filter = e.target.value; renderViewer(); });
    $('viewerAdd').addEventListener('click', () => {
      viewer.filter = ''; $('viewerFilter').value = '';
      viewer.rows[viewer.feed].push({ orig: null, ip: '', reason: '', deleted: false });
      renderViewer();
      const inputs = $('viewerBody').querySelectorAll('tr:last-child input');
      if (inputs[0]) { inputs[0].scrollIntoView({ block: 'nearest' }); inputs[0].focus(); }
    });
    showConnection();
    restoreConnection();

    renderPolicy();
    onFeedChange();
    runValidation();
  }

  init();
})();
