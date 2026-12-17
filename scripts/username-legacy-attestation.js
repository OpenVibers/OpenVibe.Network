'use strict';

// Operator-only. Never derive the evidence from the installation being certified.
// See docs/username-legacy-attestation.md for the independent review and format.
const { createHash } = require('node:crypto');
const fs = require('node:fs');

class Hold extends Error {}
const sha256 = value => createHash('sha256').update(value).digest('hex');

// Pin the exact private file approved out of band. Reject duplicate keys rather
// than letting a later record obscure an earlier owner or a permanent denial.
function inventory(bytes, pin) {
    if (!/^[a-f0-9]{64}$/.test(pin) || sha256(bytes) !== pin) {
        throw new Hold('Missing or mismatched independent inventory digest.');
    }
    const lines = bytes.toString('utf8').split('\n');
    if (lines.shift() !== 'openvibe-legacy-links-v1' || lines.pop() !== '' || !lines.length) {
        throw new Hold('Expected a complete, nonempty v1 inventory.');
    }
    const names = new Map();
    for (const line of lines) {
        const row = /^([a-f0-9]{64})\t([a-f0-9]{64}|deny)$/.exec(line);
        if (!row || names.has(row[1])) throw new Hold('Malformed or duplicate inventory entry.');
        names.set(row[1], row[2]);
    }
    return names;
}

async function check(t, evidence) {
    // The ledger alone cannot tell us if someone disabled the writer triggers.
    // pg_trigger.tgtype: row (1), before (2), insert (4), delete (8), update (16).
    if (!await t.value(`SELECT current_setting('session_replication_role') = 'origin'
        AND EXISTS (SELECT 1 FROM ov_migrations WHERE id = '0101' AND name = 'username_legacy_links')
        AND (SELECT count(*) = 4 FROM pg_trigger
            WHERE tgenabled IN ('O', 'A') AND NOT tgisinternal AND tgqual IS NULL
              AND (tgname = 'username_guard' OR tgattr::text = '')
              AND (tgrelid, tgname, tgfoid, tgtype) IN (
                ('users'::regclass, 'username_claim', 'username_claim()'::regprocedure, 5),
                ('users'::regclass, 'username_guard', 'username_guard()'::regprocedure, 23),
                ('users'::regclass, 'username_hard_delete', 'username_hard_delete()'::regprocedure, 11),
                ('username_registry'::regclass, 'username_legacy_continuity', 'username_legacy_continuity()'::regprocedure, 29)
              ))`)) throw new Hold('Verify migration 0101 and the enabled registry and continuity triggers.');

    // Check both directions. Every linked hold must still have a live anchor.
    if (await t.value(`SELECT EXISTS (
        SELECT 1 FROM users u LEFT JOIN username_registry r
            ON r.user_id = u.id AND r.state = 'active' AND r.canonical = lower(u.username)
        WHERE u.deleted_at IS NULL AND (r.canonical IS NULL OR u.subject_id IS NULL
            OR u.subject_id !~ '^usr_[0-9A-HJKMNP-TV-Z]{26}$')
        UNION ALL
        SELECT 1 FROM username_registry r LEFT JOIN users u ON u.id = r.user_id AND u.deleted_at IS NULL
        WHERE r.user_id IS NOT NULL AND (u.id IS NULL OR (r.state = 'active' AND lower(u.username) <> r.canonical))
    )`)) throw new Hold('Registry and live subject anchors disagree.');

    // As in 0101, history can veto continuity, never create it. Even expired
    // aliases need a marker; without one a later INSERT could look like a first claim.
    if (await t.value(`WITH seen AS (
        SELECT canonical, user_id FROM username_registry
        UNION ALL SELECT lower(old_username), user_id FROM username_history
        UNION ALL SELECT lower(new_username), user_id FROM username_history
    )
    SELECT EXISTS (
        SELECT 1 FROM seen s LEFT JOIN username_registry r ON r.canonical = s.canonical
        LEFT JOIN username_legacy_links l ON l.name_hash = sha256(convert_to(s.canonical, 'UTF8'))
        WHERE l.name_hash IS NULL OR (l.continuous AND (r.user_id IS NULL OR r.user_id IS DISTINCT FROM s.user_id))
    ) OR EXISTS (SELECT 1 FROM username_history WHERE ov_ts(changed_at) IS NULL)`)) {
        throw new Hold('Incomplete or conflicting history or missing continuity markers.');
    }

    const rows = await t.many(`SELECT encode(l.name_hash, 'hex') AS fingerprint, l.continuous,
        encode(sha256(convert_to(u.subject_id, 'UTF8')), 'hex') AS holder
        FROM username_legacy_links l LEFT JOIN username_registry r ON l.name_hash = sha256(convert_to(r.canonical, 'UTF8'))
        LEFT JOIN users u ON u.id = r.user_id`);
    if (rows.length !== evidence.size || rows.some(row =>
        evidence.get(row.fingerprint) !== (row.continuous ? row.holder : 'deny'))) {
        throw new Hold('Independent inventory and continuity markers disagree. No automatic repair.');
    }
    return t.value('SELECT EXISTS (SELECT 1 FROM username_legacy_coverage WHERE reconciled)');
}

