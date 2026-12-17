'use strict';

const assert = require('node:assert/strict');
const { DiscordService } = require('../server/discord/discord-service');
const { EmailService } = require('../server/notifications/email-service');
const webPush = require('web-push');

(async () => {
    const settings = {
        discord_bot_token: 'explicit-synthetic-token',
        email_enabled: true,
        resend_api_key: 're_synthetic',
        email_from_address: 'noreply@example.test',
    };
    const db = {
        getSetting: async key => settings[key] ?? null,
        prepare: () => ({ run: async () => ({ changes: 1 }), get: async () => null }),
    };
    const discord = new DiscordService(db);
    await discord.init();
    assert.equal(discord.isReady(), false, 'configured Discord transport stays disabled');
    assert.deepEqual(await discord.sendLiveAlert({}, {}), { sent: false, reason: 'bot_not_connected' });
    const email = new EmailService(db);
    await email.ready;
    assert.ok(email.isEnabled, 'the test exercises a configured provider');
    assert.equal(await email._sendEmail({ to: 'fixture@example.test', subject: 'Fixture', textBody: 'Fixture' }), false);
    await assert.rejects(webPush.sendNotification({}, 'fixture'), { code: 'TEST_TRANSPORT' });
    await assert.rejects(fetch('https://provider.invalid/fixture'), { code: 'ECONNREFUSED' });
    console.log('notifications: configured transports remain offline by default');
})().catch(err => { console.error(err); process.exitCode = 1; });
