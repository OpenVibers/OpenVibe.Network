'use strict';

// Billing's public rates answer controls invitations to pay on the front door.
// A missing answer is closed; a short cache avoids a Billing read per request.
function createPaymentsStatus({ billingUrl, fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
    let state = { at: 0, open: false, pending: null };
    return async function paymentsOpen() {
        if (now() - state.at < 60_000) return state.open;
        if (!state.pending) {
            state.pending = (async () => {
                let open = false;
                try {
                    const res = await fetchImpl(`${String(billingUrl || '').replace(/\/+$/, '')}/api/v1/rates`, {
                        headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(2000),
                    });
                    if (res && res.ok) open = (await res.json())?.payments?.open === true;
                } catch { /* A failed read cannot invite payment. */ }
                state = { at: now(), open, pending: null };
                return open;
            })();
        }
        return state.pending;
    };
}

module.exports = { createPaymentsStatus };
