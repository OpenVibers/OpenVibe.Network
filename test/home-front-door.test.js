'use strict';
// The front door (plan T11, D93): the hero's intents are real links, the constellation names the open sites, and
// "Right now on OpenVibe" shows only public, safe-for-work items from each service's public API, with an honest empty
// state. Rendered in-process; the activity reads are switched off and the snapshot is set directly.
const assert = require('assert');
const { parseHTML } = require('linkedom');
const activity = require('../server/home/activity');
const home = require('../server/home/render');
const sites = require('../server/frame/sites').LISTED;

activity.setEnabled(false);

assert.match(home.render().html, /name: 'Developer docs', url: 'https:\/\/openvibe\.services\/docs'/,
    'the home footer links to the developer reference on OpenVibe.Services');

// Mapping from each service's public answer.
const live = activity.liveStreams({ streams: [
    { is_live: 1, is_nsfw: 0, username: 'alice', display_name: 'Alice', title: 'Morning coding', thumbnail_url: '/api/thumbnails/a.jpg', viewer_count: 3, category: 'tech', avatar_url: 'https://openvibe.media/avatar/alice' },
    { is_live: 1, is_nsfw: 1, username: 'hidden', title: 'nsfw' },
    { is_live: 0, username: 'offline', title: 'ended' },
    { is_live: 1, is_nsfw: 0, username: 'bob', title: 'Big stream', thumbnail_url: 'javascript:alert(1)', total_viewer_count: 1200 },
] });
assert.deepStrictEqual(live.map((s) => s.name), ['@bob', '@Alice'], 'live and SFW only, most watched first, preserving display spelling');
assert.strictEqual(live[1].thumb, 'https://openvibe.live/api/thumbnails/a.jpg', 'a relative thumbnail becomes the public https URL');
assert.strictEqual(live[0].thumb, null, 'a non-https thumbnail is dropped');
assert.strictEqual(live[1].url, 'https://openvibe.live/@alice');
// A face from another host (a Twitch avatar) goes through Network's signed picture address: the page's img-src does not allow the
// host itself, and the card had an empty circle (12-29). OpenVibe's own stay as they are; without a door there is none.
{
    const twitch = 'https://static-cdn.jtvnw.net/jtv_user_pictures/x-profile_image-150x150.png';
    assert.strictEqual(activity.withPictures({ avatar: twitch }).avatar, null, 'no door: no face, never a blocked address');
    activity.configure({ picture: require('../server/feed/pictures').createPictures({ privateKey: 'k', baseUrl: 'https://openvibe.network' }).addressOf });
    const face = new URL(activity.withPictures({ avatar: twitch }).avatar);
    assert.strictEqual(face.origin + face.pathname, 'https://openvibe.network/api/v1/feed/picture');
    assert.strictEqual(face.searchParams.get('u'), twitch);
    assert.ok(face.searchParams.get('s'), 'signed');
    const still = 'https://static-cdn.jtvnw.net/previews-ttv/live_user_x-320x180.jpg';
    assert.strictEqual(new URL(activity.withPictures({ avatar: null, thumb: still }).thumb).searchParams.get('u'), still, 'a thumbnail from there the same way');
    for (const own of ['https://openvibe.media/o/med_1', 'https://openvibe.live/a.png', null]) assert.deepStrictEqual(activity.withPictures({ avatar: own, thumb: own }), { avatar: own, thumb: own });
}
// No thumbnail is no picture (it was openvibe.live's home page, drawn as a blank box): the card falls back to the avatar.
const bare = activity.liveStreams({ streams: [{ is_live: 1, username: 'cara', title: 't', thumbnail_url: null, avatar_url: 'https://openvibe.media/o/med_1' }, { is_live: 1, username: 'dee', title: 't', thumbnail_url: '', avatar_url: '' }] });
assert.deepStrictEqual(bare.map((s) => [s.thumb, s.avatar]), [[null, 'https://openvibe.media/o/med_1'], [null, null]]);

const pastes = activity.publicPastes({ pastes: [
    { slug: 'one', title: 'Public one', visibility: 'public', type: 'code', language: 'js' },
    { slug: 'two', title: 'Unlisted', visibility: 'unlisted' },
    { slug: 'three', title: 'Burns', visibility: 'public', burn_after_read: true },
    { slug: 'four', title: 'NSFW', visibility: 'public', is_nsfw: true },
    { slug: 'five', title: 'Shot', visibility: 'public', type: 'screenshot', ai_summary: 'a desk' },
] });
assert.deepStrictEqual(pastes.map((p) => p.url), ['https://openvibe.community/p/one', 'https://openvibe.community/p/five'], 'public, lasting and SFW only');
assert.deepStrictEqual([pastes[0].kind, pastes[1].kind], ['js', 'Screenshot']);

