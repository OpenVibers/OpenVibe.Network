'use strict';
const assert = require('assert'), os = require('os'), fs = require('fs'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootServer } = require('./helpers/boot-server');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('hero-real-page-chrome: skipped (no Chrome)'); process.exit(0); }
(async () => {
    const t = await bootServer({ child: true });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'net-real-'));
    const b = await h.launch({ tmpDir: tmp });
    try {
        // Each width is an independent read-only page on the same server: check them in parallel
        // (separate contexts, same assertions and log lines as the sequential loop).
        await Promise.all([390, 900, 901].map(async (width) => {
            const p = await h.openPage(b, await b.newContext(), { width, height: 844 });
            try {
                await p.goto(`${t.base}/`, { maxMs: 20000 });
                const r = await p.evaluate(`(()=>{const h=document.querySelector('.hero h1.hero-words').getBoundingClientRect(),o=document.querySelector('.hero-sky .app-panel').getBoundingClientRect(),d=document.documentElement;return {ht:h.top,ot:o.top,hl:h.left,ol:o.left,doc:d.scrollWidth,client:d.clientWidth}})()`);
                assert.strictEqual(r.doc, r.client, `${width}: no overflow`);
                assert.ok(r.ht < r.ot, `${width}: the headline (${r.ht}) comes before the app panel (${r.ot}) at every width (12-18: it spans the hero)`);
                console.log(`hero-real-page-chrome: ${width}px heading top ${Math.round(r.ht)} left ${Math.round(r.hl)}, panel top ${Math.round(r.ot)} left ${Math.round(r.ol)}, no overflow`);
            } finally { await p.close().catch(() => {}); }
        }));
    } finally { await b.close(); t.stop(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
