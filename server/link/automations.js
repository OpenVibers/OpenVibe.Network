'use strict';
/**
 * openvibe.link/automations (plan 286, Link family 12-05; automations 8.7): the Link tool strip's Automations page.
 * Automations run in three places today, each managed where it runs: copilot steps on the person's computer (Link's
 * computer plugin), an agent's schedule (OpenVibe.Actor) and a robot's routine (OpenVibe.Bot). This page says what each
 * does and leads to it; it lists nobody's automations and reads no session, so it is the same page for everyone.
 * A page that promises tomorrow lies today: only what ships is here.
 */
const glyphs = require('openvibe-shared/glyphs');
// The look before first paint, as on Link's home page (server/link/page.js).
const lookBoot = () => require('openvibe-shared/look-boot').tag();
const pageLinks = require('../frame/page-links');
const { SITE, DOCS } = require('./page');

const PATH = '/automations';
const arrowRight = glyphs.svg('arrow-right', { size: 16 });

// Where automations run today, each with the page that manages them. An agent's schedule is set on Actor's Your agents
// (/me/agents, its "standing job"); openvibe.actor/agents is the models and engines Actor works with, not your agents.
const KINDS = [
    { glyph: 'computer', title: 'Copilot on your computer', body: 'An agent proposes each click, key or browser step and outlines where it will act. You accept, edit or skip it. Turn it on with copilot: true in Link\u2019s computer plugin.', href: `${DOCS}/computer.md`, cta: 'How copilot works' },
    { glyph: 'calendar', title: 'Agents on a schedule', body: 'Ask one of your agents: \u201cevery weekday at 9, sum up my inbox.\u201d Each run keeps the agent\u2019s level and asks first where you said it must.', href: 'https://openvibe.actor/me/agents', cta: 'Your agents on OpenVibe.Actor' },
    { glyph: 'robot', title: 'Robot routines', body: 'Write a robot\u2019s steps, one per line. Run them now, on a schedule, or when the robot comes online. Every step passes the robot\u2019s limits, and a refused step stops the routine.', href: 'https://openvibe.bot', cta: 'OpenVibe.Bot' },
];

// What keeps the person in charge, as Link does it today (docs/computer.md).
const RULES = [
    { glyph: 'stop', text: 'Link\u2019s local Stop stops everything it drives, and it stays stopped.' },
    { glyph: 'clock', text: 'On your own screen, Link waits until you leave the mouse and keyboard alone, and gives up rather than fight you for them.' },
    { glyph: 'shield', text: 'A proposal never acts above the level you set: it adds a yes, never removes one.' },
    { glyph: 'lock', text: 'Nothing runs that you did not turn on.' },
];

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const CSS = `
html,body{background:var(--bg-primary);color:var(--text-primary);font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;margin:0}
.la{max-width:1000px;margin:0 auto;padding:32px 20px 72px;box-sizing:border-box}
.la h1{margin:0 0 12px;font-size:clamp(1.7rem,5vw,2.4rem);letter-spacing:-.02em;line-height:1.12}
.la-lede{margin:0;max-width:720px;color:var(--text-secondary);line-height:1.65;font-size:1.03rem}
.la-sec{margin-top:40px}
.la-sec h2{margin:0 0 14px;font-size:1.3rem}
.la-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:14px}
.la-card{display:grid;grid-template-columns:auto minmax(0,1fr);column-gap:14px;row-gap:6px;align-content:start;padding:16px;border-radius:16px;background:var(--bg-card);border:1px solid var(--border);min-width:0}
.la-card>*{grid-column:2;min-width:0}
.la-ic{grid-column:1!important;grid-row:1/span 3;display:grid;place-items:center;width:42px;height:42px;color:var(--accent-light,var(--accent))}
.la-ic svg{width:24px;height:24px}
.la-card h3{margin:2px 0 0;font-size:1rem;line-height:1.35}
.la-card p{margin:0;color:var(--text-secondary);font-size:.92rem;line-height:1.55;overflow-wrap:anywhere}
.la-go a{display:inline-flex;align-items:center;gap:6px;min-height:44px;color:var(--accent-light,var(--accent));font-weight:650;text-decoration:none}
.la-go a:hover{text-decoration:underline;text-underline-offset:3px}
.la-go a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.la-rules{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:10px}
.la-rules li{display:grid;grid-template-columns:auto minmax(0,1fr);gap:12px;align-items:start;padding:12px 14px;border-radius:14px;background:var(--bg-card);border:1px solid var(--border);color:var(--text-secondary);font-size:.92rem;line-height:1.55}
.la-rules .la-ic{width:28px;height:28px;grid-row:auto}
.la-rules .la-ic svg{width:18px;height:18px}
.la-note{margin:14px 0 0;color:var(--text-muted);font-size:.9rem;line-height:1.55}
@media (max-width:640px){.la{padding:22px 16px 52px}}
`;

/** The Automations page. */
function render({ releaseId } = {}) {
    const title = 'Automations - OpenVibe Link';
    const desc = 'Automations on OpenVibe Link: copilot steps on your computer, agents on a schedule and robot routines, each one inside what you allowed, with a Stop.';
    const cards = KINDS.map((k) => `<article class="la-card">
<span class="la-ic">${glyphs.svg(k.glyph, { size: 24 })}</span>
<h3>${esc(k.title)}</h3>
<p>${esc(k.body)}</p>
<p class="la-go"><a href="${esc(k.href)}">${esc(k.cta)} ${arrowRight}</a></p>
</article>`).join('\n');
    const rules = RULES.map((r) => `<li><span class="la-ic">${glyphs.svg(r.glyph, { size: 18 })}</span><span>${esc(r.text)}</span></li>`).join('');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
${lookBoot()}
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${SITE}${PATH}">
<meta property="og:url" content="${SITE}${PATH}">
${require('../boost').meta(releaseId)}
${require('openvibe-shared/app-icon').headTags({ site: 'network', iconBase: '/assets' })}
<meta name="color-scheme" content="dark light">
<script src="/shared/theme-loader.js" defer></script>
<link rel="stylesheet" href="/shared/kit.css">
<style>${CSS}</style>
</head>
<body>
<div id="navbar-mount"></div>
<main class="la" id="main">
${require('./strip').linkStrip('automations')}
<header>
<h1>Automations</h1>
<p class="la-lede">Steps that run for you: on your computer while you watch, on a schedule, or on a robot. Each one stays inside what you allowed, and you can stop it.</p>
</header>
<section class="la-sec" aria-labelledby="h-kinds"><h2 id="h-kinds">What works today</h2>
<div class="la-grid">
${cards}
</div>
<p class="la-note">This page does not list your automations: each one is managed where it runs, from the links above.</p>
</section>
<section class="la-sec" aria-labelledby="h-rules"><h2 id="h-rules">You stay in charge</h2>
<ul class="la-rules">${rules}</ul>
</section>
</main>
${require('openvibe-shared/footer').ssr({ service: 'network', variant: 'compact' })}
<script src="/shared/navbar.js" defer></script>
${require('../boost').SCRIPT}
<script src="/shared/kit-web.js" defer></script>
<script>document.addEventListener('DOMContentLoaded',function(){try{if(window.OpenVibeNavbar)OpenVibeNavbar.init({service:'network',apiBase:'https://openvibe.network',sessionUrl:'/auth/me',loginUrl:'/auth/login?next={path}',logoutUrl:'/auth/logout?next={url}',silentLogin:'/auth/login?silent=1&next={url}',links:${JSON.stringify(pageLinks.LINK)}});}catch(e){}});</script>
</body>
</html>`;
}

module.exports = { render, PATH, KINDS, RULES };
