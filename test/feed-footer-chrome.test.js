'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootServer } = require('./helpers/boot-server');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('feed-footer-chrome: skipped'); process.exit(0); }
(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'net-feed-'));
    // Chrome launch overlaps the child server boot (independent). Both startups are observed
    // immediately (the launch settles into a value either way, so an early launch rejection can
    // never surface as an unhandled rejection while the boot is still running).
    const launched = h.launch({ tmpDir: tmp }).then((b) => ({ b }), (error) => ({ error }));
    let t, p;
    let primary = null;
    try {
        t = await bootServer({ child: true });
        const r = await fetch(t.base + '/feed?tab=clips&cursor=abc', { redirect: 'manual' });
        assert.strictEqual(r.status, 302);
        assert.strictEqual(r.headers.get('location'), '/api/v1/feed?tab=clips&cursor=abc', 'feed keeps filters and cursor');
        const { b, error } = await launched;
        if (error) throw error;
        p = await h.openPage(b, await b.newContext(), { width: 390, height: 844 });
        await p.goto(t.base + '/', { maxMs: 20000 });
        await p.evaluate(`new Promise((resolve)=>{let n=0;const t=setInterval(()=>{if(document.querySelector('#ov-footer a[href="/llms.txt"]')||++n>100){clearInterval(t);resolve()}},50)})`);
        const links = await p.evaluate(`Array.from(document.querySelectorAll('#ov-footer a')).map(a=>a.getAttribute('href'))`);
        assert.ok(links.includes('https://openvibe.services/docs'), 'footer links to the Services developer docs');
        assert.ok(links.includes('/llms.txt'), 'footer has llms.txt');
        console.log('feed-footer-chrome: 302 keeps query; real footer has Services developer docs and /llms.txt');
    } catch (e) { primary = e; }
    // Teardown: settle the launch, close the browser if one started, stop the server, and only
    // then remove the profile dir -- every step attempted, none hidden. A cleanup failure is
    // reported alongside the primary error, or thrown itself when the checks passed.
    const cleanupErrors = [];
    const { b, error: launchError } = await launched;
    if (launchError && primary !== launchError) cleanupErrors.push(launchError);
    if (p) { try { await p.close(); } catch (e) { cleanupErrors.push(e); } }
    if (b) { try { await b.close(); } catch (e) { cleanupErrors.push(e); } }
    if (t) { try { await t.stop(); } catch (e) { cleanupErrors.push(e); } }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { cleanupErrors.push(e); }
    if (primary) {
        for (const e of cleanupErrors) console.error('feed-footer-chrome: cleanup failed:', e);
        throw primary;
    }
    if (cleanupErrors.length === 1) throw cleanupErrors[0];
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'feed-footer-chrome: cleanup failed');
})().catch((e) => { console.error(e); process.exit(1); });
