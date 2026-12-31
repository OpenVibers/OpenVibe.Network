'use strict';
// A mistyped or made-up address is noticed before it is saved (server/auth/address-check.js; the owner, 12-31: "add
// systems to detect this or fake emails so we dont fail a bunch"). DNS is a stand-in here, never the real one.
//   1. the form; names kept for examples and tests refused; a domain that takes no mail (no MX and no A/AAAA, or a null
//      MX) refused; DNS asked with a 2 s limit, kept a day per domain; no answer lets the address through;
//      a near miss of a big provider is saved as typed, with "Did you mean …?";
//   2. signup, the profile's Email and Email addresses all ask it; an empty field always works, and an address already
//      saved is not asked about again, so a wrong one never costs the account; the pages say email is optional;
//   4. a throwaway address that takes mail is fine.
//   node --import ./test/helpers/pg-preload.mjs test/address-check.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const addressCheck = require('../server/auth/address-check');
const { bootServer } = require('./helpers/boot-server');

const fail = (code) => Promise.reject(Object.assign(new Error(code), { code }));
const ZONES = {
    'takes-mail.net': { mx: [{ priority: 10, exchange: 'mx1.takes-mail.net' }] },
    'throwaway-box.net': { mx: [{ priority: 10, exchange: 'in.throwaway-box.net' }] },
    'null-mx.net': { mx: [{ priority: 0, exchange: '' }] },
    'null-mx-dot.net': { mx: [{ priority: 0, exchange: '.' }] },
    'only-a.net': { a: ['192.0.2.7'] },
    'only-aaaa.net': { aaaa: ['2001:db8::7'] },
    'nothing-here.net': {},
};
const asked = [];
const standIn = {
    async resolveMx(domain) { asked.push(domain); return this.answer(domain, 'mx'); },
    async resolve4(domain) { return this.answer(domain, 'a'); },
    async resolve6(domain) { return this.answer(domain, 'aaaa'); },
    answer(domain, kind) {
        if (domain === 'slow-dns.net') return new Promise(() => {});
        if (domain === 'broken-dns.net') return fail('ESERVFAIL');
        const zone = ZONES[domain];
        if (!zone) return fail('ENOTFOUND');
        return zone[kind] ? zone[kind] : fail('ENODATA');
    },
};

