'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootServer } = require('./helpers/boot-server');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('feed-footer-chrome: skipped'); process.exit(0); }
(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'net-feed-'));
    // Chrome launch overlaps the child server boot (independent). Both startups are observed
    // immediately (the launch settles into a value either way, so an early launch rejection can
    // never surface as an unhandled rejection while the boot is still running), and teardown
    // awaits the launch settle, closes the browser if one started, stops the server, and only
    // then removes the profile dir -- on the failure paths too.
    const launched = h.launch({ tmpDir: tmp }).then((b) => ({ b }), (error) => ({ error }));
    let t;
    try {
        t = await bootServer({ child: true });
        const r = await fetch(t.base + '/feed?tab=clips&cursor=abc', { redirect: 'manual' });
        assert.strictEqual(r.status, 302);
        assert.strictEqual(r.headers.get('location'), '/api/v1/feed?tab=clips&cursor=abc', 'feed keeps filters and cursor');
        const { b, error } = await launched;
        if (error) throw error;
        const p = await h.openPage(b, await b.newContext(), { width: 390, height: 844 });
        await p.goto(t.base + '/', { maxMs: 20000 });
        await p.evaluate(`new Promise((resolve)=>{let n=0;const t=setInterval(()=>{if(document.querySelector('#ov-footer a[href="/llms.txt"]')||++n>100){clearInterval(t);resolve()}},50)})`);
        const links = await p.evaluate(`Array.from(document.querySelectorAll('#ov-footer a')).map(a=>a.getAttribute('href'))`);
        assert.ok(links.includes('/docs'), 'footer has docs');
        assert.ok(links.includes('/llms.txt'), 'footer has llms.txt');
        console.log('feed-footer-chrome: 302 keeps query; real footer has /docs and /llms.txt');
    } finally {
        const { b } = await launched;
        if (b) await b.close().catch(() => {});
        if (t) await t.stop().catch(() => {});
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
