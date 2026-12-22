'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const browser = require('openvibe-shared/browser-harness');
const agents = require('../server/agents/page');

if (process.env.OV_SKIP_BROWSER === '1' || !browser.findChrome()) {
    console.log('agents-recipes-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}

const app = express();
app.get('/agents', (req, res) => res.send(agents.render({
    releaseId: 'test',
    data: { sites: [], groups: [], mcp: { ok: false } },
})));
app.use('/shared', express.static(path.dirname(require.resolve('openvibe-shared/package.json'))));
app.use(express.static(path.join(__dirname, '..', 'public')));

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'network-agents-recipes-'));
    const server = app.listen(0, '127.0.0.1');
    let chrome;
    try {
        await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
        const url = 'http://127.0.0.1:' + server.address().port + '/agents#recipes';
        chrome = await browser.launch({
            tmpDir: dir, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
        });
        const backgrounds = new Map();
        for (const width of [390, 1280]) {
            for (const scheme of ['light', 'dark']) {
                const context = await chrome.newContext();
                const page = await browser.openPage(chrome, context, { width, height: 850 });
                try {
                    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 850, deviceScaleFactor: 1, mobile: width === 390 });
                    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
                    await page.send('Page.addScriptToEvaluateOnNewDocument', {
                        source: "localStorage.setItem('ov_display',JSON.stringify({scheme:'auto',at:Date.now()}));",
                    });
                    await page.goto(url, { minMs: 30, quietMs: 60, maxMs: 2500 });
                    assert.equal(page.state.doc?.status, 200);
                    const result = await page.evaluate(`(() => {
                        const blocks = [...document.querySelectorAll('#recipes pre')];
                        return {
                            viewport: window.innerWidth,
                            pageWidth: document.documentElement.scrollWidth,
                            background: getComputedStyle(blocks[0].parentElement).backgroundColor,
                            theme: document.documentElement.dataset.themeMode,
                            blocks: blocks.map((pre) => {
                                const style = getComputedStyle(pre);
                                const label = document.getElementById(pre.getAttribute('aria-labelledby'))?.textContent;
                                pre.scrollLeft = pre.scrollWidth;
                                return {
                                    width: pre.clientWidth, contentWidth: pre.scrollWidth,
                                    left: pre.scrollLeft, overflow: style.overflowX,
                                    label, tab: pre.tabIndex, whiteSpace: style.whiteSpace,
                                };
                            }),
                        };
                    })()`);
                    assert.equal(result.viewport, width, `${width} ${scheme} layout viewport`);
                    assert.ok(result.pageWidth <= width + 1, `${width} ${scheme} page fits: ${result.pageWidth}`);
                    assert.equal(result.blocks.length, 5);
                    for (const block of result.blocks) {
                        assert.equal(block.overflow, 'auto');
                        assert.equal(block.tab, 0);
                        assert.ok(block.label, 'each focusable example has its recipe heading as a name');
                        assert.equal(block.whiteSpace, 'pre', 'the displayed commands keep their exact line breaks');
                        if (block.contentWidth > block.width + 1) assert.ok(block.left > 0, 'long lines scroll inside the example');
                    }
                    if (width === 390) assert.ok(result.blocks.some((block) => block.left > 0), 'a phone can scroll a long example');
                    assert.equal(result.theme, scheme);
                    backgrounds.set(scheme, result.background);
                    console.log(`Agents recipes: ${width}px ${scheme}, layout ${result.viewport}px, content ${result.pageWidth}px`);
                } finally {
                    await page.close();
                    await context.dispose();
                }
            }
        }
        assert.notEqual(backgrounds.get('light'), backgrounds.get('dark'), 'the two themes paint differently');
    } finally {
        if (chrome) await chrome.close();
        if (server.listening) await new Promise((resolve) => server.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
