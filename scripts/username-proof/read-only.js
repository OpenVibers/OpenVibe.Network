'use strict';

// A separate, opt-in postcondition check for an already seeded rehearsal pair.
// No server imports, .env, writes, impersonation, clock changes, HTTP or outage simulation.
// Every query below also runs against the corresponding local service's migrated fixture.
const assert = require('node:assert/strict');

const keys = {
    a: 'usr', b: 'usr', share: 'shr', cameraGrant: 'cmg', repo: 'repo', request: 'fr',
    conductor: 'apr', task: 'apr', interaction: 'tint', transaction: 'txn',
};

function validate(f) {
    assert.ok(f && typeof f === 'object' && !Array.isArray(f));
    const fields = [...Object.keys(keys), 'old', 'next', 'dm', 'room', 'moderation'];
    assert.deepEqual(Object.keys(f).sort(), fields.sort());
    for (const key of fields) assert.equal(typeof f[key], 'string');
    for (const [key, prefix] of Object.entries(keys)) assert.match(f[key], new RegExp('^' + prefix + '_[0-9A-HJKMNP-TV-Z]{26}$'));
    for (const key of ['dm', 'room', 'moderation']) assert.match(f[key], /^[1-9][0-9]{0,17}$/);
    for (const name of [f.old, f.next]) assert.match(name, /^[a-z0-9_]{3,24}$/);
    assert.notEqual(f.a, f.b);
    assert.notEqual(f.old, f.next);
    return f;
}

const bindings = {
    Network: f => [`SELECT 1 FROM users a JOIN username_registry ra ON ra.user_id = a.id AND ra.state = 'active'
        JOIN users b ON b.subject_id = $2 JOIN username_registry rb ON rb.user_id = b.id AND rb.state = 'active'
        JOIN username_legacy_coverage c ON c.reconciled
        JOIN username_legacy_links la ON la.name_hash = sha256(convert_to(ra.canonical, 'UTF8')) AND la.continuous
        JOIN username_legacy_links lb ON lb.name_hash = sha256(convert_to(rb.canonical, 'UTF8')) AND NOT lb.continuous
        WHERE a.subject_id = $1 AND a.is_test = 1 AND b.is_test = 1 AND a.id <> b.id
          AND lower(a.username) = $4 AND ra.canonical = $4 AND lower(b.username) = $3 AND rb.canonical = $3
          AND EXISTS (SELECT 1 FROM ov_migrations WHERE id = '0102' AND name = 'username_lock_order')
          AND EXISTS (SELECT 1 FROM username_history ha JOIN username_history hb ON hb.id > ha.id
            WHERE ha.user_id = a.id AND ha.old_username = $3 AND ha.new_username = $4 AND ha.change_type = 'rename'
              AND hb.user_id = b.id AND hb.new_username = $3 AND hb.change_type = 'rename')`,
        [f.a, f.b, f.old, f.next]],
    Live: f => [`SELECT 1 FROM linked_accounts l JOIN users u ON u.id = l.user_id
        WHERE l.service = 'network' AND l.subject_id = $1 AND lower(u.username) = $2
          AND NOT EXISTS (SELECT 1 FROM linked_accounts x WHERE x.service = 'network' AND x.id <> l.id
            AND (x.user_id = l.user_id OR x.subject_id = l.subject_id))`, [f.a, f.next]],
    Chat: f => [`SELECT 1 FROM dm_messages m JOIN dm_participants p ON p.conversation_id = m.conversation_id
        JOIN ctx_users u ON u.id = p.user_id JOIN moderation_actions act ON act.target_user_id = u.id
        JOIN room_messages r ON r.id = $4
        WHERE m.id = $3 AND act.id = $5 AND act.action_type = 'server_timeout'
          AND p.subject_id = $1 AND u.subject_id = $1 AND m.mentions = $6::jsonb AND r.mentions = $6::jsonb
          AND NOT EXISTS (SELECT 1 FROM dm_participants q LEFT JOIN ctx_users x ON x.id = q.user_id
            WHERE q.conversation_id = m.conversation_id AND (q.subject_id = $2 OR x.subject_id = $2))`,
        [f.a, f.b, f.dm, f.room, f.moderation, JSON.stringify([{ username: f.old, subject_id: f.a }])]],
    Connect: f => [`SELECT 1 FROM shares WHERE id = $1 AND mode = 'named' AND status = 'active'
        AND named_subjects = $2::jsonb`, [f.share, JSON.stringify({ [f.old]: f.a })]],
    Cam: f => [`SELECT 1 FROM cam_grants g WHERE g.id = $1 AND g.viewer_subject = $2
        AND NOT EXISTS (SELECT 1 FROM cam_grants x WHERE x.camera_id = g.camera_id AND x.viewer_subject = $3
          AND x.revoked_at IS NULL AND x.expires_at > now())`, [f.cameraGrant, f.a, f.b]],
    Git: f => [`SELECT 1 FROM git_repos r JOIN git_repo_namespaces n ON n.slug = r.owner_username
        WHERE r.id = $1 AND r.owner_subject = $2 AND n.owner_subject = $2 AND n.slug = $3
          AND r.visibility = 'private'`, [f.repo, f.a, f.old]],
    Run: f => [`SELECT 1 FROM run_session_fill_requests r JOIN run_sessions s ON s.id = r.session_id
        WHERE r.id = $1 AND s.owner = $2`, [f.request, 'user:' + f.a]],
    Codes: f => [`SELECT 1 FROM codes_approvals a JOIN run_tasks t ON t.id = a.task_id
        WHERE a.id = $1 AND t.subject = $2`, [f.conductor, f.a]],
    Actor: f => ['SELECT 1 FROM actor_approvals WHERE id = $1 AND owner = $2', [f.task, 'user:' + f.a]],
    Tips: (f, testMoney) => [`SELECT 1 FROM tip_interactions WHERE id = $1 AND creator_subject = $2
        AND supporter_subject = $3 AND billing_txn_id = $4 AND test = $5 AND payment_state = 'settled'`,
        [f.interaction, f.a, f.b, f.transaction, testMoney]],
    Billing: (f, testMoney) => [`SELECT 1 FROM transactions WHERE id = $1 AND to_subject = $2 AND from_subject = $3
        AND type = 'donation' AND status = 'settled' AND test = $4`, [f.transaction, f.a, f.b, testMoney ? 1 : 0]],
    Report: f => [`SELECT 1 FROM report_me_stats WHERE subject = $1 AND stable_identity_snapshot
        AND published @> '{"made":true,"money":true}'::jsonb AND snapshot IS NOT NULL`, [f.a]],
};

