/* ════════════════════════════════════════════════════
   OpenVibe.Network — admin panel, Admin → Routes: the New route and Edit forms (plan routes 12-22, after R5). The hosts
   and ports a route may reach, how it connects, which location goes first (with a weight for each location when the
   pool is shared by weight), what happens when none can carry it, its limits, Carries sign-ins and On. It sends the
   whole route (network.route-manage-request@1) with PUT /api/v1/admin/routes/:name: a new one without a revision, an
   edit with the revision the page read, so a change someone else made first is refused (412), never written over.
   A pause stays as it is: only Resume on the route's card lifts it. Classic script beside routes.js (RT, rtPath,
   rtWords, loadRoutes); uses core.js's api(), esc() and toast().
   ════════════════════════════════════════════════════ */
const RF_HOST = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const RF_NAME = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const RF_GB = 1e9;
const RF_KIND = [['tunnel', 'Tunnel', 'The site keeps the connection; the location only carries it.'],
    ['connector', 'Connector', 'A worker at the location holds the connection and hands OpenVibe what comes in.']];
const RF_STRATEGY = [['failover', 'In order', 'The next one only when one breaks.'], ['rolling', 'Takes turns', 'Moves to the next one on a schedule.'],
    ['nearest', 'Fastest first', 'The one that connected quickest lately.'], ['sticky', 'Same one per key', 'One channel or account keeps one location.'],
    ['spread', 'Shared by weight', 'Connections are shared out by each location\u2019s weight.']];
const RF_NONE = [['direct', 'Straight from the site', 'The site connects from its own server.'], ['wait', 'The site waits', 'It asks again in 30 seconds.']];

const rfEl = (form, n) => form.querySelector(`[name="${n}"]`);
const rfChoices = (name, list, on, desc) => `<div class="ov-choices" role="radiogroup">${list.map(([v, title, d]) => `<label class="ov-choice"><input type="radio" name="${name}" value="${v}"${v === on ? ' checked' : ''}>
    <span class="ov-choice-body"><span class="ov-choice-title">${esc(title)}</span><span class="ov-choice-desc">${esc(d || desc[v] || '')}</span></span></label>`).join('')}</div>`;
const rfHostRow = (a = { host: '', ports: [] }) => `<li class="rt-host"><label class="rt-part"><span>Host</span><input class="ov-input" name="host" placeholder="relay.example" autocomplete="off" spellcheck="false" value="${esc(a.host)}"></label>
    <label class="rt-part"><span>Ports</span><input class="ov-input" name="ports" placeholder="443" inputmode="numeric" autocomplete="off" value="${esc(a.ports.join(', '))}"></label>
    <button type="button" class="rt-step" data-rt-act="host-del" aria-label="Remove this host"><i data-ov-icon="trash" aria-hidden="true"></i></button></li>`;

