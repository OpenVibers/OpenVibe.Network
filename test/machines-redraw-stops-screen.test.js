'use strict';
// A live screen on a machine's card stops when the Machines list is drawn again (public/js/my/machines.js loadMachines):
// opening the tab again, a revoke, a pool or a new pairing redraws every card, and the card that is gone neither keeps
// its picture nor reads /screen again. A screen read still on its way when the card goes starts no picture.
//   node test/machines-redraw-stops-screen.test.js
const assert = require('assert');
const { page, SRC } = require('./helpers/machines-page');

// The picture is taken off the page by the DOM's own remove(): `.parent` is not a DOM property (only this test's tiny
// DOM has one), so a check on it left the old picture in place in a browser.
assert.ok(!/\.figure\.parent\b(?!Node)/.test(SRC), 'the player\'s picture is removed without a check on a property browsers lack');

const flush = () => new Promise((r) => setImmediate(r));
const machine = () => ({
    id: 'dev_S', kind: 'onboard', online: true, name: 'Studio PC', roles: [], running: [],
    controls: { computer: true, screen: { available: true, live: true }, desk: { available: false } },
});
const screenReads = (p) => p.calls.filter((c) => c[0] === 'GET' && c[1] === '/api/v1/machines/dev_S/screen').length;
const figures = (n) => n.all((x) => x.tagName === 'FIGURE');

(async () => {
    // 1. Drawn twice: one picture, one poller.
    {
        const screen = { live: false, state: 'off', online: true };
        const p = page({ answers: (m, url) => {
            if (url === '/api/v1/machines/roles') return { roles: [] };
            if (m === 'GET' && url === '/api/v1/machines') return { machines: [machine()] };
            if (m === 'GET' && url === '/api/v1/machines/dev_S/screen') return screen;
            return {};
        } });
        await p.sandbox.loadMachines();
        await flush();
        const first = p.ids['mc-list'].children[0];
        const firstBlock = first.all((n) => n.getAttribute('data-screen-block') === 'dev_S')[0];
        assert.strictEqual(figures(firstBlock).length, 1, 'a screen already live is shown on the card');
        assert.ok(first._mcPlayer, 'the card holds its player');

        await p.sandbox.loadMachines();
        await flush();
        const second = p.ids['mc-list'].children[0];
        assert.notStrictEqual(second, first, 'the list was drawn anew');
        assert.strictEqual(first._mcPlayer, null, 'the card that is gone let its player go');
        assert.strictEqual(figures(firstBlock).length, 0, 'and its picture is gone too');
        assert.strictEqual(figures(second).length, 1, 'the new card shows the one picture');

        const before = screenReads(p);
        await p.tick();
        await flush();
        assert.strictEqual(screenReads(p) - before, 1, 'one /screen read per round, not one per card ever drawn');

        // An error while reading the list redraws too: no card, no poller.
        p.sandbox.apiFetch = async (path) => { p.calls.push(['GET', path, null]); throw Object.assign(new Error('down'), { status: 503 }); };
        await p.sandbox.loadMachines();
        assert.strictEqual(second._mcPlayer, null, 'a failed read stops the shown card\'s screen as well');
        const after = screenReads(p);
        await p.tick();
        await flush();
        assert.strictEqual(screenReads(p), after, 'nothing reads the screen once no card shows it');
    }

    // 2. A screen read still on its way when the card is redrawn starts no picture for the old card.
    {
        let release = null;
        let sockets = 0;
        let held = true;
        const p = page({ answers: (m, url) => {
            if (url === '/api/v1/machines/roles') return { roles: [] };
            if (m === 'GET' && url === '/api/v1/machines') return { machines: [machine()] };
            if (m === 'GET' && url === '/api/v1/machines/dev_S/screen') {
                if (held) { held = false; return new Promise((r) => { release = r; }); }
                return new Promise(() => {});
            }
            return {};
        } });
        p.sandbox.WebSocket = function () { sockets++; this.addEventListener = () => {}; this.send = () => {}; this.close = () => {}; };
        await p.sandbox.loadMachines();
        await flush();
        assert.ok(release, 'the first card is reading its screen');
        await p.sandbox.loadMachines();
        await flush();
        release({ live: true, state: 'live', online: true, signaling_url: 'wss://bot.example/screen/1' });
        await flush();
        assert.strictEqual(sockets, 0, 'the late answer opens no video connection for the card that is gone');
    }

    // 3. Show my screen and Watch a desk, then a redraw before the start answers: the late answer mounts no player on
    //    the card that is gone, and nothing reads /screen for it afterwards.
    for (const which of ['screen', 'desk']) {
        const releases = [];
        const p = page({ answers: (m, url) => {
            if (url === '/api/v1/machines/roles') return { roles: [] };
            if (m === 'GET' && url === '/api/v1/machines') {
                const one = machine();
                one.controls.screen.live = false;
                one.controls.desk = { available: true };
                return { machines: [one] };
            }
            if (m === 'GET' && url === '/api/v1/machines/dev_S/desks') return { desks: [{ desk: 'agent-1', kind: 'desk' }] };
            if (m === 'POST' && url === '/api/v1/machines/dev_S/screen') return new Promise((r) => { releases.push(r); });
            if (m === 'GET' && url === '/api/v1/machines/dev_S/screen') return { live: false, state: 'off', online: true };
            return {};
        } });
        await p.sandbox.loadMachines();
        await flush();
        const old = p.ids['mc-list'].children[0];
        const buttons = old.all((n) => n.tagName === 'BUTTON');
        if (which === 'screen') {
            buttons.find((b) => /Show my screen/.test(b.textContent)).click();
        } else {
            buttons.find((b) => /See its desks/.test(b.textContent)).click();
            await flush();
            old.all((n) => n.tagName === 'BUTTON' && /Watch and take over/.test(n.textContent))[0].click();
        }
        await flush();
        assert.strictEqual(releases.length, 1, `${which}: the start is on its way`);
        await p.sandbox.loadMachines();
        await flush();
        const reads = screenReads(p);
        releases[0]({ ok: true });
        await flush();
        assert.ok(!old._mcPlayer, `${which}: the late start mounts no player on the card that is gone`);
        assert.strictEqual(figures(old).length, 0, `${which}: and no picture`);
        assert.strictEqual(screenReads(p), reads, `${which}: the gone card does not read its screen`);
        await p.tick();
        await flush();
        assert.strictEqual(screenReads(p), reads, `${which}: nor later, off the page`);
        assert.ok(!/Showing/.test(p.ids['mc-status'].textContent), `${which}: no "Showing" for a picture that is not there`);
    }

    console.log('machines-redraw-stops-screen: a redraw stops the old card\'s screen, its picture and its polling');
})().catch((e) => { console.error(e); process.exit(1); });
