'use strict';
/**
 * The owner's switches on a machine's card (openvibe.link/machines), saved one switch at a time and in the order they were
 * tapped (2026-12-22, review of Network #1609).
 *
 * Two things make a tap count, whatever order its request arrives in:
 *
 *   - One change at a time per switch (`serial`): Bot keeps a machine's roles as one list, so a change to one role reads
 *     the list and writes it back inside this queue, and a second role changed from another tab or phone at the same
 *     moment waits its turn instead of writing back an older list.
 *   - The newest tap wins (`run`): a page names itself (`intent.view`, random per page) and numbers its taps
 *     (`intent.seq`, rising). A request older than one this page has already sent for the same switch changes nothing,
 *     so a save still on its way when the page closed cannot land after the newer one the page sent as it left.
 *     The same number again is the same tap tried again, and counts.
 *
 * Kept in this process only: Network runs as one process (deploy/systemd/openvibe-network.service), and a fence is only
 * needed for the seconds a request can be late, so nothing about a machine is stored (registry/machines.js says why).
 */
const VIEW = /^[A-Za-z0-9_-]{8,64}$/;
const KEEP_MS = 10 * 60 * 1000;
const MOST = 20000;

class IntentError extends Error {
    constructor() { super('intent is { view, seq }: a page id and a rising tap number'); this.status = 422; this.code = 'registry.invalid_intent'; }
}

/** The request's intent, checked: null when it names none (an older page, the admin guide), an IntentError when malformed. */
function intentOf(body) {
    const i = body && body.intent;
    if (i === undefined || i === null) return null;
    if (typeof i !== 'object' || !VIEW.test(String(i.view || '')) || !Number.isSafeInteger(i.seq) || i.seq < 1) throw new IntentError();
    return { view: i.view, seq: i.seq };
}

function createSwitchIntents({ now = () => Date.now() } = {}) {
    const tails = new Map();   // queue key → the promise its last change ends with
    const seen = new Map();    // `${key}\n${part}\n${view}` → { seq, at }

    /** `fn` once every earlier change under `key` has ended (each ends, refused or not, before the next starts). */
    function serial(key, fn) {
        const before = tails.get(key) || Promise.resolve();
        const mine = before.then(fn, fn);
        const tail = mine.then(() => {}, () => {});
        tails.set(key, tail);
        tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
        return mine;
    }

    function prune() {
        if (seen.size < MOST) return;
        const old = now() - KEEP_MS;
        for (const [k, v] of seen) if (v.at < old) seen.delete(k);
        // Still full of fresh entries: drop the oldest half rather than grow without end.
        if (seen.size >= MOST) [...seen.keys()].slice(0, Math.floor(seen.size / 2)).forEach((k) => seen.delete(k));
    }

    /**
     * Whether this tap on `part` is older than one the same page already sent. Called inside `serial`, it also records
     * the tap as the newest, before the change is tried: a refused or failed newer tap still makes the older one stale.
     */
    function stale(key, part, intent) {
        if (!intent) return false;
        const id = `${key}\n${part}\n${intent.view}`;
        const had = seen.get(id);
        if (had && had.at >= now() - KEEP_MS && had.seq > intent.seq) return true;
        prune();
        seen.delete(id);
        seen.set(id, { seq: intent.seq, at: now() });
        return false;
    }

    return { serial, stale };
}

/** The one this process uses: every route that saves an owner's switch shares it. */
const shared = createSwitchIntents();

module.exports = { createSwitchIntents, intentOf, IntentError, shared };
