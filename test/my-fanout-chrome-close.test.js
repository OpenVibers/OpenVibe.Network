'use strict';

// The shutdown my-fanout-chrome uses, driven by a fake DevTools connection so each of Chrome's
// answers to Browser.close happens on purpose. No Chrome is launched.
const assert = require('node:assert/strict');
const { closeChrome } = require('./helpers/close-chrome');

// send() behaves like the shared harness: a call pending when the socket closes rejects with
// "Chrome connection closed", and `closed` turns true when the socket is gone.
function fakeBrowser(onClose) {
    const calls = [];
    const browser = {
        closed: false,
        calls,
        send(method, params, sessionId, timeoutMs) {
            calls.push([method, timeoutMs]);
            return onClose(browser);
        },
    };
    return browser;
}

(async () => {
    // Chrome drops the socket before it answers (CI run 52060476760): it did close, so this passes.
    const raced = fakeBrowser(b => { b.closed = true; return Promise.reject(new Error('Chrome connection closed')); });
    await closeChrome(raced);
    assert.deepEqual(raced.calls, [['Browser.close', 5000]]);

    // Chrome answers first and disconnects just after.
    const answered = fakeBrowser(b => { setImmediate(() => { b.closed = true; }); return Promise.resolve({}); });
    await closeChrome(answered);
    assert.equal(answered.closed, true);

    // Any other failure still fails: no answer while Chrome stays connected.
    const silent = fakeBrowser(() => Promise.reject(new Error('Browser.close: no answer in 100 ms')));
    await assert.rejects(closeChrome(silent, { timeout: 100 }), /Browser.close: no answer in 100 ms/);

    // The connection-closed message alone is not enough: the connection has to be closed.
    const lying = fakeBrowser(() => Promise.reject(new Error('Chrome connection closed')));
    await assert.rejects(closeChrome(lying, { timeout: 100 }), /Chrome connection closed/);

    // Chrome answers but never disconnects: the disconnect check still fails.
    const stuck = fakeBrowser(() => Promise.resolve({}));
    await assert.rejects(closeChrome(stuck, { timeout: 100 }), /Chrome disconnected after Browser.close/);

    console.log('my-fanout-chrome-close: a socket dropped before the Browser.close answer is a clean close; other failures still fail');
})().catch(err => { console.error(err); process.exitCode = 1; });
