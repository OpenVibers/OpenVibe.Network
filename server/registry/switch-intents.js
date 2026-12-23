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
 *   - The newest tap wins (`stale`): a page names itself (`intent.view`, random per page) and numbers its taps
 *     (`intent.seq`, rising). A request older than one this page has already sent for the same switch changes nothing,
 *     so a save still on its way when the page closed cannot land after the newer one the page sent as it left.
 *     The same number again is the same tap tried again: it counts only while no other tap, from any page or device,
 *     has come for that switch since. A page that leaves sends its unsaved taps once more; that repeat must not undo the
 *     Off another tab saved meanwhile (review of #1609, 12-22).
 *   - A change that has started is waited for (`serial`'s `wait`): the person is answered by then (503, not sure), but
 *     the next change for the switch starts only once this one has really ended at Bot. Cutting a change off at a
 *     timeout let the next one reach Bot first and the late one land after it, over a newer acknowledged tap. A change
 *     whose turn has not come by then is dropped instead, and changes nothing. Its place in the order stays: a tap is
 *     counted as it arrives, before it queues, so the page's retry of a dropped On never lands over the Off another tab
 *     saved in between (review of #1609, 12-23).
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

/** The answer when a change could not be finished in time: 503, so the page tries the same tap again. */
class LateError extends Error {
    constructor(started) {
        super(started ? 'the machine did not answer in time: the switch may still change' : 'too many changes to this switch at once: nothing changed');
        this.status = 503;
        this.code = 'registry.bot_unavailable';
    }
}

/**
 * `now` is the clock for forgetting old taps; `after(ms, fn)` starts the timer a waiting caller is answered by (both are
 * the test's to give).
 */
function createSwitchIntents({ now = () => Date.now(), after = (ms, fn) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; }, cancel = clearTimeout } = {}) {
    const tails = new Map();   // queue key → the promise its last change ends with
    const seen = new Map();    // `${key}\n${part}\n${view}` → { seq, order, at }: a page's newest tap of a switch
    const last = new Map();    // `${key}\n${part}` → { order, at }: the newest tap of a switch from any page, or a change without one
    let clock = 0;

    /**
     * `fn` once every earlier change under `key` has ended (each ends, refused or not, before the next starts). With
     * `wait`, the caller is answered within that many ms: a change still waiting its turn then is dropped (it never
     * runs); one already started answers a LateError, and the queue still waits for its real end.
     */
    function serial(key, fn, { wait = 0 } = {}) {
        const before = tails.get(key) || Promise.resolve();
        let state = 'waiting';
        const run = () => {
            if (state === 'dropped') return undefined;
            state = 'started';
            return fn();
        };
        const mine = before.then(run, run);
        const tail = mine.then(() => {}, () => {});
        tails.set(key, tail);
        tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
        if (!wait) return mine;
        return new Promise((resolve, reject) => {
            const timer = after(wait, () => {
                const started = state === 'started';
                if (!started) state = 'dropped';
                reject(new LateError(started));
            });
            mine.then((v) => { cancel(timer); resolve(v); }, (e) => { cancel(timer); reject(e); });
        });
    }

    const fresh = (v) => (v && v.at >= now() - KEEP_MS ? v : null);
    function prune() {
        if (seen.size + last.size < MOST) return;
        const old = now() - KEEP_MS;
        for (const map of [seen, last]) for (const [k, v] of map) if (v.at < old) map.delete(k);
        // Still full of fresh entries: drop the oldest half rather than grow without end.
        for (const map of [seen, last]) if (map.size >= MOST / 2) [...map.keys()].slice(0, Math.floor(map.size / 2)).forEach((k) => map.delete(k));
    }

    /**
     * Whether this tap on `part` must change nothing: an older tap than one the same page already sent, or the same tap
     * again after another tap (any page's, or a change with no intent) came for the switch. Asked once per request, as it
     * arrives and before it joins the queue (`serial`): it also records a new tap as the newest, so a refused, failed or
     * dropped newer tap still makes the older one stale. A change without an intent (an older page, the admin guide) is
     * recorded too, and never stale.
     */
    function stale(key, part, intent) {
        prune();
        const p = `${key}\n${part}`;
        // Set anew, so the oldest entries come first when a full map is halved.
        const mark = (k, map, v) => { map.delete(k); map.set(k, v); };
        if (!intent) {
            mark(p, last, { order: ++clock, at: now() });
            return false;
        }
        const id = `${p}\n${intent.view}`;
        const had = fresh(seen.get(id));
        if (had && had.seq > intent.seq) return true;
        if (had && had.seq === intent.seq) {
            const newest = fresh(last.get(p));
            return !!(newest && newest.order > had.order);
        }
        const order = ++clock;
        mark(id, seen, { seq: intent.seq, order, at: now() });
        mark(p, last, { order, at: now() });
        return false;
    }

    return { serial, stale };
}

/** The one this process uses: every route that saves an owner's switch shares it. */
const shared = createSwitchIntents();

module.exports = { createSwitchIntents, intentOf, IntentError, LateError, shared };
