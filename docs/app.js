(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const MAX_URL = 7600; // GitHub rejects very long prefilled-issue URLs

  const ICONS = {
    ok: 'M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2Z',
    bad: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 2a8 8 0 0 1 6.3 12.9L7.1 5.7A8 8 0 0 1 12 4ZM5.7 7.1l11.2 11.2A8 8 0 0 1 5.7 7.1Z',
    dup: 'M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1Zm3 4H8a2 2 0 0 0-2 2v14c0 1.1.9 2 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2Zm0 16H8V7h11v14Z',
    caret: 'M7 10l5 5 5-5H7Z',
    over: 'M12 2 4 5v6c0 5 3.4 9.7 8 11 4.6-1.3 8-6 8-11V5l-8-3Zm-1 5h2v6h-2V7Zm0 8h2v2h-2v-2Z',
  };

  let policy = null;
  let armedFor = null;      // the feed and entries the one-time override was ticked for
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
    // Called again when the policy changes: drop the earlier dropdown first.
    if (select.nextElementSibling && select.nextElementSibling.classList.contains('select')) select.nextElementSibling.remove();
    select.textContent = '';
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

    // One-time policy override. It is offered only when the feed's policy names ranges that
    // can be overridden and an entry is refused by one of them alone, and it disarms itself
    // as soon as the entries or the feed are no longer the ones it was ticked for.
    const feedId = $('feed').value;
    const viaOverride = (t) => { const r = validator.validate(t, feedId, true); return r.ok && r.overridden ? r : null; };
    const candidates = tokens.filter((t) => { const r = validator.validate(t, feedId); return !r.ok && r.code === 'protected' && viaOverride(t); });
    const armKey = feedId + '|' + tokens.join(' ');
    if (!candidates.length || armedFor !== armKey) { $('overrideBox').checked = false; armedFor = null; }
    const armed = $('overrideBox').checked;
    const overridden = [], overHits = new Set(), overLabels = new Set();

    tokens.forEach((t) => {
      let r = validator.validate(t, feedId);
      let kind, shown, msg;
      if (!r.ok && r.code === 'protected') {
        const o = viaOverride(t);
        if (o && armed) r = o;
        else if (o) { r = Object.assign({}, r, { message: r.message + ' · needs the override' }); overLabels.add(o.overriddenLabel); }
      }
      if (!r.ok) { kind = 'bad'; shown = t; msg = r.message; rejected++; if (r.match) hits.add(r.match); }
      else if (seen.has(r.value)) { kind = 'dup'; shown = r.value; msg = 'Duplicate, sent once'; dup++; }
      else if (r.overridden) {
        seen.add(r.value); accepted.push(r.value); overridden.push(r.value); overHits.add(r.overridden); overLabels.add(r.overriddenLabel);
        kind = 'over'; shown = r.value; msg = 'Policy override · ' + r.overriddenLabel;
      }
      else { seen.add(r.value); accepted.push(r.value); kind = 'ok'; shown = r.value; msg = r.value.includes('/') ? 'Range' : 'Host'; }
      const li = el('li', 'result result--' + kind);
      li.append(icon(ICONS[kind]), el('span', 'result__ip', shown.slice(0, 80)), el('span', 'result__msg', msg));
      frag.appendChild(li);
    });
    list.appendChild(frag);
    // Light up the never-block entries that caused a rejection.
    $('policy').querySelectorAll('.chip').forEach((c) => {
      c.classList.toggle('chip--hit', hits.has(c.dataset.cidr));
      c.classList.toggle('chip--armed', overHits.has(c.dataset.cidr));
    });
    const n = candidates.length;
    $('overrideRow').hidden = n === 0;
    $('overrideRow').classList.toggle('is-armed', armed);
    $('overrideArmed').hidden = !armed;
    $('reviewBtn').classList.toggle('is-override', armed);
    if (n) {
      $('overrideText').textContent = n + (n === 1 ? ' entry is' : ' entries are') + ' on the never-block list ('
        + Array.from(overLabels).join(', ') + '). The policy lets this feed take ' + (n === 1 ? 'it' : 'them')
        + ' for one request.' + (armed ? '' : ' Tick to allow ' + (n === 1 ? 'it' : 'them') + ' this once.');
    }

    state = { accepted, rejected, dup, overridden };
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
    if (state.rejected) out.push($('overrideRow').hidden || $('overrideBox').checked ? 'Remove the rejected entries' : 'Remove the rejected entries, or tick the one-time override');
    if (state.accepted.length > policy.max_entries) out.push('At most ' + policy.max_entries + ' entries per request');
    if (!reason) out.push('Give a reason');
    if (reason.length > policy.max_reason_length) out.push('Reason is too long');
    if (isPermanent() && !$('permConfirm').checked) out.push('Confirm the permanent block');
    const targets = currentFeed().targets || [];
    const need = targets.filter((t) => !t.optional);
    if (need.length && !chosenTargets().some((id) => need.some((t) => t.id === id))) out.push('Choose ' + need.map((t) => t.label).join(' or '));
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

  // A request is permanent on a feed that never expires, or when "Permanent" is the chosen duration.
  const isPermanent = () => !currentFeed().ttl || $('ttl').value === 'permanent';

  function ttlOptions(feed) {
    const out = policy.ttl_hours.map((t) => ({ value: String(t.hours), label: t.label }));
    if (feed.ttl && feed.permanent_option) out.push({ value: 'permanent', label: 'Permanent', hint: 'Stays until someone removes it' });
    return out;
  }

  function onTtlChange() {
    const permanent = isPermanent();
    $('permConfirmRow').hidden = !permanent;
    if (!permanent) $('permConfirm').checked = false;
    $('feedTag').classList.toggle('is-perm', permanent);
    updateSubmit();
  }

  function onFeedChange() {
    const feed = currentFeed();
    $('ttlField').classList.toggle('is-disabled', !feed.ttl);
    // The durations on offer depend on the feed: one that allows it also lists "Permanent".
    const durations = ttlOptions(feed), chosen = $('ttl').value;
    enhanceSelect($('ttl'), durations).choose(durations.some((o) => o.value === chosen) ? chosen : policy.default_ttl_hours);
    renderTargets(feed);
    $('feedTag').textContent = feed.id.toUpperCase();
    onTtlChange();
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
    const extra = $('targetsExtra');
    extra.textContent = '';
    targets.forEach((t) => {
      const label = el('label', 'check check--opt');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = t.id;
      input.addEventListener('change', updateSubmit);
      const mark = el('span', 'check__box');
      mark.setAttribute('aria-hidden', 'true');
      label.append(input, mark, el('span', null, t.label));
      if (!t.optional) { box.appendChild(label); return; }
      // An optional list: the same entries also go there. Its help text comes from the policy.
      const row = el('div', 'opt');
      row.appendChild(label);
      if (t.help) {
        const tip = el('span', 'tip');
        tip.tabIndex = 0;
        tip.setAttribute('role', 'note');
        tip.setAttribute('aria-label', 'About ' + t.label + ': ' + t.help);
        const icon = el('span', 'tip__icon', '?');
        icon.setAttribute('aria-hidden', 'true');
        const text = el('span', 'tip__text', t.help);
        text.setAttribute('aria-hidden', 'true');
        tip.append(icon, text);
        row.appendChild(tip);
      }
      extra.appendChild(row);
    });
    $('targetsHelp').textContent = targets.some((t) => !t.optional)
      ? 'Required. Tick one or both; the entries are written to each list you tick.'
      : '';
  }

  function chosenTargets() {
    return Array.from($('targetsRow').querySelectorAll('input:checked')).map((i) => i.value);
  }

  /* ---------- Request ---------- */
  function buildRequest() {
    const feed = currentFeed();
    const req = {
      v: 1,
      feed: feed.id,
      ttl_hours: isPermanent() ? null : Number($('ttl').value),
      category: $('category').value,
      source: $('source').value,
      ticket: $('ticket').value.trim(),
      reason: $('reason').value.trim(),
      entries: state.accepted,
    };
    if ((state.overridden || []).length) req.override = true;
    const targets = feed.targets || [];
    if (targets.length) req.directions = chosenTargets();
    const targetLabels = targets.filter((t) => (req.directions || []).includes(t.id)).map((t) => t.label);
    const ttlLabel = req.ttl_hours == null ? 'Permanent' : policy.ttl_hours.find((t) => t.hours === req.ttl_hours).label;
    const n = req.entries.length;
    const title = '[EDL] ' + feed.label + ' · ' + n + (n === 1 ? ' entry' : ' entries') + ' · ' + ttlLabel;
    const body = [
      policy.marker,
      '**Feed:** ' + feed.label + ' · **Duration:** ' + ttlLabel + ' · **Entries:** ' + n
        + (targets.length ? ' · **Listed in:** ' + targetLabels.join(', ') : '')
        + (req.override ? ' · **Policy override:** ' + state.overridden.length : ''),
      '',
      '```json',
      JSON.stringify(req, null, 1),
      '```',
      '',
      '_Submitted from the EDL Feed Console and processed automatically; edits after creation are ignored._',
    ].join('\n');
    return { req, title, body, url: issueUrl(title, body), ttlLabel, feed, targetLabels, overridden: (state.overridden || []).slice() };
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
    const ov = pending.overridden;
    $('reviewOverride').hidden = ov.length === 0;
    $('reviewOverride').textContent = ov.length ? 'Policy override: ' + ov.join(', ') + (ov.length === 1 ? ' is' : ' are')
      + ' on the never-block list and will be added for this request only. The override is recorded with the request.' : '';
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
    $('overrideBox').checked = false;
    armedFor = null;
    $('targetsRow').querySelectorAll('input').forEach((i) => { i.checked = false; });
    runValidation();
  }

  // The issue body of a request: the marker, one readable line, and the JSON the workflow reads.
  function requestBody(summary, payload, compact) {
    return [policy.marker, summary, '', '```json', compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 1), '```', '',
      '_Submitted from the EDL Feed Console and processed automatically; edits after creation are ignored._'].join('\n');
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
    const over = new Set(feed.override || []);
    document.querySelectorAll('#policy .chip').forEach((c) => {
      c.classList.toggle('chip--exempt', exempt.has(c.dataset.cidr));
      c.classList.toggle('chip--over', over.has(c.dataset.cidr));
    });
    $('exemptNote').hidden = exempt.size === 0;
    $('overrideNote').hidden = over.size === 0;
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
    }).then((res) => {
      const left = res.headers.get('x-ratelimit-remaining');
      if (left != null) budget = { left: Number(left), of: Number(res.headers.get('x-ratelimit-limit')) || null };
      return res;
    });
  }

  // A file in the repository, as JSON. branch '' is the default branch. Returns
  // { ok, status, data }; a missing file is { ok: false, status: 404 }.
  async function repoJson(path, branch) {
    try {
      const res = await api('/repos/' + policy.repo + '/contents/' + path + (branch ? '?ref=' + branch : ''), { accept: 'application/vnd.github.raw+json' });
      if (!res.ok) return { ok: false, status: res.status };
      return { ok: true, status: 200, data: await res.json() };
    } catch (e) { return { ok: false, status: 0 }; }
  }

  /* ---------- What the connected account may do ---------- */
  // Read from GitHub: the account's permission on the repository against the minimum
  // .github/edl/access.json asks for. This only decides what the page offers; the
  // workflow checks every request again. The policy editor has no minimum of its own: a
  // save is a pull request, so anyone connected may open the editor and GitHub and the
  // policy workflow decide whether their change gets in.
  const RANK = { none: 0, read: 1, write: 2, admin: 3 };
  let budget = null;
  let me = { rank: 0, role: '', need: { policy: 'pr', sources: 'write' }, can: {} };

  async function loadAccess() {
    me = { rank: 0, role: '', need: { policy: 'pr', sources: 'write' }, can: {} };
    if (token) {
      try {
        const res = await api('/repos/' + policy.repo);
        if (res.ok) {
          const p = (await res.json()).permissions || {};
          me.role = p.admin ? 'admin' : (p.push || p.maintain) ? 'write' : 'read';
          me.rank = RANK[me.role];
        }
      } catch (e) { /* offline: offer nothing that needs a permission */ }
      const access = await repoJson('.github/edl/access.json', '');
      if (access.ok) {
        const rule = access.data.sources || {};
        // As the workflow does: anything unclear means admin only, "none" still needs repository access.
        me.need.sources = rule.enabled === false ? 'off' : rule.min_permission === 'none' ? 'read' : RANK[rule.min_permission] ? rule.min_permission : 'admin';
        if ((access.data.policy || {}).enabled === false) me.need.policy = 'off';
      }
    }
    me.can = { policy: Boolean(token) && me.need.policy !== 'off',
      sources: me.need.sources !== 'off' && me.rank >= RANK[me.need.sources] };
    showAccess();
  }

  function showAccess() {
    // Anyone connected gets the editor: on hovering the version pill, and from the policy card.
    $('policyStatus').disabled = !me.can.policy;
    $('policyStatus').classList.toggle('status--edit', !!me.can.policy);
    $('polEditBtn').hidden = !me.can.policy;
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
    $('ovConnect').hidden = on;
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
    afterConnection();
  }

  // Everything that depends on who is connected: what they may do, the policy as it is
  // in the repository right now, and the overview.
  async function afterConnection() {
    await loadAccess();
    if (token) await refreshPolicy();
    if (view === 'overview') startOverview();
  }

  function disconnect() {
    token = ''; login = '';
    try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* nothing stored */ }
    $('connectStatus').textContent = 'Disconnected. The token was removed from this browser.';
    showConnection();
    snapshot = null; ov.issues = null; ov.run = null;
    loadAccess();
    if (view === 'overview') startOverview();
  }

  async function restoreConnection() {
    if (!token) return;
    try {
      const user = await api('/user');
      if (user.status === 401) { disconnect(); snack('The saved GitHub token is no longer valid. Connect again.'); return; }
      if (user.ok) login = (await user.json()).login;
    } catch (e) { /* offline; keep the token and try on use */ }
    showConnection();
    afterConnection();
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
  async function sendRequest(title, body, fallbackUrl, onApplied, stepNames) {
    if (!token) {
      if (!fallbackUrl) { $('connectDialog').showModal(); snack('Connect GitHub first.'); return; }
      if (fallbackUrl.length > MAX_URL) { snack('Connect GitHub to submit a request this large.'); return; }
      window.open(fallbackUrl, '_blank', 'noopener');
      snack('GitHub opened in a new tab. Press Create there to send the request.');
      return;
    }
    const steps = stepNames || ['Submitting request', 'Workflow authorizing and validating', 'Writing to storage', 'Done'];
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
    ov.issues = null;                 // the overview's request list is out of date now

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
    tr.classList.toggle('is-override', !!(o && o.override));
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
      if (o && o.override) tr.title = 'Added with a one-time policy override';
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
    const res = await loadSnapshot();
    viewer.state = res.ok ? snapshot : null;
    $('viewerMeta').textContent = res.ok ? 'Feeds last changed ' + fmtDate(snapshot.generated_at) + ' UTC' : res.message;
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

  /* ---------- The snapshot the workflows publish ---------- */
  // state.json on the edl-state branch: every feed's rows, the feed files with their
  // counts, the imported and ASN feed settings, and the stored trend. The overview, the
  // IOC viewer and both source dialogs read this one file.
  let snapshot = null;

  async function loadSnapshot() {
    if (!token) return { ok: false, message: 'Connect GitHub to load this' };
    const res = await repoJson('state.json', 'edl-state');
    if (res.ok) { snapshot = res.data; return { ok: true }; }
    snapshot = null;
    return { ok: false, status: res.status, message: res.status === 404 ? 'No snapshot yet'
      : res.status ? 'Could not load (HTTP ' + res.status + '); the token needs Contents: Read-only' : 'Could not reach api.github.com' };
  }

  const fmtWhen = (iso) => (iso ? iso.slice(0, 16).replace('T', ' ') + ' UTC' : '');

  /* ---------- Feed aggregator and BGP ASN ---------- */
  // Both dialogs show the same thing: feeds the scheduled workflow keeps up to date by
  // itself. The page only sends a change as a request; the workflow applies it, fetches
  // what it concerns, and publishes a new snapshot.
  const src = { data: null };
  const NO_SOURCES = { imports: [], asns: [], asn_time: '00:00', asn_last_run: null, asn_next_run: null };
  const fmtEvery = (m) => (m % 1440 === 0 ? m / 1440 + (m === 1440 ? ' day' : ' days') : m % 60 === 0 ? m / 60 + (m === 60 ? ' hour' : ' hours') : m + ' min');
  const SKIP_WORDS = { protected: 'on the never-block policy', ipv6_disabled: 'IPv6 (not enabled)', syntax: 'not an IP or CIDR', too_many: 'over the size limit' };

  function feedUrl(file) {
    return ((snapshot && snapshot.feed_base) || '') + file;
  }

  function leftOutCell(skipped) {
    const keys = Object.keys(skipped || {});
    const td = el('td', 'n', String(keys.reduce((n, k) => n + skipped[k], 0)));
    if (keys.length) td.title = keys.map((k) => skipped[k] + ' ' + (SKIP_WORDS[k] || k)).join('\n');
    return td;
  }

  function statusCell(item) {
    const td = el('td');
    const pill = item.busy ? el('span', 'pill pill--busy', 'Waiting') : item.error ? el('span', 'pill pill--bad', 'Problem') : el('span', 'pill pill--ok', 'Up to date');
    if (item.error) pill.title = item.error;
    td.appendChild(pill);
    return td;
  }

  function fileCell(file, title) {
    const td = el('td', 'file');
    const base = snapshot && snapshot.feed_base;
    if (!/^https:\/\//.test(base || '')) { td.textContent = file; return td; }
    const a = el('a', null, file);
    a.href = base + encodeURIComponent(file);
    a.target = '_blank';
    a.rel = 'noopener';
    a.title = title || 'Open the list (works only from an address your storage account admits)';
    td.appendChild(a);
    return td;
  }

  function rowButton(text, title, cls, fn) {
    const b = el('button', 'rowbtn' + (cls ? ' ' + cls : ''), text);
    b.type = 'button';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.addEventListener('click', fn);
    return b;
  }

  async function copyUrl(file) {
    const url = feedUrl(file);
    try { await navigator.clipboard.writeText(url); snack('Copied ' + url); } catch (e) { snack(url); }
  }

  function renderSources() {
    const d = src.data || NO_SOURCES;
    const can = !!me.can.sources;
    const agg = $('aggBody');
    agg.textContent = '';
    d.imports.forEach((i) => {
      const tr = document.createElement('tr');
      const url = el('td', 'url', i.url);
      url.title = i.url + (i.label ? '\n' + i.label : '');
      const acts = el('td', 'acts');
      acts.append(rowButton('⧉', 'Copy the address the firewall fetches', '', () => copyUrl(i.file)));
      if (can) {
        acts.append(rowButton('↻', 'Fetch now', '', () => changeSources('Fetch ' + i.file + ' now', { op: 'import-refresh', name: i.name })),
          rowButton('✕', 'Stop importing and delete the file', 'rowbtn--del', () => {
            if (confirm('Stop importing ' + i.file + '? The file is deleted and the firewall will get "not found" for it.')) changeSources('Stop importing ' + i.file, { op: 'import-remove', name: i.name });
          }));
      }
      tr.append(fileCell(i.file), url, el('td', null, fmtEvery(i.interval)), el('td', 'n', String(i.count)), leftOutCell(i.skipped),
        el('td', null, i.last_ok ? fmtDate(i.last_ok) : 'never'), statusCell(i), acts);
      agg.appendChild(tr);
      if (i.error) {
        const why = document.createElement('tr');
        const td = el('td', 'why', i.error);
        td.colSpan = 8;
        why.appendChild(td);
        agg.appendChild(why);
      }
    });
    $('aggEmpty').hidden = d.imports.length > 0;
    $('aggMeta').textContent = d.imports.length + (d.imports.length === 1 ? ' feed' : ' feeds');
    const who = can ? '' : !token ? ' Connect GitHub to change this list.' : me.need.sources === 'off' ? ' Changing this list is switched off in access.json.'
      : ' Changing this list needs ' + me.need.sources + ' access to ' + policy.repo + '.';
    $('aggNote').textContent = 'The firewall fetches these at ' + feedUrl('<name>.txt') + '. The scheduled workflow runs once an hour, so one hour is the shortest interval. ' +
      'If a fetch fails, the last good copy stays in place. Times are UTC.' + who;
    $('aggAdd').disabled = !can;

    const asn = $('asnBody');
    asn.textContent = '';
    d.asns.forEach((a) => {
      const tr = document.createElement('tr');
      const note = el('td', 'note', a.label || '');
      note.title = a.label || '';
      const acts = el('td', 'acts');
      acts.append(rowButton('⧉', 'Copy the address the firewall fetches', '', () => copyUrl(a.file)));
      if (can) {
        acts.append(rowButton('✕', 'Stop following and delete the file', 'rowbtn--del', () => {
          if (confirm('Stop following AS' + a.asn + '? ' + a.file + ' is deleted and the firewall will get "not found" for it.')) changeSources('Stop following AS' + a.asn, { op: 'asn-remove', asn: a.asn });
        }));
      }
      tr.append(fileCell(a.file), el('td', 'n', 'AS' + a.asn), note, el('td', null, (a.registry || '').toUpperCase()), el('td', 'n', String(a.count)),
        leftOutCell(a.skipped), el('td', null, a.last_ok ? fmtDate(a.last_ok) : 'never'), statusCell(a), acts);
      asn.appendChild(tr);
      if (a.error) {
        const why = document.createElement('tr');
        const td = el('td', 'why', a.error);
        td.colSpan = 9;
        why.appendChild(td);
        asn.appendChild(why);
      }
    });
    $('asnEmpty').hidden = d.asns.length > 0;
    $('asnMeta').textContent = d.asns.length + (d.asns.length === 1 ? ' AS number' : ' AS numbers');
    if (document.activeElement !== $('asnTime')) $('asnTime').value = d.asn_time;
    $('asnNote').textContent = 'Rebuilt every day by the first scheduled run at or after ' + d.asn_time + ' UTC' +
      (d.asn_last_run ? '; last rebuilt ' + fmtWhen(d.asn_last_run) : '') +
      '. The firewall fetches these at ' + feedUrl('as<number>.txt') + '.' + who;
    $('asnAdd').disabled = !can;
    $('asnTimeSave').disabled = !can;
    $('asnRebuild').disabled = !can || !d.asns.length;
  }

  async function loadSources() {
    const res = await loadSnapshot();
    src.data = (snapshot && snapshot.sources) || null;
    renderSources();
    const problem = res.ok || res.status === 404 ? '' : res.message;
    ['aggError', 'asnError'].forEach((id) => { $(id).textContent = problem; $(id).hidden = !problem; });
  }

  // Send one change to the imported or ASN feeds and show the new list when the workflow is done.
  function changeSources(title, payload, onApplied) {
    $('aggError').hidden = true;
    $('asnError').hidden = true;
    const request = Object.assign({ v: 1, action: 'source' }, payload);
    sendRequest('[EDL] ' + title, requestBody('**Action:** ' + title.replace(/[*_`\[\]<>|]/g, ' '), request), null,
      () => { loadSources(); if (onApplied) onApplied(); },
      ['Submitting request', 'Workflow authorizing and checking', 'Fetching and writing to storage', 'Done']);
  }

  function openSources(dialogId) {
    if (!token) { $('connectDialog').showModal(); snack('Connect GitHub to load the feed list.'); return; }
    renderSources();
    $(dialogId).showModal();
    loadSources();
  }

  function addImport() {
    const name = $('aggName').value.trim().toLowerCase(), url = $('aggUrl').value.trim();
    const problem = !/^[a-z0-9][a-z0-9-]{0,39}$/.test(name) ? 'The name may use lower-case letters, digits and hyphens (at most 40); my-feed becomes my-feed.txt.'
      : !/^https?:\/\/\S+$/.test(url) ? 'Give the address of the list, starting with https:// or http://.' : '';
    $('aggError').textContent = problem;
    $('aggError').hidden = !problem;
    if (problem) return;
    changeSources('Import ' + name + '.txt', { op: 'import-add', name, url, interval: Number($('aggInterval').value), screen: $('aggScreen').checked },
      () => { $('aggName').value = ''; $('aggUrl').value = ''; });
  }

  function addAsn() {
    const m = /^(?:as)?\s*(\d{1,10})$/i.exec($('asnNumber').value.trim());
    $('asnError').textContent = 'Give an AS number, such as AS64500.';
    $('asnError').hidden = !!m;
    if (!m) return;
    changeSources('Follow AS' + Number(m[1]), { op: 'asn-add', asn: Number(m[1]), label: $('asnLabel').value.trim(), screen: $('asnScreen').checked },
      () => { $('asnNumber').value = ''; $('asnLabel').value = ''; });
  }

  /* ---------- Views: Overview and Blocking ---------- */
  const VIEWS = { overview: 'viewOverview', blocking: 'viewBlocking' };
  let view = null;

  function showView(name) {
    if (!VIEWS[name]) name = 'overview';
    if (name === view) return;
    view = name;
    // Un-hiding a view restarts the cards' entrance animation (see app.css).
    Object.keys(VIEWS).forEach((k) => { $(VIEWS[k]).hidden = k !== name; });
    document.querySelectorAll('.btn--nav').forEach((b) => {
      if (b.dataset.view === name) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    if (location.hash.slice(1) !== name) history.replaceState(null, '', '#' + name);
    window.scrollTo(0, 0);
    if (name === 'overview') startOverview(); else stopOverview();
  }

  /* ---------- Overview ---------- */
  // There is no server to ask: the figures come from the snapshot the workflows publish
  // and the request list from the repository's issues. Both are read through the
  // connected account, the snapshot once a minute and the requests every 30 seconds,
  // and only while this view is on screen and the tab is visible. Nothing is stored.
  const ov = { timer: null, liveTimer: null, paused: false, data: null, issues: null, seen: null, run: null, runChecked: false };
  const fmtN = (n) => Number(n || 0).toLocaleString('en-US');

  function fmtSpan(seconds) {
    const s = Math.max(0, Math.round(seconds));
    if (s < 60) return s + 's';
    if (s < 3600) return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
    if (s < 86400) return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
    return Math.floor(s / 86400) + 'd ' + Math.floor((s % 86400) / 3600) + 'h';
  }

  function setNum(id, value) {
    const n = $(id);
    const text = String(value);
    if (n.textContent === text) return;
    const first = n.textContent === '–';
    n.textContent = text;
    if (first) return;
    n.classList.remove('is-bumped');
    void n.offsetWidth;            // restart the animation
    n.classList.add('is-bumped');
  }

  function spark(values, kind) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'spark spark--' + kind);
    svg.setAttribute('viewBox', '0 0 96 22');
    svg.setAttribute('preserveAspectRatio', 'none');
    const pts = values.filter((v) => v != null);
    if (pts.length < 2) return svg;
    const max = Math.max.apply(null, pts), min = Math.min.apply(null, pts);
    const line = document.createElementNS(ns, 'polyline');
    line.setAttribute('points', pts.map((v, i) => (i * 96 / (pts.length - 1)).toFixed(1) + ',' +
      (max === min ? 11 : 20 - (v - min) * 18 / (max - min)).toFixed(1)).join(' '));
    svg.appendChild(line);
    const t = document.createElementNS(ns, 'title');
    t.textContent = 'From ' + fmtN(pts[0]) + ' to ' + fmtN(pts[pts.length - 1]) + ' entries (lowest ' + fmtN(min) + ', highest ' + fmtN(max) + ')';
    svg.appendChild(t);
    return svg;
  }

  function pill(kind, text) { return el('span', 'pill pill--' + kind, text); }


  // One record per feed file, worked out from the snapshot's rows.
  function feedStats() {
    const s = snapshot || { feeds: {} };
    const now = Date.now(), day = now + 86400000;
    const listed = s.files || policy.feeds.reduce((out, f) => out.concat((f.targets || [null]).map((t) => (
      { file: f.id + (t ? t.id : '') + '.txt', kind: 'console', feed: f.id, target: t ? t.id : null }))), []);
    return listed.map((f) => {
      if (f.kind !== 'console') return Object.assign({ expires: false, trend: (s.trends || {})[f.file] }, f);
      const feed = policy.feeds.find((p) => p.id === f.feed) || { label: f.feed, ttl: false };
      const target = (feed.targets || []).find((t) => t.id === f.target);
      const rows = ((s.feeds || {})[f.feed] || []).filter((r) => !f.target || (r.directions || []).includes(f.target));
      const out = { file: f.file, kind: 'console', label: feed.label + (target ? ' · ' + target.label : ''), expires: !!feed.ttl,
        entries: rows.length, pending: 0, expired: 0, expiring_24h: 0, untracked: 0, next_expiry: null, updated: null, trend: (s.trends || {})[f.file] };
      rows.forEach((r) => {
        if (!r.tracked) out.untracked++;
        if (r.added_at && (!out.updated || r.added_at > out.updated)) out.updated = r.added_at;
        if (!feed.ttl || !r.expires_at) return;
        const at = new Date(r.expires_at).getTime();
        if (at <= now) { out.expired++; return; }
        out.pending++;
        if (at <= day) out.expiring_24h++;
        if (!out.next_expiry || r.expires_at < out.next_expiry) out.next_expiry = r.expires_at;
      });
      return out;
    });
  }

  function renderFeeds(feeds) {
    const body = $('ovFeeds');
    body.textContent = '';
    $('ovFetchHead').hidden = true;        // the storage account serves the feeds; the console never sees a fetch
    $('ovFetchByHead').hidden = true;
    const now = Date.now();
    feeds.forEach((f) => {
      const tr = document.createElement('tr');
      if (f.error) { tr.className = 'has-error'; tr.title = f.error; }
      const kind = el('td');
      kind.appendChild(pill(f.kind, { console: 'Console', imported: 'Imported', asn: 'ASN' }[f.kind] || f.kind));
      const pending = f.expires ? el('td', f.expired ? 'warnish' : 'n', fmtN(f.pending) + (f.expired ? ' · ' + fmtN(f.expired) + ' due' : '')) : el('td', 'dim', '—');
      if (f.expires) pending.title = fmtN(f.expiring_24h) + ' in the next 24 hours' + (f.untracked ? '; ' + fmtN(f.untracked) + ' added by hand never expire' : '');
      const next = el('td', null, f.next_expiry ? 'in ' + fmtSpan((new Date(f.next_expiry) - now) / 1000) : '');
      if (f.next_expiry) next.title = fmtWhen(f.next_expiry);
      const trend = el('td');
      trend.appendChild(spark(f.trend || [], f.kind));
      tr.append(fileCell(f.file, f.label), kind, el('td', 'n', fmtN(f.entries)), pending, next, el('td', null, f.updated ? fmtDate(f.updated) : ''), trend);
      body.appendChild(tr);
    });
    const problems = feeds.filter((f) => f.error).length;
    $('ovFeedsMeta').textContent = problems ? problems + (problems === 1 ? ' feed has' : ' feeds have') + ' a problem' : '';
    const hours = (snapshot && snapshot.trend_hours) || 0;
    $('ovFeedsNote').textContent = 'Pending expiration counts entries that will be removed when their block duration ends; the hourly workflow removes them. ' +
      'The trend is the number of entries over the last ' + (hours >= 48 ? Math.round(hours / 24) + ' days' : Math.max(1, Math.round(hours)) + ' hours') +
      ', stored whenever a count changes and at least every six hours. Times are UTC.';
  }

  function renderServer() {
    const dl = $('ovServer');
    dl.textContent = '';
    const row = (k, v) => { if (v == null || v === '') return; dl.append(el('dt', null, k), el('dd', null, String(v))); };
    row('Edition', 'GitHub Pages and Actions');
    row('Repository', policy.repo);
    row('This page', location.origin + location.pathname);
    row('Connected as', token ? (login ? '@' + login : 'a GitHub token') + (me.role ? ' · ' + me.role + ' access' : '') : 'not connected');
    row('Policy', 'version ' + policy.version + (policy.updated_by ? ', saved by ' + policy.updated_by + ' ' + fmtDate(policy.updated_at) : ''));
    row('Policy changes', me.need.policy === 'off' ? 'by commit only (the editor is switched off)' : 'by pull request, checked and merged automatically; needs write access');
    row('Snapshot last changed', snapshot ? fmtWhen(snapshot.generated_at) : '');
    if (ov.run) row('Last scheduled run', fmtWhen(ov.run.at) + ' · ' + ov.run.result);
    row('Expiry and feed refresh', 'every hour, by the scheduled workflow');
    row('Feeds served from', snapshot && snapshot.feed_base ? snapshot.feed_base : '');
    if (budget && budget.of) row('GitHub API budget', fmtN(budget.left) + ' of ' + fmtN(budget.of) + ' requests left this hour');
  }

  const OUTCOMES = { 'edl:applied': ['ok', 'Applied'], 'edl:edited': ['ok', 'Edited'], 'edl:purged': ['ok', 'Purged'],
    'edl:rejected': ['bad', 'Refused'], 'edl:denied': ['bad', 'Denied'] };

  function requestKind(title) {
    const t = title.replace(/^\[EDL\]\s*/, '');
    if (/^Policy\b/.test(t)) return ['pol', 'Policy'];
    if (/^(Import|Fetch|Stop importing)\b/.test(t)) return ['imported', 'Aggregator'];
    if (/^(Follow|Stop following|Rebuild|ASN)\b/.test(t)) return ['asn', 'ASN'];
    if (/^Edit\b/.test(t)) return ['console', 'Edit'];
    if (/^Purge\b/.test(t)) return ['console', 'Purge'];
    return ['console', 'Block'];
  }

  // The request list, the accounts behind it and the 24-hour bars: all from one list of issues.
  function renderLive() {
    const issues = ov.issues || [];
    const now = Date.now();
    const recent = issues.filter((i) => now - new Date(i.created_at) < 86400000);
    const people = new Map();
    issues.forEach((i) => { if (!people.has(i.user)) people.set(i.user, i); });       // newest first
    const active = new Set(recent.map((i) => i.user));
    if (login) active.add(login);

    setNum('tSessions', token ? fmtN(active.size) : '–');
    $('tSessionsSub').textContent = token ? 'sent a request in 24 hours, or connected here' : 'connect to see';
    const list = $('ovSessions');
    list.textContent = '';
    if (login) {
      const li = document.createElement('li');
      const mine = people.get(login);
      li.append(el('span', null, '@' + login), el('small', null, 'connected in this browser' + (me.role ? ' · ' + me.role : '') +
        (mine ? ' · last request ' + fmtSpan((now - new Date(mine.created_at)) / 1000) + ' ago' : '')));
      list.appendChild(li);
    }
    people.forEach((i, user) => {
      if (user === login) return;
      const li = document.createElement('li');
      li.append(el('span', null, '@' + user), el('small', null, 'last request ' + fmtSpan((now - new Date(i.created_at)) / 1000) + ' ago'));
      list.appendChild(li);
    });
    $('ovSessEmpty').hidden = list.children.length > 0;
    $('ovSessEmptyText').textContent = token ? 'No requests yet.' : 'Connect GitHub to see who has been using the console.';
    $('ovSessMeta').textContent = token ? fmtN(active.size) + (active.size === 1 ? ' account' : ' accounts') + ' in 24 hours' : '';
    $('ovSessNote').textContent = 'A page on GitHub Pages has no sessions of its own and never sees who opens it. This lists the account connected in this browser ' +
      'and the accounts behind the most recent requests. It is read from GitHub each time and nothing is stored.';

    // One bar per hour, oldest on the left.
    const svg = $('ovRate');
    svg.textContent = '';
    const bars = new Array(24).fill(0);
    recent.forEach((i) => { bars[23 - Math.min(23, Math.floor((now - new Date(i.created_at)) / 3600000))]++; });
    const max = Math.max(1, Math.max.apply(null, bars));
    bars.forEach((v, i) => {
      if (!v) return;
      const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      const h = Math.max(2, v * 22 / max);
      r.setAttribute('x', (i * 7.5).toFixed(2)); r.setAttribute('y', (24 - h).toFixed(2));
      r.setAttribute('width', '6.5'); r.setAttribute('height', h.toFixed(2));
      svg.appendChild(r);
    });
    const open = issues.filter((i) => i.state === 'open').length;
    setNum('tRate', token ? fmtN(recent.length) : '–');
    $('tRateSub').textContent = !token ? 'connect to see' : open ? fmtN(open) + ' being processed now' : 'none waiting';
    $('ovLiveMeta').textContent = token ? fmtN(recent.length) + ' in the last 24 hours' : '';
    $('ovLiveNote').textContent = 'Every change is a request that a workflow applies, so this is the console\'s traffic: who asked for what, and how it ended. ' +
      'Client IP addresses are not shown because GitHub Pages does not give them to the page; requests are listed by GitHub account instead. ' +
      'Fetches of the feeds by firewalls are served by the storage account and are not visible here.';

    if (ov.paused) return;
    const body = $('ovLive');
    body.textContent = '';
    issues.forEach((i) => {
      const tr = document.createElement('tr');
      if (ov.seen && !ov.seen.has(i.number + i.state)) tr.className = 'is-new';
      const kind = el('td');
      const k = requestKind(i.title);
      kind.appendChild(pill(k[0], k[1]));
      const what = el('td', 'path', i.title.replace(/^\[EDL\]\s*/, ''));
      what.title = i.title;
      const o = i.state === 'open' ? ['busy', 'Running'] : (i.labels.map((l) => OUTCOMES[l]).filter(Boolean)[0] || ['bad', 'Closed']);
      const outcome = el('td');
      outcome.appendChild(pill(o[0], o[1]));
      const link = el('td');
      const a = el('a', null, '#' + i.number);
      a.href = 'https://github.com/' + policy.repo + '/issues/' + i.number;
      a.target = '_blank'; a.rel = 'noopener';
      link.appendChild(a);
      const when = el('td', null, fmtSpan((now - new Date(i.created_at)) / 1000) + ' ago');
      when.title = fmtWhen(i.created_at);
      tr.append(when, el('td', null, '@' + i.user), kind, what, outcome,
        el('td', 'dim', i.closed_at ? fmtSpan((new Date(i.closed_at) - new Date(i.created_at)) / 1000) : ''), link);
      body.appendChild(tr);
    });
    ov.seen = new Set(issues.map((i) => i.number + i.state));
    $('ovLiveEmpty').hidden = issues.length > 0;
    $('ovLiveEmptyText').textContent = token ? 'No requests yet. They appear here as they arrive.' : 'Connect GitHub to see requests as they arrive.';
  }

  function renderOverview() {
    const feeds = feedStats();
    ov.data = feeds;
    const sum = (k) => feeds.reduce((n, f) => n + (f[k] || 0), 0);
    const have = !!snapshot;
    setNum('tFeeds', fmtN(feeds.length));
    const kinds = feeds.reduce((m, f) => { m[f.kind] = (m[f.kind] || 0) + 1; return m; }, {});
    $('tFeedsSub').textContent = [kinds.console ? kinds.console + ' console' : '', kinds.imported ? kinds.imported + ' imported' : '', kinds.asn ? kinds.asn + ' ASN' : ''].filter(Boolean).join(' · ');
    setNum('tEntries', have ? fmtN(sum('entries')) : '–');
    $('tEntriesSub').textContent = have ? 'across every feed' : '';
    setNum('tPending', have ? fmtN(sum('pending')) : '–');
    $('tPendingSub').textContent = !have ? '' : sum('expired') ? fmtN(sum('expired')) + ' due for removal on the next hourly run' : 'will be removed on time';
    setNum('tSoon', have ? fmtN(sum('expiring_24h')) : '–');
    const next = feeds.map((f) => f.next_expiry).filter(Boolean).sort()[0];
    $('tSoonSub').textContent = !have ? '' : next ? 'next in ' + fmtSpan((new Date(next) - Date.now()) / 1000) : 'nothing scheduled';
    renderFeeds(have ? feeds : []);
    renderServer();
  }

  async function loadOverview() {
    if (!token) {
      snapshot = null;
      $('ovMeta').textContent = 'Connect GitHub to load the overview';
      renderOverview(); renderLive();
      return;
    }
    const res = await loadSnapshot();
    if (!ov.runChecked || ov.run) await loadRun();
    renderOverview();
    $('ovMeta').textContent = res.ok ? 'Updated ' + new Date().toLocaleTimeString('en-GB')
      : res.status === 404 ? 'No snapshot yet: it appears after the first request or hourly run' : res.message;
  }

  // The last scheduled run. Needs Actions: Read-only on the token, which is optional:
  // without it the row is simply left out, and the page stops asking.
  async function loadRun() {
    ov.runChecked = true;
    try {
      const res = await api('/repos/' + policy.repo + '/actions/workflows/edl-prune.yml/runs?per_page=1');
      if (!res.ok) { ov.run = null; return; }
      const run = ((await res.json()).workflow_runs || [])[0];
      ov.run = run ? { at: run.run_started_at || run.created_at, result: run.conclusion || run.status } : null;
    } catch (e) { /* keep what we have */ }
  }

  async function loadLive() {
    if (!token) return;
    try {
      const res = await api('/repos/' + policy.repo + '/issues?state=all&per_page=50&sort=created&direction=desc');
      if (!res.ok) return;
      ov.issues = (await res.json()).filter((i) => !i.pull_request && /^\[EDL\]/.test(i.title || '')).map((i) => ({
        number: i.number, title: String(i.title).slice(0, 160), user: (i.user || {}).login || 'unknown', state: i.state,
        created_at: i.created_at, closed_at: i.closed_at, labels: (i.labels || []).map((l) => l.name) }));
    } catch (e) { return; }
    renderLive();
    renderServer();
  }

  function stopOverview() {
    clearInterval(ov.timer); clearInterval(ov.liveTimer);
    ov.timer = ov.liveTimer = null;
  }

  function startOverview() {
    stopOverview();
    if (document.hidden || !policy) return;
    loadOverview();
    renderLive();
    loadLive();
    if (!token) return;
    ov.timer = setInterval(loadOverview, 60000);
    ov.liveTimer = setInterval(loadLive, 30000);
  }

  function togglePause() {
    ov.paused = !ov.paused;
    $('ovPause').textContent = ov.paused ? 'Resume' : 'Pause';
    $('ovLiveDot').classList.toggle('is-paused', ov.paused);
    if (!ov.paused) renderLive();
  }

  /* ---------- Policy: applying it to the page ---------- */
  function applyPolicy(p) {
    const keep = policy ? { feed: $('feed').value, ttl: $('ttl').value, category: $('category').value, source: $('source').value } : {};
    policy = p;
    validator = EDLValidate.createValidator(policy);
    const status = $('policyStatus');
    status.classList.remove('is-bad');
    status.classList.add('is-ok');
    $('policyStatusText').textContent = 'Policy v' + policy.version + ' active';
    $('policyStatusEditText').textContent = 'Edit policy v' + policy.version;
    status.title = policy.updated_by ? 'Version ' + policy.version + ', saved by ' + policy.updated_by + ' ' + fmtWhen(policy.updated_at) : 'Version ' + policy.version;
    enhanceSelect($('feed'), policy.feeds.map((f) => ({ value: f.id, label: f.label, hint: f.hint }))).choose(keep.feed);
    enhanceSelect($('ttl'), policy.ttl_hours.map((t) => ({ value: String(t.hours), label: t.label })))
      .choose(policy.ttl_hours.some((t) => String(t.hours) === keep.ttl) ? keep.ttl : policy.default_ttl_hours);
    enhanceSelect($('category'), policy.categories.map((c) => ({ value: c.id, label: c.label }))).choose(keep.category);
    enhanceSelect($('source'), policy.sources.map((s) => ({ value: s.id, label: s.label }))).choose(keep.source);
    $('purgeFeeds').textContent = policy.feeds.filter((f) => f.ttl).map((f) => f.label).join(', ');
    $('policy').textContent = '';
    renderPolicy();
    $('targets').dataset.feed = '';
    onFeedChange();
    runValidation();
    $('repoName').textContent = policy.repo;
  }

  // The policy as it is in the repository now. The published page can be a build behind
  // after a save; the connected account reads the file itself.
  async function refreshPolicy() {
    const res = await repoJson('docs/policy.json', '');
    if (!res.ok || !res.data || !Array.isArray(res.data.feeds)) return null;
    if (res.data.repo !== policy.repo) return null;        // not this console's policy
    if (res.data.version !== policy.version) {
      try { applyPolicy(res.data); } catch (e) { return null; }
    }
    return res.data;
  }

  /* ---------- Policy editor ---------- */
  // A table per part of the policy, edited in place like the IOC viewer. Nothing is
  // sent until Save: that opens a pull request which the policy workflow checks, merges as
  // the next version of docs/policy.json and keeps in the history on the edl-state branch.
  const pe = { tab: 'protected', draft: null, orig: null, history: [], filter: '' };
  const idCols = [{ f: 'id', h: 'Short name (stored with each request)', c: 'cell--m' }, { f: 'label', h: 'Shown as', c: 'cell--l' }];
  const PTABS = [
    { id: 'protected', label: 'Never-block list', key: 'protected', blank: () => ({ group: 'Other', cidr: '', label: '' }),
      cols: [{ f: 'cidr', h: 'Address or range', c: 'cell--s' }, { f: 'label', h: 'What it is', c: 'cell--l' }, { f: 'group', h: 'Group', c: 'cell--m' }],
      note: 'Requests that touch any of these are refused. Enter one address or CIDR range per row.' },
    { id: 'limits', label: 'Limits', form: true, note: 'How much one request may block.' },
    { id: 'ttl', label: 'Durations', key: 'ttl_hours', blank: () => ({ hours: '', label: '' }),
      cols: [{ f: 'hours', h: 'Hours', c: 'cell--s', num: true }, { f: 'label', h: 'Shown as', c: 'cell--l' }],
      note: 'The block durations offered on the request form.' },
    { id: 'categories', label: 'Categories', key: 'categories', blank: () => ({ id: '', label: '' }), cols: idCols, note: 'The threat categories offered on the request form.' },
    { id: 'sources', label: 'Sources', key: 'sources', blank: () => ({ id: '', label: '' }), cols: idCols, note: 'The detection sources offered on the request form.' },
    { id: 'feeds', label: 'Feeds', key: 'feeds', fixed: true,
      cols: [{ f: 'id', h: 'Feed', ro: true }, { f: 'label', h: 'Name', c: 'cell--m' }, { f: 'hint', h: 'Description', c: 'cell--l' },
        { f: 'exempt', h: 'Never-block ranges allowed in this feed', c: 'cell--m', list: true },
        { f: 'override', h: 'Ranges one request may override', c: 'cell--m', list: true }],
      note: 'Feeds can be renamed here. A range allowed in a feed, or one that a request may override there with the one-time override, must match a never-block row exactly; separate several with commas.' },
    { id: 'options', label: 'Options', fixed: true, dirtyKey: 'feeds',
      rows: (d) => d.feeds.reduce((out, f) => out.concat((f.targets || []).filter((t) => t.optional)), []),
      cols: [{ f: 'id', h: 'Option', ro: true }, { f: 'label', h: 'Checkbox name', c: 'cell--m' }, { f: 'help', h: 'Help text shown beside it', c: 'cell--l' }],
      note: 'Extra checkboxes on the request form. The help text appears when the pointer rests on the ? beside the checkbox.' },
    { id: 'history', label: 'Versions', history: true, note: 'Every saved version is kept. Loading one puts it in the editor; it becomes active when you save.' },
  ];
  const copy = (o) => JSON.parse(JSON.stringify(o));
  const peDirty = () => JSON.stringify(pe.draft) !== JSON.stringify(pe.orig);

  function peTabs() {
    const tabs = $('polTabs');
    tabs.textContent = '';
    PTABS.forEach((t) => {
      const b = el('button', 'tab', t.label);
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(t.id === pe.tab));
      const n = t.rows ? t.rows(pe.draft).length : t.key ? pe.draft[t.key].length : t.history ? pe.history.length : null;
      if (n != null) b.appendChild(el('small', null, String(n)));
      if (t.key && JSON.stringify(pe.draft[t.key]) !== JSON.stringify(pe.orig[t.key])) b.classList.add('is-dirty');
      if (t.rows && JSON.stringify(t.rows(pe.draft)) !== JSON.stringify(t.rows(pe.orig))) b.classList.add('is-dirty');
      if (t.form && ['max_entries', 'max_reason_length', 'allow_ipv6', 'min_prefix', 'default_ttl_hours'].some((k) => JSON.stringify(pe.draft[k]) !== JSON.stringify(pe.orig[k]))) b.classList.add('is-dirty');
      b.addEventListener('click', () => { pe.tab = t.id; pe.filter = ''; $('polFilter').value = ''; renderEditor(); });
      tabs.appendChild(b);
    });
  }

  function peFooter() {
    const dirty = peDirty();
    $('polSave').disabled = !dirty;
    $('polDiscard').disabled = !dirty;
    $('polChanges').textContent = dirty ? 'Unsaved changes · saving makes version ' + (pe.orig.version + 1) : '';
    $('polDlgMeta').textContent = 'Version ' + pe.orig.version + ' is active' + (pe.orig.updated_by ? ' · saved by ' + pe.orig.updated_by + ' ' + fmtDate(pe.orig.updated_at) : '');
  }

  function peChanged() { peTabs(); peFooter(); }

  function renderEditor() {
    const tab = PTABS.find((t) => t.id === pe.tab);
    const head = $('polHead'), body = $('polBody');
    head.textContent = ''; body.textContent = '';
    $('polError').hidden = true;
    $('polForm').hidden = !tab.form;
    $('polAdd').hidden = !tab.key || !!tab.fixed;
    $('polFilter').hidden = !tab.key && !tab.rows;
    $('polNote').textContent = tab.note;
    $('polEmpty').hidden = true;
    peChanged();
    if (tab.form) {
      const d = pe.draft;
      $('polV4').value = d.min_prefix.v4; $('polV6').value = d.min_prefix.v6;
      $('polMax').value = d.max_entries; $('polReason').value = d.max_reason_length; $('polV6On').checked = !!d.allow_ipv6;
      const sel = $('polDefault');
      sel.textContent = '';
      d.ttl_hours.forEach((t) => { const o = el('option', null, t.label || t.hours + ' hours'); o.value = String(t.hours); sel.appendChild(o); });
      sel.value = String(d.default_ttl_hours);
      return;
    }
    const hr = document.createElement('tr');
    if (tab.history) {
      ['Version', 'Saved by', 'Saved (UTC)', ''].forEach((h) => hr.appendChild(el('th', null, h)));
      head.appendChild(hr);
      pe.history.forEach((h) => {
        const tr = document.createElement('tr');
        const act = el('td', 'act');
        if (h.version === pe.orig.version) act.appendChild(pill('ok', 'Active'));
        else {
          const b = el('button', 'linkbtn', 'Load into editor');
          b.type = 'button';
          b.addEventListener('click', () => loadVersion(h.version));
          act.appendChild(b);
        }
        tr.append(el('td', 'ro', 'Version ' + h.version), el('td', 'ro', h.saved_by || ''), el('td', null, h.saved_at ? fmtDate(h.saved_at) : ''), act);
        body.appendChild(tr);
      });
      $('polEmpty').hidden = pe.history.length > 0;
      $('polEmptyText').textContent = 'No earlier versions yet. The first save keeps the policy the console came with as version ' + pe.orig.version + '.';
      return;
    }
    hr.appendChild(el('th', null, '#'));
    tab.cols.forEach((c) => hr.appendChild(el('th', null, c.h)));
    hr.appendChild(el('th', null, ''));
    head.appendChild(hr);
    const rows = tab.rows ? tab.rows(pe.draft) : pe.draft[tab.key];
    const q = pe.filter.trim().toLowerCase();
    const seen = {};
    rows.forEach((r) => { const k = String(r[tab.cols[0].f]).trim().toLowerCase(); seen[k] = (seen[k] || 0) + 1; });
    let shown = 0;
    rows.forEach((row, i) => {
      if (q && !tab.cols.some((c) => String(row[c.f] == null ? '' : row[c.f]).toLowerCase().includes(q))) return;
      shown++;
      const tr = document.createElement('tr');
      tr.appendChild(el('td', 'num', String(i + 1)));
      tab.cols.forEach((c, ci) => {
        if (c.ro) { tr.appendChild(el('td', 'ro', row[c.f])); return; }
        const td = el('td', 'cell ' + (c.c || ''));
        const input = document.createElement('input');
        input.type = 'text';
        input.spellcheck = false;
        input.autocomplete = 'off';
        input.setAttribute('aria-label', c.h);
        input.value = c.list ? (row[c.f] || []).join(', ') : row[c.f] == null ? '' : row[c.f];
        const mark = () => {
          const v = String(row[c.f] == null ? '' : row[c.f]).trim();
          const first = ci === 0 && !c.list;
          td.classList.toggle('is-invalid', !!((!c.list && c.f !== 'group' && c.f !== 'hint' && c.f !== 'help' && !v) || (first && seen[v.toLowerCase()] > 1) || (c.num && !/^\d+$/.test(v))));
        };
        input.addEventListener('input', () => {
          const v = input.value;
          if (c.list) { const parts = v.split(/[\s,]+/).filter(Boolean); if (parts.length) row[c.f] = parts; else delete row[c.f]; }
          else row[c.f] = c.num && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v;
          mark();
          peChanged();
        });
        mark();
        td.appendChild(input);
        tr.appendChild(td);
      });
      const act = el('td', 'act');
      if (!tab.fixed) {
        const del = el('button', 'rowbtn', '✕');
        del.type = 'button';
        del.title = 'Remove this row';
        del.setAttribute('aria-label', 'Remove this row');
        del.addEventListener('click', () => { rows.splice(i, 1); renderEditor(); });
        act.appendChild(del);
      }
      tr.appendChild(act);
      body.appendChild(tr);
    });
    $('polEmpty').hidden = shown > 0;
    $('polEmptyText').textContent = q ? 'No rows match the filter.' : 'No rows.';
  }

  async function loadVersion(n) {
    const res = await repoJson('policy-history/v' + String(n).padStart(6, '0') + '.json', 'edl-state');
    if (!res.ok || !res.data.policy) { snack('Could not load version ' + n + '.'); return; }
    const old = res.data.policy;
    // Which feeds exist cannot change, so the current feeds keep their place and take the old names.
    const feeds = pe.orig.feeds.map((f) => Object.assign(copy(f), (old.feeds || []).filter((o) => o.id === f.id).map((o) => {
      const part = { label: o.label, hint: o.hint || '' };
      if (o.exempt) part.exempt = o.exempt;
      part.override = o.override || [];
      // An optional list keeps its place; it takes the old name and help text.
      if (f.targets) part.targets = f.targets.map((t) => {
        const was = (o.targets || []).find((x) => x.id === t.id);
        return t.optional && was ? Object.assign(copy(t), { label: was.label, help: was.help || '' }) : copy(t);
      });
      return part;
    })[0] || {}));
    pe.draft = Object.assign(copy(pe.orig), copy(old), { feeds, version: pe.orig.version, updated_at: pe.orig.updated_at, updated_by: pe.orig.updated_by,
      repo: pe.orig.repo, marker: pe.orig.marker });
    if (!pe.orig.updated_at) { delete pe.draft.updated_at; delete pe.draft.updated_by; }
    pe.tab = 'protected';
    renderEditor();
    snack('Version ' + n + ' is in the editor. Save to make it the active policy.');
  }

  async function loadHistory() {
    const res = await repoJson('policy-history/index.json', 'edl-state');
    pe.history = res.ok && Array.isArray(res.data) ? res.data : [];
  }

  async function openPolicyEditor() {
    if (!token) { $('connectDialog').showModal(); snack('Connect GitHub to edit the policy.'); return; }
    if (!me.can.policy) { snack('The policy editor is switched off in access.json.'); return; }
    const current = await refreshPolicy();
    if (!current) { snack('Could not load the policy from the repository; the token needs Contents: Read-only.'); return; }
    await loadHistory();
    pe.orig = copy(current);
    pe.draft = copy(pe.orig);
    pe.tab = 'protected'; pe.filter = ''; $('polFilter').value = '';
    renderEditor();
    if (!$('polDialog').open) $('polDialog').showModal();
  }

  // A save is a pull request: a branch off the default branch, the next version of
  // docs/policy.json committed to it, and a pull request the policy workflow checks, merges
  // and closes (or closes with the reason). The page only follows it.
  const b64 = (text) => { let bin = ''; new TextEncoder().encode(text).forEach((c) => { bin += String.fromCharCode(c); }); return btoa(bin); };

  async function savePolicy() {
    $('polError').hidden = true;
    const base = pe.orig.version;
    const next = base + 1;
    const repo = '/repos/' + policy.repo;
    const doc = Object.assign(copy(pe.draft), { version: next, updated_by: login || '', updated_at: new Date().toISOString().replace(/\.\d+Z$/, 'Z') });
    const steps = ['Creating a branch', 'Opening the pull request', 'Workflow checking the policy', 'Merging', 'Done'];
    const result = $('progressResult');
    const link = $('progressLink');
    result.hidden = true; result.classList.remove('is-bad'); link.hidden = true;
    $('progressTitle').textContent = 'Policy · version ' + next;
    progress(steps, 0);
    $('progressDialog').showModal();
    const fail = (i, msg) => { progress(steps, i, true); result.textContent = msg; result.classList.add('is-bad'); result.hidden = false; };
    const needs = ' The token needs Contents: Read and write and Pull requests: Read and write, and the account needs write access to ' + policy.repo + '.';
    const json = async (path, opts) => { const res = await api(path, opts); return { ok: res.ok, status: res.status, data: res.ok ? await res.json() : null }; };

    let branch = '';
    let pr;
    try {
      const info = await json(repo);
      const head = info.ok ? await json(repo + '/git/ref/heads/' + encodeURIComponent(info.data.default_branch)) : info;
      if (!head.ok) { fail(0, 'Could not read the default branch (HTTP ' + head.status + ').'); return; }
      const name = 'edl-policy/v' + next + '-' + (login || 'console').replace(/[^A-Za-z0-9-]/g, '') + '-' + Date.now().toString(36);
      const made = await json(repo + '/git/refs', { method: 'POST', body: { ref: 'refs/heads/' + name, sha: head.data.object.sha } });
      if (!made.ok) { fail(0, 'GitHub refused the branch (HTTP ' + made.status + ').' + needs); return; }
      branch = name;
      const file = await json(repo + '/contents/docs/policy.json?ref=' + encodeURIComponent(branch));
      const put = file.ok ? await json(repo + '/contents/docs/policy.json', { method: 'PUT', body: {
        message: 'Policy version ' + next, content: b64(JSON.stringify(doc, null, 1) + '\n'), branch, sha: file.data.sha } }) : file;
      if (!put.ok) throw new Error('GitHub refused the commit (HTTP ' + put.status + ').' + needs);
      progress(steps, 1);
      const opened = await json(repo + '/pulls', { method: 'POST', body: {
        title: '[EDL] Policy · version ' + next, head: branch, base: info.data.default_branch,
        body: 'Saved from the EDL Feed Console policy editor' + (login ? ' by @' + login : '') + '. Replaces version ' + base +
          '.\n\nThe policy workflow checks this change and merges it, or closes it with the reason. Nothing needs doing here.' } });
      if (!opened.ok) throw new Error('GitHub refused the pull request (HTTP ' + opened.status + ').' + needs);
      pr = opened.data;
    } catch (e) {
      // Nothing was opened: leave no branch behind.
      if (branch) api(repo + '/git/refs/heads/' + branch, { method: 'DELETE' }).catch(() => {});
      fail(branch ? 1 : 0, e.message && /GitHub refused/.test(e.message) ? e.message : 'Could not reach api.github.com.');
      return;
    }
    link.href = pr.html_url; link.hidden = false;
    progress(steps, 2);

    const started = Date.now();
    let closed = null;
    while (Date.now() - started < 12 * 60 * 1000) {
      await sleep(4000);
      try {
        const cur = await json(repo + '/pulls/' + pr.number);
        if (cur.ok && cur.data.state === 'closed') { closed = cur.data; break; }
      } catch (e) { /* transient; keep polling */ }
    }
    if (!closed) { fail(2, 'No result after 12 minutes. Open the pull request to see the workflow run; if there is none, see EDL-SETUP.md.'); return; }

    let comment = '';
    for (let i = 0; i < 3 && !comment; i++) {      // the workflow comments just after it merges
      try {
        const all = await json(repo + '/issues/' + pr.number + '/comments?per_page=100');
        if (all.ok && all.data.length) comment = all.data[all.data.length - 1].body;
      } catch (e) { /* show the outcome without the detail */ }
      if (!comment) await sleep(2000);
    }
    const text = comment.replace(/^#+\s*/gm, '').replace(/\*\*/g, '').replace(/```/g, '').replace(/`/g, '').replace(/\n{3,}/g, '\n\n').trim();
    if (!closed.merged) { fail(2, text || 'The pull request was closed without being merged. The policy was not changed.'); return; }
    progress(steps, 3);

    // The version on the header button and the request form follow at once.
    let now = await refreshPolicy();
    for (let i = 0; i < 5 && (!now || now.version === base); i++) { await sleep(2000); now = await refreshPolicy(); }
    progress(steps, steps.length);
    result.textContent = text || 'Policy version ' + next + ' is active.';
    result.hidden = false;
    if (!now || now.version === base) { snack('Saved. Reload the page in a moment to see the new version.'); return; }
    pe.orig = copy(now);
    pe.draft = copy(pe.orig);
    await loadHistory();
    renderEditor();
    snack('Policy version ' + now.version + ' is active.');
    if (view === 'overview') renderServer();
  }

  function closePolicyEditor() {
    if (peDirty() && !confirm('Close without saving? Your changes to the policy will be lost.')) return;
    $('polDialog').close();
  }

  /* ---------- Boot ---------- */
  async function init() {
    const status = $('policyStatus');
    let loaded;
    try {
      const res = await fetch('policy.json', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      loaded = await res.json();
      validator = EDLValidate.createValidator(loaded);
    } catch (e) {
      status.classList.add('is-bad');
      $('policyStatusText').textContent = 'Policy failed to load';
      snack('Could not load the never-block policy; submissions are disabled.');
      return;
    }

    $('feed').addEventListener('change', onFeedChange);
    $('ttl').addEventListener('change', onTtlChange);
    $('ips').addEventListener('input', runValidation);
    $('overrideBox').addEventListener('change', () => {
      armedFor = $('overrideBox').checked ? $('feed').value + '|' + EDLValidate.tokenize($('ips').value).join(' ') : null;
      runValidation();
    });
    $('reason').addEventListener('input', updateSubmit);
    $('permConfirm').addEventListener('change', updateSubmit);
    $('stripBtn').addEventListener('click', stripRejected);
    $('clearBtn').addEventListener('click', clearAll);
    $('reviewBtn').addEventListener('click', review);
    $('dlgCancel').addEventListener('click', () => $('reviewDialog').close());
    $('dlgCopy').addEventListener('click', copyRequest);
    $('dlgSubmit').addEventListener('click', submit);
    $('purgeBtn').addEventListener('click', () => $('purgeDialog').showModal());
    $('purgeCancel').addEventListener('click', () => $('purgeDialog').close());
    $('purgeSubmit').addEventListener('click', purge);

    $('progressClose').addEventListener('click', () => $('progressDialog').close());

    $('connectBtn').addEventListener('click', () => $('connectDialog').showModal());
    $('ovConnect').addEventListener('click', () => $('connectDialog').showModal());
    $('connectCancel').addEventListener('click', () => $('connectDialog').close());
    $('connectSave').addEventListener('click', connect);
    $('tokenInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') connect(); });
    $('disconnectBtn').addEventListener('click', disconnect);

    $('aggBtn').addEventListener('click', () => openSources('aggDialog'));
    $('asnBtn').addEventListener('click', () => openSources('asnDialog'));
    $('aggClose').addEventListener('click', () => $('aggDialog').close());
    $('asnClose').addEventListener('click', () => $('asnDialog').close());
    $('aggRefresh').addEventListener('click', loadSources);
    $('asnRefresh').addEventListener('click', loadSources);
    $('aggAdd').addEventListener('click', addImport);
    $('asnAdd').addEventListener('click', addAsn);
    $('aggUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') addImport(); });
    $('asnNumber').addEventListener('keydown', (e) => { if (e.key === 'Enter') addAsn(); });
    $('asnRebuild').addEventListener('click', () => changeSources('Rebuild every ASN feed', { op: 'asn-refresh' }));
    $('asnTimeSave').addEventListener('click', () => {
      const time = $('asnTime').value;
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) { $('asnError').textContent = 'Give the time as HH:MM, for example 00:00.'; $('asnError').hidden = false; return; }
      changeSources('ASN feeds daily at ' + time + ' UTC', { op: 'asn-time', time });
    });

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
    document.querySelectorAll('.btn--nav').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
    window.addEventListener('hashchange', () => showView(location.hash.slice(1)));
    document.addEventListener('visibilitychange', () => { if (document.hidden) stopOverview(); else if (view === 'overview') startOverview(); });
    $('ovPause').addEventListener('click', togglePause);
    $('ovRefresh').addEventListener('click', () => { if (token) { loadOverview(); loadLive(); } else $('connectDialog').showModal(); });

    $('policyStatus').addEventListener('click', openPolicyEditor);
    $('polEditBtn').addEventListener('click', openPolicyEditor);
    $('polClose').addEventListener('click', closePolicyEditor);
    $('polDialog').addEventListener('cancel', (e) => { if (peDirty()) { e.preventDefault(); closePolicyEditor(); } });
    $('polSave').addEventListener('click', savePolicy);
    $('polDiscard').addEventListener('click', () => { pe.draft = copy(pe.orig); renderEditor(); });
    $('polFilter').addEventListener('input', (e) => { pe.filter = e.target.value; renderEditor(); });
    $('polAdd').addEventListener('click', () => {
      const tab = PTABS.find((t) => t.id === pe.tab);
      pe.filter = ''; $('polFilter').value = '';
      pe.draft[tab.key].push(tab.blank());
      renderEditor();
      const input = $('polBody').querySelector('tr:last-child input');
      if (input) { input.scrollIntoView({ block: 'nearest' }); input.focus(); }
    });
    const num = (id, set) => $(id).addEventListener('input', () => { const v = $(id).value.trim(); set(/^\d+$/.test(v) ? Number(v) : v); peChanged(); });
    num('polV4', (v) => { pe.draft.min_prefix.v4 = v; });
    num('polV6', (v) => { pe.draft.min_prefix.v6 = v; });
    num('polMax', (v) => { pe.draft.max_entries = v; });
    num('polReason', (v) => { pe.draft.max_reason_length = v; });
    $('polDefault').addEventListener('change', () => { pe.draft.default_ttl_hours = Number($('polDefault').value); peChanged(); });
    $('polV6On').addEventListener('change', () => { pe.draft.allow_ipv6 = $('polV6On').checked; peChanged(); });

    applyPolicy(loaded);
    $('logLink').href = 'https://github.com/' + policy.repo + '/issues?q=' + encodeURIComponent('is:issue in:title "[EDL]"');
    // Opens GitHub's token form with the owner and permissions already chosen.
    $('tokenLink').href = 'https://github.com/settings/personal-access-tokens/new?name=' +
      encodeURIComponent('EDL Feed Console') + '&target_name=' + encodeURIComponent(policy.repo.split('/')[0]) +
      '&description=' + encodeURIComponent('Submit EDL requests and read the feed snapshot') +
      '&issues=write&contents=read&actions=read';
    $('tokenOwner').textContent = policy.repo.split('/')[0];
    $('tokenRepo').textContent = policy.repo.split('/')[1];
    ['connectBtn', 'viewerBtn', 'aggBtn', 'asnBtn', 'purgeBtn'].forEach((id) => { $(id).disabled = false; });
    showConnection();
    showAccess();
    showView(location.hash.slice(1) || 'overview');
    restoreConnection();
  }

  init();
})();
