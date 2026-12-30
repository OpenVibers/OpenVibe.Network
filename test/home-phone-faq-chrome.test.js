'use strict';
// The phone FAQ's native disclosure, using the exact printed home and locked styles before application scripts.
// Nothing leaves the fixture: remote markup assets are removed; browser requests are blocked.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { parseHTML } = require('linkedom');
const h = require('openvibe-shared/browser-harness');
const { PNG } = require('pngjs');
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
    style.textContent = 'html *{animation:none!important}';
    d.head.append(style);
    d.documentElement.setAttribute('data-ov-motion', 'on');
    d.documentElement.setAttribute('data-theme-mode', theme === 'daylight' ? 'light' : 'dark');
    return 'data:text/html;base64,' + Buffer.from('<!doctype html>' + d.documentElement.outerHTML).toString('base64');
}
const STATE = `(() => {
    const d=document.querySelector('#faq .faq-grid--phone details:nth-child(2)'),s=d.querySelector('summary'),q=s.querySelector('h3'),a=d.querySelector('p'),c=s.querySelector('.faq-chevron');
    const box=e=>{const r=e.getBoundingClientRect();return {x:r.left,y:r.top,right:r.right,bottom:r.bottom,w:r.width,h:r.height};};
    const angle=c=>{if(!c)return null;const m=getComputedStyle(c).transform;if(m==='none')return 0;const v=new DOMMatrix(m);return Math.round(Math.atan2(v.b,v.a)*180/Math.PI);};
    return {doc:document.documentElement.scrollWidth,client:document.documentElement.clientWidth,open:d.open,card:box(d),summary:box(s),question:box(q),answer:box(a),answerTextX:a.getBoundingClientRect().left+parseFloat(getComputedStyle(a).paddingLeft||0),chevron:c&&box(c),glyph:c?.querySelector('use')?.getAttribute('href'),
        angle:angle(c),motion:c&&getComputedStyle(c).transitionDuration,focus:s.matches(':focus-visible'),outline:getComputedStyle(d).outlineStyle,outlineWidth:getComputedStyle(d).outlineWidth,
        target:document.elementFromPoint(d.getBoundingClientRect().left+3,s.getBoundingClientRect().top+s.getBoundingClientRect().height/2)?.closest('summary')===s,
        visible:[...document.querySelectorAll('#faq .faq-item')].filter(n=>n.getClientRects().length).length};
})()`;
const lum=c=>c.map(v=>v/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4).reduce((n,x,i)=>n+x*[.2126,.7152,.0722][i],0);
const contrast=(a,b)=>(Math.max(lum(a),lum(b))+.05)/(Math.min(lum(a),lum(b))+.05);
async function painted(p,s,label){
    const shot=async()=>PNG.sync.read(Buffer.from((await p.send('Page.captureScreenshot',{format:'png'})).data,'base64'));
    const frame=()=>p.evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
    const full=await shot();
    await p.evaluate("document.querySelector('#faq .faq-grid--phone details:nth-child(2) .faq-chevron').style.visibility='hidden'");
    await frame();const blank=await shot();
    await p.evaluate("document.querySelector('#faq .faq-grid--phone details:nth-child(2) .faq-chevron').style.visibility=''");
    await frame();
    const viewport=await p.evaluate('({w:innerWidth,h:innerHeight})'),sx=full.width/viewport.w,sy=full.height/viewport.h;
    let ink=0;
    for(let y=Math.max(0,Math.floor(s.chevron.y*sy));y<Math.min(full.height,Math.ceil(s.chevron.bottom*sy));y++)
        for(let x=Math.max(0,Math.floor(s.chevron.x*sx));x<Math.min(full.width,Math.ceil(s.chevron.right*sx));x++){
            const i=(y*full.width+x)*4;
            if(contrast([...full.data.subarray(i,i+3)],[...blank.data.subarray(i,i+3)])>=3)ink++;
        }
    assert.ok(ink>=6,`${label}: the actual shared chevron paints contrasting pixels (${ink})`);
    return ink;
}
const key=async(p,k,c,v)=>{await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:k,code:c,windowsVirtualKeyCode:v,...(k==='Enter'?{text:'\r',unmodifiedText:'\r'}:{})});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:k,code:c,windowsVirtualKeyCode:v});};
const settle=p=>p.evaluate("document.getAnimations().forEach(a=>{try{a.finish()}catch{}}), true");
(async()=>{
    if(process.env.OV_SKIP_BROWSER==='1'||!h.findChrome())throw new Error('home-phone-faq-chrome needs real Chrome');
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ov-phone-faq-'));
    const b=await h.launch({tmpDir:tmp});const report=[];
    try{
        for(const theme of ['vibe','daylight']) for(const width of [320,390,600,601,1280]){
            const ctx=await b.newContext(),p=await h.openPage(b,ctx,{width,height:900,block:['https://*','http://*']});
            try{
                await p.goto(fixture(theme),{maxMs:20000});
                if(width>600){
                    const wide=await p.evaluate(`(() => { const f=document.querySelector('#faq'),v=[...f.querySelectorAll('.faq-item')].filter(n=>n.getClientRects().length);return {doc:document.documentElement.scrollWidth,client:document.documentElement.clientWidth,chevrons:[...f.querySelectorAll('.faq-chevron')].filter(n=>n.getClientRects().length).length,pairs:v.map(n=>[n.querySelector('dt')?.textContent.trim(),n.querySelector('p')?.textContent.trim()])};})()`);
                    assert.equal(wide.doc,wide.client,`${theme} ${width}: desktop fits`);assert.equal(wide.chevrons,0,`${theme} ${width}: phone chevrons absent from wide layout`);assert.deepEqual(wide.pairs,schema.mainEntity.map(pair),`${theme} ${width}: all wide Q/A unchanged`);
                    report.push(`${theme} ${width}: wide Q/A unchanged`);continue;
                }
                await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5});
                await p.evaluate("document.querySelector('label[for=ovp-more-faq]').click();document.querySelector('#faq .faq-grid--phone details:nth-child(2) summary').scrollIntoView({block:'center',behavior:'instant'})");
                let s=await p.evaluate(STATE);
                assert.equal(s.visible,schema.mainEntity.length,`${theme} ${width}: one set of questions`);
                assert.equal(s.doc,s.client,`${theme} ${width}: no sideways scroll`);
                assert.ok(s.chevron&&s.chevron.w>=16&&s.chevron.h>=16&&s.glyph==='#faq-c',`${theme} ${width}: shared chevron is drawn`);
                assert.ok(s.chevron.right<=s.card.right-12&&s.chevron.x>=s.question.right,`${theme} ${width}: chevron on the right, does not cover question`);
                assert.ok(s.summary.h>=44&&Math.abs(s.card.h-s.summary.h)<=2.1&&s.summary.x-s.card.x<=1.1&&s.card.right-s.summary.right<=1.1&&s.target,`${theme} ${width}: full closed card hit target`);
                assert.equal(s.angle,0,`${theme} ${width}: closed chevron points right`);
                if(width===390)await painted(p,s,`${theme} closed chevron`);
                assert.ok(parseFloat(s.motion)>0,`${theme} ${width}: motion on turns chevron`);
                const x=s.card.x+3,y=s.summary.y+s.summary.h/2;
                await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                await settle(p);s=await p.evaluate(STATE);
                assert.ok(s.open,`${theme} ${width}: touching the outer card edge opens it`);
                assert.equal(s.angle,90,`${theme} ${width}: open chevron turns down`);
                assert.ok(Math.abs(s.answer.y-s.question.bottom-8)<=1,`${theme} ${width}: question-answer gap8 (got ${s.answer.y-s.question.bottom})`);
                assert.ok(Math.abs(s.answerTextX-s.question.x)<=1,`${theme} ${width}: answer aligned to card's inner left`);
                assert.equal(s.doc,s.client,`${theme} ${width}: open card fits`);
                await p.evaluate("document.documentElement.dataset.ovMotion='off';document.querySelector('#faq .faq-grid--phone details:first-child summary').focus()");
                await key(p,'Tab','Tab',9);
                s=await p.evaluate(STATE);
                assert.ok(s.focus&&s.outline==='solid'&&parseFloat(s.outlineWidth)>=2,`${theme} ${width}: keyboard focus outlines the whole card`);
                assert.equal(parseFloat(s.motion),0,`${theme} ${width}: Off gives no chevron transition`);
                await key(p,'Enter','Enter',13);await h.eventually(async()=>assert.equal((await p.evaluate(STATE)).open,false));s=await p.evaluate(STATE);
                assert.equal(s.open,false,`${theme} ${width}: Enter closes`);assert.equal(s.angle,0,`${theme} ${width}: Off closes instantly`);
                await key(p,'Enter','Enter',13);await h.eventually(async()=>assert.equal((await p.evaluate(STATE)).open,true));s=await p.evaluate(STATE);
                assert.ok(s.open&&s.angle===90,`${theme} ${width}: Enter opens and Off turns instantly`);
                if(width===390){
                    await painted(p,s,`${theme} open chevron`);
                    await p.send('Emulation.setEmulatedMedia',{features:[{name:'forced-colors',value:'active'}]});
                    await p.evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
                    const forced=await p.evaluate(STATE);await painted(p,forced,`${theme} forced-colors chevron`);
                    await p.send('Emulation.setEmulatedMedia',{features:[]});
                }
                report.push(`${theme} ${width}: whole card, chevron, gap ${(s.answer.y-s.question.bottom).toFixed(1)}px, keyboard and Off pass`);
            }finally{await p.close();await ctx.dispose();}
        }
    }finally{await b.close();fs.rmSync(tmp,{recursive:true,force:true});}
    console.log(report.join('\n'));console.log('home-phone-faq-chrome: ok');
})().catch(e=>{console.error(e);process.exitCode=1;});

