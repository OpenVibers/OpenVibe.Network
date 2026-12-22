'use strict';
/**
 * /glossary (plan-link-graph-1218, piece 7 slice): every term the registry links, grouped by kind, each
 * anchored at its registry id (/glossary#<id>) and linking to its OpenVibe page. The same in-memory list
 * GET /api/v1/terms serves, so the page cannot disagree with the API the linker reads. DefinedTermSet
 * JSON-LD mirrors the list for search engines; term text is escaped (registry labels are operator- and
 * request-derived, never trusted as markup).
 */
const seo = require('openvibe-shared/seo');
const pageLinks = require('../frame/page-links');

const esc = seo.esc;
const KINDS = [
    ['site', 'OpenVibe sites'],
    ['feature', 'Features'],
    ['page', 'Pages'],
    ['tool', 'Tools'],
    ['concept', 'Concepts with a wiki page'],
];
const usable = (t) => t && t.label && t.id && /^https:\/\//i.test(String(t.url || ''));
const byLabel = (a, b) => String(a.label).localeCompare(String(b.label));

function groupsOf(terms) {
    const list = (terms || []).filter(usable);
    return KINDS.map(([kind, name]) => ({ kind, name, terms: list.filter((t) => t.kind === kind).sort(byLabel) })).filter((g) => g.terms.length);
}

const card = (t) => `<li><a class="gl-card" id="${esc(t.id)}" href="${esc(t.url)}"><span><b>${esc(t.label)}</b>${t.summary ? `<small>${esc(t.summary)}</small>` : ''}${(t.aliases || []).length ? `<small class="gl-alias">also: ${esc(t.aliases.join(', '))}</small>` : ''}</span></a></li>`;

function definedTerm(t) {
    const out = { '@type': 'DefinedTerm', name: t.label, url: t.url };
    if (t.summary) out.description = t.summary;
    if (t.sameAs) out.sameAs = t.sameAs;
    if (t.site) out.inDefinedTermSet = 'https://openvibe.network/glossary';
    return out;
}

