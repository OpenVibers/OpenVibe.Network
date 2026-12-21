'use strict';
// RobotStreamer adapter for Network connections (plan-restream B2): password
// sign-in against robotstreamer.com returns the account identity and its
// token, which the connections store keeps encrypted as the secret.
// The request never follows redirects, has a deadline and a response-size
// bound, and upstream fields are type-checked before anything is written.
// Failures are generic: upstream response details never reach callers.
const RS_API = 'https://api.robotstreamer.com';
const MAX_BODY_BYTES = 64 * 1024;
const SIGN_IN_TIMEOUT_MS = 10_000;

function signInFailed() {
    return new Error('RobotStreamer sign-in failed');
}

async function signInWithPassword({ user_name, password } = {}, fetchImpl = fetch) {
    const name = String(user_name || '').trim();
    const pass = String(password || '');
    if (!name || !pass) throw signInFailed();
    let res;
    try {
        res = await fetchImpl(`${RS_API}/v1/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ user_name: name, password: pass }),
            redirect: 'error',
            signal: AbortSignal.timeout(SIGN_IN_TIMEOUT_MS),
        });
    } catch {
        throw signInFailed();
    }
    if (!res || res.ok !== true) throw signInFailed();
    let data;
    try {
        if (typeof res.text === 'function') {
            const text = await res.text();
            if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BODY_BYTES) throw signInFailed();
            data = JSON.parse(text);
        } else {
            data = await res.json();
        }
    } catch {
        throw signInFailed();
    }
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.status !== 'ok') throw signInFailed();
    if (typeof data.token !== 'string' || data.token.length === 0 || data.token.length > 512 || data.token.trim() !== data.token || /[\s\x00-\x1f\x7f]/.test(data.token)) throw signInFailed();
    let accountId;
    if (typeof data.user_id === 'number' && Number.isSafeInteger(data.user_id) && data.user_id > 0) {
        accountId = String(data.user_id);
    } else if (typeof data.user_id === 'string' && /^[1-9]\d*$/.test(data.user_id)) {
        accountId = data.user_id;
    } else {
        throw signInFailed();
    }
    if (data.user_name != null && typeof data.user_name !== 'string') throw signInFailed();
    return {
        account_id: accountId,
        label: String(data.user_name || name),
        secret: data.token,
        scopes: ['chat', 'stream'],
    };
}

module.exports = { signInWithPassword, RS_API, MAX_BODY_BYTES };
