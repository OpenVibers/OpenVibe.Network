/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — openvibe.my's Apps tab (ask 152 §2): the one place for every site and tool.
   A search on top that filters as you type; Favourites (the star), Recently used, then every site by kind and every
   tool by kind, each the same tile. Sites are the menu's own list (OpenVibeFrame from navbar.js, /api/frame), tools the
   public Tools catalogue; a site's star is the switcher's pin (/api/themes/me/sites), a tool's the tools.usage module's
   favourites (my/tools.js saveToolFavorites). Nothing is read until the tab first opens (my/frame.js calls myApps).
   Classic script, global scope; relies on my/core.js (apiFetch, fetchWithTimeout).
   ═══════════════════════════════════════════════════════════════ */
const AP_TOOL_ICON = { dev: 'code', net: 'network', img: 'image', audio: 'audio', docs: 'pdf', text: 'text', media: 'video', places: 'map', pastes: 'paste' };
let apStarted = false, apSites = null, apTools = null, apFamilies = [], apGroups = [], apPins = [], apRecent = [], apSaves = { site: 0, tool: 0 };
let apChain = { site: Promise.resolve(), tool: Promise.resolve() };
// A star is offered only for a list this page has read: a pin saved over a list that could not be read would replace it.
const apKnown = { site: false, tool: false };

function apEl(tag, cls, kids, attrs) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    for (const k in attrs || {}) if (attrs[k] != null) n.setAttribute(k, attrs[k]);
    (kids || []).forEach((c) => { if (c != null) n.append(c); });
    return n;
}
const apHttps = (u) => /^https:\/\//.test(String(u || ''));
const apSay = (text) => { const s = document.getElementById('ap-said'); if (s) s.textContent = text; };
const apAnon = () => typeof isAnonSession === 'function' && isAnonSession();
// The tools' favourites as the person last chose them (a save's answer, made before a newer star, never undoes it);
// null: as the account holds them (tools.usage).
let apToolFavs = null;
const apFavs = () => apToolFavs || (toolsUsage && toolsUsage.data && Array.isArray(toolsUsage.data.favorites) ? toolsUsage.data.favorites : []);

/** One tile, the same for a site and a tool: its icon, name, one line, and the star (not for an anon). */
const apOn = (kind, id) => (kind === 'site' ? apPins : apFavs()).includes(id);
function apTile(kind, it) {
    const go = apEl('a', 'ap-go', [
        apEl('span', 'ov-icon ap-ic', [], { 'data-icon': it.icon, 'data-size': '32', 'data-fx': 'none', 'aria-hidden': 'true' }),
        apEl('span', 'ap-t', [apEl('b', '', [it.name]), it.line ? apEl('small', '', [it.line]) : null]),
    ], { href: it.url });
    const tile = apEl('div', 'ap-tile', [go], { 'data-q': `${it.name} ${it.line} ${it.id} ${it.keys || ''}`.toLowerCase(), 'data-star': `${kind}:${it.id}`, 'data-name': it.name });
    if (!apAnon() && apKnown[kind]) {
        const star = apEl('button', 'ap-star', [apEl('i', '', [], { 'data-ov-icon': 'star', 'aria-hidden': 'true' })], { type: 'button' });
        star.addEventListener('click', () => apStar(kind, it.id));
        tile.append(star);
        apMark(tile);
    }
    return tile;
}
/** A star says whether it is on, in its own place (a kind that is open stays open, the focus stays where it is). */
function apMark(tile) {
    const star = tile.querySelector('.ap-star');
    if (!star) return;
    const [kind, id] = tile.dataset.star.split(/:(.*)/), on = apOn(kind, id), name = tile.dataset.name;
    star.setAttribute('aria-pressed', String(on));
    star.setAttribute('aria-label', `${on ? 'Take' : 'Keep'} ${name} ${on ? 'out of' : 'in'} Favourites`);
}

/** A kind (Watch & stream, Image …): a tile with its first member's icon and its count; open, it shows them all. A search
 *  opens the ones it finds in. Under the heading Tools a kind need not say "Tools" again. */
