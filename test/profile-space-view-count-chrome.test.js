'use strict';
// Public Space cards use the same immutable display ref as Space's own gallery.
// Only the real public-row projection and card renderer, with invented labels;
// no profile service, view collector, account, remote calls or real content.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseHTML } = require('linkedom');
const { publicPlacesHtml, renderPage } = require('../server/profile/public');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES, deriveTokens } = require('openvibe-shared/builtin-themes');
const code = fs.readFileSync(path.join(__dirname, '../server/profile/public.js'), 'utf8');
const projection = code.slice(code.indexOf('    async function spacePlaces('), code.indexOf('    // The person\'s hosted websites'));
assert.ok(projection.includes('return (Array.isArray(body.spaces)'));
const A = 'spc_' + '0'.repeat(26), B = 'spc_' + '1'.repeat(26);
const rows = [
    { id: A, slug: 'one', name: 'Fixture one' },
    { id: B, slug: 'two', name: 'Fixture two' },
    { slug: 'old', name: 'Old fixture' },
    { id: 'not-a-space', slug: 'invalid', name: 'Invalid ref fixture' },
];
const project = new Function('publicJson', 'spaceBase', 'SPACE_SITE', `${projection}\nreturn spacePlaces;`)(async () => ({ spaces: rows }), 'https://fixture.invalid', 'https://openvibe.space');
const cardsOf = html => [...parseHTML(html).document.querySelectorAll('.pf-place a')].map(a => ({
    name: a.querySelector('strong').textContent, href: a.getAttribute('href'), ref: a.getAttribute('data-ov-view'),
    site: a.getAttribute('data-ov-view-site'), count: a.querySelectorAll('.pf-meta [data-ov-view-count]').length,
}));
(async () => {
    const spaces = await project('fixture');
    assert.deepEqual(JSON.parse(JSON.stringify(spaces)), rows.map(s => ({ title: s.name, url: `https://openvibe.space/spaces/${s.slug}` })), 'public response fields unchanged');
    const places = { spaces, sites: [{ name: 'Hosted fixture', hostname: 'example.invalid', url: 'https://example.invalid/' }] };
    const html = publicPlacesHtml(places, true);
    const cards = cardsOf(html);
    assert.deepEqual(cards.map(c => [c.name, c.ref, c.site, c.count]), [
        ['Fixture one', `space:space:${A}`, 'network', 1],
        ['Fixture two', `space:space:${B}`, 'network', 1],
        ['Old fixture', null, null, 0], ['Invalid ref fixture', null, null, 0], ['Hosted fixture', null, null, 0],
    ], 'only real Space refs have one count place; missing/invalid IDs keep their links');
    assert.equal(cards[0].href, 'https://openvibe.space/spaces/one');
    assert.ok(cardsOf(publicPlacesHtml(places, false)).every(c => c.ref === null && c.count === 0), 'existing uncounted rendering stays uncounted');
    const person = { username: 'fixture', display_name: 'Fixture', subject_id: 'usr_' + '0'.repeat(26), profile_public: 1 };
    const inventory = { total: 0, items: [], showcase: [], badges: [], achievements: { total: 0, games: [] } };
    const rendered = renderPage(person, inventory, undefined, places);
    assert.deepEqual(cardsOf(rendered), cards, 'full public profile renderer draws these cards unchanged');
    assert.ok(cardsOf(renderPage(person, inventory, undefined, places, null, [], { track: false })).every(c => c.ref === null && c.count === 0), 'full uncounted profile has no Space refs or count slots');
    console.log('profile-space-view-count: canonical ref, prior response shape and ordinary count-place controls passed');
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
        if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('profile-space-view-count: Chrome required');
        console.log('profile-space-view-count: Chrome skipped'); return;
    }
    // Real card CSS and markup; network and all original scripts omitted, local text stands in for a fetched count.
    const css = /<style>([\s\S]*?)<\/style>/.exec(rendered)?.[1];
    assert.ok(css && css.includes('.pf-places'));
    const browser = await h.launch({ args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
        for (const width of [390, 1280]) for (const theme of ['paper', 'vibe']) {
            const context = await browser.newContext();
            try {
                const p = await h.openPage(browser, context, { width, height: 844, block: ['https://*', 'http://*'] });
                const t = BUILTIN_THEMES.find(t => t.id === theme);
                const tokens = Object.entries({ ...t.variables, ...deriveTokens(t.variables, t.mode) }).map(([k,v]) => `${k}:${v}`).join(';');
                await p.goto('data:text/html;base64,' + Buffer.from(`<!doctype html><html data-theme-mode="${theme === 'paper' ? 'light' : 'dark'}" data-ov-motion="off"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';connect-src 'none';form-action 'none'"><style>${css}\n:root{${tokens}}body{margin:0;padding:16px;background:var(--bg-primary);color:var(--text-primary);font:16px system-ui}</style></head><body>${html}</body></html>`).toString('base64'));
                const observed = await p.evaluate(`(()=>{const cards=[...document.querySelectorAll('.pf-place a')];cards[0].querySelector('[data-ov-view-count]').textContent='0';cards[1].querySelector('[data-ov-view-count]').textContent='1,234';window.activated=0;for(const a of cards)a.addEventListener('click',e=>{e.preventDefault();window.activated++});const g=cards.map(a=>{const r=a.getBoundingClientRect();return [r.width,r.height,r.left,r.right]});return {g,wide:document.documentElement.scrollWidth,viewport:innerWidth,counts:cards.slice(0,2).map(a=>a.querySelector('[data-ov-view-count]').textContent)}})()`);
                assert.deepEqual(observed.counts, ['0','1,234']);
                assert.ok(observed.wide <= observed.viewport && observed.g.every(([w,h,left,right]) => w>=44 && h>=44 && left>=-1 && right<=width+1), JSON.stringify(observed));
                const key = async (key, code, vk) => { for (const type of ['keyDown','keyUp']) await p.send('Input.dispatchKeyEvent', { type,key,code,windowsVirtualKeyCode:vk }); };
                await key('Tab','Tab',9);
                assert.equal(await p.evaluate("document.activeElement.matches('.pf-place a[data-ov-view]')"), true);
                await key('Enter','Enter',13);
                await h.eventually(async()=>assert.equal(await p.evaluate('window.activated'),1));
                if (width === 390) {
                    await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                    const pt=await p.evaluate(`(()=>{const r=document.querySelector('.pf-place a').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
                    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[pt]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                    await h.eventually(async()=>assert.equal(await p.evaluate('window.activated'),2));
                }
                console.log(`profile-space-view-count: ${width} ${theme}, ${JSON.stringify(observed)}; input controls passed`);
            } finally { await context.dispose(); }
        }
    } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1});