/** The form for a new route (r is null) or for r as the page read it. */
function rtFormHtml(r) {
    const v = r || { title: '', allow: [{ host: '', ports: [443] }], kind: 'tunnel', strategy: 'failover', when_none: 'direct', official_only: false, caps: {}, enabled: false, locations: [] };
    const caps = v.caps || {}, inPool = new Map(v.locations.map((l) => [l.id, l]));
    const locs = [...v.locations.map((l) => l.id), ...RT.locations.map((l) => l.id).filter((id) => !inPool.has(id))];
    const rows = locs.map((id) => {
        const l = RT.locations.find((x) => x.id === id) || {}, p = inPool.get(id);
        return `<li class="rt-pick"><label class="rt-switch"><input type="checkbox" role="switch" name="loc" value="${esc(id)}"${p ? ' checked' : ''}>
            <span class="rt-loc"><b>${esc(id)}</b><small>${esc([RT_LABEL[l.label] || l.label, l.region].filter(Boolean).join(' \u00b7 '))}</small></span></label>
            <label class="rt-weight" data-rt-spread${v.strategy === 'spread' ? '' : ' hidden'}><span>Weight</span><input class="ov-input" type="number" name="weight" data-rt-weight="${esc(id)}"
            min="1" max="1000" step="1" inputmode="numeric" aria-label="Weight of ${esc(id)}" value="${esc((p && p.weight) || 1)}"></label></li>`;
    }).join('');
    const key = r ? r.name : '+';
    return `<form class="card rt-form" data-rt-form="${esc(key)}" novalidate>
        <h3><i data-ov-icon="${r ? 'pencil' : 'plus'}" aria-hidden="true"></i> ${r ? `Change ${esc(r.title)}` : 'New route'}</h3>
        <div class="rt-form-grid"><div class="ov-field"><label for="rf-title-${esc(key)}">Title</label><input class="ov-input" id="rf-title-${esc(key)}" name="title" maxlength="80" value="${esc(v.title)}"></div>
        ${r ? `<div class="ov-field"><span class="ov-field-label">Name</span><code class="rt-name">${esc(r.name)}</code><p class="ov-field-hint">A route keeps its name.</p></div>`
        : `<div class="ov-field"><label for="rf-name">Name</label><input class="ov-input" id="rf-name" name="name" maxlength="64" placeholder="chat.relay" autocomplete="off" spellcheck="false">
            <p class="ov-field-hint">Small letters, digits, dots and dashes. It cannot change later.</p></div>`}</div>
        <fieldset class="rt-fs"><legend>Hosts it may connect to</legend><p class="ov-field-hint">A host, or *. and a domain for every host below it. Never an address. Ports with commas between them.</p>
            <ul class="rt-hosts">${v.allow.map(rfHostRow).join('')}</ul>
            <button type="button" class="btn btn-sm" data-rt-act="host-add"><i data-ov-icon="plus" aria-hidden="true"></i> Add a host</button></fieldset>
        <fieldset class="rt-fs"><legend>How it connects</legend>${rfChoices('kind', RF_KIND, v.kind, {})}</fieldset>
        <fieldset class="rt-fs"><legend>Which location goes first</legend>${rfChoices('strategy', RF_STRATEGY, v.strategy, {})}
            <div class="ov-field rt-roll" data-rt-rolling${v.strategy === 'rolling' ? '' : ' hidden'}><label for="rf-roll-${esc(key)}">Minutes before it moves on</label>
            <input class="ov-input" id="rf-roll-${esc(key)}" name="roll_minutes" type="number" min="1" max="1440" step="1" inputmode="numeric" placeholder="30" value="${esc(v.roll_minutes || '')}"></div></fieldset>
        <fieldset class="rt-fs"><legend>Locations</legend><p class="ov-field-hint">Switched-on ones are used, in this order. After saving, drag them on the route to change it.</p>
            <p class="ov-field-hint" data-rt-spread${v.strategy === 'spread' ? '' : ' hidden'}>A location with weight 3 gets three times the connections of one with weight 1.</p>
            ${rows ? `<ul class="rt-picks">${rows}</ul>` : '<p class="rt-note">No locations yet, so a site connects as "When none can carry it" says.</p>'}</fieldset>
        <fieldset class="rt-fs"><legend>When none can carry it</legend>${rfChoices('when_none', RF_NONE, v.when_none, {})}</fieldset>
        <fieldset class="rt-fs"><legend>Limits</legend><div class="rt-form-grid">
            <div class="ov-field"><label for="rf-conn-${esc(key)}">Connections at once</label><input class="ov-input" id="rf-conn-${esc(key)}" name="connections" type="number" min="0" max="100000" step="1" inputmode="numeric" placeholder="No limit" value="${esc(caps.connections ?? '')}"></div>
            <div class="ov-field"><label for="rf-gb-${esc(key)}">GB a month</label><input class="ov-input" id="rf-gb-${esc(key)}" name="gb" type="number" min="0" step="any" inputmode="decimal" placeholder="No limit" value="${esc(caps.bytes_per_month == null ? '' : caps.bytes_per_month / RF_GB)}"></div></div>
            <p class="ov-field-hint">Empty means no limit; 0 GB carries nothing. Over a limit a site is told no: no other location is tried.</p></fieldset>
        <label class="rt-switch"><input type="checkbox" role="switch" name="official_only"${v.official_only ? ' checked' : ''}><span>Carries sign-ins: official locations only</span></label>
        <label class="rt-switch"><input type="checkbox" role="switch" name="enabled"${v.enabled ? ' checked' : ''}><span>On: sites may use it</span></label>
        ${r ? '' : '<p class="ov-field-hint">A new route starts off unless you switch it on.</p>'}
        <p class="ov-field-error" data-rt-form-error role="alert" hidden></p>
        <div class="rt-acts"><button type="submit" class="btn btn-primary"><i data-ov-icon="save" aria-hidden="true"></i> ${r ? 'Save' : 'Add route'}</button>
        <button type="button" class="btn" data-rt-act="form-cancel"><i data-ov-icon="close" aria-hidden="true"></i> Cancel</button></div></form>`;
}

