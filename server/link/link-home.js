// openvibe.link's front page for a signed-in person (2026-12-05): their machines right under the heading, online
// first, each one a link to its card on /machines. Signed out (or when the list cannot be read) the band stays hidden
// and the page is the public one. Same-origin session, like send.js.
(function () {
    'use strict';
    const band = document.querySelector('.np-you');
    if (!band) return;
    const list = band.querySelector('[data-you-list]');
    const count = band.querySelector('[data-you-count]');
    const empty = band.querySelector('[data-you-empty]');
    const KIND = { onboard: 'This computer', bridge: 'A bridge', server: 'A server' };
    const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>';
    const ago = (iso) => {
        const t = Date.parse(iso || '');
        if (!Number.isFinite(t)) return 'Offline';
        const m = Math.max(1, Math.round((Date.now() - t) / 60000));
        if (m < 60) return `Seen ${m} min ago`;
        const h = Math.round(m / 60);
        if (h < 48) return `Seen ${h} h ago`;
        return `Seen ${Math.round(h / 24)} days ago`;
    };
    const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
    async function load() {
        const me = await fetch('/auth/me', { credentials: 'same-origin', cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
        const user = me && (me.user || me);
        if (!user || !user.id || user.is_anon) return;
        const out = await fetch('/api/v1/machines', { credentials: 'same-origin', cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (!out || !Array.isArray(out.machines)) return;
        const machines = out.machines.slice().sort((a, b) => (b.online === true) - (a.online === true));
        const on = machines.filter((m) => m.online).length;
        count.textContent = machines.length ? `${machines.length} paired · ${on} online now` : '';
        empty.hidden = machines.length > 0;
        list.replaceChildren(...machines.slice(0, 8).map((m) => {
            const li = el('li');
            const a = el('a');
            a.href = '/machines';
            const ic = el('span', 'np-you-ic');
            ic.innerHTML = ICON;
            const dot = el('span', `np-you-dot${m.online ? ' is-on' : ''}`);
            dot.setAttribute('aria-hidden', 'true');
            ic.append(dot);
            a.append(ic, el('b', '', m.name || KIND[m.kind] || 'A machine'), el('small', '', m.online ? (m.running ? 'Online · working' : 'Online') : ago(m.last_seen_at)));
            li.append(a);
            return li;
        }));
        band.hidden = false;
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', load, { once: true }); else load();
})();