function apGroup(kind, name, items) {
    return apEl('details', 'ap-group', [apEl('summary', '', [
        apEl('span', 'ov-icon ap-ic', [], { 'data-icon': items[0].icon, 'data-size': '26', 'data-fx': 'none', 'aria-hidden': 'true' }),
        apEl('b', '', [kind === 'tool' ? name.replace(/ Tools(?=$| \()/, '') : name]), apEl('small', '', [String(items.length)])]),
        apEl('div', 'ap-grid', items.map((it) => apTile(kind, it)))]);
}

/** Favourites and Recently used; with all, the kinds too (when the lists are read). A star keeps its focus. */
function apDraw(all) {
    const focused = document.activeElement && document.activeElement.closest && document.activeElement.closest('.ap-tile');
    const keep = focused && focused.dataset.star, inLists = focused && focused.closest('#ap-fav, #ap-recent');
    const byId = (kind, id) => (kind === 'site' ? (apSites || []) : (apTools || [])).find((x) => x.id === id);
    const list = (kind, ids) => ids.map((x) => byId(kind, x)).filter(Boolean).map((it) => apTile(kind, it));
    const favs = [...list('site', apPins), ...list('tool', apFavs())];
    const used = toolsUsage && toolsUsage.data && Array.isArray(toolsUsage.data.recent) ? toolsUsage.data.recent.map((e) => e && e.tool) : [];
    const recent = [...list('site', apRecent.filter((x) => !apPins.includes(x))), ...list('tool', used.filter((x) => x && !apFavs().includes(x)))].slice(0, 8);
    for (const [id, tiles] of [['ap-fav', favs], ['ap-recent', recent]]) {
        const box = document.getElementById(id);
        box.querySelector('.ap-grid').replaceChildren(...tiles);
        box.hidden = tiles.length === 0;
    }
    for (const tile of document.querySelectorAll('#ap-sites .ap-tile, #ap-tools .ap-tile')) apMark(tile);
    const sites = document.getElementById('ap-sites');
    if (all && apSites) sites.replaceChildren(apEl('h2', '', ['Sites']), ...apGroups.map((g) => ({ g, items: apSites.filter((s) => s.group === g.id) }))
        .filter((x) => x.items.length).map((x) => apGroup('site', x.g.name, x.items)));
    const tools = document.getElementById('ap-tools');
    if (all && apTools) tools.replaceChildren(apEl('h2', '', ['Tools']), ...apFamilies.map((f) => ({ f, items: apTools.filter((t) => t.family === f.id) }))
        .filter((x) => x.items.length).map((x) => apGroup('tool', x.f.name, x.items)));
    apFilter();
    if (keep && (inLists || all) && !document.activeElement?.closest?.('.ap-tile')) {
        const again = [...document.querySelectorAll('#my-apps .ap-tile')].find((t) => t.dataset.star === keep && !t.closest('[hidden]') && t.getClientRects().length);
        again?.querySelector('.ap-star')?.focus();
    }
}

/** The search: every word must be in a tile's name, line or id; the kinds with a match open, the rest step aside. */
function apFilter() {
    const input = document.getElementById('ap-q');
    const words = String(input ? input.value : '').toLowerCase().split(/\s+/).filter(Boolean);
    const root = document.getElementById('my-apps');
    root.classList.toggle('ap-finding', words.length > 0);
    let found = 0;
    for (const tile of root.querySelectorAll('.ap-tile')) {
        const hit = words.every((w) => tile.dataset.q.includes(w));
        tile.hidden = !hit;
        if (hit && tile.closest('.ap-group')) found++;
    }
    for (const g of root.querySelectorAll('.ap-group')) {
        if (words.length) { if (!g.hasAttribute('data-was')) g.setAttribute('data-was', g.open ? '1' : ''); g.open = true; g.hidden = !g.querySelector('.ap-tile:not([hidden])'); }
        else { g.hidden = false; if (g.hasAttribute('data-was')) { g.open = g.getAttribute('data-was') === '1'; g.removeAttribute('data-was'); } }
    }
    document.getElementById('ap-none').hidden = !(words.length && !found && (apSites || apTools));
}

/** A star: drawn at once; saves go one after another, and only the newest list is sent, so a quick on-off ends off. */
function apStar(kind, id) {
    if (kind === 'site') apPins = apPins.includes(id) ? apPins.filter((x) => x !== id) : [id, ...apPins].slice(0, 12);
    else apToolFavs = apFavs().includes(id) ? apFavs().filter((x) => x !== id) : [id, ...apFavs()].slice(0, 24);
    apDraw();
    const mine = ++apSaves[kind];
    apChain[kind] = apChain[kind].then(async () => {
        if (mine !== apSaves[kind]) return;   // a newer star sends the newer list
        const ok = kind === 'site'
            ? await apiFetch('/api/themes/me/sites', { method: 'PUT', body: JSON.stringify({ pinned: apPins }) }).then(() => true, () => false)
            : await saveToolFavorites(apFavs());
        if (mine !== apSaves[kind]) return;
        if (!ok) {
            // Not saved: show what the account holds, unless a newer star came meanwhile (it sends its own list).
            const held = await apReadStars(kind);
            if (mine !== apSaves[kind]) return;
            apHold(kind, held);
        }
        apSay(ok ? '' : 'Could not save your favourites. Try again.');
        apDraw(!apKnown[kind]);   // not read back either: the stars of that kind go, so nothing is saved over the unknown
    });
    return apChain[kind];
}

/** What the account holds for one kind of star: the sites' pins, or the tools.usage record; null when it could not be read. */
async function apReadStars(kind) {
    if (kind === 'site') return apiFetch('/api/themes/me/sites').then((d) => (d && Array.isArray(d.pinned) ? d : null), () => null);
    // No record yet is a known empty one (the first write names revision 0).
    return apiFetch('/api/modules/tools.usage').then((u) => (u && u.data ? u : null), (e) => (e && e.status === 404 ? { revision: 0, data: {} } : null));
}
function apHold(kind, held) {
    apKnown[kind] = !!held;
    if (!held) return;
    if (kind === 'site') { apPins = held.pinned; apRecent = Array.isArray(held.recent) ? held.recent : []; } else { toolsUsage = held; apToolFavs = null; }
}

/** The sites the menu lists: the bar's copy when it has one, else Network's own answer. */
async function apReadSites() {
    const F = globalThis.OpenVibeFrame;
    let d = F && typeof F.get === 'function' ? F.get() : null;
    if (!d && F && typeof F.refresh === 'function') d = await F.refresh().catch(() => null);
    if (!d) d = await apiFetch('/api/frame?host=openvibe.network').catch(() => null);
    if (!d || !Array.isArray(d.nav)) return false;
    apGroups = (Array.isArray(d.groups) ? d.groups : []).filter((g) => g && g.id && g.name);
    apSites = d.nav.filter((s) => s && s.id && s.name && apHttps(s.url)).map((s) => ({ id: String(s.id), name: String(s.name), line: String(s.tagline || ''), url: s.url, icon: String(s.icon || 'ov'), group: String(s.group || '') }));
    // A site in no group the menu names still has a place: at the end, under More.
    for (const s of apSites) if (!apGroups.some((g) => g.id === s.group)) s.group = '';
    if (apSites.some((s) => !s.group)) apGroups = [...apGroups, { id: '', name: 'More' }];
    return true;
}

async function apReadTools() {
    const reg = await fetchWithTimeout('https://openvibe.tools/api/v1/tools', {}, 8000).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (!reg || !Array.isArray(reg.tools)) return false;
    apTools = reg.tools.filter((t) => t && t.id && t.name && t.status !== 'unavailable').map((t) => ({
        id: String(t.id), name: String(t.name), line: String(t.summary || ''), family: String(t.family || ''), keys: (Array.isArray(t.keywords) ? t.keywords : []).join(' '),
        icon: AP_TOOL_ICON[t.family] || 'tools', url: t.hosts && t.hosts[0] ? `https://${t.hosts[0]}` : `https://openvibe.tools/tool/${encodeURIComponent(t.id)}`,
    }));
    const named = (Array.isArray(reg.families) ? reg.families : []).filter((f) => f && f.id && f.name);
    apFamilies = [...named, ...[...new Set(apTools.map((t) => t.family))].filter((id) => !named.some((f) => f.id === id)).map((id) => ({ id, name: 'More tools' }))];
    return true;
}

/** The tab opened: read once (a failed part offers Try again), then draw. */
async function myApps(again) {
    if (!document.getElementById('my-apps') || (apStarted && !again)) return;
    apStarted = true;
    const state = document.getElementById('ap-state');
    state.hidden = false;
    state.replaceChildren(apEl('span', 'ov-icon', [], { 'data-icon': 'ov', 'data-size': '22', 'data-state': 'busy', 'aria-hidden': 'true' }), ' Loading your apps and tools…');
    const input = document.getElementById('ap-q');
    if (input && !input.getAttribute('data-wired')) { input.setAttribute('data-wired', '1'); input.addEventListener('input', apFilter); }
    const stars = apAnon() ? [] : ['site', 'tool'].filter((k) => !apKnown[k]);
    const [sites, tools, ...held] = await Promise.all([apSites ? true : apReadSites(), apTools ? true : apReadTools(), ...stars.map(apReadStars)]);
    stars.forEach((k, i) => apHold(k, held[i]));
    const failed = [!sites && 'sites', !tools && 'tools'].filter(Boolean);
    if (failed.length) {
        const retry = apEl('button', 'ovk-btn ovk-btn--quiet', ['Try again'], { type: 'button' });
        retry.addEventListener('click', () => myApps(true));
        state.replaceChildren(`Could not load the ${failed.join(' or the ')}. `, retry);
    } else state.hidden = true;
    apDraw(true);
}
