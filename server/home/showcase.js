'use strict';
const pictureSize = require('../../public/js/icon-sizes');
/**
 * The home's showcase (the owner, 12-18 23:3x, on the hero: "centers in or zooms on each site or service as they go by
 * and shows some kind of cool animated visual to go with each to show why it's cool or what it has to offer … make
 * users feel engaged and also knowledgeable"). The eleven sites the headline names, one at a time: the tile row centres
 * and zooms the one on stage, the stage shows its own small animated scene, a one-line pitch, three facts, this week's
 * visits and a way in. The headline word for the site on stage lights up.
 *
 * Server-rendered, every slide a real link with real words (search engines and no-script readers get all eleven, as a
 * swipeable row); showcase-client.js adds the stage, the timing, swipe and pause. Motion follows html[data-ov-motion]:
 * Calm slows it, Off stops the timer and every animation (each scene's resting frame is its finished state).
 */
const fs = require('fs');
const path = require('path');

const short = (site) => String(site.name || '').replace(/^OpenVibe\./, '');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// [site id, the headline's word, pitch, three facts, badge]. The facts are what each site's own description says.
const SLIDES = [
    ['expert', 'AI', 'Make an AI with a personality, then share it.', ['A soul and a blueprint', 'Share and remix', 'Judged on real runs'], 'AI'],
    ['actor', 'Agents', 'Agents that keep working while you’re away.', ['Now or on a schedule', 'On your computers, if you allow', 'Any agent platform'], 'AI'],
    ['bot', 'Bots', 'Drive a real robot from any browser.', ['One pasted command', 'Keyboard, gamepad or joystick', 'Its own live page'], ''],
    ['codes', 'Code', 'Build and fix apps with any coding AI.', ['Claude Code, Codex, OpenCode', 'One router, clean hand-offs', 'Your own models too'], 'AI'],
    ['community', 'Community', 'Share text, code or a screenshot with one link.', ['Pastes and posts', 'Comments and follows', 'Free, no wall'], ''],
    ['compare', 'Compare', 'Compare anything, with every source dated.', ['Your priorities, your ranking', 'Transparent methods', 'Models, agents and plans'], ''],
    ['games', 'Games', 'Multiplayer games in a tab, and games you make.', ['Keeps your progress', 'Play with friends', 'Build worlds in the editor'], ''],
    ['live', 'Live', 'Go live from a browser tab.', ['No OBS, no downloads', 'No follower minimum', 'Restream to Twitch, YouTube, Kick'], 'LIVE'],
    ['media-hub', 'Video', 'Your videos and files, with AI doing the busywork.', ['25 GB drive', 'AI captions and chapters', 'Share links and backups'], 'AI'],
    ['services', 'Services', 'Build your own app on OpenVibe.', ['Keys, grants and usage', 'API, SDK and event docs', 'OAuth and webhook tools'], ''],
    ['exchange', 'Exchange', 'One API key for every AI model.', ['Every model, one endpoint', 'Keys, usage, deployments', 'Try in Chat, vote on Report'], 'AI'],
];

// Each scene is a few spans the stylesheet animates (aria-hidden: the words beside it say the same thing).
const n = (cls, count, inner = '') => Array.from({ length: count }, (_, i) => `<i class="${cls} ${cls}${i + 1}">${inner}</i>`).join('');
const SCENES = {
    expert: `<i class="sx-orb"><b></b><b></b></i><i class="sx-ring"></i>${['curious', 'kind', 'witty'].map((t, i) => `<i class="sx-trait sx-t${i + 1}">${t}</i>`).join('')}<i class="sx-twin sx-twin1"></i><i class="sx-twin sx-twin2"></i>`,
    actor: `<i class="sa-moon"></i><i class="sa-card">${n('sa-row', 3, '<b></b><s></s>')}</i><i class="sa-done">Done while you were away</i>`,
    bot: `<i class="sb-floor"></i><i class="sb-bot"><i class="sb-ant"></i><i class="sb-wave"></i><i class="sb-face"><b></b><b></b></i><i class="sb-wheels"></i></i><i class="sb-pad">${n('sb-k', 4)}</i>`,
    codes: `<i class="sc-win"><i class="sc-dots"></i>${n('sc-ln', 5)}<i class="sc-caret"></i></i><i class="sc-ok">Tests pass</i>`,
    community: `<i class="sm-paste">${n('sm-ln', 3)}</i><i class="sm-link">1 link</i>${n('sm-who', 3)}${n('sm-heart', 3)}`,
    compare: `${[['92', 'A'], ['74', 'B'], ['58', 'C']].map(([v, k], i) => `<i class="sp-row sp-r${i + 1}"><b>${k}</b><s style="--v:${v}%"></s><em>${v}</em></i>`).join('')}<i class="sp-best">Best for you</i>`,
    games: `<i class="sg-net"></i><i class="sg-pad sg-p1"></i><i class="sg-pad sg-p2"></i><i class="sg-ball"></i><i class="sg-score">3 : 2</i>`,
    // The count on the camera is the real one (liveNow), or none: never a made-up number of people watching.
    live: (on) => `<i class="sl-cam"><i class="sl-who"></i><i class="sl-live">LIVE</i>${on > 0 ? `<i class="sl-eye">${esc(on.toLocaleString('en-US'))} live now</i>` : ''}</i>${n('sl-chat', 3)}<i class="sl-out">${['Twitch', 'YouTube', 'Kick'].map((p, i) => `<b class="sl-o${i + 1}">${p}</b>`).join('')}</i>`,
    'media-hub': `<i class="sv-player"><i class="sv-play"></i><i class="sv-cap"><b></b><b></b></i><i class="sv-bar"><s></s>${n('sv-ch', 3)}</i></i><i class="sv-drive"><b>25 GB</b></i>`,
    services: `${n('ss-blk', 4)}<i class="ss-key">API key</i><i class="ss-line"></i>`,
    exchange: `<svg class="se-lines" viewBox="0 0 300 160" preserveAspectRatio="none" aria-hidden="true">${[24, 52, 80, 108, 136].map((y) => `<path d="M40 ${y} C 110 ${y}, 120 80, 150 80"/>`).join('')}<path class="se-out" d="M150 80 L 262 80"/></svg>${n('se-m', 5)}<i class="se-hub">1 API</i><i class="se-ans"></i>`,
};