const posts = activity.blogPosts({ items: [{ url: 'https://openvibe.blog/@a/b', title: 'Post', summary: 'x' }, { url: 'http://evil.example/', title: 'bad' }] });
assert.deepStrictEqual(posts.map((p) => p.url), ['https://openvibe.blog/@a/b'], 'only https links');
// A post keeps its picture (the feed's image: its cover), 12-12 (UI note 598); only an https one.
{
    const withPic = activity.blogPosts({ items: [{ url: 'https://openvibe.blog/@a/c', title: 'C', image: 'https://openvibe.media/o/med_01M9KE666BWDAKA7RWWTP5B3J2' }, { url: 'https://openvibe.blog/@a/d', title: 'D', image: 'javascript:alert(1)' }] });
    assert.deepStrictEqual(withPic.map((p) => p.image), ['https://openvibe.media/o/med_01M9KE666BWDAKA7RWWTP5B3J2', null]);
    activity._set({ live: [], pastes: [], posts: withPic });
    const out = home.render().html;
    assert.match(out, /<a class="now-post" href="https:\/\/openvibe\.blog\/@a\/c"><span class="now-post-pic"><img src="https:\/\/openvibe\.media\/o\/med_01M9KE666BWDAKA7RWWTP5B3J2\?w=160"/, 'the post with its cover beside it');
    assert.match(out, /<li><a href="https:\/\/openvibe\.blog\/@a\/d"><span class="now-post-t"><b>D<\/b>/, 'without one, the text row');
}

// Recordings: public, ready, ten minutes or more, one per channel, opened on OpenVibe.Video with Media's thumbnail.
const recs = activity.recordings({ vods: [
    { id: 9, username: 'gus', title: 'Long one', status: 'ready', visibility: 'public', duration_seconds: 4000, thumbnail_url: 'https://openvibe.media/t/vod-9.jpg' },
    { id: 8, username: 'gus', title: 'Same channel', status: 'ready', visibility: 'public', duration_seconds: 4000 },
    { id: 7, username: 'amy', title: 'Short', status: 'ready', visibility: 'public', duration_seconds: 120 },
    { id: 6, username: 'kim', title: 'Private', status: 'ready', visibility: 'private', duration_seconds: 4000 },
    { id: 5, username: 'lee', title: 'Elsewhere thumb', status: 'ready', visibility: 'public', duration_seconds: 700, thumbnail_url: 'https://evil.example/t.jpg' },
] });
assert.deepStrictEqual(recs.map((r) => r.url), ['https://openvibe.video/v/9', 'https://openvibe.video/v/5'], 'ten minutes or more, public, one per channel');
assert.strictEqual(recs[0].length, '1h 6m');
assert.strictEqual(recs[0].username, 'gus', 'recordings keep the channel username for the name mark');
assert.strictEqual(live[1].username, 'alice', 'live keeps its username');
assert.strictEqual(recs[1].thumb, null, 'a thumbnail only from openvibe.media');
assert.strictEqual(activity.runtime(1805), '30 min');
// A remote job's place: "Remote · Berlin", but never "Remote · remote" (11-07).
const remoteJob = (location, remote) => ({ visibility: 'public', title: 'Nurse', canonical_url: 'https://openvibe.work/jobs/1', facets: { location, remote } });
assert.deepStrictEqual(activity.jobs({ results: [remoteJob('remote', true), remoteJob('Remote (US)', true), remoteJob('Berlin', true), remoteJob('Berlin', false), remoteJob('', true)] }).map((j) => j.where),
    ['Remote', 'Remote (US)', 'Remote · Berlin', 'Berlin'], 'the place says remote once');

// The front door features no adult items. Words about a person are quoted (the owner's rule for public AI text, which
// left them out, ended on 2026-10-31).
const flagged = activity.publicPastes({ pastes: [
    { slug: 'a', title: 'Cam creator opportunity | 18+', visibility: 'public' },
    { slug: 'b', title: 'A man on a sofa', visibility: 'public', type: 'screenshot' },
    { slug: 'c', title: 'Game lobby', visibility: 'public', type: 'screenshot', ai_summary: 'A streamer sits in front of his screen' },
    { slug: 'd', title: 'Sort helper', visibility: 'public', type: 'code', language: 'js', ai_summary: 'Sorts an array by key' },
] });
assert.deepStrictEqual(flagged.map((p) => p.url), ['https://openvibe.community/p/b', 'https://openvibe.community/p/c', 'https://openvibe.community/p/d'], 'no adult titles; a title about a person is listed');
assert.strictEqual(flagged[1].summary, '', "a screenshot's card is its picture, with no summary");
assert.strictEqual(flagged[2].summary, 'Sorts an array by key', "a code paste's summary is");

