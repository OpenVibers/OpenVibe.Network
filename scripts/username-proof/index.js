'use strict';

// Network supplies one real A -> held -> vacant -> B trace. Each sibling consumes
// the same projections in its own disposable process, including its own DB and keys.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync, execFileSync } = require('node:child_process');

const cases = {
    Network: 'rename, reservation, expiry, reuse, no-store subject links',
    Chat: 'mentions, DM membership, moderation, cold directory outage',
    Cam: 'camera grants, replacement denial, unavailable directory',
    Connect: 'named grants, cold policy reload, unavailable directory',
    Git: 'private repo, namespace, Git refs, unavailable directory',
    Run: 'checks admin, session ownership and pending Companion decision',
    Codes: 'pending conductor approval and owner inbox',
    Actor: 'pending task approval',
    Tips: 'pinned form, retired bare link, stale checkout, pinned retry, cold authority outage',
    Billing: 'ledger recipient and attribution, missing/mismatched directory',
    Live: 'channel ownership, pinned links, outage and delayed projections',
    Report: 'published attribution, subject reads and outage',
};

function run(name, root, trace) {
    const repo = name === 'Network' ? path.resolve(__dirname, '../..')
        : path.join(root, name === 'Git' ? 'OpenVibe-Git' : 'OpenVibe.' + name);
    const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
    if (manifest.name !== (name === 'Live' ? 'live' : 'openvibe-' + name.toLowerCase())) throw Error('wrong service checkout');
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    const sha = git('rev-parse', 'HEAD');
    if (git('status', '--porcelain')) {
        throw Error('uncommitted source or fixtures; check a clean candidate');
    }
    if (fs.existsSync(path.join(repo, '.env'))) throw Error('use a disposable checkout without .env');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'username-proof-'));
    try {
        const result = spawnSync(process.execPath, [path.join(__dirname, 'worker.js'), name, repo], {
            env: { NODE_ENV: 'test', PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp, GIT_CONFIG_NOSYSTEM: '1',
                GIT_TERMINAL_PROMPT: '0', OV_TEST_STORE: 'pglite', NETWORK_TEST_STORE: 'pglite' },
            cwd: tmp, input: JSON.stringify(trace || null), encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe', 'pipe'], timeout: 150_000, killSignal: 'SIGKILL',
        });
        if (result.error) throw result.error;
        // A skip, crash, timeout, or premature exit(0) is NOT a pass. Never echo fixture logs or tokens.
        const proof = JSON.parse(result.output[3] || '{}');
        if (result.status !== 0 || proof.complete !== name) throw Error(sha + ' ' + (proof.error || 'incomplete worker'));
        if (name === 'Network' && !proof.trace?.after?.b?.subject) throw Error('empty identity trace');
        if (git('rev-parse', 'HEAD') !== sha || git('status', '--porcelain')) throw Error('candidate changed during proof');
        console.log('PASS', name, sha, cases[name]);
        return proof.trace;
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

function walletResult(out) {
    if (out?.saved === 'A' && out.refreshed === 'A' && out.immutable === true && out.legacy === 'gone') return 'PASS';
    if (out?.legacy === 'B') return 'HOLD: legacy wallet link now points to B';
    if (out?.saved === 'B') return 'HOLD: saved wallet link now points to B';
    if (out?.refreshed === 'B') return 'HOLD: refreshed wallet link points to B';
    return 'HOLD: wallet owner unverified';
}

function local(root) {
    let trace, failed = false;
    for (const name of Object.keys(cases)) {
        if (name !== 'Network' && !trace) {
            console.error('BLOCKED', name, 'no authority trace');
            continue;
        }
        try {
            const out = run(name, root, trace);
            if (name === 'Network') trace = out;
            if (name === 'Billing') trace.wallet = out;
            if (name === 'Live') {
                const status = walletResult(out);
                if (status !== 'PASS') failed = true;
                console.log('Billing → Live:', status, '| saved:', out?.saved || '?', '| refreshed:', out?.refreshed || '?',
                    '| subject URL:', out?.immutable === true, '| legacy:', out?.legacy || '?');
            }
        } catch (e) {
            failed = true;
            console.error('FAIL', name, e.message);
        }
    }
    if (failed || !trace) process.exitCode = 1;
    console.log(failed || !trace ? 'HOLD' : 'GO (LOCAL ONLY)', 'Production, historical reconciliation, real delivery and edge caches not exercised. No release authorization.');
}

if (require.main === module) {
    const [mode, dir] = process.argv.slice(2);
    if (mode === '--local' && dir && process.argv.length === 4) local(path.resolve(dir));
    else if (mode === '--read-only' && process.argv.length === 3) require('./read-only').main().catch(() => {
        console.error('HOLD: incomplete read-only verification. Check fixture manifest, read-only connections and applied migrations.');
        process.exitCode = 1;
    });
    else {
        console.error('usage: npm run username:proof -- --local <sibling-checkouts> | --read-only < fixture.json');
        process.exitCode = 2;
    }
}

module.exports = { walletResult };
