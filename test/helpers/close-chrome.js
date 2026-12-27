'use strict';

// Let Chrome finish its own DevTools shutdown before the shared harness's close() stops it by force.
// Chrome may drop the socket before it answers Browser.close; the harness then rejects the call with
// "Chrome connection closed". That is the outcome asked for, so only that rejection, on a connection
// that really closed, is accepted. Anything else still fails, and Chrome must still disconnect.
const assert = require('node:assert/strict');
const { eventually } = require('openvibe-shared/browser-harness');

async function closeChrome(browser, { timeout = 5000 } = {}) {
    try {
        await browser.send('Browser.close', {}, undefined, timeout);
    } catch (err) {
        if (!browser.closed || err?.message !== 'Chrome connection closed') throw err;
    }
    await eventually(() => assert.ok(browser.closed, 'Chrome disconnected after Browser.close'), { timeout });
}

module.exports = { closeChrome };