// Jobs and coupon codes come from OpenVibe.Search, only public ones on their own site.
const job = activity.jobs({ results: [
    { visibility: 'public', title: 'Engineer at Acme', canonical_url: 'https://openvibe.work/jobs/1', facets: { location: 'Berlin', remote: true }, provenance: [{ label: 'Arbeitnow' }] },
    { visibility: 'restricted', title: 'Hidden', canonical_url: 'https://openvibe.work/jobs/2' },
    { visibility: 'public', title: 'Off site', canonical_url: 'https://example.com/jobs/3' },
] });
assert.deepStrictEqual(job, [{ title: 'Engineer at Acme', url: 'https://openvibe.work/jobs/1', where: 'Remote · Berlin', board: 'Arbeitnow' }]);
const code = activity.coupons({ results: [{ visibility: 'public', title: 'FALL10 — 10% off a watch', canonical_url: 'https://openvibe.coupons/c/1' }] });
assert.deepStrictEqual(code, [{ code: 'FALL10', title: '10% off a watch', url: 'https://openvibe.coupons/c/1' }]);
// 12-18 (the owner: "data aggregates sites, deals, compare, reviews"): the newest active deals and places to review.
const offerAnswer = { results: [
    { visibility: 'public', indexable: true, title: 'Nike Zoom Skylon 11', canonical_url: 'https://openvibe.deals/d/nike-1', facets: { store: 'footlocker.com', status: 'active', freshness: 'fresh' } },
    { visibility: 'public', title: 'Expired thing', canonical_url: 'https://openvibe.deals/d/old', facets: { status: 'expired', freshness: 'fresh' } },
    { visibility: 'public', title: 'Stale price observation', canonical_url: 'https://openvibe.deals/d/stale', facets: { status: 'active', freshness: 'stale' } },
    { visibility: 'public', title: 'Unverified price freshness', canonical_url: 'https://openvibe.deals/d/unknown', facets: { status: 'active' } },
    { visibility: 'public', indexable: false, title: 'Unlisted offer', canonical_url: 'https://openvibe.deals/d/hidden', facets: { status: 'active', freshness: 'fresh' } },
    { visibility: 'public', title: 'Elsewhere', canonical_url: 'https://example.com/d/3', facets: { status: 'active', freshness: 'fresh' } },
] };
const deal = activity.deals(offerAnswer);
assert.deepStrictEqual(deal, [{ title: 'Nike Zoom Skylon 11', url: 'https://openvibe.deals/d/nike-1', store: 'footlocker.com' }], 'only current, indexable deals on their own site');
const placeAnswer = { results: [
    { visibility: 'public', title: 'Widget Suite', summary: 'Photo editing with a lifetime license.', canonical_url: 'https://openvibe.reviews/e/widget', facets: { kind: 'app', has_aggregate: true } },
    { visibility: 'public', title: 'Lexington Publick', summary: '1504 Lexington Avenue, Manhattan, NY', canonical_url: 'https://openvibe.reviews/e/lex', facets: { kind: 'restaurant', has_aggregate: false } },
    { visibility: 'public', title: 'Rated Diner', summary: 'Cozy breakfast & an open kitchen.', canonical_url: 'https://openvibe.reviews/e/rated', facets: { kind: 'restaurant', has_aggregate: true } },
    { visibility: 'public', indexable: false, title: 'Hidden place', canonical_url: 'https://openvibe.reviews/e/hidden', facets: { kind: 'place' } },
] };
const place = activity.places(placeAnswer);
assert.deepStrictEqual(place.map((x) => x.title), ['Rated Diner', 'Lexington Publick'], 'only public places, rated first; an app is not a place');
assert.deepStrictEqual(place[0], { title: 'Rated Diner', url: 'https://openvibe.reviews/e/rated', kind: 'restaurant', summary: 'Cozy breakfast & an open kitchen.', rated: true }, 'editorial prose is a summary, not a location');

