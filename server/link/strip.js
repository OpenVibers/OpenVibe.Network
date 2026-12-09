'use strict';
/**
 * The Link tool strip (plan 8.4, 12-09): one row of Link's tools on every Link page, the home page and the machines
 * hub, the page you are on marked. Each entry is a real page or a card of the home page; a tool with no page yet
 * (automations, desks: plan 8.7) is not listed. Its style travels with it, so both pages draw it the same way
 * (they come from different stylesheets). Glyphs from openvibe-shared, drawn on the server.
 */
const glyphs = require('openvibe-shared/glyphs');

const SITE = 'https://openvibe.link';
const TOOLS = [
    { id: 'machines', label: 'Your machines', short: 'Machines', href: '/machines', glyph: 'computer' },
    { id: 'pair', label: 'Pair a computer', short: 'Pair', href: '/pair', glyph: 'plus' },
    { id: 'send', label: 'Send a file', short: 'Send', href: '/#send', glyph: 'send' },
    { id: 'browsing', label: 'Browse through a machine', short: 'Browse', href: '/#browsing', glyph: 'globe' },
    { id: 'install', label: 'Install Link', short: 'Install', href: '/#install', glyph: 'download' },
];

const STYLE = '<style>'
    + '.lk-strip{display:flex;gap:6px;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;margin:0 0 16px;padding:2px}'
    + '.lk-strip::-webkit-scrollbar{display:none}'
    + '.lk-strip-a{flex:none;display:inline-flex;align-items:center;gap:8px;min-height:40px;padding:0 14px;border-radius:999px;'
    + 'border:1px solid var(--border,rgba(255,255,255,.1));background:var(--bg-card,transparent);color:var(--text-secondary,#a8b3c4);'
    + 'font:600 13.5px/1 inherit;text-decoration:none;white-space:nowrap}'
    + '.lk-strip-a svg{width:18px;height:18px;flex:none}'
    + '.lk-strip-a:hover{color:var(--text-primary,#e6edf7);border-color:var(--accent,#3b82f6)}'
    + '.lk-strip-a:focus-visible{outline:2px solid var(--accent,#3b82f6);outline-offset:2px}'
    + '.lk-strip-a.is-on{color:var(--text-primary,#e6edf7);border-color:var(--accent,#3b82f6);'
    + 'background:color-mix(in srgb,var(--accent,#3b82f6) 16%,transparent)}'
    // On a phone each tool keeps a short name and the row wraps: nothing cut, nothing a guess from an icon alone.
    + '.lk-strip-a .lk-s{display:none}'
    + '@media (max-width:599px){.lk-strip{flex-wrap:wrap;overflow:visible}.lk-strip-a{padding:0 12px}.lk-strip-a .lk-l{display:none}.lk-strip-a .lk-s{display:inline}}'
    + '</style>';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** The strip, with `active` (a tool id) marked as the current page. `absolute`: full addresses (a page on another host). */
function linkStrip(active, { absolute = false } = {}) {
    const links = TOOLS.map((t) => {
        const on = t.id === active;
        return `<a class="lk-strip-a${on ? ' is-on' : ''}" href="${esc((absolute ? SITE : '') + t.href)}" title="${esc(t.label)}"${on ? ' aria-current="page"' : ''}>`
            + `${glyphs.svg(t.glyph, { size: 18 })}<span class="lk-l">${esc(t.label)}</span><span class="lk-s">${esc(t.short)}</span></a>`;
    }).join('');
    return `<nav class="lk-strip" aria-label="Link tools">${STYLE}${links}</nav>`;
}

module.exports = { linkStrip, TOOLS };