(async () => {
    // A test that brings no stand-in never reaches the real DNS: its answer is "no answer", and the address passes.
    assert.deepStrictEqual(await addressCheck.check('ann@nothing-here.net'), { ok: true, email: 'ann@nothing-here.net' });
    addressCheck.useResolver(standIn);

    const code = async (email) => (await addressCheck.check(email)).code || 'ok';
    for (const bad of ['RiotOnly', 'ann@', '@takes-mail.net', 'ann@takes-mail', 'ann bee@takes-mail.net', `${'a'.repeat(250)}@takes-mail.net`]) {
        assert.strictEqual(await code(bad), 'email.form', `${bad.slice(0, 20)} is not the form of an address`);
    }
    assert.strictEqual((await addressCheck.check('RiotOnly')).error, 'That email address does not look valid.');
    for (const reserved of ['ann@example.com', 'ann@Example.ORG', 'ann@example.net', 'ann@mail.example.com', 'ann@site.test',
        'ann@site.invalid', 'ann@box.localhost', 'ann@site.example']) {
        assert.strictEqual(await code(reserved), 'email.reserved', `${reserved} is a name kept for examples`);
    }
    assert.match((await addressCheck.check('ann@site.test')).error, /No mail arrives at site\.test/);
    assert.deepStrictEqual(asked, [], 'a name refused by its form or as an example never asks DNS');

    assert.strictEqual(await code('ann@takes-mail.net'), 'ok', 'an MX takes mail');
    assert.strictEqual(await code('ann@only-a.net'), 'ok', 'no MX but an A record: mail goes there');
    assert.strictEqual(await code('ann@only-aaaa.net'), 'ok', 'no MX but an AAAA record');
    assert.strictEqual(await code('ann@null-mx.net'), 'email.no_mail', 'a null MX says the domain takes no mail');
    assert.strictEqual(await code('ann@null-mx-dot.net'), 'email.no_mail', 'also when written as "."');
    assert.strictEqual(await code('ann@nothing-here.net'), 'email.no_mail', 'no MX, no A, no AAAA');
    assert.strictEqual(await code('ann@no-such-domain.net'), 'email.no_mail', 'a domain that does not exist');
    assert.match((await addressCheck.check('ann@no-such-domain.net')).error, /No mail can arrive at no-such-domain\.net/);

    // Kept a day per domain: the second address at the same domain does not ask again.
    asked.length = 0;
    await addressCheck.check('bob@takes-mail.net'); await addressCheck.check('cy@TAKES-MAIL.net');
    assert.deepStrictEqual(asked, [], 'the answer for takes-mail.net is kept');

    // No answer lets the address through, within the 2 s limit, and is kept for nobody.
    let started = Date.now();
    assert.strictEqual(await code('ann@slow-dns.net'), 'ok', 'a DNS that does not answer never keeps anybody out');
    const took = Date.now() - started;
    assert.ok(took >= addressCheck.LIMIT_MS - 50 && took < addressCheck.LIMIT_MS + 1500, `waited ${took} ms`);
    assert.strictEqual(await code('ann@broken-dns.net'), 'ok', 'a DNS error lets it through too');
    asked.length = 0;
    await addressCheck.check('ann@broken-dns.net');
    assert.deepStrictEqual(asked, ['broken-dns.net'], 'an error is not kept: the next check asks again');

    // A near miss is not refused: the suggestion comes with it, and DNS is not asked about the slip.
    asked.length = 0;
    assert.deepStrictEqual(await addressCheck.check('Ann.Bee@gmial.com'), { ok: true, email: 'Ann.Bee@gmial.com', suggestion: 'Ann.Bee@gmail.com' });
    assert.strictEqual((await addressCheck.check('ann@hotmial.com')).suggestion, 'ann@hotmail.com');
    assert.strictEqual((await addressCheck.check('ann@yaho.com')).suggestion, 'ann@yahoo.com');
    assert.deepStrictEqual(asked, []);
    // 4. A throwaway address that takes mail is fine: no refusal, no mark.
    assert.deepStrictEqual(await addressCheck.check('nobody-knows-me@throwaway-box.net'), { ok: true, email: 'nobody-knows-me@throwaway-box.net' });

    // A host with an empty or over-long label takes no mail. Node's own resolver refuses to ask about it (EBADNAME, at once:
    // nothing leaves the machine), and that is no "DNS did not answer": the address is refused by its form.
    const realResolver = new (require('dns').promises.Resolver)({ timeout: 500, tries: 1 });
    realResolver.setServers(['127.0.0.1:9']);
    addressCheck.useResolver(realResolver);
    for (const bad of ['ann@gmail..com', 'ann@.gmail.com', 'ann@site.test..', `ann@${'a'.repeat(64)}.com`]) {
        assert.strictEqual(await code(bad), 'email.form', `${bad.slice(0, 24)} has an empty or over-long label`);
    }
    // A name DNS answers EBADNAME for cannot take mail either: it is refused, not let through as "no answer".
    addressCheck.useResolver({ resolveMx: () => fail('EBADNAME'), resolve4: () => fail('EBADNAME'), resolve6: () => fail('EBADNAME') });
    assert.strictEqual(await code('ann@odd-name.net'), 'email.no_mail', 'EBADNAME is no answer that lets an address through');
    addressCheck.useResolver(standIn);
    console.log('✓ address check: form, examples, MX/A/AAAA/null MX, kept a day, no answer lets through, near misses');

    // 2. The three places that save an address ask it.
    const srv = await bootServer();
    try {
        const db = srv.app.locals.db;
        await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('registration_open', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true'").run();
        const call = async (url, { token, body, method = 'GET' } = {}) => {
            const r = await fetch(srv.base + url, { method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
                body: body ? JSON.stringify(body) : undefined });
            return { status: r.status, data: await r.json().catch(() => null) };
        };
        const join = (username, email) => call('/api/auth/register', { method: 'POST', body: { username, password: 'fixture-password', ...(email === undefined ? {} : { email }) } });

        let r = await join('addr_reserved', 'addr@site.test');
        assert.deepStrictEqual([r.status, r.data.code], [400, 'email.reserved'], JSON.stringify(r.data));
        r = await join('addr_nomail', 'addr@nothing-here.net');
        assert.deepStrictEqual([r.status, r.data.code], [400, 'email.no_mail']);
        assert.ok(!await db.prepare("SELECT 1 FROM users WHERE username IN ('addr_reserved', 'addr_nomail')").get(), 'a refused signup makes no account');
        r = await join('addr_empty', '');
        assert.strictEqual(r.status, 201, 'leaving the field empty always works');
        r = await join('addr_slip', 'addr.slip@gmial.com');
        assert.deepStrictEqual([r.status, r.data.email_suggestion], [201, 'addr.slip@gmail.com'], 'a near miss is saved as typed, with the suggestion');
        r = await join('addr_slow', 'addr@slow-dns.net');
        assert.strictEqual(r.status, 201, 'a slow DNS never keeps anybody out');
        const ann = r.data.token;
        const annId = r.data.user.id;

        // The profile's Email.
        r = await call('/api/auth/profile', { method: 'PUT', token: ann, body: { expect_user_id: annId, email: 'addr@example.com' } });
        assert.deepStrictEqual([r.status, r.data.code], [400, 'email.reserved']);
        assert.strictEqual((await db.prepare('SELECT email FROM users WHERE id = ?').get(annId)).email, 'addr@slow-dns.net', 'a refused change keeps the saved address');
        r = await call('/api/auth/profile', { method: 'PUT', token: ann, body: { expect_user_id: annId, email: 'ann@hotmial.com' } });
        assert.deepStrictEqual([r.status, r.data.email_suggestion], [200, 'ann@hotmail.com']);
        // An address saved before this check (12-31: a username typed as one) never stops the rest of the profile saving.
        await db.prepare("UPDATE users SET email = 'RiotOnly' WHERE id = ?").run(annId);
        r = await call('/api/auth/profile', { method: 'PUT', token: ann, body: { expect_user_id: annId, bio: 'still here', email: 'RiotOnly' } });
        assert.strictEqual(r.status, 200, JSON.stringify(r.data));
        assert.strictEqual((await db.prepare('SELECT bio FROM users WHERE id = ?').get(annId)).bio, 'still here');

        // Email addresses.
        r = await call('/api/v1/me/emails', { method: 'POST', token: ann, body: { email: 'second@null-mx.net' } });
        assert.deepStrictEqual([r.status, r.data.code], [400, 'email.no_mail']);
        r = await call('/api/v1/me/emails', { method: 'POST', token: ann, body: { email: 'second@gamil.com' } });
        assert.deepStrictEqual([r.status, r.data.suggestion], [202, 'second@gmail.com']);
        r = await call('/api/v1/me/emails', { method: 'POST', token: ann, body: { email: 'third@throwaway-box.net' } });
        assert.strictEqual(r.status, 202, 'a throwaway address is added like any other');

        // The check before saving, for the page.
        r = await call('/api/auth/email-check', { method: 'POST', body: { email: '' } });
        assert.deepStrictEqual(r.data, { ok: true });
        r = await call('/api/auth/email-check', { method: 'POST', body: { email: 'ann@site.invalid' } });
        assert.deepStrictEqual([r.data.ok, r.data.code], [false, 'email.reserved']);
        r = await call('/api/auth/email-check', { method: 'POST', body: { email: 'ann@gmial.com' } });
        assert.deepStrictEqual(r.data, { ok: true, suggestion: 'ann@gmail.com' });
        assert.ok(!/addr@|ann@|second@|third@/.test(srv.logs()), 'no address in a log line');
        console.log('✓ signup, profile and Email addresses ask the check; empty and already-saved addresses always pass');
    } finally { await srv.stop(); }

    // The pages say email is optional and what it is for, under the field, and offer the suggestion with one press.
    const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const login = read('public/login.html');
    const my = read('public/my.html');
    assert.match(login, /id="register-email-check"[^]*Only for getting back in and for alerts you turn on/);
    assert.match(my, /id="pf-email-check"[^]*Only for getting back in and for alerts you turn on/);
    assert.ok(/id="account-email-check"/.test(my));
    for (const page of [login, my]) assert.ok(page.indexOf('/js/email-check.js') > 0, 'the page loads the check');
    assert.ok(!/(?:^|\s)required\b/.test(login.slice(login.indexOf('id="register-email"'), login.indexOf('id="register-email-check"'))), 'the signup email is not required');

    const el = () => ({ value: '', hidden: true, dataset: {}, kids: [], listeners: {}, focused: false,
        addEventListener(type, fn) { this.listeners[type] = fn; }, replaceChildren() { this.kids = []; this.textContent = ''; },
        append(...kids) { this.kids.push(...kids); }, focus() { this.focused = true; }, set textContent(t) { this._t = t; }, get textContent() { return this._t || ''; } });
    const context = { window: {}, document: { createElement: () => el() }, fetch: null };
    vm.runInNewContext(read('public/js/email-check.js'), context);
    const input = el(); const box = el();
    context.window.OpenVibeEmailCheck.attach(input, box, async (email) => (await addressCheck.check(email)).suggestion
        ? { ok: true, suggestion: (await addressCheck.check(email)).suggestion } : { ok: true });
    input.value = 'ann@gmial.com';
    await input.listeners.blur();
    assert.strictEqual(box.hidden, false);
    assert.strictEqual(box.kids[0], 'Did you mean ann@gmail.com? ');
    box.kids[1].listeners.click();
    assert.deepStrictEqual([input.value, box.hidden, input.focused], ['ann@gmail.com', true, true], 'one press takes the suggestion');
    // A suggestion belongs to the address it was made for. Edited since: the hint goes. Refilled without an edit (another
    // account's profile shown): "Use it" never writes the old suggestion over the address now in the field.
    input.value = 'bob@gmial.com';
    await input.listeners.blur();
    assert.strictEqual(box.kids[0], 'Did you mean bob@gmail.com? ');
    input.value = 'cy@takes-mail.net';
    input.listeners.input();
    assert.strictEqual(box.hidden, true, 'an edit takes the stale suggestion away');
    input.value = 'dee@gmial.com';
    await input.listeners.blur();
    const staleUse = box.kids[1];
    input.value = 'eve@takes-mail.net';
    staleUse.listeners.click();
    assert.deepStrictEqual([input.value, box.hidden], ['eve@takes-mail.net', true], 'a stale "Use it" leaves the field as it is');
    console.log('✓ the pages say email is optional, and "Did you mean …?" is taken with one press');
    process.exit(0);
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
