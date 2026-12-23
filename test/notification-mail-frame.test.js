'use strict';
// One truthful notification mail frame (plan 195): every notification and digest mail is Shared's frame
// (openvibe-shared/email) in the person's theme, with the alert's page, rule, impact, target, release and help links,
// what happens next, and a true line on why it was mailed. A matrix of synthetic callers is rendered through the real
// EmailService send paths with the provider cut off: nothing leaves this process.
//   node test/notification-mail-frame.test.js
const assert = require('assert');
const https = require('https');
const { getDb } = require('../server/db/database');
const alerts = require('../server/operator/alerts');
const { EmailService } = require('../server/notifications/email-service');
const themes = require('openvibe-shared/builtin-themes');

const bg = (id) => themes.BUILTIN_THEMES.find((t) => t.id === id).variables['--bg-primary'];
const scheme = (html) => (/<meta name="color-scheme" content="(\w+)">/.exec(html) || [])[1];

(async () => {
    // No mail goes out: the provider's transport throws if anything reaches it.
    let reached = 0;
    https.request = () => { reached += 1; throw new Error('no mail may leave a test'); };

    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;
    const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA';
    await db.prepare("INSERT INTO users (id, username, password_hash, role, subject_id) VALUES (1, 'light', 'x', 'admin', ?), (2, 'plain', 'x', 'user', NULL), (3, 'split', 'x', 'user', NULL)").run(OWNER);
    const env = { OWNER_SUBJECT: OWNER };
    await db.prepare("INSERT INTO user_preferences (user_id, theme_id) VALUES (1, 'daylight'), (3, 'daylight')").run();
    await db.prepare("INSERT INTO user_theme_site_overrides (user_id, service, theme_id) VALUES (3, 'live', 'vibe')").run();

    const email = new EmailService(db);
    await email.ready;
    const sent = [];
    email._sendEmail = async (o) => { sent.push(o); return true; };
    const mailOf = async (notification, to = 'a@example.test') => {
        sent.length = 0;
        assert.strictEqual(await email.sendNotificationEmail({ to, username: 'Ada', notification }), true);
        assert.strictEqual(sent.length, 1);
        return sent[0];
    };

    // ── The browser-check alert, as alerts.receive() makes it ─────────────────────────────────────
    const browserAlert = {
        fingerprint: 'f'.repeat(16), name: 'OpenVibeBrowserCheckFailed', severity: 'critical',
        summary: 'domains: the browser check of release 74bdff4 failed (1 failing check(s))',
        service: 'domains', started_at: '2026-11-10T09:12:30Z', failing_since: '2026-11-10T09:12:30Z',
        release: '74bdff4c0a1e9d2b7f3c5a8e6b4d2f1a0c9e8d7b',
        release_url: 'https://git.openvibe.codes/OpenVibers/OpenVibe.Domains/commit/74bdff4c0a1e9d2b7f3c5a8e6b4d2f1a0c9e8d7b',
        checked_at: '2026-11-10T09:12:00Z',
        details: [{ route: '/', check: 'axe', rule: 'summary-name', impact: 'serious', targets: ['#dev-fold', '#faq-fold'],
            help: 'Ensures the summary element has a non-empty accessible name',
            help_url: 'https://dequeuniversity.com/rules/axe/4.13/summary-name', page_url: 'https://openvibe.domains/' }],
    };
    const made = [];
    const notify = (uid, n) => { made.push({ user_id: uid, ...n, rich_content: JSON.stringify(n.rich_content) }); return { id: `n${made.length}` }; };
    await alerts.receive(db, { source: 'prometheus', alerts: [browserAlert] }, { notify, env });
    assert.deepStrictEqual(made.map((n) => [n.user_id, n.type]), [[1, 'OPERATOR_ALERT']], 'the owner is paged once');
    let m = await mailOf(made[0]);
    for (const part of [m.htmlBody, m.textBody]) {
        for (const want of ['openvibe.domains', 'summary-name', 'serious', '#dev-fold, #faq-fold', '74bdff4',
            'https://openvibe.domains/', browserAlert.release_url, browserAlert.details[0].help_url, 'https://openvibe.network/status',
            'The browser check runs again after every release', 'because it is urgent', 'https://openvibe.network/notifications']) {
            assert.ok(part.includes(want), `the alert mail names ${want}`);
        }
    }
    assert.match(m.htmlBody, />Alert</, 'the kicker says it is an alert');
    assert.strictEqual(scheme(m.htmlBody), 'light', 'drawn in the admin\'s own light theme');
    assert.ok(m.htmlBody.includes(`background:${bg('daylight')}`), 'with that theme\'s page colour');
    assert.ok(/Open the page <span aria-hidden="true">&rarr;<\/span><\/a>/.test(m.htmlBody), 'the page is the one button');

    // A reminder keeps every fact and says so in front.
    made.length = 0;
    await alerts.receive(db, { source: 'prometheus', alerts: [browserAlert] }, { notify, now: Date.now() + alerts.REMIND_MS + 1000, env });
    m = await mailOf(made[0]);
    assert.match(m.htmlBody, />Still failing</);
    assert.ok(m.htmlBody.includes('summary-name') && m.htmlBody.includes(browserAlert.release_url));

    // A plain rule with no details still says its severity, service, what and where to look.
    made.length = 0;
    await alerts.receive(db, { source: 'prometheus', alerts: [{ fingerprint: '0'.repeat(16), name: 'OpenVibeDiskFull', severity: 'warning', summary: 'The host disk is 95% full', service: 'host', started_at: '2026-11-10T09:00:00Z' }] }, { notify, env });
    m = await mailOf({ ...made[0], user_id: 2 });
    assert.match(m.textBody, /Severity: warning/);
    assert.match(m.textBody, /Service: host/);
    assert.match(m.textBody, /Open the status page: https:\/\/openvibe\.network\/status/);
    assert.ok(!m.textBody.includes('urgent'), 'a high alert does not call itself urgent');
    assert.strictEqual(scheme(m.htmlBody), 'dark', 'no theme chosen: the default theme (Vibe, dark)');
    assert.ok(m.htmlBody.includes(`background:${bg('vibe')}`));

    // ── Other callers ─────────────────────────────────────────────────────────────────────────────
    // A go-live alert: the site's own theme wins over the account's; the why is not "critical".
    m = await mailOf({ id: 9, user_id: 3, type: 'STREAM_LIVE', category: 'social', priority: 'normal', service: 'live',
        title: 'Ann is live', message: 'Building a synth', url: 'https://openvibe.live/ann' });
    assert.strictEqual(scheme(m.htmlBody), 'dark', 'the live site override (vibe) is used for a live notice');
    assert.ok(m.htmlBody.includes('https://openvibe.live/ann') && m.htmlBody.includes('Building a synth'));
    assert.match(m.textBody, /because email is on for this kind of notice/);
    assert.ok(!/critical/i.test(m.htmlBody), 'a normal notice is never called critical');

    // Unsafe words stay text; a javascript: or http link never becomes a link; a Network path is made absolute.
    m = await mailOf({ user_id: 2, priority: 'critical', category: 'system', service: 'network', title: '<img src=x onerror=alert(1)>',
        url: '/security', rich_content: { actions: [{ label: 'Bad', href: 'javascript:alert(1)' }, { label: 'Plain', href: 'http://openvibe.network/' }],
            facts: [{ label: 'Where', value: '<b>here</b>', href: 'javascript:alert(2)' }] } });
    assert.ok(!m.htmlBody.includes('<img src=x') && m.htmlBody.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(!/javascript:|http:\/\/openvibe/.test(m.htmlBody + m.textBody), 'no unsafe link survives');
    assert.ok(m.htmlBody.includes('href="https://openvibe.network/security"'));
    assert.match(m.htmlBody, />Urgent</);

    // The digest is the same frame, in the person's theme.
    sent.length = 0;
    await email.sendDigestEmail({ to: 'a@example.test', userId: 3, period: 'daily', total: 3,
        items: [{ title: 'Ann followed you', service: 'live', url: 'https://openvibe.live/ann' }, { title: 'New reply', service: 'chat' }] });
    assert.strictEqual(scheme(sent[0].htmlBody), 'light', 'the account theme (daylight) for a digest');
    assert.ok(sent[0].htmlBody.includes('Ann followed you') && sent[0].htmlBody.includes('and 1 newer'));
    assert.match(sent[0].textBody, /because you chose a digest/);

    // A failed theme read is the default theme, not a lost mail.
    const broken = new EmailService({ ...db, prepare: (sql) => (/theme/.test(sql) ? { get: async () => { throw new Error('down'); } } : db.prepare(sql)), getSetting: (k) => db.getSetting(k) });
    await broken.ready;
    broken._sendEmail = email._sendEmail;
    sent.length = 0;
    assert.strictEqual(await broken.sendNotificationEmail({ to: 'a@example.test', notification: { user_id: 1, title: 'T', priority: 'normal' } }), true);
    assert.strictEqual(scheme(sent[0].htmlBody), 'dark');

    // ── The theme the sites paint, not only its name ─────────────────────────────────────────────
    // The sites lay a person's own colours over the theme they picked (/api/themes/me/active custom_variables, the
    // shared theme loader): the mail does too, for the account and for a site's override.
    await db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (4, 'tinted', 'x', 'user'), (5, 'maker', 'x', 'user'), (6, 'picker', 'x', 'user'), (7, 'reader', 'x', 'user')").run();
    await db.prepare(`INSERT INTO user_preferences (user_id, theme_id, custom_theme_variables) VALUES (4, 'daylight', '{"--bg-primary":"#123456"}')`).run();
    await db.prepare(`INSERT INTO user_theme_site_overrides (user_id, service, theme_id, custom_variables) VALUES (4, 'games', 'daylight', '{"--bg-primary":"#654321"}'::jsonb)`).run();
    m = await mailOf({ user_id: 4, priority: 'normal', service: 'live', title: 'T' });
    assert.ok(m.htmlBody.includes('background:#123456'), 'the account\'s own colours over its theme');
    assert.strictEqual(scheme(m.htmlBody), 'light');
    m = await mailOf({ user_id: 4, priority: 'normal', service: 'games', title: 'T' });
    assert.ok(m.htmlBody.includes('background:#654321'), 'the site override\'s own colours over its theme');

    // A theme its author withdrew (private, or not approved) is not handed to anyone else: the sites' catalog answers
    // 404 for it (GET /api/themes/:id), so the mail falls back to the default theme. Its author still sees it.
    const ghost = { '--bg-primary': '#abcdef', '--text-primary': '#111111' };
    await db.prepare("INSERT INTO themes (id, name, slug, author_id, mode, variables, is_public, review_status) VALUES ('ghost', 'Ghost', 'ghost', 5, 'light', ?, 0, 'pending')").run(JSON.stringify(ghost));
    await db.prepare("INSERT INTO user_preferences (user_id, theme_id) VALUES (5, 'ghost'), (6, 'ghost')").run();
    m = await mailOf({ user_id: 5, priority: 'normal', title: 'T' });
    assert.ok(m.htmlBody.includes('background:#abcdef'), 'the author\'s own unpublished theme');
    m = await mailOf({ user_id: 6, priority: 'normal', title: 'T' });
    assert.ok(!m.htmlBody.includes('#abcdef') && m.htmlBody.includes(`background:${bg('vibe')}`), 'a withdrawn theme is not used for someone else');

    // ── The digest says which notices it lists: the queue hands it the oldest first ────────────────
    const { runDigests, LIST_LIMIT } = require('../server/notifications/digest');
    await db.prepare("UPDATE users SET email = 'r@example.test', email_verified = 1 WHERE id = 7").run();
    await db.prepare("INSERT INTO notification_preferences (user_id, category, enabled, email, digest) VALUES (7, 'social', 1, 1, 'hourly')").run();
    for (let i = 0; i < LIST_LIMIT + 3; i += 1) {
        await db.prepare("INSERT INTO notifications (id, user_id, type, category, priority, title, created_at) VALUES (?, 7, 'NEW_FOLLOWER', 'social', 'normal', ?, ?)")
            .run(`d${i}`, `Notice ${String(i).padStart(2, '0')}`, `2026-11-10 09:${String(i).padStart(2, '0')}:00`);
    }
    sent.length = 0;
    const out = await runDigests(Date.parse('2026-11-10T12:00:00Z'), { db, notificationService: {}, emailService: { ready: Promise.resolve(), isEnabled: true, sendDigestEmail: (o) => email.sendDigestEmail(o) } });
    assert.strictEqual(out.sent, 1);
    const digest = sent[0];
    assert.ok(digest.textBody.includes('Notice 00') && !digest.textBody.includes(`Notice ${LIST_LIMIT}`), 'the oldest are listed');
    assert.ok(!/newest/i.test(digest.htmlBody + digest.textBody), 'it does not call the oldest the newest');
    assert.match(digest.textBody, new RegExp(`The oldest ${LIST_LIMIT} are here, and 3 newer`));

    assert.strictEqual(reached, 0, 'no mail reached the provider');
    console.log('notification mail frame: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
