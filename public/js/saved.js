/* openvibe.network/saved: what a person saved on any OpenVibe site (plan 10.1, 12-09; UI note #290). Newest first;
 * the next page loads itself as the end of the list comes near; chips narrow it to one site; Remove takes an item out.
 * The Save buttons on every site are openvibe-shared ov-save.js. Uses the wallet's shared helpers (common.js).
 */
(function (root) {
    'use strict';
    const W = root.OVWallet;
    const list = document.getElementById('sv-list');
    const state = document.getElementById('sv-state');
    const sitesNav = document.getElementById('sv-sites');
    const end = document.getElementById('sv-end');
    const items = [];
    let next = null, loading = false, done = false, only = '';

    const siteName = (site) => {
        const s = String(site || '');
        const m = /^openvibe\.([a-z0-9-]+)$/.exec(s);
        return m ? `OpenVibe.${m[1].charAt(0).toUpperCase()}${m[1].slice(1)}` : s;
    };
    const say = (text) => { state.textContent = text; state.hidden = !text; };

    function row(it) {
        const li = W.el('li', 'sv-item');
        const url = W.httpsUrl(it.url);
        const a = W.el('a', 'sv-title', it.title || it.url);
        if (url) { a.href = url.href; a.rel = 'noopener'; }
        const meta = W.el('p', 'sv-meta', `${siteName(it.site)} · ${it.kind} · saved ${W.when ? W.when(it.saved_at) : new Date(it.saved_at).toLocaleDateString()}`);
        const body = W.el('div', 'sv-body');
        body.append(a, meta);
        const remove = W.el('button', 'w-quiet sv-remove', 'Remove');
        remove.type = 'button';
        remove.setAttribute('aria-label', `Remove ${it.title || 'this item'} from Saved`);
        remove.addEventListener('click', async () => {
            remove.disabled = true;
            try {
                await W.api(`/api/v1/me/saved?site=${encodeURIComponent(it.site)}&kind=${encodeURIComponent(it.kind)}&id=${encodeURIComponent(it.id)}`, { method: 'DELETE' });
                const i = items.indexOf(it); if (i >= 0) items.splice(i, 1);
                li.remove();
                draw(false);
            } catch (e) { remove.disabled = false; say(e.message || 'Could not remove it. Try again.'); }
        });
        li.append(body, remove);
        return li;
    }

    function chips() {
        const sites = [...new Set(items.map((it) => it.site))];
        sitesNav.hidden = sites.length < 2;
        sitesNav.replaceChildren();
        for (const s of ['', ...sites]) {
            const b = W.el('button', 'sv-chip', s ? siteName(s) : 'All');
            b.type = 'button';
            b.setAttribute('aria-pressed', String(only === s));
            b.addEventListener('click', () => { only = s; draw(true); });
            sitesNav.append(b);
        }
    }

    function draw(rebuild) {
        chips();
        const shown = items.filter((it) => !only || it.site === only);
        if (rebuild || list.children.length !== shown.length) list.replaceChildren(...shown.map(row));
        if (!items.length && done) say('Nothing saved yet. Press Save on a news brief, a wiki page or a video, and it shows here on every device.');
        else if (!shown.length && done) say(`Nothing saved on ${siteName(only)}.`);
        else say('');
    }

    async function more() {
        if (loading || done) return;
        loading = true;
        try {
            const page = await W.api(`/api/v1/me/saved?limit=50${next ? `&before=${encodeURIComponent(next)}` : ''}`);
            items.push(...(page.items || []));
            next = page.next; done = !next;
            draw(true);
        } catch (e) {
            say(e.message || 'Saved could not load just now. Try again in a moment.');
        } finally { loading = false; }
    }

    async function start() {
        const user = await W.person();
        if (!user) return;
        W.navbar(user);
        await more();
        if ('IntersectionObserver' in root) {
            new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) more(); }, { rootMargin: '600px 0px' }).observe(end);
        }
    }
    start().catch(() => say('Saved could not load just now. Try again in a moment.'));
}(window));