/**
 * → HTML of the showcase. tileOf(site, size) draws the menu's tile; visits(siteId) → this week's visits or 0;
 * liveNow() → how many streams are live now, or null when Live has not answered lately (then no number is shown).
 */
function showcase({ siteById, tileOf, siteName, hueOf = () => 200, visits = () => 0, fmtVisits = String, liveNow = () => null }) {
    const slides = SLIDES.map(([id, word, pitch, facts, badge]) => ({ site: siteById.get(id), id, word, pitch, facts, badge }))
        .filter((s) => s.site && s.site.status === 'open');
    if (!slides.length) return '';
    const total = slides.length;
    const badgeOf = (b) => (b ? `<b class="shw-bd shw-bd-${b === 'LIVE' ? 'live' : 'ai'}">${b === 'LIVE' ? '<i></i>' : ''}${esc(b)}</b>` : '');
    const tiles = slides.map((s, i) => `<a class="shw-tile${i === 0 ? ' is-on' : ''}" href="#shw-${esc(s.id)}" data-i="${i}" style="--h:${Number(hueOf(s.site)) || 0}" aria-label="${esc(s.word)}: ${esc(siteName(s.site))}">${tileOf(s.site, 56)}${badgeOf(s.badge)}</a>`).join('');
    const live = Number(liveNow());
    const onAir = Number.isFinite(live) && live > 0 ? Math.floor(live) : 0;
    const slide = (s, i) => {
        const v = visits(s.id);
        const lit = s.id === 'live' && onAir ? `<span class="shw-stat shw-stat-live"><i></i>${esc(onAir.toLocaleString('en-US'))} ${onAir === 1 ? 'stream' : 'streams'} live now</span>` : '';
        const stat = lit + (v > 0 ? `<span class="shw-stat"><i></i>${esc(fmtVisits(v))} visits this week</span>` : '');
        const scene = typeof SCENES[s.id] === 'function' ? SCENES[s.id](onAir) : SCENES[s.id] || '';
        return `<article class="shw-slide${i === 0 ? ' is-on' : ''}" id="shw-${esc(s.id)}" data-i="${i}" style="--h:${Number(hueOf(s.site)) || 0}" data-word="${esc(s.word)}" role="group" aria-roledescription="slide" aria-label="${i + 1} of ${total}: ${esc(siteName(s.site))}">
<div class="shw-vis sv-${esc(s.id)}" aria-hidden="true">${scene}</div>
<div class="shw-copy"><p class="shw-kick">${esc(s.word)}${s.badge && s.badge !== s.word ? badgeOf(s.badge) : ''}</p><h3 class="shw-pitch">${esc(s.pitch)}</h3>
<ul class="shw-facts">${s.facts.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>
<div class="shw-act"><a class="shw-go" href="https://${esc(s.site.host)}/" title="${esc(siteName(s.site))}">Open ${esc(short(s.site))}</a>${stat}</div></div>
</article>`;
    };
    return `<section class="shw" aria-roledescription="carousel" aria-label="What you can do on OpenVibe">
<nav class="shw-track" aria-label="Choose a site"><div class="shw-row">${tiles}</div></nav>
<div class="shw-stage" aria-live="off">${slides.map(slide).join('')}</div>
<div class="shw-ctl" hidden><button type="button" class="shw-prev" aria-label="Previous site"><svg viewBox="0 0 24 24" ${pictureSize.attrs(18)} aria-hidden="true"><path d="M16 4L8 12l8 8"/></svg></button><span class="shw-dots">${slides.map((s, i) => `<i class="shw-dot${i === 0 ? ' is-on' : ''}"></i>`).join('')}</span><button type="button" class="shw-pause" aria-pressed="false" aria-label="Pause the showcase"><svg viewBox="0 0 24 24" ${pictureSize.attrs(18)} aria-hidden="true"><path class="ic-pause" d="M7 4v16M17 4v16"/><path class="ic-play" d="M8 5l11 7-11 7z"/></svg></button><button type="button" class="shw-next" aria-label="Next site"><svg viewBox="0 0 24 24" ${pictureSize.attrs(18)} aria-hidden="true"><path d="M8 4l8 8-8 8"/></svg></button></div>
<script id="home-showcase-script">${CLIENT}</script>
</section>`;
}
const CLIENT = fs.readFileSync(path.join(__dirname, 'showcase-client.js'), 'utf8');

module.exports = { showcase, SLIDES };