function render({ terms = [], releaseId = '' } = {}) {
    const groups = groupsOf(terms);
    const list = groups.flatMap((g) => g.terms);
    const title = `OpenVibe glossary: ${list.length} terms, each linking to its OpenVibe page`;
    const desc = 'Every OpenVibe site, feature, page, tool and wiki concept the network links to, with the one-line purpose it carries and its OpenVibe page.';
    const jump = `<nav class="gl-jump" aria-labelledby="h-jump"><h2 id="h-jump">The kinds</h2><ol>${groups.map(({ kind, name, terms: ts }) => `<li><a href="#kind-${esc(kind)}">${esc(name)}<small>${ts.length}</small></a></li>`).join('')}</ol></nav>`;
    const body = groups.map(({ kind, name, terms: ts }) => `<section class="gl-sec" id="kind-${esc(kind)}" aria-labelledby="h-${esc(kind)}"><h2 id="h-${esc(kind)}">${esc(name)}</h2><ul class="gl-list">${ts.map(card).join('')}</ul></section>`).join('\n');
    const ld = {
        '@context': 'https://schema.org', '@type': 'DefinedTermSet',
        name: 'OpenVibe glossary', description: desc, url: 'https://openvibe.network/glossary',
        isPartOf: { '@id': 'https://openvibe.network/#site' },
        publisher: { '@type': 'Organization', '@id': 'https://openvibe.network/#org', name: 'OpenVibe' },
        hasDefinedTerm: list.map(definedTerm),
    };
    const shareCard = require('openvibe-shared/social').url('network', 'https://openvibe.network/shared') || 'https://openvibe.network/assets/logo-512.png';
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · OpenVibe.Network</title>
<meta name="description" content="${esc(desc)}">
<meta name="robots" content="index, follow">
<link rel="canonical" href="https://openvibe.network/glossary">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}"><meta property="og:type" content="website"><meta property="og:url" content="https://openvibe.network/glossary">
<meta property="og:site_name" content="OpenVibe.Network"><meta property="og:image" content="${esc(shareCard)}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(shareCard)}">
${require('../boost').meta(releaseId)}
${require('openvibe-shared/app-icon').headTags({ site: 'network', iconBase: '/assets' })}
<meta name="color-scheme" content="dark light">
<link rel="stylesheet" href="/shared/showcase.css">
<script src="/shared/theme-loader.js" defer></script>
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>
<style>
*,*::before,*::after{box-sizing:border-box}
:root{--bg-primary:#0a0f1c;--bg-secondary:#101828;--bg-card:#0f1729;--border:#1f2d47;--border-light:#2c3d5c;--accent:#3b82f6;--accent-light:#60a5fa;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#7386a3}
html,body{margin:0;background:var(--bg-primary);color:var(--text-primary);font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif}
a{color:var(--accent)}
.glossary{padding:0 0 64px}
.glossary-head{max-width:1080px;margin:0 auto;padding:24px 24px 0}
.glossary-head h1{margin:6px 0 10px;font-size:clamp(1.7rem,4vw,2.5rem);letter-spacing:-.03em;line-height:1.1}
.gl-lede{margin:0;max-width:760px}
.gl-jump{margin:26px 0 0;padding:16px 18px;border-radius:16px;border:1px solid var(--border);background:var(--bg-card)}
.gl-jump h2{margin:0 0 10px;font-size:12px;font-weight:800;letter-spacing:.7px;text-transform:uppercase;color:var(--text-muted)}
.gl-jump ol{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:8px}
.gl-jump a{display:inline-flex;align-items:center;gap:7px;padding:6px 12px;border-radius:999px;border:1px solid var(--border);font-size:13.5px;font-weight:600;color:inherit;text-decoration:none}
.gl-jump a:hover,.gl-jump a:focus-visible{border-color:var(--accent);outline:0}
.gl-jump small{color:var(--text-muted);font-weight:700;font-size:12px;font-variant-numeric:tabular-nums}
.glossary .gl-sec{max-width:1080px;margin:40px auto 0;padding:0 24px}
.glossary .gl-sec h2{font-size:1.3rem;margin:0 0 12px}
.gl-list{list-style:none;margin:0;padding:0;display:grid;gap:10px}
@media (min-width:721px){.gl-list{grid-template-columns:repeat(2,minmax(0,1fr))}}
.gl-card{display:block;padding:14px 16px;border-radius:14px;border:1px solid var(--border);background:var(--bg-card);color:var(--text-primary);text-decoration:none}
.gl-card:hover,.gl-card:focus-visible{border-color:var(--accent)}
.gl-card:focus-visible{outline:2px solid var(--accent,#3b82f6);outline-offset:2px}
.gl-card b{display:block;font-size:1rem}
.gl-card small{display:block;color:var(--text-secondary);margin-top:4px;font-size:.9rem;line-height:1.45}
.gl-card .gl-alias{color:var(--text-muted)}
.gl-card[id]{scroll-margin-top:84px}
</style>
</head>
<body>
<div id="navbar-mount"></div>
${require('openvibe-shared/frame').noscriptNav({ name: 'OpenVibe.Network', links: [{ label: 'Open stats', href: '/stats' }, { label: 'OpenVibeBot', href: '/bot' }] })}
<main class="glossary" id="main">
<header class="glossary-head">
<h1>${esc(title)}</h1>
<p class="gl-lede">${esc(desc)}</p>
${jump}
</header>
${body}
</main>
${require('openvibe-shared/footer').ssr({ service: 'network', variant: 'compact' })}
<script src="/shared/navbar.js" defer></script>
<script src="/js/account-safety.js" defer></script>
${require('../boost').SCRIPT}
<script>document.addEventListener('DOMContentLoaded',function(){try{if(window.OpenVibeNavbar)OpenVibeNavbar.init({service:'network',apiBase:location.origin,links:${JSON.stringify(pageLinks.NETWORK)}});}catch(e){}});</script>
</body>
</html>`;
}

module.exports = { render, groupsOf, definedTerm, KINDS };
