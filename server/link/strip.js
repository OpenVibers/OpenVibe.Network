'use strict';
/**
 * The Link tool strip (plan 8.4, 12-09): one row of Link's tools on every Link page, the home page and the machines
 * hub, the page you are on marked. Each entry is a real page or a card of the home page; a tool with no page yet
 * (desks: plan 8.7) is not listed; Automations has its page since plan 286 (server/link/automations.js), and Jobs its box
 * on the hub (/jobs lands on it: public/js/my/machines.js, Jobs on all your machines). Its style
 * travels with it, so every page draws it the same way (they come from different stylesheets). Glyphs from openvibe-shared, drawn on the server.
 */
const glyphs = require('openvibe-shared/glyphs');

const SITE = 'https://openvibe.link';
const TOOLS = [
    { id: 'machines', label: 'Your machines', short: 'Machines', href: '/machines', glyph: 'computer' },
    { id: 'jobs', label: 'Your jobs', short: 'Jobs', href: '/jobs', glyph: 'task' },
    { id: 'pair', label: 'Pair a computer', short: 'Pair', href: '/pair', glyph: 'plus' },
    { id: 'send', label: 'Send a file', short: 'Send', href: '/#send', glyph: 'send' },
    { id: 'browsing', label: 'Browse through a machine', short: 'Browse', href: '/#browsing', glyph: 'globe' },
    { id: 'automations', label: 'Automations', short: 'Automate', href: '/automations', glyph: 'wand' },
    { id: 'install', label: 'Install Link', short: 'Install', href: '/#install', glyph: 'download' },
];

const STYLE = '<style>'
    // The row wraps at every width: seven full names are wider than a 1000 px column, and a hidden scrollbar cut the last.
    + '.lk-strip{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 16px;padding:2px}'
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
    // A finger needs 44 px (the kit's tap size); a mouse keeps the compact row.
    + '@media (pointer:coarse){.lk-strip-a{min-height:44px}}'
    + '@media (max-width:599px){.lk-strip-a{padding:0 12px}.lk-strip-a .lk-l{display:none}.lk-strip-a .lk-s{display:inline}}'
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