async function verify(name, db, fixture, testMoney = true) {
    // The local simulated adapters use ordinary ledger rows inside PGlite. Real
    // evidence MUST instead be tagged as test money on both sides of the join.
    const [sql, params] = bindings[name](fixture, testMoney);
    assert.ok(params.every(x => x != null && x !== ''));
    await db.tx(async t => {
        assert.equal(await t.value('SHOW transaction_read_only'), 'on');
        const rows = await t.many(sql, params);
        assert.equal(rows.length, 1, name + ' binding missing or ambiguous');
    }, { readOnly: true, isolation: 'repeatable read', retries: 0 });
}

function local(name, db, { before, after }, records = {}) {
    return verify(name, db, { a: before.a.subject, b: before.b.subject, old: before.a.username,
        next: after.a.username, ...records }, false);
}

async function run(fixture, connect, write) {
    validate(fixture);
    let failed = false;
    for (const name of Object.keys(bindings)) {
        try {
            const db = connect(name);
            try { await verify(name, db, fixture); }
            finally { await db.close(); }
            write('MATCH ' + name);
        } catch {
            failed = true;
            write('HOLD ' + name + ': check the fixture, schema or read-only connection');
            if (name === 'Network') break; // No downstream reads before confirming both are test accounts.
        }
    }
    return !failed;
}

async function main() {
    if (process.stdin.isTTY) throw Error('private manifest required on stdin');
    let input = '';
    for await (const chunk of process.stdin) {
        input += chunk;
        if (input.length > 4096) throw Error('invalid manifest');
    }
    const { createDb } = require('openvibe-sdk/db');
    const ok = await run(JSON.parse(input), name => {
        const url = process.env['PROOF_' + name.toUpperCase() + '_DATABASE_URL'];
        if (!url || !/^postgres(ql)?:\/\//.test(url)) throw Error('missing dedicated read-only connection');
        return createDb({ url, max: 1, service: 'network-username-proof', queryTimeoutMs: 10000,
            log: { log() {}, warn() {}, error() {} } });
    }, console.log);
    if (!ok) process.exitCode = 1;
    console.log('Read-only storage evidence only. No permissions, routes, cache, outage or release authorization proved.');
}

module.exports = { main, run, local, validate };