/** What the form says, as network.route-manage-request@1, or the first thing that is wrong and its field. */
function rtFormRead(form, r) {
    const bad = (el, text) => ({ el, text });
    const val = (n) => String((rfEl(form, n) || {}).value || '').trim();
    const num = (el, lo, hi) => (el.value.trim() === '' ? null : /^\d+$/.test(el.value.trim()) && +el.value >= lo && +el.value <= hi ? +el.value : NaN);
    const name = r ? r.name : val('name').toLowerCase(), title = val('title');
    if (!r && (!RF_NAME.test(name) || name.length > 64)) return bad(rfEl(form, 'name'), 'The name is small letters, digits, dots and dashes, like chat.relay.');
    if (!title) return bad(rfEl(form, 'title'), 'A route needs a title.');
    const allow = [];
    for (const li of form.querySelectorAll('.rt-host')) {
        const h = li.querySelector('[name="host"]'), p = li.querySelector('[name="ports"]'), host = h.value.trim().toLowerCase().replace(/\.$/, '');
        if (!host && !p.value.trim()) continue;
        if (!RF_HOST.test(host) || host.length > 253) return bad(h, `"${host || 'An empty host'}" is not a host name. A route never connects to an address.`);
        const ports = [...new Set(p.value.split(/[\s,]+/).filter(Boolean).map((x) => (/^\d+$/.test(x) ? +x : NaN)))];
        if (!ports.length || ports.some((x) => !(x >= 1 && x <= 65535))) return bad(p, `The ports of ${host} are numbers from 1 to 65535, with commas between them.`);
        allow.push({ host, ports });
    }
    if (!allow.length) return bad(form.querySelector('[name="host"]') || form, 'A route needs at least one host.');
    const strategy = form.querySelector('[name="strategy"]:checked').value;
    const roll = num(rfEl(form, 'roll_minutes'), 1, 1440), connections = num(rfEl(form, 'connections'), 0, 100000);
    if (strategy === 'rolling' && Number.isNaN(roll)) return bad(rfEl(form, 'roll_minutes'), 'Minutes are a whole number from 1 to 1440.');
    if (Number.isNaN(connections)) return bad(rfEl(form, 'connections'), 'Connections at once is a whole number from 0 to 100000, or empty.');
    const gbEl = rfEl(form, 'gb'), gb = gbEl.value.trim() === '' ? null : Number(gbEl.value);
    if (gb != null && !(gb >= 0 && gb <= 1e6)) return bad(gbEl, 'GB a month is a number from 0 to 1000000, or empty.');
    const locations = [];
    for (const box of form.querySelectorAll('[name="loc"]:checked')) {
        if (strategy !== 'spread') { locations.push({ id: box.value }); continue; }
        const w = form.querySelector(`[data-rt-weight="${CSS.escape(box.value)}"]`), weight = num(w, 1, 1000);
        if (!weight) return bad(w, `The weight of ${box.value} is a whole number from 1 to 1000.`);
        locations.push({ id: box.value, weight });
    }
    const caps = { ...(connections != null ? { connections } : {}), ...(gb != null ? { bytes_per_month: Math.round(gb * RF_GB) } : {}) };
    return { name, body: { title, project: r ? r.project : null, allow, kind: form.querySelector('[name="kind"]:checked').value, strategy,
        ...(strategy === 'rolling' && roll ? { roll_minutes: roll } : {}), when_none: form.querySelector('[name="when_none"]:checked').value,
        official_only: rfEl(form, 'official_only').matches(':checked'), caps, enabled: rfEl(form, 'enabled').matches(':checked'), locations, ...(r ? { expected_revision: r.revision } : {}) } };
}

