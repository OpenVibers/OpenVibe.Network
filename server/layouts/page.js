'use strict';
/**
 * The pages people see for shared layouts (make your own controls, 2026-11-11: "Layouts are stored on Network per
 * device class, and can be shared or put in a gallery").
 *
 *   GET /layouts            the gallery: every layout its maker put there, newest first (?device=, ?surface=)
 *   GET /layouts/s/:token   one layout someone shared by link, read-only
 *
 * Both read through the same store calls as the JSON routes (gallery(), shared()), so a page can never show a layout
 * the API would refuse: only the author's display name, never the account, and a layout taken back is gone at once
 * (no-store, no cache in between). A store that fails answers 503 and says so; it is never drawn as "nothing here".
 * The preview is the layout's own grid places drawn as boxes in the kit's theme tokens.
 */
const kit = require('openvibe-shared/kit');
const shell = require('openvibe-shared/shell');
const esc = require('openvibe-shared/seo').esc;
const { SURFACE_RE, DEVICES } = require('./index');
const { previewPartNames, partName } = require('./part-names');

const DEVICE_NAMES = { phone: 'Phone', tablet: 'Tablet', computer: 'Computer' };
const DOCK_NAMES = { left: 'left edge', right: 'right edge', top: 'top edge', bottom: 'bottom edge' };

/** Humanize a surface identifier only; part names come from the saved catalog. */
const words = (id) => { const s = String(id || '').replace(/[._-]+/g, ' ').trim(); return s ? s[0].toUpperCase() + s.slice(1) : ''; };
/** "bot.controls" → "Bot controls". */
const surfaceName = (surface) => words(String(surface || '').split('.').join(' '));

const PAGE_CSS = `<style>
.lyt-grid{display:grid;gap:16px;grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr))}
.lyt-card{border:1px solid var(--ovk-line);border-radius:var(--ovk-radius);background:var(--ovk-panel);padding:14px;min-width:0}
.lyt-card h2,.lyt-card h3{margin:0 0 4px;font-size:1.05rem;overflow-wrap:anywhere}
.lyt-by{margin:0 0 12px;color:var(--ovk-muted);font-size:.9rem;overflow-wrap:anywhere}
.lyt-map{display:grid;grid-template-columns:repeat(var(--lyt-cols),minmax(0,1fr));grid-auto-rows:minmax(22px,auto);gap:4px;padding:8px;border-radius:var(--ovk-radius);background:var(--ovk-bg);border:1px solid var(--ovk-line)}
.lyt-part{display:flex;align-items:center;justify-content:center;min-width:0;padding:2px 4px;border-radius:8px;border:1px solid var(--ovk-line);background:var(--ovk-fill);color:var(--ovk-on-fill);font-size:.75rem;overflow:hidden}
.lyt-part>span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lyt-parts{margin:12px 0 0;padding:0;list-style:none;display:flex;flex-wrap:wrap;gap:6px;font-size:.85rem;color:var(--ovk-muted)}
.lyt-parts li{overflow-wrap:anywhere}
.lyt-filter{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 16px}
</style>`;

/** The grid places as boxes; docked parts and hidden ones are named in the list under it. */
function preview(layout) {
    const parts = Array.isArray(layout.parts) ? layout.parts : [];
    const names = previewPartNames(layout.partNames, layout);
    const label = p => partName(p, names);
    const placed = parts.filter((p) => p.visible && p.place && Number.isInteger(p.place.x));
    const cols = Math.min(24, Math.max(1, ...placed.map((p) => p.place.x + p.place.w)));   // the widest row of the grid
    const boxes = placed.map((p) => {
        const { x, y, w, h } = p.place;
        return `<span class="lyt-part" style="grid-column:${x + 1} / span ${w};grid-row:${y + 1} / span ${h}"><span>${esc(label(p))}</span></span>`;
    }).join('');
    const map = placed.length
        ? `<div class="lyt-map" style="--lyt-cols:${cols}" role="img" aria-label="${esc(`Preview: ${placed.map((p) => label(p)).join(', ')}`)}">${boxes}</div>`
        : '';
    const items = parts.map((p) => {
        if (!p.visible) return `<li>${esc(label(p))}: hidden</li>`;
        if (p.place && p.place.dock) return `<li>${esc(label(p))}: ${esc(DOCK_NAMES[p.place.dock] || 'an edge')}</li>`;
        return `<li>${esc(label(p))}</li>`;
    }).join('');
    return `${map}<ul class="lyt-parts" aria-label="Parts">${items}</ul>`;
}

const byLine = (layout) => `By ${layout.author && layout.author.name ? layout.author.name : 'OpenVibe user'} · ${surfaceName(layout.surface)} · ${DEVICE_NAMES[layout.device] || layout.device}`;

