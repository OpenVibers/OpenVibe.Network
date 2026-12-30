'use strict';
// Home More/FAQ layout, using the real printed home and locked shared styles, before application scripts.
// Nothing leaves the fixture: remote markup assets are removed; browser requests are blocked.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { parseHTML } = require('linkedom');
const h = require('openvibe-shared/browser-harness');
const themes = require('openvibe-shared/builtin-themes');
const activity = require('../server/home/activity');
const home = require('../server/home/render');

activity.setEnabled(false);
const printed = home.render().html;
const doc = parseHTML(printed).document;
const schema = [...doc.querySelectorAll('script[type="application/ld+json"]')].flatMap(s => {
    try { const o = JSON.parse(s.textContent); return Array.isArray(o['@graph']) ? o['@graph'] : [o]; } catch { return []; }
}).find(o => o['@type'] === 'FAQPage');
assert.ok(schema && schema.mainEntity.length > 1, 'the printed FAQ data is present');
const pair = (p) => [p.name, p.acceptedAnswer.text];

function fixture(theme) {
    const d = parseHTML(printed).document;
    d.querySelectorAll('script, link:not([rel="stylesheet"]), iframe').forEach(n => n.remove());
    for (const l of d.querySelectorAll('link[rel="stylesheet"]')) {
        const url = new URL(l.getAttribute('href'), 'https://fixture.invalid');
        assert.equal(url.origin, 'https://fixture.invalid', 'local styles only');
        const base = path.basename(url.pathname);
        assert.ok(url.pathname === '/shared/' + base, 'shared stylesheet only');
        const style = d.createElement('style');
        style.textContent = base === 'theme-season.css' ? require('openvibe-shared/theme-season').css() : fs.readFileSync(path.join(__dirname, '../node_modules/openvibe-shared', base), 'utf8');
        l.replaceWith(style);
    }
    // No picture data or external media is fetched. Removing resource addresses leaves authored card geometry.
    d.querySelectorAll('[src],[srcset],[poster]').forEach(n => { for (const k of ['src','srcset','poster']) n.removeAttribute(k); });
    const t = themes.BUILTIN_THEMES.find(t => t.slug === theme);
    const vars = { ...t.variables, ...themes.deriveTokens(t.variables) };
    const style = d.createElement('style');
    d.documentElement.setAttribute('style', Object.entries(vars).map(([k,v]) => k + ':' + v).join(';'));
    style.textContent = 'html[data-ov-motion="off"] *{animation:none!important;transition:none!important}';
    d.head.append(style);
    d.documentElement.setAttribute('data-ov-motion', 'off');
    d.documentElement.setAttribute('data-theme-mode', theme === 'daylight' ? 'light' : 'dark');
    return 'data:text/html;base64,' + Buffer.from('<!doctype html>' + d.documentElement.outerHTML).toString('base64');
}
const STATE = `(() => {
    const shown = n => !!n && n.getClientRects().length > 0;
    const box = n => {const r=n.getBoundingClientRect();return {x:r.left,y:r.top,bottom:r.bottom,h:r.height,w:r.width};};
    const faq = document.querySelector('#faq'), more=document.querySelector('.more'), title=more.querySelector('.more-pick-h'), ref=document.querySelector('#popular>h2');
    const heads=[...more.querySelectorAll('.ov-part .sc-sec>h2')].filter(shown);
    const cards=[...faq.querySelectorAll('.faq-item')].filter(shown).map(n=>{
        const q=n.querySelector('h3,dt'),a=n.querySelector('p'),b=box(n),ab=a&&shown(a)&&!n.matches('details:not([open])')?box(a):null;
        return {...b,q:q?.textContent.trim(),a:a?.textContent.trim(),answer:!!ab,answerBottom:ab?.bottom||0,answerTop:ab?.y||0,questionBottom:q?box(q).bottom:0,summary:n.querySelector('summary')?box(n.querySelector('summary')):null};
    });
    return {vw:innerWidth,doc:document.documentElement.scrollWidth,client:document.documentElement.clientWidth,mainTitle:shown(title),mainX:box(title.firstElementChild||title).x,refX:box(ref.firstElementChild||ref).x,heads:heads.map(n=>({name:n.textContent.trim(),x:box(n).x})),cards,
        mobile:innerWidth<=600,moreHeight:more.getBoundingClientRect().height,guess:parseFloat(getComputedStyle(more).getPropertyValue('--ov-fold-guess'))};
})()`;

// The page's text version (/index.md, what agents and search engines read) has every question once too.
const twin = require('openvibe-shared/agent-layer').markdownTwin({ html: printed, canonical: 'https://openvibe.network/', title: 'OpenVibe.Network' });
for (const item of schema.mainEntity) assert.equal(String(twin).split(item.name).length - 1, 1, `the text version has "${item.name}" once`);

