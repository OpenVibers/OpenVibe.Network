'use strict';
/**
 * A connection says "authorized" only when it is linked and its credential opens with this Network's key; every
 * other case gets a bounded status and one plain next step (plan card 82 PLATFORM-03). Synthetic rows only.
 */
const assert = require('assert');
const crypto = require('crypto');
const connections = require('../server/connections/connections');

const SUBJECT = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA';
const key = () => ({ secrets: { key: crypto.randomBytes(32).toString('base64') } });
const config = key();
const otherKey = key();
const noKey = { secrets: { key: '' } };
const savedEnvKey = process.env.NETWORK_SECRETS_KEY;
delete process.env.NETWORK_SECRETS_KEY;

function row(fields = {}, sealWith = config) {
    const base = { id: 7, subject_id: SUBJECT, platform: 'twitch', account_id: 'acct-1', scopes: '[]', state: 'linked', created_at: 't', updated_at: 't', used_at: null, ...fields };
    if (!('secret_enc' in fields)) base.secret_enc = connections.sealSecret(connections.keyring(sealWith), base, 'synthetic-token');
    return base;
}
const statusOf = (r, cfg = config) => {
    const v = connections.connectionView(r, cfg);
    assert.ok(connections.STATUSES.includes(v.status), `bounded status: ${v.status}`);
    assert.strictEqual(v.next_step, connections.NEXT_STEPS[v.status]);
    assert.ok(!JSON.stringify(v).includes('synthetic-token') && !('secret_enc' in v), 'the view never carries the credential');
    return [v.status, v.next_step, v.has_secret];
};

try {
    // Existing, linked and readable: the only authorized case.
    assert.deepStrictEqual(statusOf(row()), ['authorized', 'none', true]);
    // Linked but its credential was cleared: not authorized, sign in again.
    assert.deepStrictEqual(statusOf(row({ secret_enc: null })), ['needs_sign_in', 'sign_in_again', false]);
    // Linked but sealed under another key (rotated or damaged): not authorized, sign in again.
    assert.deepStrictEqual(statusOf(row({}, otherKey)), ['needs_sign_in', 'sign_in_again', false]);
    // A credential bound to another account (moved row) does not open either.
    assert.deepStrictEqual(statusOf({ ...row(), account_id: 'acct-2' }), ['needs_sign_in', 'sign_in_again', false]);
    // Network has no key configured: nothing the person can do, the operator must set it up.
    assert.deepStrictEqual(statusOf(row(), noKey), ['unconfigured', 'wait_for_operator', false]);
    // The stored states keep their own meaning even with a readable credential.
    assert.deepStrictEqual(statusOf(row({ state: 'needs_sign_in' })), ['needs_sign_in', 'sign_in_again', true]);
    assert.deepStrictEqual(statusOf(row({ state: 'error' })), ['error', 'sign_in_again', true]);
    assert.deepStrictEqual(statusOf(row({ state: 'disabled' })), ['disabled', 'turn_on', true]);
    // A state this Network does not know (newer writer, bad row) is bounded to unknown, never authorized.
    assert.deepStrictEqual(statusOf(row({ state: 'expired' })), ['unknown', 'sign_in_again', true]);
    assert.deepStrictEqual(statusOf(row({ state: 'LINKED' })), ['unknown', 'sign_in_again', true]);
    // Without a config to check against, a present credential is not proof: unknown (where a key exists to save a
    // new sign-in).
    process.env.NETWORK_SECRETS_KEY = config.secrets.key;
    try {
        assert.deepStrictEqual([connections.connectionView(row(), null).status, connections.connectionView(row(), null).next_step], ['unknown', 'sign_in_again']);
    } finally { delete process.env.NETWORK_SECRETS_KEY; }
    // Signing in again saves a new credential, which this Network refuses (503) without a usable key: every status
    // that would send the owner to sign in again recommends operator repair instead.
    const cleared = row({ secret_enc: null });
    assert.deepStrictEqual(statusOf(cleared, noKey), ['unconfigured', 'wait_for_operator', false]);
    assert.deepStrictEqual(statusOf(row({ state: 'needs_sign_in' }), noKey), ['unconfigured', 'wait_for_operator', false]);
    assert.deepStrictEqual(statusOf(row({ state: 'error' }), noKey), ['unconfigured', 'wait_for_operator', false]);
    assert.deepStrictEqual(statusOf(row({ state: 'expired' }), noKey), ['unconfigured', 'wait_for_operator', false]);
    assert.deepStrictEqual(statusOf(row({ state: 'needs_sign_in', secret_enc: null }), noKey), ['unconfigured', 'wait_for_operator', false]);
    // A key of the wrong length is no key either: the save is refused just the same.
    const badKey = { secrets: { key: crypto.randomBytes(16).toString('base64') } };
    assert.strictEqual(connections.keyring(badKey), null);
    assert.deepStrictEqual(statusOf(cleared, badKey), ['unconfigured', 'wait_for_operator', false]);
    // No config and no key in the environment: still not a sign-in the owner can complete.
    assert.deepStrictEqual([connections.connectionView(row(), null).status, connections.connectionView(cleared, null).status], ['unconfigured', 'unconfigured']);
    // Turning a disabled connection on is a state change that saves without the key, so that step stays.
    assert.deepStrictEqual(statusOf(row({ state: 'disabled' }), noKey), ['disabled', 'turn_on', false]);
    // With the key the same rows still ask the person to sign in again.
    assert.deepStrictEqual(statusOf(cleared), ['needs_sign_in', 'sign_in_again', false]);
    // A missing state reads as linked, as before.
    assert.deepStrictEqual(statusOf(row({ state: null })), ['authorized', 'none', true]);
    console.log('connections status: ok');
} finally {
    if (savedEnvKey != null) process.env.NETWORK_SECRETS_KEY = savedEnvKey;
}