function card(layout, level = 'h2') {
    return `<article class="lyt-card"><${level}>${esc(layout.name)}</${level}><p class="lyt-by">${esc(byLine(layout))}</p>${preview(layout)}</article>`;
}

function wrap({ title, sub, body, canonical, robots = 'noindex, nofollow' }) {
    return shell.page({
        name: 'network',
        service: 'network',
        title,
        siteName: 'OpenVibe.Network',
        description: 'Control layouts people made on OpenVibe and chose to share.',
        canonical,
        robots,
        head: '<link rel="stylesheet" href="/shared/kit.css">\n<script src="/shared/kit-web.js" defer></script>\n' + PAGE_CSS,
        body: `<main class="ovk-page">\n${kit.head({ title, sub })}${body}</main>`,
        navLinks: [{ label: 'Layouts', href: '/layouts' }, { label: 'Your account', href: '/my' }],
        navbar: { service: 'network' },
        footer: { service: 'network', variant: 'compact' },
    });
}

function renderGallery({ layouts, device = null, surface = null, baseUrl = '' }) {
    const q = (d) => {
        const p = new URLSearchParams();
        if (surface) p.set('surface', surface);
        if (d) p.set('device', d);
        const s = p.toString();
        return `/layouts${s ? `?${s}` : ''}`;
    };
    const filter = `<nav class="lyt-filter" aria-label="Device">${[null, ...DEVICES].map((d) => kit.button({
        href: q(d), label: d ? DEVICE_NAMES[d] : 'All', kind: d === device ? 'primary' : 'quiet',
        attrs: d === device ? { 'aria-current': 'page' } : null,
    })).join('')}</nav>`;
    const body = layouts.length
        ? `<div class="lyt-grid">${layouts.map((l) => card(l)).join('')}</div>`
        : kit.empty({ title: 'No layouts here yet', text: 'When someone puts a layout in the gallery, it shows up here.', icon: 'grid' });
    return wrap({
        title: 'Layouts',
        sub: surface ? `Shared layouts for ${surfaceName(surface)}.` : 'Control layouts people made and shared.',
        body: filter + body,
        canonical: `${baseUrl}/layouts`,
    });
}

function renderShared({ layout, baseUrl = '' }) {
    return wrap({
        title: layout.name,
        sub: 'A layout someone shared with you. You can look; only its maker can change it.',
        body: `<div class="lyt-grid">${card(layout)}</div>`,
        canonical: `${baseUrl}/layouts`,
    });
}

function renderProblem({ status, title, text, baseUrl = '' }) {
    return wrap({
        title,
        body: kit.gone({ status, title, text, headingLevel: 2, actions: [{ href: '/layouts', label: 'See the gallery' }] }),
        canonical: `${baseUrl}/layouts`,
    });
}

/** The two pages, on the store createLayouts() made. */
function pages({ layouts, baseUrl = '', log = console }) {
    const express = require('express');
    const base = String(baseUrl || '').replace(/\/+$/, '');
    const r = express.Router();
    const send = (res, status, html) => {
        res.set('Cache-Control', 'no-store');
        res.set('X-Robots-Tag', 'noindex, nofollow');
        res.set('Referrer-Policy', 'no-referrer');
        res.status(status).type('html').send(html);
    };
    r.get('/layouts', async (req, res) => {
        const surface = req.query.surface ? String(req.query.surface) : null;
        const device = req.query.device ? String(req.query.device) : null;
        if ((surface && !SURFACE_RE.test(surface)) || (device && !DEVICES.includes(device))) {
            return send(res, 400, renderProblem({ status: 400, title: 'Not a gallery we have', text: 'Pick a device from the gallery instead.', baseUrl: base }));
        }
        let list;
        try { list = await layouts.gallery({ surface, device, previewNames: true }); } catch (err) {
            log.error('[Layouts] gallery page:', err.message);
            return send(res, 503, renderProblem({ status: 503, title: 'The gallery did not load', text: 'Try again in a minute.', baseUrl: base }));
        }
        send(res, 200, renderGallery({ layouts: list, device, surface, baseUrl: base }));
    });
    r.get('/layouts/s/:token', async (req, res) => {
        let layout;
        try { layout = await layouts.shared(req.params.token, { previewNames: true }); } catch (err) {
            log.error('[Layouts] shared page:', err.message);
            return send(res, 503, renderProblem({ status: 503, title: 'This layout did not load', text: 'Try the link again in a minute.', baseUrl: base }));
        }
        if (!layout) return send(res, 404, renderProblem({ status: 404, title: 'This link is gone', text: 'Its maker may have stopped sharing it.', baseUrl: base }));
        send(res, 200, renderShared({ layout, baseUrl: base }));
    });
    return r;
}

module.exports = { pages, renderGallery, renderShared, preview };