(async () => {
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) throw new Error('home-more-wide-chrome needs real Chrome');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-home-more-'));
    const b = await h.launch({tmpDir:tmp});
    const report=[];
    try {
        for (const theme of ['vibe','daylight']) for (const width of [1280,1600,768,699,660,659,601,600,390,320]) {
            const ctx=await b.newContext();
            const p=await h.openPage(b,ctx,{width,height:900,block:['https://*','http://*']});
            try {
                await p.goto(fixture(theme),{maxMs:20000});
                const get=()=>p.evaluate(STATE);
                let s=await get();
                const defaultHeight=s.moreHeight;
                assert.ok(Math.abs(s.guess-defaultHeight)<650,`${theme} ${width}: fold guess ${s.guess} follows default More height ${Math.round(defaultHeight)}`);
                assert.equal(s.doc,s.client,`${theme} ${width}: no horizontal overflow`);
                if (s.mobile) {
                    assert.ok(s.mainTitle,`${theme} ${width}: More title is present on phone`);
                    assert.ok(Math.abs(s.mainX-s.refX)<=1,`${theme} ${width}: one left edge, title ${s.mainX} / section ${s.refX}`);
                    // Native CSS tab and native disclosure still work even without app scripts.
                    await p.evaluate("document.querySelector('label[for=ovp-more-faq]').click()");
                    s=await get();
                    assert.equal(s.doc,s.client,`${theme} ${width}: FAQ tab has no horizontal overflow`);
                    assert.equal(s.cards.length,schema.mainEntity.length,`${theme} ${width}: no duplicate exposed FAQ cards`);
                    assert.equal(s.cards.filter(c=>c.answer).length,1,`${theme} ${width}: only first phone answer open`);
                    assert.deepEqual(s.cards.map(c=>[c.q,c.a]),schema.mainEntity.map(pair),`${theme} ${width}: phone Q/A is the same FAQ data`);
                    for (const c of s.cards.filter(c=>!c.answer)) assert.ok(c.summary&&c.h-c.summary.h<=36,`${theme} ${width}: closed question not stretched: ${c.h}/${c.summary?.h}`);
                    await p.evaluate("document.querySelector('#faq details:nth-child(2) summary').click()");
                    const opened=await get();
                    assert.equal(opened.doc,opened.client,`${theme} ${width}: open phone answers still fit`);
                    assert.equal(opened.cards.filter(c=>c.answer).length,2,`${theme} ${width}: native tap opens question`);
                    await p.evaluate("document.querySelector('#faq details:nth-child(2) summary').click()");
                    assert.equal((await get()).cards.filter(c=>c.answer).length,1,`${theme} ${width}: native close returns`);
                } else {
                    assert.equal(s.mainTitle,false,`${theme} ${width}: stacked parts need no umbrella heading`);
                    assert.ok(s.heads.length>=2&&s.heads.every(h=>Math.abs(h.x-s.refX)<=1),`${theme} ${width}: one left edge ${JSON.stringify(s.heads)} vs ${s.refX}`);
                    assert.equal(s.cards.length,schema.mainEntity.length,`${theme} ${width}: no duplicate exposed FAQ cards`);
                    assert.ok(s.cards.every(c=>c.answer),`${theme} ${width}: every answer visible with no press`);
                    assert.deepEqual(s.cards.map(c=>[c.q,c.a]),schema.mainEntity.map(pair),`${theme} ${width}: visible Q/A equals FAQ data`);
                    // An answer stands right under its question, and its card ends where the answer ends: no hole in any card.
                    for (const c of s.cards) {
                        const gap=c.answerTop-c.questionBottom, rest=c.bottom-c.answerBottom;
                        assert.ok(gap>=0&&gap<=14,`${theme} ${width}: the answer is right under its question (${gap}px, ${c.q})`);
                        assert.ok(rest>=0&&rest<=26,`${theme} ${width}: the card ends with its answer (${rest}px left, ${c.q})`);
                    }
                }
                report.push(`${theme} ${width}: ${s.cards.length} visible questions, ${s.cards.filter(c=>c.answer).length} answers, More ${Math.round(s.moreHeight)}px, guess ${s.guess}px`);
            } finally { await p.close(); await ctx.dispose(); }
        }
    } finally { await b.close(); fs.rmSync(tmp,{recursive:true,force:true}); }
    console.log(report.join('\n'));console.log('home-more-wide-chrome: ok');
})().catch(e=>{ console.error(e); process.exitCode=1; });

