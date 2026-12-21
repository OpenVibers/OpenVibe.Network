'use strict';
// RobotStreamer adapter for Network connections (plan-restream-accounts B2):
// password sign-in against robotstreamer.com returns the account identity and
// its token, which the connections store keeps encrypted as the secret.
// Failures are generic: upstream response details never reach callers.
const RS_API = 'https://api.robotstreamer.com';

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
        });
    } catch {
        throw signInFailed();
    }
    if (!res || res.ok !== true) throw signInFailed();
    let data;
    try {
        data = await res.json();
    } catch {
        throw signInFailed();
    }
    if (!data || data.status !== 'ok' || !data.token || data.user_id == null) throw signInFailed();
    return {
        account_id: String(data.user_id),
        label: String(data.user_name || name),
        secret: String(data.token),
        scopes: ['chat', 'stream'],
    };
}

module.exports = { signInWithPassword, RS_API };
