'use strict';
/**
 * The sign-in key watch (plan new 31): Setup's Test on a schedule, so a provider that stops taking OpenVibe's app
 * (Google's "disabled_client", a deleted client, a changed secret) reaches the owner without anyone pressing Test.
 *
 * Off unless NETWORK_SIGNIN_WATCH_MINUTES is a number of minutes (at least 15, at most a day). Each run tests every
 * provider that is set up and switched on with the very check Setup's Test runs (internal.js testProvider: one read of
 * the provider's own sign-in service, then a token request with a code that cannot exist; nothing is granted). The
 * result goes to the operator alerts (server/operator/alerts.js) as source "signin-watch", one alert per provider:
 *
 *   fails two runs in a row   the alert opens (a pushed notification for the owner and OPERATOR_ALERT_SUBJECTS)
 *   still failing             nothing new (the alerts module reminds once a day)
 *   passes, or switched off   the alert resolves (the app's own switch or the one for all of them)
 *   Setup's Check all now     a pass there resolves it too, at once (server/admin/setup.js); the count starts again
 *
 * One failed run is not enough (a provider that timed out once is not a broken app), except when the alert is already
 * open: then a restart does not close it. The watch only reads and tells: it never changes a switch, a key or a button.
 */
const presets = require('./presets');
const configNs = require('./config');
const alerts = require('../../operator/alerts');

const SOURCE = 'signin-watch';
const NAME = 'SignInKeyCheckFailed';
const MIN_MINUTES = 15;
const MAX_MINUTES = 24 * 60;

/** NETWORK_SIGNIN_WATCH_MINUTES → minutes between runs, or 0 (off). Unset, 0, "off" or not a number is off. */
function minutesFrom(env = process.env) {
    const n = Number(String(env.NETWORK_SIGNIN_WATCH_MINUTES || '').trim());
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, Math.round(n)));
}

const fingerprint = (id) => `signin:${id}`;

/**
 * The check itself, once, for every sign-in app that is set up and switched on, in the login page's order: Setup's Test
 * (internal.js testProvider) on each. Used by the watch and by Setup's "Check all now" (server/admin/setup.js), which
 * shows the answers and changes nothing. → { master_on, results: [{ id, name, ok, message }] }. A switched-off app, or
 * every app when the switch for all of them is off, is not tested and not asked.
 */
async function checkAll({ db, baseUrl, fetch: fetchImpl = null, test = null }) {
    const testProvider = test || require('./internal').testProvider;
    const store = await configNs.forDb(db, baseUrl);
    const masterOn = (store.get() || {}).signin_switch !== false;
    const results = [];
    if (!masterOn) return { master_on: false, results };
    for (const p of [...presets.PROVIDERS].sort((a, b) => a.rank - b.rank)) {
        if (!configNs.isEnabled(store, p.id)) continue;
        let result;
        try {
            result = await testProvider({ db, baseUrl, providerId: p.id, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
        } catch (err) {
            result = { ok: false, message: `${p.name} could not be checked: ${String(err && err.message || 'no answer').slice(0, 120)}` };
        }
        results.push({ id: p.id, name: p.name, ok: !!(result && result.ok), message: String((result && result.message) || '').slice(0, 300) });
    }
    return { master_on: true, results };
}

/**
 * One watch. `test` is testProvider (injected for tests); `notify(userId, n)` and `revise(userId, id, fields)` are the
 * notification service's, as POST /internal/operator/alerts passes them.
 */
function createWatch({ db, baseUrl, fetch: fetchImpl, notify, revise = null, env = process.env, test = null, now = () => Date.now() }) {
    const testProvider = test || require('./internal').testProvider;
    const strikes = new Map();   // provider id → { count, since }
    let running = null;

    const alertRows = () => db.prepare('SELECT fingerprint, state, started_at, resolved_at FROM operator_alerts WHERE source = ?').all(SOURCE);

    async function once() {
        const rows = await alertRows();
        const open = new Map(rows.filter((r) => r.state === 'firing').map((r) => [r.fingerprint, r.started_at]));
        // An alert this watch reported that closed since, without a pass here (Setup's "Check all now" saw the app
        // work): the count starts again, so one failed run after that is not enough to open it again.
        for (const r of rows) {
            const id = String(r.fingerprint).replace(/^signin:/, '');
            const s = strikes.get(id);
            if (r.state === 'resolved' && s && s.reported && Number(r.resolved_at) >= s.reported) strikes.delete(id);
        }
        const firing = [];
        const { results } = await checkAll({ db, baseUrl, fetch: fetchImpl, test: testProvider });
        // Read again once the tests have answered: an alert that closed while they ran (Setup's "Check all now" saw the
        // app work) is newer than this run's answers, which may be about a key no longer stored. Its count starts again
        // and this run's failure is not counted, so a late answer never opens it again.
        const after = new Map((await alertRows()).map((r) => [r.fingerprint, r.state]));
        const closedMeanwhile = new Set([...open.keys()].filter((fp) => after.get(fp) !== 'firing'));
        const tested = new Set(results.map((x) => x.id));
        for (const id of [...strikes.keys()]) if (!tested.has(id)) strikes.delete(id);
        const checked = [];
        for (const result of results) {
            const p = presets.BY_ID.get(result.id);
            checked.push({ id: p.id, ok: result.ok });
            if (result.ok || closedMeanwhile.has(fingerprint(p.id))) { strikes.delete(p.id); continue; }
            const s = strikes.get(p.id) || { count: 0, since: open.get(fingerprint(p.id)) || new Date(now()).toISOString() };
            s.count += 1;
            strikes.set(p.id, s);
            if (s.count < 2 && !open.has(fingerprint(p.id))) continue;
            s.reported = now();
            firing.push({
                fingerprint: fingerprint(p.id), name: NAME, severity: 'critical', service: 'network', started_at: s.since,
                summary: `Sign in with ${p.name} is failing. ${String(result.message || '').slice(0, 300)}`.trim(),
                description: `Fix the app in ${p.name}'s own console, then press Check all now in Setup, Sign-in apps. This alert closes itself when the check passes.`,
            });
        }
        const out = await alerts.receive(db, { source: SOURCE, alerts: firing }, { notify, revise, now: now(), env });
        return { checked, firing: firing.map((a) => a.fingerprint), opened: out.opened, resolved: out.resolved };
    }

    /** One run. A run still going when the next is due is not doubled: the second caller gets the first's answer. */
    function run() {
        if (!running) running = once().finally(() => { running = null; });
        return running;
    }

    return { run, strikes };
}

module.exports = { createWatch, checkAll, minutesFrom, SOURCE, NAME, MIN_MINUTES };
