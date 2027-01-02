/* ════════════════════════════════════════════════════
   OpenVibe.Network — admin panel: the Routes tab (plan routes 12-22, R5). Where OpenVibe's connections to other sites
   go out from: each route with its live state, its pool of locations in order (drag to change it), Test, History,
   and the pause a refusal sets, with Resume. Below them every location, with its On and Drain switches. New route and
   Edit open the form in ./route-form.js.
   The server is server/link/routing.js and ./routing-admin.js, mounted only while NETWORK_ROUTES is on: the tab stays
   out of the list until GET /api/v1/admin/routes answers. Every change sends the revision this page read; a change
   someone else made first is read again, never written over. Classic script; uses core.js's api(), esc() and toast().
   ════════════════════════════════════════════════════ */
const RT = { routes: [], locations: [], tests: {}, history: {}, busy: false, timer: null, form: null };
const RT_STRATEGY = { failover: 'In order: the next one only when one breaks', rolling: 'Takes turns on a schedule', nearest: 'The fastest one first',
    sticky: 'The same one for each key', spread: 'Shared out by weight' };
const RT_STATE = { ok: 'Working', slow: 'Slow', down: 'Down', refused: 'Refused' };
const RT_LABEL = { official: 'Official', community: 'Community', yours: 'A project\u2019s own' };
const RT_KIND = { node: 'a machine', hosted: 'hosted', direct: 'the site\u2019s own server' };
const RT_PAUSE = { refused: 'The other side refused', banned: 'The other side banned OpenVibe', stopped: 'The other side said stop', admin: 'An admin paused it' };
const RT_CHANGE = { created: 'Created', updated: 'Changed', deleted: 'Deleted', paused: 'Paused', resumed: 'Resumed', location: 'One of its locations changed' };
const RT_WHY = { off: 'Switched off', draining: 'Draining: it takes nothing new', resting: 'Resting after failures', port: 'It does not allow that port',
    not_official: 'Not official, and this route carries sign-ins', no_machine: 'No machine carries it yet', revoked: 'Its machine was removed',
    changed_hands: 'Its machine changed owner', owner_off: 'Its owner has not switched it on', allowance_zero: 'Its owner set their monthly allowance to 0',
    other_project: 'Its machine belongs to another project', offline: 'Its machine is offline', cap_reached: 'Full: at its limit of connections' };
const RT_ANSWER = {
    location: (t) => `A site asking now goes out through ${t.location}.`,
    direct: () => 'No location can carry it now, so a site connects straight from its own server.',
    wait: () => 'No location can carry it now, so a site waits and asks again in 30 seconds.',
    off: () => 'The route is off: a site is told no.',
    paused: () => 'The route is paused: a site is told no, and no other location is tried.',
    cap_reached: () => 'It is at its limit of open connections: a site is told no, and no other location is tried.',
};
const rtIcon = (name) => `<i data-ov-icon="${name}" aria-hidden="true"></i>`;
const rtWhen = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); };
const rtPath = (kind, id) => `/api/v1/admin/${kind}/${encodeURIComponent(id)}`;
const rtWords = (e) => (e && e.body && (e.body.detail || e.body.title)) || (e && e.message) || 'That did not work.';

/** The tab joins the section list only where routes are on and this person is an admin (boot.js calls it once). */
async function routesNavProbe() {
    const btn = document.getElementById('routes-tab-btn');
    if (!btn || !currentUser || currentUser.role !== 'admin') return;
    let out = null;
    try { out = await api('/api/v1/admin/routes'); } catch { return; }
    if (!out || !Array.isArray(out.routes)) return;
    btn.removeAttribute('data-off');
    filterAdminNav((document.getElementById('admin-nav-search') || {}).value || '');
}

