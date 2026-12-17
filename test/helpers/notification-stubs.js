'use strict';

require('./no-egress');
// Keep settings, diagnosis, message composition and the notification outbox real.
// A fixture can supply credentials, but transport is inert unless a test explicitly
// replaces a sender with a local recorder.
const { Client } = require('discord.js');
Client.prototype.login = async function () {
    throw Object.assign(new Error('Discord transport disabled in tests'), { code: 'TEST_TRANSPORT' });
};
const webPush = require('web-push');
const actualPushSend = webPush.sendNotification;
webPush.sendNotification = async () => {
    throw Object.assign(new Error('Push transport disabled in tests'), { code: 'TEST_TRANSPORT' });
};
const https = require('node:https');
const realRequest = https.request;
https.request = function (options, ...args) {
    if (options?.hostname === 'api.resend.com') {
        throw Object.assign(new Error('Resend transport disabled in tests'), { code: 'TEST_TRANSPORT' });
    }
    return realRequest.call(this, options, ...args);
};

// Only connector fixtures with their own socket stub need to reach the real library's request code.
async function withPushConnectorFixture(fn) {
    const disabled = webPush.sendNotification;
    webPush.sendNotification = actualPushSend;
    try { return await fn(); } finally { webPush.sendNotification = disabled; }
}
module.exports = { withPushConnectorFixture };
