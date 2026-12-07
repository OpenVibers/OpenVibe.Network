'use strict';
/**
 * Our own links to OpenVibe's places elsewhere: openvibe.network/go/twitch and the rest (owner, 2026-12-06, of a link list
 * showing the same cropped logo three times: "some of these suck").
 *
 * A link list (Figma, a chat preview) draws the picture of the page it links to, and Twitch, Kick and GitHub all answer with
 * our avatar. /go/<name> answers with that place's own picture, made to be told apart at 85 px, and sends the visitor on.
 * A place that changes its address changes it here, and every link already out there keeps working.
 *
 * One answer for everyone (a person, a crawler, a preview bot): a small page that moves on by itself and carries a plain link
 * for a browser that does not. The addresses are this list's only: nothing in the request chooses where it goes.
 */
const express = require('express');
const seo = require('openvibe-shared/seo');

const esc = seo.esc;
const ORIGIN = 'https://openvibe.network';
const LINKS = Object.freeze({
    live: { to: 'https://openvibe.live/', title: 'Watch and go live on OpenVibe', desc: 'Go live from your browser, or watch who is on now.' },
    source: { to: 'https://github.com/OpenVibers', title: 'OpenVibe source code', desc: 'OpenVibe is open source. Read it, run it, change it.' },
    twitch: { to: 'https://www.twitch.tv/openvibers', title: 'OpenVibe on Twitch', desc: 'OpenVibe streams on Twitch.' },
    kick: { to: 'https://kick.com/openvibenetwork', title: 'OpenVibe on Kick', desc: 'OpenVibe streams on Kick.' },
    discord: { to: 'https://discord.gg/M6MuRUaeJj', title: 'The OpenVibe Discord', desc: 'Hang out with the OpenVibe community between streams.' },
});
const find = (name) => { const key = String(name || '').toLowerCase(); return Object.hasOwn(LINKS, key) ? { key, ...LINKS[key] } : null; };

function render(link) {
    const image = `${ORIGIN}/assets/links/${link.key}.jpg`;
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(link.title)}</title><meta name="description" content="${esc(link.desc)}">
<link rel="canonical" href="${esc(link.to)}"><meta http-equiv="refresh" content="0;url=${esc(link.to)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="OpenVibe"><meta property="og:title" content="${esc(link.title)}"><meta property="og:description" content="${esc(link.desc)}">
<meta property="og:url" content="${ORIGIN}/go/${link.key}"><meta property="og:image" content="${image}"><meta property="og:image:width" content="1280"><meta property="og:image:height" content="720"><meta property="og:image:alt" content="${esc(link.title)}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${image}"></head>
<body><p><a href="${esc(link.to)}">${esc(link.title)}</a></p></body></html>`;
}

function createGoLinks() {
    const router = express.Router();
    router.get('/go/:name', (req, res, next) => {
        const link = find(req.params.name);
        if (!link) return next();   // the site's own 404
        res.set('Cache-Control', 'public, max-age=300');
        res.type('html').send(render(link));
    });
    return { router };
}

module.exports = { createGoLinks, LINKS, find, render };