async function loadRoutes() {
    const el = document.getElementById('routes-content');
    if (!el) return;
    if (!el.dataset.wired) { el.dataset.wired = '1'; rtWire(el); }
    try {
        const [r, l] = await Promise.all([api('/api/v1/admin/routes'), api('/api/v1/admin/route-locations')]);
        RT.routes = r.routes || []; RT.locations = l.locations || [];
    } catch (e) {
        el.innerHTML = `<div class="card"><p class="rt-note">${esc(e.status === 404 ? 'Routes are off on this server. They turn on with NETWORK_ROUTES.'
            : e.status === 403 ? 'Only an admin can see and change routes.' : 'Routes could not be read: ' + rtWords(e))}</p>
            <button type="button" class="btn btn-sm" data-rt-act="again"><i data-ov-icon="retry" aria-hidden="true"></i> Try again</button></div>`;
        return;
    }
    rtPaint(el);
    clearTimeout(RT.timer);
    // The live state again every 20 s, only while this tab is the one shown, nothing is being dragged or saved and no form is open.
    RT.timer = setTimeout(() => { const sec = document.getElementById('sec-routes'); if (sec && sec.offsetParent && !document.hidden && !RT.busy && !RT.form) loadRoutes(); }, 20000);
}
/** Draws the tab again. An open form is kept as it is, with what was typed: a location switched meanwhile does not wipe it. */
function rtPaint(el) {
    const kept = el.querySelector('[data-rt-form]');
    el.innerHTML = rtRender();
    const slot = el.querySelector('[data-rt-form]');
    if (kept && slot && kept.dataset.rtForm === slot.dataset.rtForm) slot.replaceWith(kept);
    for (const name of Object.keys(RT.history)) rtShowHistory(name);
}

function rtRender() {
    const adding = RT.form && !RT.form.name;
    const routes = RT.routes.length ? RT.routes.map(rtRoute).join('') : adding ? '' : '<div class="card"><p class="rt-note">No routes yet. Add one with New route.</p></div>';
    return `<p class="admin-intro">Where OpenVibe's connections to other sites go out from. A change here reaches every site within seconds, with no deploy.
        A refusal from the other side pauses the whole route: OpenVibe never tries another location to get around it.</p>
        ${adding ? rtFormHtml(null) : '<div class="rt-acts"><button type="button" class="btn btn-primary" data-rt-act="new"><i data-ov-icon="plus" aria-hidden="true"></i> New route</button></div>'}${routes}${rtLocations()}`;
}

function rtRoute(r) {
    if (RT.form && RT.form.name === r.name) return rtFormHtml(r);
    const state = !r.enabled ? ['off', 'Off'] : r.paused ? ['bad', 'Paused'] : ['ok', 'Running'];
    const hosts = r.allow.map((a) => `${a.host} (port ${a.ports.join(', ')})`).join(', ');
    const facts = [`Connects to ${hosts}`, RT_STRATEGY[r.strategy] || r.strategy,
        r.when_none === 'direct' ? 'When none can carry it: straight from the site\u2019s server' : 'When none can carry it: the site waits',
        r.official_only ? 'Carries sign-ins: official locations only' : '', r.project ? `Project ${r.project}` : ''].filter(Boolean);
    const p = r.paused;
    const pause = p ? `<div class="rt-paused" role="status"><p><b>${esc(RT_PAUSE[p.code] || 'Paused')}</b>${p.location ? ` at ${esc(p.location)}` : ''}${p.status ? ` (answer ${esc(p.status)})` : ''}, ${esc(rtWhen(p.at))}.</p>
        <p class="rt-reason">${esc(p.reason)}</p><p class="rt-hint">Sites are told no until you resume it. Resume once the reason is sorted out.</p>
        <button type="button" class="btn btn-primary" data-rt-act="resume" data-rt-route="${esc(r.name)}"><i data-ov-icon="play" aria-hidden="true"></i> Resume</button></div>` : '';
    const pool = r.locations.length ? `<ol class="rt-pool" data-rt-route="${esc(r.name)}" aria-label="Locations of ${esc(r.title)}, first to last">${r.locations.map((l, i) => rtPoolItem(r, l, i)).join('')}</ol>`
        : '<p class="rt-note">No locations yet, so a site connects as "When none can carry it" says.</p>';
    return `<article class="card rt-route" data-rt-name="${esc(r.name)}">
        <div class="rt-head"><h3><i data-ov-icon="route" aria-hidden="true"></i> ${esc(r.title)}</h3><code>${esc(r.name)}</code><span class="rt-badge is-${state[0]}">${state[1]}</span></div>
        <ul class="rt-facts">${facts.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>${pause}
        <h4 class="rt-sub">Where it goes out from, first to last</h4>${r.locations.length > 1 ? '<p class="rt-hint">Drag a location by its handle to change the order.</p>' : ''}${pool}
        <div class="rt-acts"><button type="button" class="btn btn-sm" data-rt-act="edit" data-rt-route="${esc(r.name)}"><i data-ov-icon="pencil" aria-hidden="true"></i> Edit</button>
        <button type="button" class="btn btn-sm" data-rt-act="test" data-rt-route="${esc(r.name)}"><i data-ov-icon="flask" aria-hidden="true"></i> Test</button>
        <button type="button" class="btn btn-sm" data-rt-act="history" data-rt-route="${esc(r.name)}" aria-expanded="${RT.history[r.name] ? 'true' : 'false'}"><i data-ov-icon="history" aria-hidden="true"></i> History</button></div>
        <div class="rt-test" data-rt-test="${esc(r.name)}" aria-live="polite">${RT.tests[r.name] ? rtTestHtml(RT.tests[r.name]) : ''}</div>
        <div class="rt-history" data-rt-history="${esc(r.name)}"${RT.history[r.name] ? '' : ' hidden'}></div></article>`;
}

