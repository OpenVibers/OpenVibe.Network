'use strict';
/**
 * SEO keywords (M5-1): the Network front door's static head carries the words people search
 * (free live streaming without OBS, free chat rooms, video hosting) in its title, description
 * and keywords, mirrored in Open Graph/Twitter, plus a WebApplication JSON-LD node naming the
 * network's features. The same static nodes serve every reader, signed in or out: nothing
 * per-person is in the head.
 *
 *   node test/seo-keywords-rb.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

(async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const head = html.split('</head>')[0];
    const meta = (attr, name) => {
        const m = new RegExp(`<meta ${attr}="${name}" content="([^"]*)"`).exec(head);
        return m ? m[1] : '';
    };

    const title = /<title>([^<]*)<\/title>/.exec(head)[1];
    assert.match(title, /free live streaming/i, 'title carries the search phrase');
    assert.ok(title.length <= 60, `title fits 60 chars (${title.length}): ${title}`);

    const description = meta('name', 'description');
    assert.match(description, /free live streaming without OBS/i, 'description: free streaming without OBS');
    assert.match(description, /free chat rooms/i, 'description: free chat rooms');
    assert.match(description, /video hosting/i, 'description: video hosting');
    assert.ok(description.length <= 160, `description fits 160 chars (${description.length})`);

    assert.strictEqual(meta('property', 'og:title'), title, 'og:title mirrors the title');
    assert.strictEqual(meta('name', 'twitter:title'), title, 'twitter:title mirrors the title');
    assert.strictEqual(meta('property', 'og:description'), description, 'og:description mirrors the description');
    assert.strictEqual(meta('name', 'twitter:description'), description, 'twitter:description mirrors the description');

    assert.match(meta('name', 'keywords'), /twitch alternative/i, 'keywords carry the alternative search');
    assert.match(meta('name', 'keywords'), /upload video free/i, 'keywords carry upload free');

    const ld = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(head)[1];
    const graph = JSON.parse(ld)['@graph'];
    const app = graph.find((n) => n['@type'] === 'WebApplication');
    assert.ok(app, 'WebApplication node present');
    assert.ok(Array.isArray(app.featureList) && app.featureList.length >= 4, 'featureList names the features');
    assert.match(app.featureList.join(' '), /without OBS/i, 'featureList carries without-OBS');
    assert.match(app.featureList.join(' '), /chat rooms/i, 'featureList carries chat rooms');
    assert.ok(!graph.some((n) => n['@type'] === 'WebSite'), 'no static WebSite node: the renderer injects the single served one (same #site id)');
    const renderSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'home', 'render.js'), 'utf8');
    assert.ok(renderSrc.includes(`description: '${description}'`), 'the injected WebSite description matches the meta description verbatim');
    const mainAt = html.indexOf('<main id="main">');
    const heroAt = html.indexOf('<section class="hero">');
    assert.ok(mainAt >= 0 && heroAt > 0 && heroAt < mainAt, 'the hero stays outside <main> (boost persistent-shell contract)');
    const searchlineAt = html.indexOf('class="home-searchline"');
    assert.ok(searchlineAt > mainAt && searchlineAt < html.indexOf('<!--OV:HOME-->'), 'the search-terms line sits inside <main> where twins and variants read');
    assert.match(html, /Browsing and every tool work without an account/, 'guest line scopes no-account to browsing/tools');
    assert.match(html, /free video hosting with a free account/, 'streaming/hosting copy names the free account they need');
    assert.ok(graph.some((n) => n['@type'] === 'Organization'), 'Organization node kept');
    assert.ok(!/\/my|\/admin|\/login/.test(JSON.stringify(graph)), 'no per-person or account paths in structured data');

    assert.match(html, /free live streaming without OBS/i, 'hero copy carries the phrase');

    console.log('seo-keywords-rb: all assertions passed');
})().catch((e) => { console.error(e); process.exit(1); });