async function rtFormSave(form) {
    const r = RT.form.name ? RT.routes.find((x) => x.name === RT.form.name) : null, said = form.querySelector('[data-rt-form-error]');
    const out = rtFormRead(form, r);
    form.querySelectorAll('[aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
    const show = (text, el) => { said.textContent = text; said.hidden = false; if (el && el.focus) { el.setAttribute('aria-invalid', 'true'); el.focus(); } };
    if (!out.body) return show(out.text, out.el);
    const btn = form.querySelector('[type="submit"]');
    btn.disabled = true;
    try {
        await api(rtPath('routes', out.name), { method: 'PUT', body: out.body });
    } catch (e) {
        btn.disabled = false;
        return show(e && e.status === 412 ? 'Someone changed this route while you were editing. Cancel to see their change, then edit again.'
            : e && e.status === 428 && !r ? `A route named ${out.name} already exists. Pick another name, or edit that one.` : rtWords(e));
    }
    RT.form = null;
    delete RT.tests[out.name];
    toast(r ? `${out.body.title} is saved. Every site follows within seconds.` : `${out.body.title} is added${out.body.enabled ? ' and on' : '. It is off until you switch it on'}.`, 'success');
    loadRoutes();
}

/** Clicks and changes inside a form (routes.js's handlers pass them here first); true when the form took it. */
function rtFormEvent(el, e) {
    const form = e.target.closest('[data-rt-form]');
    if (e.type === 'submit') { e.preventDefault(); rtFormSave(form); return true; }
    const b = e.target.closest('[data-rt-act]');
    if (e.type === 'click' && b && (b.dataset.rtAct === 'new' || b.dataset.rtAct === 'edit')) {
        RT.form = { name: b.dataset.rtAct === 'edit' ? b.dataset.rtRoute : null };
        rtPaint(el);
        const f = el.querySelector('[data-rt-form]');
        if (f) { f.scrollIntoView && f.scrollIntoView({ block: 'start' }); rfEl(f, RT.form.name ? 'title' : 'name').focus(); }
        return true;
    }
    if (!form) return false;
    if (e.type === 'change' && e.target.name === 'strategy') {
        const s = e.target.value;
        form.querySelectorAll('[data-rt-spread]').forEach((x) => { x.hidden = s !== 'spread'; });
        form.querySelector('[data-rt-rolling]').hidden = s !== 'rolling';
        return true;
    }
    if (e.type !== 'click' || !b) return e.type === 'change';
    if (b.dataset.rtAct === 'host-add') { form.querySelector('.rt-hosts').insertAdjacentHTML('beforeend', rfHostRow()); form.querySelector('.rt-host:last-child [name="host"]').focus(); }
    else if (b.dataset.rtAct === 'host-del') { const li = b.closest('.rt-host'); if (li.parentElement.children.length > 1) li.remove(); else li.querySelectorAll('input').forEach((x) => { x.value = ''; }); }
    else if (b.dataset.rtAct === 'form-cancel') {
        const name = RT.form && RT.form.name;
        RT.form = null;
        rtPaint(el);
        const back = el.querySelector(name ? `[data-rt-act="edit"][data-rt-route="${CSS.escape(name)}"]` : '[data-rt-act="new"]');
        if (back) back.focus();
    }
    return true;
}