function rtPoolItem(r, l, i) {
    const bits = [RT_LABEL[l.label] || l.label, l.region, RT_STATE[l.state] || l.state, l.connect_ms != null ? `${l.connect_ms} ms` : '',
        l.breaker_until ? `resting until ${rtWhen(l.breaker_until)}` : '', l.drain ? 'draining' : '', (RT.locations.find((x) => x.id === l.id) || {}).enabled === false ? 'switched off' : ''].filter(Boolean);
    const last = i === r.locations.length - 1;
    return `<li class="rt-pool-item is-${esc(l.state)}" data-rt-id="${esc(l.id)}">
        <button type="button" class="rt-grip" data-rt-grip aria-label="Move ${esc(l.id)}: drag it, or use the arrow keys"><i data-ov-icon="grip" aria-hidden="true"></i></button>
        <span class="rt-n" aria-hidden="true">${i + 1}</span><span class="rt-loc"><b>${esc(l.id)}</b><small>${esc(bits.join(' \u00b7 '))}</small></span>
        <button type="button" class="rt-step" data-rt-act="up" aria-label="Move ${esc(l.id)} up"${i === 0 ? ' disabled' : ''}><i data-ov-icon="arrow-up" aria-hidden="true"></i></button>
        <button type="button" class="rt-step" data-rt-act="down" aria-label="Move ${esc(l.id)} down"${last ? ' disabled' : ''}><i data-ov-icon="arrow-down" aria-hidden="true"></i></button></li>`;
}

function rtLocations() {
    const rows = RT.locations.map((l) => `<li class="rt-loc-row"><span class="rt-loc"><b>${esc(l.id)}</b><small>${esc([RT_LABEL[l.label] || l.label, l.region, RT_KIND[l.kind] || l.kind].join(' \u00b7 '))}</small></span>
        <label class="rt-switch"><input type="checkbox" role="switch" data-rt-loc="${esc(l.id)}" data-rt-field="enabled"${l.enabled ? ' checked' : ''}><span>On</span></label>
        <label class="rt-switch"><input type="checkbox" role="switch" data-rt-loc="${esc(l.id)}" data-rt-field="drain"${l.drain ? ' checked' : ''}><span>Drain</span></label></li>`).join('');
    return `<section class="card rt-locs"><h3><i data-ov-icon="server" aria-hidden="true"></i> Locations</h3>
        <p class="rt-hint">Off: no site is sent there. Drain: what is open finishes, nothing new starts there. A community location also waits for its owner to switch it on, on their My machines page.</p>
        ${rows ? `<ul class="rt-loc-list">${rows}</ul>` : '<p class="rt-note">No locations yet.</p>'}</section>`;
}