// The page with nothing live: the empty state invites a browser go-live.
activity._set({ live: [], pastes: [], posts: [] });
let { html } = home.render();
// The first HTML carries the site's navigation for a crawler; the browser navbar replaces it on boot.
const serverNav = /<div id="navbar-mount"><nav class="openvibe-navbar"[^>]*data-ov-server-nav="true"[\s\S]*?<\/nav><\/div>/.exec(html);
assert.ok(serverNav, 'the first HTML has the server navigation');
for (const [label, href] of [['Network', '/'], ['Link', 'https://openvibe.link/'], ['My Account', 'https://openvibe.my/'], ['Wallet', '/wallet'], ['Themes', '/themes']]) {
    assert.ok(serverNav[0].includes(`href="${href}"`) && serverNav[0].includes(`>${label}</a>`), `the server nav links ${label}`);
}
assert.ok(/<form class="intent-bar" action="https:\/\/openvibe.tools\/search" method="get"/.test(html), 'the search works without JavaScript (a tool search)');
for (const [id, , verb, , href] of home.INTENTS) {
    if (id === 'tips' || id === 'vip') continue; // Billing did not answer: no invitation to pay.
    assert.ok(html.includes(`href="${href}" data-id="${id}"`), `intent ${id} links to ${href}`);
    assert.ok(html.includes(`<b>${verb}</b>`), `intent ${id} says "${verb}"`);
}
assert.ok(/Go live<\/b><small>From a browser tab\. No OBS, no follower minimum\./.test(html), 'browser go-live stays the headline promise');
// The five most popular list (plan L43) is a plain list; with no Report wired in this process it says it is the floor.
assert.ok(/<section class="sc-sec pop" id="popular" data-source="fallback"/.test(html), 'the signed-out popularity list is on the page and names its source');
assert.ok(html.includes('Five things people do now') && /<ol class="pop-list">/.test(html), 'the five are a ranked list');
assert.ok(/<a class="pop-row" href="https:\/\/openvibe\.live\/"><span class="pop-rank" aria-hidden="true">1<\/span><span class="pop-ic" aria-hidden="true">(<span class="ov-appicon"[^>]*>)?<span class="ov-icon" data-icon="live"/.test(html), 'each row: its place, the site\'s own mark (inline SVG: this page has no icon font)');
assert.ok(!/class="pop-n/.test(html.slice(html.indexOf('id="popular"'), html.indexOf('</ol>', html.indexOf('id="popular"')))), 'the fallback list has no numbers, so it shows none');
assert.ok(/Nobody is live right now/.test(html) && /Go live from your browser/.test(html), 'an honest empty state');
const open = sites.filter((s) => s.status === 'open' && s.id !== 'network');
// The hero (12-18, the owner: "AI. Agents. Bots. Code. Community. Compare. Games. Live. Video. Services. Exchange. And way
// more"): each word links to its own site, the pill counts the rest, the panel and the belt are real links to every site.
const hostOf = (id) => sites.find((s) => s.id === id).host;
const h1 = (/<h1 class="hero-words">[\s\S]*?<\/h1>/.exec(html) || [''])[0];
const words = [['AI', 'expert'], ['Agents', 'actor'], ['Bots', 'bot'], ['Code', 'codes'], ['Community', 'community'], ['Compare', 'compare'], ['Games', 'games'], ['Live', 'live'], ['Video', 'media-hub'], ['Services', 'services'], ['Exchange', 'exchange']];
for (const [w, id] of words) assert.ok(new RegExp(`<a class="hw" href="https://${hostOf(id).replace(/\./g, '\\.')}/"[^>]*>${w}\\.</a>`).test(h1), `the headline's "${w}." links ${hostOf(id)}`);
assert.ok(h1.includes(`<a class="hw-more" href="#network">+${open.length + 1 - words.length} more</a>`), 'the pill counts every other site and opens the list');
// 12-18 23:4x: the showcase replaced the panel (the owner: "centers in or zooms on each site … a cool animated visual"):
// every site the headline names is a slide, in the headline's order, with a real link, a pitch and three facts, so
// search engines and readers without the script get all of it; the badges sit under the tiles.
const show = (/<section class="shw"[\s\S]*?<\/section>/.exec(html) || [''])[0];
const slideIds = [...show.matchAll(/<article class="shw-slide[^"]*" id="shw-([a-z-]+)"/g)].map((m) => m[1]);
assert.deepStrictEqual(slideIds, words.map(([, id]) => id), 'one slide per headline word, in its order');
for (const [w, id] of words) {
    const slide = (new RegExp(`<article class="shw-slide[^"]*" id="shw-${id}"[\\s\\S]*?</article>`).exec(show) || [''])[0];
    assert.ok(slide.includes(`data-word="${w}"`) && slide.includes(`class="shw-go" href="https://${hostOf(id)}/"`), `the ${w} slide opens ${hostOf(id)}`);
    assert.ok(/<h3 class="shw-pitch">[^<]{10,}<\/h3>/.test(slide) && (slide.match(/<li>/g) || []).length === 3, `the ${w} slide has a pitch and three facts`);
}
assert.ok(show.includes('class="shw-pause" aria-pressed="false"') && show.includes('aria-roledescription="carousel"'), 'a named carousel with a pause button');
assert.ok(!show.includes('LIVE VIDEO') && /shw-bd shw-bd-live"><i><\/i>LIVE<\/b>/.test(show), 'Live wears a LIVE badge under its tile');
const beltHtml = (/<div class="belt"[\s\S]*?<\/div><\/div><\/div>/.exec(html) || [''])[0];
for (const s of sites.filter((site) => site.status === 'open')) assert.strictEqual((beltHtml.match(new RegExp(`href="https://${s.host.replace(/\./g, '\\.')}/"`, 'g')) || []).length, 1, `the belt links ${s.host} once (the browser copies the row for the loop)`);
assert.ok(beltHtml.includes('role="region" aria-label="Every OpenVibe site" tabindex="0"') && beltHtml.includes('aria-controls="home-site-belt" hidden'), 'the server renders a named, native scroll region and leaves the animation control hidden until enhanced');
assert.ok(!beltHtml.includes('belt-copy'), 'server-rendered links are never duplicated');
for (const ref of new Set((html.match(/<use href="#(ovi-[a-z0-9-]+)"/g) || []).map((m) => m.slice(12, -1)))) assert.ok(html.includes(`<symbol id="${ref}"`), `the sprite has ${ref}`);
assert.ok(/<b>\d+ open apps<\/b>, one free account\./.test(html), 'the line under the headline counts the open apps');
assert.ok(!/OpenVibe\.OpenRestream/.test(html), 'OpenRestream is its own name');
assert.ok(!/class="hero-badge"/.test(html), 'no pill above the headline (wasted space on a phone)');
assert.ok(!/streams live now/.test(html), 'a number that reads zero is left out');
assert.ok(!html.includes('<!--OV:'), 'no placeholder left behind');
// Below the hero every section is the shared showcase kit (plan T11), with its stylesheet, one h1 and an AI summary.
assert.match(html, /<link rel="stylesheet" href="\/shared\/showcase\.css\?v=[0-9a-f]{12}">/, 'the kit stylesheet is linked, at its content hash');
for (const id of ['network', 'tools', 'account', 'developers']) assert.ok(new RegExp(`<section class="sc-sec[^"]*" id="${id}"`).test(html), `the ${id} section is a showcase section`);
assert.strictEqual(html.includes('<section class="sc-sec" id="soon"'), sites.some((s) => s.status === 'soon'), 'an "Opening next" section only while a site is still to open (none since Tips and VIP, contracts 0.200.0)');
assert.ok(!/class="home-(sec|card|grid|fams|fam|dev)\b/.test(html), 'no hand-built section markup is left');
assert.strictEqual((html.match(/<h1[\s>]/g) || []).length, 1, 'one h1: the hero');
assert.match(html, /<meta name="ai-summary" content="One account for \d+ open sites \(this front door, live, /);
assert.ok(/"@type":"WebPage"/.test(html), 'the summary has its WebPage JSON-LD');
// SEO-31: the network is one WebSite entity, and its sitelinks search is the network's own search service.
const siteLd = JSON.parse(/<script type="application\/ld\+json">(\{"@context":"https:\/\/schema.org","@type":"WebSite"[\s\S]*?)<\/script>/.exec(html)[1]);
assert.strictEqual(siteLd.url, 'https://openvibe.network/', 'the WebSite is the network itself');
assert.strictEqual(siteLd.potentialAction.target.urlTemplate, 'https://search.openvibe.network/?q={search_term_string}', 'the sitelinks search is OpenVibe.Search');
assert.strictEqual(siteLd.potentialAction['query-input'], 'required name=search_term_string');
// A tagline that already ends a sentence ("What should we eat?") gets no second period; a family of one is "1 tool".
assert.ok(!/[.?!]\. /.test(html.replace(/<[^>]+>/g, ' ')), 'no doubled sentence end after a site tagline');
assert.ok(!/\b1 tools\b/.test(html), 'one tool is "1 tool"');
assert.ok(/<span class="hero-eyebrow">OpenVibe is<\/span>/.test(h1), 'the hero says what OpenVibe is, in words that are links');
// Shared may add a title to a short app name. Check where the real launcher links go, not their attribute order.
const launcher = parseHTML(html).document.querySelector('section#network.sc-apps-sec');
assert.ok(launcher, 'the sites launcher is rendered');
const launcherHrefs = [...launcher.querySelectorAll('.sc-apps > li > a[href]')].map((a) => a.getAttribute('href'));
assert.deepStrictEqual(launcherHrefs.sort(), open.map((s) => `https://${s.host}/`).sort(), 'the sites launcher links every open site exactly once');
// One plain link to the hub of every site (SEO-9), in the sites section the home already has, with the real count.
// openvibe-shared 4.241.0 draws the arrow (Design rule 169: no text arrows), so the label ends in its glyph.
assert.ok(html.includes(`<p class="sc-apps-more"><a href="/sites">All ${open.length + 1} sites, grouped by what you came to do <span class="sc-go" aria-hidden="true"><svg`), 'the home links /sites with the real count');
for (const href of ['https://openvibe.tools/api/catalog.json', '/llms.txt', 'https://openvibe.tools/llms.txt', 'https://github.com/OpenVibers', 'https://openvibe.codes/', 'https://yt.openvibe.tools/', 'https://dns.openvibe.tools/']) assert.ok(html.includes(`href="${href}"`), `the page still links ${href}`);
assert.strictEqual((html.match(/<section[\s>]/g) || []).length, (html.match(/<\/section>/g) || []).length, 'every section is closed once');

// The FAQ shown is the FAQPage JSON-LD, word for word, with the network's own questions from its Contracts site block.
const faqLd = JSON.parse(/<script type="application\/ld\+json">(\{"@context":"https:\/\/schema.org","@type":"FAQPage"[\s\S]*?)<\/script>/.exec(html)[1]);
assert.ok(faqLd.mainEntity.length >= 5, 'the FAQ has its questions');
faqLd.mainEntity.forEach((q) => assert.ok([...parseHTML(html).document.querySelectorAll('#faq h3')].some((el) => el.textContent === q.name), `the FAQ shows "${q.name}"`));
assert.ok(faqLd.mainEntity.some((q) => /separate account/.test(q.name)), "Contracts' network FAQ is included");
// The service map groups the sites the way the launcher does; numbers say only what was read.
assert.ok(/<h3 class="sc-apps-group">Watch &amp; stream<\/h3>/.test(html) && /<h3 class="sc-apps-group">For developers<\/h3>/.test(html) && /<h3 class="sc-apps-group">Make with AI<\/h3>/.test(html) && html.includes('<ul class="sc-apps">'), 'the sites are grouped, as a launcher');
assert.ok(/<section class="net-num"/.test(html) && /sites, one account/.test(html), 'the numbers panel renders');
assert.ok(!/services up/.test(html) && !/accounts<\/span>/.test(html), 'numbers nobody read are left out');
assert.ok(!/Latest recordings|New jobs|Fresh coupon codes/.test(html), 'an empty column is left out');
assert.ok(/<meta property="og:image" content="https:\/\/openvibe\.network\/shared\/social\/network\.jpg\?v=/.test(html) && !html.includes('__OV_CARD__'), "the share card is the network's own");

// With activity: the items render, escaped.
activity._set({ live: [{ name: 'Al<b>ice', title: 'Hi & bye', url: 'https://openvibe.live/@alice', thumb: 'https://openvibe.live/t.jpg', avatar: 'https://openvibe.media/a', viewers: 1500, category: '' }], liveCount: 1, pastes, posts, recordings: recs, jobs: job, codes: code, deals: deal, places: place, counts: { accounts: 1234, services: { up: 37, live: 38 } } });
({ html } = home.render());
assert.ok(html.includes('LIVE · 1.5k') && html.includes('Al&lt;b&gt;ice') && html.includes('Hi &amp; bye'), 'viewers, names and titles render escaped');
assert.ok(html.includes('data-fallback="https://openvibe.media/a"'), 'a broken thumbnail falls back to the avatar');
assert.ok(html.includes('href="https://openvibe.community/p/one"') && html.includes('href="https://openvibe.blog/@a/b"'));
assert.ok(html.includes('href="https://openvibe.video/v/9"') && html.includes('<code class="now-code">FALL10</code>') && html.includes('Remote · Berlin · via Arbeitnow'), 'recordings, codes and jobs render');
assert.ok(html.includes('<span data-ov-user="gus">gus</span>'), 'a recording\'s channel name carries its username');
assert.ok(html.includes('href="https://openvibe.deals/d/nike-1"') && html.includes('<small>footlocker.com</small>') && html.includes('href="https://openvibe.reviews/e/rated"') && html.includes('Restaurant · Cozy breakfast &amp; an open kitchen.'), 'a deal shows its store; a place shows its kind and a safe summary excerpt');
assert.ok(!html.includes('https://openvibe.reviews/e/widget'), 'no app card in Places to review');
assert.ok(html.indexOf('Fresh deals') < html.indexOf('Fresh coupon codes') && html.indexOf('Fresh coupon codes') < html.indexOf('Places to review'), 'the data sites sit together');
// A Media object is asked for the width drawn (a 36 px face: 96; a 320 px card picture: 640), keeps the full-size
// address and retries it once before the existing fallback. Other picture hosts are used unchanged.
{
    const faceObj = 'https://openvibe.media/o/med_01M644DY8BFX4H7MTRKPGG052R';
    const shotObj = 'https://openvibe.media/o/med_01M6ACHAZPBW24T4624DD7MVFJ';
    activity._set({ live: [{ name: 'Alice', title: 'Hi', url: 'https://openvibe.live/@alice', thumb: 'https://openvibe.live/t.jpg', avatar: faceObj, viewers: 1 }], pastes: [{ title: 'Shot', url: 'https://openvibe.community/p/one', kind: 'Screenshot', shot: shotObj, avatar: '', at: null }], posts: [] });
    const page = home.render().html;
    assert.ok(page.includes(`src="${faceObj}?w=96"`) && page.includes(`data-full="${faceObj}"`), 'a 36 px face asks for 96 and keeps the original');
    assert.ok(page.includes(`src="${shotObj}?w=640"`) && page.includes(`data-full="${shotObj}"`), 'a 320 px card picture asks for 640 and keeps the original');
    assert.ok(page.includes('onerror="if(this.dataset.full&&this.src!==this.dataset.full){this.src=this.dataset.full;return}this.src=this.dataset.fallback"'), 'the original is retried once, then the fallback');
    assert.ok(page.includes('src="https://openvibe.live/t.jpg"') && !page.includes('https://openvibe.live/t.jpg?w='), 'a Live thumbnail is not a Media object and is used unchanged');
}
// What is new: every part is in the page's HTML (crawlers, wider screens); a phone shows one at a time, as tabs, with no
// script (ask 364/367, 2026-11-11, the owner: "self-contained tabs, so the page isn't so freaking huge").
{
    const radios = [...html.matchAll(/<input type="radio" class="now-tab-r" name="now-part" id="now-tab-([a-z]+)" value="\1"( checked)?>/g)];
    assert.ok(radios.length >= 2, 'a tab a part when there is more than one part');
    assert.strictEqual(radios.filter((r) => r[2]).length, 1, 'one part is chosen to start with');
    for (const [, id] of radios) {
        assert.match(html, new RegExp(`<label for="now-tab-${id}">[^<]+</label>`), `${id} has its tab`);
        assert.match(html, new RegExp(`<div class="now-(block|grid)[^"]*" data-now-part="${id}"[^>]* id="now-${id}"`), `${id} is a part in the page`);
    }
    assert.match(html, /\.now-tab-r,\.now-tabs\{display:none\}\n@media \(max-width:600px\)\{/, 'tabs only on a phone');
    assert.ok(html.includes('.now:has(#now-tab-recs:checked) [data-now-part]:not([data-now-part="recs"])'), 'a phone folds the parts not chosen');
    assert.ok(!html.includes('[data-more-part]{display:none'), 'the lower half keeps every section');
}
// The lower half: every section with its own heading; on a phone one at a time as tabs under "More about OpenVibe"
// (showcase.parts, 11-12), every part still in the HTML.
{
    const doc = parseHTML(html).document;
    assert.ok(doc.querySelector('.more > .more-pick-h')?.textContent === 'More about OpenVibe', 'the More block');
    const parts = doc.querySelector('.more > .ov-parts.ov-parts--front');
    assert.ok(parts, 'its parts are tabs on a phone (a front page: 600 px and under)');
    const ids = [...parts.querySelectorAll(':scope > .ov-parts-bar > label')].map((l) => l.getAttribute('for').replace('ovp-more-', ''));
    assert.ok(ids.length >= 4 && ids[0] === 'tools', `a tab per section, Tools first (${ids.join(',')})`);
    for (const id of ids) assert.match(html, new RegExp(`<section class="ov-part" data-part="${id}"><section class="sc-sec[^"]*" id="${id}" data-more-part`), `${id} is a section in the page`);
    assert.ok(!html.includes('<nav class="more-pick"'), 'no jump chips beside the tabs');
}
assert.ok(/<b>1,234<\/b><span>accounts/.test(html) && /<b>37<\/b><span>services up <small>of 38 checked/.test(html) && /<b>1<\/b><span>stream live now/.test(html), 'the numbers read render');
// The most visited things to do lead the intents, with this week's visits on the first five (plan L43). One site counts
// once (Ask Vibe and Chat are both openvibe.chat: Chat carries the number), and no numbers keep the written order.
{
    activity._set({ live: [], pastes: [], posts: [], popularity: { live: 59680, 'media-hub': 1615, tools: 232, games: 151, community: 89, chat: 40, work: 3 } });
    const page = home.render().html;
    const order = [...page.matchAll(/<a class="intent" href="[^"]*" data-id="([a-z-]+)"/g)].map((m) => m[1]);
    assert.deepStrictEqual(order.slice(0, 6), ['live', 'video', 'tools', 'games', 'paste', 'chat'], `most visited first: ${order.slice(0, 8).join(', ')}`);
    assert.match(page, /data-id="live"[\s\S]*?<em class="intent-n">60k visits this week<\/em>/, 'the count says what it counts');
    assert.match(page, /data-id="video"[\s\S]*?<em class="intent-n">1.6k visits this week<\/em>/);
    assert.strictEqual([...page.matchAll(/class="intent-n"/g)].length, 5, 'only the first five say a number');
    assert.ok(order.indexOf('vibe') > order.indexOf('chat'), 'Ask Vibe does not borrow Chat\'s number');
    assert.match(page, /aria-label="What you can do here, most visited this week first"/);
    activity._set({ live: [], pastes: [], posts: [] });
    const plain = home.render().html;
    const plainOrder = [...plain.matchAll(/<a class="intent" href="[^"]*" data-id="([a-z-]+)"/g)].map((m) => m[1]);
    assert.deepStrictEqual(plainOrder.slice(0, 3), ['vibe', 'live', 'tools'], 'without numbers, the written order');
    assert.ok(!plain.includes('class="intent-n"'), 'and no counts');
}
// Render the real home with Search documents, fail one source independently, then test a day-long outage
// and a late first visit before any background refresh can replace the old snapshot.
(async () => {
    const oldNow = Date.now;
    let now = Date.UTC(2026, 11, 18);
    const DAY_MS = 24 * 60 * 60 * 1000;
    const fetch = (failed = new Set()) => async (address) => {
        const u = new URL(address);
        const owner = u.searchParams.get('owner');
        const type = u.searchParams.get('type');
        if (u.pathname !== '/api/v1/search' || failed.has(owner)) return { ok: false };
        if (owner === 'deals' && type === 'offer') {
            assert.strictEqual(u.searchParams.get('facet.status'), 'active');
            assert.strictEqual(u.searchParams.get('facet.freshness'), 'fresh');
            return { ok: true, json: async () => offerAnswer };
        }
        if (owner === 'reviews' && type === 'entity') {
            assert.deepStrictEqual(u.searchParams.getAll('facet.kind'), ['restaurant', 'place'], 'Search selects place types before truncating the result');
            return { ok: true, json: async () => placeAnswer };
        }
        return { ok: false };
    };
    const present = () => home.render().html;
    const hasDeal = (page) => page.includes('href="https://openvibe.deals/d/nike-1"');
    const hasPlace = (page) => page.includes('href="https://openvibe.reviews/e/rated"');
    try {
        Date.now = () => now;
        activity._set({ codes: code });
        await activity.refresh({ fetch: fetch() });
        assert.ok(hasDeal(present()) && hasPlace(present()), 'fresh answers fill both panels');

        now += 61_000;
        await activity.refresh({ fetch: fetch(new Set(['deals'])) });
        assert.ok(!hasDeal(present()) && hasPlace(present()), 'one failed source clears only its own panel');
        await activity.refresh({ fetch: fetch() });
        assert.ok(hasDeal(present()) && hasPlace(present()), 'recovery repopulates both panels');

        now += DAY_MS;
        await activity.refresh({ fetch: fetch(new Set(['deals', 'reviews'])) });
        assert.ok(!hasDeal(present()) && !hasPlace(present()), '24h old unavailable recommendations are not advertised');
        assert.ok(present().includes('FALL10'), 'older panels retain their existing outage fallback');

        await activity.refresh({ fetch: fetch() });
        const warm = home.render();
        assert.ok(hasDeal(warm.html) && hasPlace(warm.html));
        now += DAY_MS; // no new response yet: a cached page must not show yesterday's recommendations
        const aged = home.render();
        assert.notStrictEqual(aged.etag, warm.etag, 'the HTML cache is invalidated when the panels age out');
        assert.ok(!hasDeal(aged.html) && !hasPlace(aged.html), 'stale panels are hidden even before the next refresh completes');
    } finally {
        Date.now = oldNow;
    }
    {
        // 12-18 (the owner: "These look dumb as all Vs no labels"): every tile names its icon, so ov-icons' mount() keeps
        // the sprite glyph instead of redrawing an unnamed .ov-icon as the OpenVibe V.
        const page = home.render().html;
        const tiles = [...page.matchAll(/<span class="ov-icon"([^>]*)><svg viewBox="0 0 48 48"><use href="#ovi-([a-z0-9-]+)"/g)];
        assert.ok(tiles.length > 20, `tiles drawn: ${tiles.length}`);
        const head = page.slice(0,page.indexOf('</head>'));
        assert.match(head,/\.ov-appicon\{[^}]*width:var\(--ova-size\);height:var\(--ova-size\)/,'repeated sprite boxes have their sizes in the first HTML');
        assert.match(head,/\.ov-appicon>\.ov-icon svg\{[^}]*width:126%;height:126%/,'art fits its sized, clipped app box before external CSS');
        assert.equal((head.match(/\.ov-appicon\{--ova-h:/g)||[]).length,1,'identical app sizing CSS transmitted once');
        assert.ok(!head.includes('/js/icon-sizes.js'),'no extra homepage script for server-rendered sprite sizes');
        assert.ok(tiles.every(([, attrs, name]) => attrs.includes(`data-icon="${name}"`) && attrs.includes(`data-ovi="${name}"`)), 'every tile names its own icon');
        const { document } = parseHTML(page);
        const directory = document.querySelector('#network .home-fade');
        const disclosure = directory.querySelector('details.home-fade-disclosure');
        assert.equal(disclosure.hasAttribute('open'), false);
        assert.match(disclosure.querySelector('summary').textContent, /Show all \d+ neighbourhoods/);
        assert.ok(disclosure.querySelectorAll('.home-fade-body a[href]').length > 10, 'the real directory stays in the disclosure');
        const preview = directory.querySelector('.home-fade-preview');
        assert.equal(preview.getAttribute('aria-hidden'), 'true');
        assert.equal(preview.hasAttribute('inert'), true);
        assert.ok(preview.querySelector('li svg use'), 'the fade previews real sites');
        assert.equal(preview.querySelector('a, button, input, [tabindex]'), null, 'the fade has no interactive elements');
    }
    console.log('home front door: all checks passed');
})().catch((err) => { console.error(err); process.exitCode = 1; });
