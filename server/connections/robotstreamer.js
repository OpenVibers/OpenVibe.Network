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

// Read the reply with the byte cap enforced WHILE streaming (not after
// buffering) and the deadline held through the whole body read: a slow or
// endless chunked reply is cut off at the cap/deadline, and an interrupted
// stream fails generically. Test doubles without a streaming body fall back
// to text(), still size-checked.
async function readBoundedBody(res, timeoutMs) {
    if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        let timer = null;
        const deadline = new Promise((_, reject) => {
            timer = setTimeout(() => {
                reader.cancel().catch(() => {});
                reject(signInFailed());
            }, timeoutMs);
        });
        try {
            const chunks = [];
            let total = 0;
            for (;;) {
                const { done, value } = await Promise.race([reader.read(), deadline]);
                if (done) break;
                total += value.byteLength;
                if (total > MAX_BODY_BYTES) {
                    await reader.cancel().catch(() => {});
                    throw signInFailed();
                }
                chunks.push(value);
            }
            return Buffer.concat(chunks).toString('utf8');
        } finally {
            clearTimeout(timer);
        }
    }
    if (typeof res.text === 'function') {
        const text = await res.text();
        if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BODY_BYTES) throw signInFailed();
        return text;
    }
    return JSON.stringify(await res.json());
}

async function signInWithPassword({ user_name, password } = {}, fetchImpl = fetch, { timeoutMs = SIGN_IN_TIMEOUT_MS } = {}) {
    // Inputs are type-checked, never coerced: a number/object/array credential
    // is malformed, not a string waiting to happen.
    if (typeof user_name !== 'string' || typeof password !== 'string') throw signInFailed();
    const name = user_name.trim();
    const pass = password;
    if (!name || name.length > 256 || /[\x00-\x1f\x7f]/.test(name)) throw signInFailed();
    if (!pass || pass.length > 1024) throw signInFailed();
    let res;
    try {
        res = await fetchImpl(`${RS_API}/v1/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ user_name: name, password: pass }),
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch {
        throw signInFailed();
    }
    if (!res || res.ok !== true) throw signInFailed();
    let data;
    try {
        data = JSON.parse(await readBoundedBody(res, timeoutMs));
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
    if (data.user_name != null
        && (typeof data.user_name !== 'string' || data.user_name.trim().length > 256 || /[\x00-\x1f\x7f]/.test(data.user_name))) throw signInFailed();
    return {
        account_id: accountId,
        label: (typeof data.user_name === 'string' && data.user_name.trim()) || name,
        secret: data.token,
        scopes: ['chat', 'stream'],
    };
}

module.exports = { signInWithPassword, RS_API, MAX_BODY_BYTES };