function rtTestHtml(t) {
    const rows = t.locations.map((l) => `<li class="${l.ready ? 'is-ready' : 'is-not'}">${rtIcon(l.ready ? 'check' : 'x-circle')}<b>${esc(l.id)}</b>
        <span>${esc(l.ready ? (l.id === t.location ? 'Carries it now' : 'Ready') : (RT_WHY[l.why] || l.why))}</span></li>`).join('');
    return `<p class="rt-answer"><b>${esc((RT_ANSWER[t.blocked || t.answer] || RT_ANSWER.wait)(t))}</b></p>
        ${rows ? `<ul class="rt-test-list">${rows}</ul>` : ''}<p class="rt-hint">Checked ${esc(rtWhen(t.tested_at))} for port ${esc(t.port)}. A test only decides: it opens no connection.</p>`;
}

function rtEventHtml(e) {
    const what = e.type === 'refused'
        ? `${RT_PAUSE[e.code] || 'Refused'}${e.location ? ` at ${e.location}` : ''}${e.status ? ` (answer ${e.status})` : ''}: ${e.reason}`
        : `${RT_CHANGE[e.change] || e.change} (revision ${e.revision})`;
    return `<li class="is-${e.type === 'refused' || e.change === 'paused' ? 'bad' : 'ok'}"><time datetime="${esc(e.at)}">${esc(rtWhen(e.at))}</time><span>${esc(what)}</span></li>`;
}

async function rtShowHistory(name, more) {
    const box = document.querySelector(`[data-rt-history="${CSS.escape(name)}"]`);
    if (!box) return;
    const h = RT.history[name] || (RT.history[name] = { events: [], next: null });
    try {
        const out = await api(`${rtPath('routes', name)}/history${more && h.next ? `?before=${h.next}` : ''}`);
        h.events = more ? h.events.concat(out.events) : out.events; h.next = out.next;
    } catch (e) { box.innerHTML = `<p class="rt-note">The history could not be read: ${esc(rtWords(e))}</p>`; box.hidden = false; return; }
    box.innerHTML = h.events.length ? `<ol class="rt-events">${h.events.map(rtEventHtml).join('')}</ol>${h.next ? `<button type="button" class="btn btn-sm" data-rt-act="older" data-rt-route="${esc(name)}"><i data-ov-icon="history" aria-hidden="true"></i> Older</button>` : ''}`
        : '<p class="rt-note">Nothing has happened to this route yet.</p>';
    box.hidden = false;
}

/** Writes the route as read, with `change` on top and the revision read; a conflict reads everything again. */
async function rtPutRoute(name, change, said) {
    const r = RT.routes.find((x) => x.name === name);
    if (!r) return;
    const body = { title: r.title, project: r.project, allow: r.allow, kind: r.kind, strategy: r.strategy, ...(r.roll_minutes ? { roll_minutes: r.roll_minutes } : {}),
        when_none: r.when_none, official_only: r.official_only === true, caps: r.caps || {}, enabled: r.enabled,
        locations: r.locations.map((l) => (l.weight ? { id: l.id, weight: l.weight } : { id: l.id })), expected_revision: r.revision, ...change };
    RT.busy = true;
    try { await api(rtPath('routes', name), { method: 'PUT', body }); toast(said, 'success'); } catch (e) { rtFailed(e); }
    RT.busy = false;
    delete RT.tests[name];
    loadRoutes();
}
async function rtPutLocation(id, field, on) {
    const l = RT.locations.find((x) => x.id === id);
    if (!l) return;
    RT.busy = true;
    try {
        await api(rtPath('route-locations', id), { method: 'PUT', body: { ...l, [field]: on } });
        toast(field === 'drain' ? (on ? `${id} is draining: what is open finishes, nothing new starts.` : `${id} takes new connections again.`)
            : (on ? `${id} is on.` : `${id} is off: no site is sent there.`), 'success');
    } catch (e) { rtFailed(e); }
    RT.busy = false;
    RT.tests = {};
    loadRoutes();
}
function rtFailed(e) {
    toast(e && e.status === 412 ? 'Someone changed this a moment ago. The page has read it again: look, then try once more.' : rtWords(e), 'error');
}

