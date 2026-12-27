'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const root = path.join(__dirname, '..');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const html = fs.readFileSync(path.join(root, 'public/my.html'), 'utf8');
const profile = fs.readFileSync(path.join(root, 'public/js/my/profile.js'), 'utf8');
const behavior = profile.slice(profile.indexOf("    const share = document.getElementById('avatar-share-pics');"), profile.indexOf('    const paint = () =>'));
assert.ok(behavior.includes("method: 'PUT'"));
const documentHtml = html.replace(/<script\b[^>]*src=[^>]*><\/script>/g, '')
    .replace('</head>', `<script>localStorage.setItem('ov_display',JSON.stringify({scheme:'auto',at:Date.now()}));</script><script src="/shared/theme-loader.js"></script><link rel="stylesheet" href="/shared/ov-forms.css"></head>`);
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(documentHtml); }
    const file = u.pathname.startsWith('/shared/') ? path.join(shared, path.basename(u.pathname)) : u.pathname === '/css/my.css' ? path.join(root, 'public/css/my.css') : null;
    if (file && fs.existsSync(file)) { res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'application/javascript' : 'text/css' }); return res.end(fs.readFileSync(file)); }
    res.writeHead(404); res.end();
});
(async () => {
    assert.ok(h.findChrome(), 'requires real Chrome');
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-avatar-sharing-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        for (const width of [390, 1280]) for (const mode of ['dark', 'light']) {
            const page = await h.openPage(browser, await browser.newContext(), { width, height: 1000 });
            await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: mode }] });
            await page.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
            await page.evaluate(`(() => {
                window.savedShare=true;window.failSave=false;window.failRead=false;window.writes=[];
                window.apiFetch=async(p,o={})=>{if(o.method==='PUT'){writes.push(JSON.parse(o.body));savedShare=JSON.parse(o.body).share;if(failSave)throw Error('lost response');}else if(failRead)throw Error('offline');return{share:savedShare};};
                const msg=document.getElementById('avatar-msg');
                ${behavior}
                document.getElementById('avatar-preview').src='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#456675"/><text x="32" y="43" text-anchor="middle" font-size="35" fill="white">B</text></svg>');
                document.getElementById('avatar-card').scrollIntoView({block:'center'});
            })()`);
            const got = JSON.parse(await page.evaluate(`JSON.stringify((()=>{const c=document.getElementById('avatar-card'),i=document.getElementById('avatar-share-pics'),l=i.closest('label');return{theme:document.documentElement.getAttribute('data-theme-mode'),overflow:document.documentElement.scrollWidth-innerWidth,checked:i.checked,disabled:i.disabled,height:l.getBoundingClientRect().height,text:l.textContent,explain:c.textContent,font:parseFloat(getComputedStyle(l).fontSize)};})())`));
            assert.equal(got.theme, mode); assert.ok(got.overflow <= 0, JSON.stringify(got));
            assert.equal(got.checked, true); assert.equal(got.disabled, false); assert.ok(got.height >= 44 && got.font >= 12);
            assert.match(got.text, /Also show my new profile pictures on OpenVibe.Pics/);
            assert.match(got.explain, /On by default for pictures that already go to the public feed/);
            await page.evaluate("document.getElementById('avatar-share-pics').click()");
            await new Promise((r) => setTimeout(r, 40));
            assert.equal(await page.evaluate('savedShare'), false, 'one switch saves the persistent choice');
            await page.evaluate("failSave=true;document.getElementById('avatar-share-pics').click()");
            await new Promise((r) => setTimeout(r, 40));
            assert.equal(await page.evaluate("document.getElementById('avatar-share-pics').checked"), true, 'lost save response reads back the confirmed value');
            if (process.env.OV_SHOTS) {
                fs.mkdirSync(process.env.OV_SHOTS, { recursive: true });
                const shot=await page.send('Page.captureScreenshot',{format:'png'});
                fs.writeFileSync(path.join(process.env.OV_SHOTS,`profile-sharing-${width}-${mode}.png`),Buffer.from(shot.data,'base64'));
            }
            await page.evaluate("failRead=true;document.getElementById('avatar-share-pics').click()");
            await new Promise((r) => setTimeout(r, 40));
            assert.ok(await page.evaluate("document.getElementById('avatar-share-pics').disabled && document.getElementById('avatar-share-pics').indeterminate"), 'unknown save remains disabled and visibly unknown');
            assert.match(await page.evaluate("document.getElementById('avatar-msg').textContent"), /Could not confirm/);
            await page.close();
        }
        console.log('Real Chrome: picture sharing setting, persistent choice and uncertain save at 390/1280 dark/light');
    } finally { await browser.close(); await new Promise((r)=>server.close(r)); fs.rmSync(tmp,{recursive:true,force:true}); }
})().catch((e)=>{console.error(e);process.exit(1);});