async function reconcile(db, evidence, apply = false) {
    if (!(evidence instanceof Map) || !evidence.size) throw new Hold('Independent inventory required.');
    const prior = await db.tx(async t => {
        if (await t.value('SHOW transaction_read_only') !== 'on') throw new Hold('Read-only check required.');
        return check(t, evidence);
    }, { readOnly: true, isolation: 'repeatable read', retries: 0 });
    if (prior) return 'Already attested; no write.';
    if (apply !== true) return 'Read-only checks passed; not attested.';

    // Freeze writers before taking a fresh snapshot. Another operator may have
    // finished, or an account could have changed, since our read-only check.
    return db.tx(async t => {
        await t.exec("SET LOCAL lock_timeout = '2s'");
        await t.exec(`LOCK TABLE users, username_history, username_registry, username_legacy_links,
            username_legacy_coverage, ov_migrations IN SHARE ROW EXCLUSIVE MODE`);
        if (await check(t, evidence)) return 'Already attested; no write.';
        if (!await t.value('INSERT INTO username_legacy_coverage (reconciled) VALUES (true) RETURNING reconciled')) {
            throw new Hold('Could not record coverage.');
        }
        return 'Coverage attested. No flags changed.';
    }, { isolation: 'read committed', retries: 0 });
}

async function main(args, env) {
    if (args.length > 1 || (args.length && args[0] !== '--apply') || process.stdin.isTTY) {
        throw new Hold('Use username:legacy:attest [--apply] with the approved inventory on stdin.');
    }
    if (env.NETWORK_USERNAME_ENABLED !== '0') throw new Hold('Require explicit NETWORK_USERNAME_ENABLED=0.');
    if (!/^postgres(ql)?:\/\//.test(env.DATABASE_DIRECT_URL)) throw new Hold('DATABASE_DIRECT_URL is required.');
    const evidence = inventory(fs.readFileSync(0), env.NETWORK_LEGACY_INVENTORY_SHA256);
    const { createDb } = require('openvibe-sdk/db');
    const db = createDb({ url: env.DATABASE_DIRECT_URL, max: 1, service: 'network-legacy-attestation',
        queryTimeoutMs: 15000, log: { log() {}, warn() {}, error() {} } });
    try {
        console.log(await reconcile(db, evidence, args[0] === '--apply'));
    } finally { await db.close(); }
}

if (require.main === module) {
    main(process.argv.slice(2), process.env).catch(err => {
        // Never print SQL errors, connection details, account data or evidence.
        console.error('HOLD: ' + (err instanceof Hold ? err.message : 'Check the target, schema, privileges and lock availability.'));
        process.exitCode = 1;
    });
}

module.exports = { inventory, reconcile };