function rtOrder(list) { return [...list.querySelectorAll('.rt-pool-item')].map((li) => li.dataset.rtId); }
function rtSaveOrder(list) {
    const name = list.dataset.rtRoute, r = RT.routes.find((x) => x.name === name), ids = rtOrder(list);
    if (!r || ids.join() === r.locations.map((l) => l.id).join()) return;
    const byId = new Map(r.locations.map((l) => [l.id, l]));
    r.locations = ids.map((id) => byId.get(id));
    rtPutRoute(name, {}, `New order saved for ${r.title}. Every site follows within seconds.`);
}
function rtMove(item, by) {
    const list = item.parentElement, to = by < 0 ? item.previousElementSibling : item.nextElementSibling;
    if (!to) return;
    if (by < 0) list.insertBefore(item, to); else list.insertBefore(to, item);
    rtSaveOrder(list);
}

function rtWire(el) {
    el.addEventListener('submit', (e) => rtFormEvent(el, e));
    el.addEventListener('click', (e) => {
        if (rtFormEvent(el, e)) return;
        const b = e.target.closest('[data-rt-act]');
        if (!b || b.disabled) return;
        const act = b.dataset.rtAct, name = b.dataset.rtRoute;
        if (act === 'again') loadRoutes();
        else if (act === 'up' || act === 'down') rtMove(b.closest('.rt-pool-item'), act === 'up' ? -1 : 1);
        else if (act === 'resume') rtPutRoute(name, { resume: true }, 'Resumed. Sites may connect again.');
        else if (act === 'older') rtShowHistory(name, true);
        else if (act === 'history') {
            const open = !RT.history[name];
            b.setAttribute('aria-expanded', String(open));
            if (open) rtShowHistory(name); else { delete RT.history[name]; el.querySelector(`[data-rt-history="${CSS.escape(name)}"]`).hidden = true; }
        } else if (act === 'test') {
            b.disabled = true;
            api(`${rtPath('routes', name)}/test`, { method: 'POST', body: {} }).then((t) => {
                RT.tests[name] = t;
                const box = el.querySelector(`[data-rt-test="${CSS.escape(name)}"]`);
                if (box) box.innerHTML = rtTestHtml(t);
            }).catch((err) => toast(rtWords(err), 'error')).finally(() => { b.disabled = false; });
        }
    });
    el.addEventListener('change', (e) => {
        if (rtFormEvent(el, e)) return;
        const box = e.target.closest('[data-rt-loc]');
        if (box) rtPutLocation(box.dataset.rtLoc, box.dataset.rtField, box.checked);
    });
    el.addEventListener('keydown', (e) => {
        const grip = e.target.closest('[data-rt-grip]');
        if (grip && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); rtMove(grip.closest('.rt-pool-item'), e.key === 'ArrowUp' ? -1 : 1); }
    });
    // Drag by the handle: mouse, pen or a finger (pointer events; the handle takes no scrolling, the rest of the row does).
    // The rest of the drag is heard on the document: moving the row in the list ends the handle's pointer capture, so
    // listeners on the handle stopped hearing it after the first move, and the new order was never saved.
    el.addEventListener('pointerdown', (e) => {
        const grip = e.target.closest('[data-rt-grip]');
        if (!grip || e.button > 0 || RT.busy) return;
        const item = grip.closest('.rt-pool-item'), list = item.parentElement, doc = el.ownerDocument;
        e.preventDefault();
        RT.busy = true;
        item.classList.add('is-dragging');
        const move = (ev) => {
            const over = [...list.children].find((c) => c !== item && ev.clientY < c.getBoundingClientRect().top + c.offsetHeight / 2);
            if (over) { if (over !== item.nextElementSibling) list.insertBefore(item, over); } else if (list.lastElementChild !== item) list.append(item);
        };
        const end = () => {
            doc.removeEventListener('pointermove', move);
            doc.removeEventListener('pointerup', end);
            doc.removeEventListener('pointercancel', end);
            item.classList.remove('is-dragging');
            RT.busy = false;
            rtSaveOrder(list);
        };
        doc.addEventListener('pointermove', move);
        doc.addEventListener('pointerup', end);
        doc.addEventListener('pointercancel', end);
    });
}
