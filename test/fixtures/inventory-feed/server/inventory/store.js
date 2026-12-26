'use strict';

/**
 * The inventory (ADR-054): kinds, definitions, instances, the equipped set and the ledger, and the only writes to them.
 * Every movement writes one ledger row and one event in the same transaction as the change.
 *
 *   kinds          list, get, upsert (seed only: kinds are contracts, registered at boot from server/data/kinds.json)
 *   definitions    list, get, byAlias, create, update; only the kind's issuer defines items in its namespace
 *   grant          an issuer gives one instance to a person: idempotent per (issuer, key), honours the supply cap; a
 *                  non-stackable item the person already owns answers the instance they have
 *   consume        an issuer uses up or revokes an instance it issued
 *   inventory      a person's instances with their definitions (public: owned ones of published or retired items)
 *   equipped       many people's equipped sets in one query; equip, clear
 *
 * Reviewed sales and durable reservations live in commerce.js; Billing authorizes their payment.
 */
const Ajv = require('ajv/dist/2020');

const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const DEF_RE = /^itd_[0-9A-HJKMNP-TV-Z]{26}$/;
// The Workshop (ADR-054 §6): what a person may submit and give.
const WORKSHOP = Object.freeze({ inReview: 5, perDay: 20, giftsPerDay: 100, maxCap: 10000 });
const PERSON_RE = /^user:usr_[0-9A-HJKMNP-TV-Z]{26}$/;
// Who an issuer may name as a grantor of one of its items (ADR-054 §3): a service or an app, never a person.
const GRANTOR_RE = /^(service:[a-z][a-z0-9-]*|app:app_[0-9A-HJKMNP-TV-Z]{26})$/;
const INST_RE = /^inv_[0-9A-HJKMNP-TV-Z]{26}$/;
const RARITY = ['common', 'uncommon', 'rare', 'epic', 'legendary'];

class InventoryError extends Error {
    constructor(status, code, detail) { super(detail || code); this.status = status; this.code = code; this.detail = detail; }
}
const fail = (status, code, detail) => { throw new InventoryError(status, code, detail); };

/** 'service:live' → { type: 'service', id: 'live' } (the event envelope's actor). */
function actorOf(requester) {
    const [type, ...rest] = String(requester).split(':');
    return { type: type === 'user' ? 'user' : type === 'app' ? 'app' : type === 'agent' ? 'agent' : 'service', id: rest.join(':') };
}

function kindRow(r) {
    return { id: r.id, name: r.name, description: r.description || undefined, slots: r.slots, surfaces: r.surfaces, attributes: r.attribute_schema, stackable: r.stackable, issuer: r.issuer, ...(r.workshop ? { workshop: true } : {}) };
}

function definitionRow(r, aliases = []) {
    const out = {
        id: r.id, kind: r.kind, name: r.name, art: r.art, rarity: r.rarity, attributes: r.attributes || {}, issuer: r.issuer,
        supply: { cap: r.supply_cap == null ? null : Number(r.supply_cap), issued: Number(r.supply_issued) },
        status: r.status, created_at: r.created_at, updated_at: r.updated_at,
    };
    if (r.description) out.description = r.description;
    if (aliases.length) out.aliases = aliases;
    if (Array.isArray(r.grantors) && r.grantors.length) out.grantors = r.grantors;
    if (r.published_at) out.published_at = r.published_at;
    if (r.credit_subject || r.credit_name) out.credit = { ...(r.credit_subject ? { subject: r.credit_subject } : {}), ...(r.credit_name ? { name: r.credit_name } : {}) };
    return out;
}

function instanceRow(r) {
    const out = { id: r.id, definition_id: r.definition_id, owner: r.owner_subject, origin: r.origin, state: r.state, acquired_at: r.acquired_at };
    // A leased item (migration 0010) says when it ends; a forever item says nothing.
    if (r.expires_at) out.expires_at = r.expires_at;
    if (r.attributes && Object.keys(r.attributes).length) out.attributes = r.attributes;
    if (r.serial != null) out.serial = Number(r.serial);
    return out;
}

const encodeCursor = (r) => Buffer.from(`${r.acquired_at}|${r.id}`).toString('base64url');
function decodeCursor(c) {
    if (!c) return null;
    const [at, id] = Buffer.from(String(c), 'base64url').toString('utf8').split('|');
    return at && INST_RE.test(id || '') ? { at, id } : fail(400, 'inventory.bad_cursor', 'cursor is not one this service gave');
}

function createInventory({ s, outbox, log = console }) {
    const db = s.db;
    const holdings = require('./holdings').createHoldings(db);
    const ajv = new Ajv({ strict: false, allErrors: false });
    const validators = new Map();   // kind id + updated_at → compiled attribute schema

    async function emit(event_type, { subject, visibility, actor, payload }) {
        await outbox.emit({ event_type, version: 1, source: 'inventory', actor: actorOf(actor), subject, visibility, payload });
    }

    async function ledger(action, { owner = null, instance = null, definition = null, actor, reason = null, detail = {} }) {
        await db.exec(`INSERT INTO inventory_ledger (at, action, owner_subject, instance_id, definition_id, actor, reason, detail)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [s.iso(), action, owner, instance, definition, actor, reason, JSON.stringify(detail)]);
    }

    // ── Kinds ─────────────────────────────────────────────
    async function getKind(id) {
        const r = await db.maybe('SELECT * FROM inventory_kinds WHERE id = $1', [String(id || '')]);
        return r ? kindRow(r) : null;
    }
    async function listKinds() { return (await db.many('SELECT * FROM inventory_kinds ORDER BY id')).map(kindRow); }
    async function upsertKind(k) {
        const now = s.iso();
        await db.exec(`INSERT INTO inventory_kinds (id, name, description, slots, surfaces, attribute_schema, stackable, issuer, created_at, updated_at, workshop)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10)
            ON CONFLICT (id) DO UPDATE SET name = excluded.name, description = excluded.description, slots = excluded.slots, surfaces = excluded.surfaces,
                attribute_schema = excluded.attribute_schema, stackable = excluded.stackable, issuer = excluded.issuer, updated_at = excluded.updated_at, workshop = excluded.workshop
            WHERE (inventory_kinds.name, inventory_kinds.description, inventory_kinds.slots, inventory_kinds.surfaces, inventory_kinds.attribute_schema, inventory_kinds.stackable, inventory_kinds.issuer, inventory_kinds.workshop)
                IS DISTINCT FROM (excluded.name, excluded.description, excluded.slots, excluded.surfaces, excluded.attribute_schema, excluded.stackable, excluded.issuer, excluded.workshop)`,
        [k.id, k.name, k.description || null, JSON.stringify(k.slots || []), JSON.stringify(k.surfaces || []), JSON.stringify(k.attribute_schema || { type: 'object' }), !!k.stackable, k.issuer, now, !!k.workshop]);
    }
    async function checkAttributes(kind, attributes) {
        const row = await db.maybe('SELECT attribute_schema, updated_at FROM inventory_kinds WHERE id = $1', [kind]);
        const key = `${kind}@${row.updated_at}`;
        if (!validators.has(key)) validators.set(key, ajv.compile(row.attribute_schema));
        const validate = validators.get(key);
        if (!validate(attributes || {})) fail(422, 'inventory.bad_attributes', `attributes do not fit ${kind}: ${ajv.errorsText(validate.errors)}`);
    }

    // ── Definitions ───────────────────────────────────────
    async function aliasesOf(ids) {
        if (!ids.length) return new Map();
        const rows = await db.many('SELECT definition_id, alias FROM inventory_definition_aliases WHERE definition_id = ANY($1::text[]) ORDER BY alias', [ids]);
        const m = new Map();
        for (const r of rows) { if (!m.has(r.definition_id)) m.set(r.definition_id, []); m.get(r.definition_id).push(r.alias); }
        return m;
    }
    async function getDefinition(id) {
        if (!DEF_RE.test(String(id || ''))) return null;
        const r = await db.maybe('SELECT * FROM inventory_definitions WHERE id = $1', [id]);
        if (!r) return null;
        return definitionRow(r, (await aliasesOf([r.id])).get(r.id) || []);
    }
    async function byAlias(issuer, alias) {
        const r = await db.maybe('SELECT definition_id FROM inventory_definition_aliases WHERE issuer = $1 AND alias = $2', [issuer, String(alias || '')]);
        return r ? await getDefinition(r.definition_id) : null;
    }
    async function listDefinitions({ kind = null, issuer = null, statuses = ['published'], limit = 200 } = {}) {
        const rows = await db.many(`SELECT * FROM inventory_definitions WHERE status = ANY($1::text[])
            AND ($2::text IS NULL OR kind = $2) AND ($3::text IS NULL OR issuer = $3) ORDER BY kind, name LIMIT $4`,
        [statuses, kind, issuer, Math.max(1, Math.min(500, Number(limit) || 200))]);
        const aliases = await aliasesOf(rows.map((r) => r.id));
        return rows.map((r) => definitionRow(r, aliases.get(r.id) || []));
    }

    function checkDefinitionBody(b, { partial = false } = {}) {
        const has = (k) => b[k] !== undefined;
        if (!partial || has('name')) if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 80) fail(422, 'inventory.bad_name', 'name is 1 to 80 characters');
        if (has('description') && b.description !== null && (typeof b.description !== 'string' || b.description.length > 500)) fail(422, 'inventory.bad_description', 'description is at most 500 characters');
        if (!partial || has('art')) {
            const a = b.art;
            if (!a || typeof a !== 'object' || Array.isArray(a) || !Object.keys(a).length) fail(422, 'inventory.bad_art', 'art names a Media object (media_id), a renderer token or an emoji');
            for (const k of Object.keys(a)) if (!['media_id', 'token', 'emoji'].includes(k)) fail(422, 'inventory.bad_art', `art has no field ${k}`);
            if (a.media_id !== undefined && !/^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(a.media_id))) fail(422, 'inventory.bad_art', 'art.media_id is a med_ id');
            if (a.token !== undefined && (typeof a.token !== 'string' || !a.token || a.token.length > 80)) fail(422, 'inventory.bad_art', 'art.token is 1 to 80 characters');
            if (a.emoji !== undefined && (typeof a.emoji !== 'string' || a.emoji.length > 16)) fail(422, 'inventory.bad_art', 'art.emoji is at most 16 characters');
        }
        if (!partial || has('rarity')) if (!RARITY.includes(b.rarity)) fail(422, 'inventory.bad_rarity', `rarity is one of ${RARITY.join(', ')}`);
        if (has('supply_cap') && b.supply_cap !== null && !(Number.isInteger(b.supply_cap) && b.supply_cap > 0)) fail(422, 'inventory.bad_supply', 'supply_cap is a positive whole number or null');
        if (has('grantors') && (!Array.isArray(b.grantors) || b.grantors.length > 8 || new Set(b.grantors).size !== b.grantors.length || b.grantors.some((x) => !GRANTOR_RE.test(String(x))))) fail(422, 'inventory.bad_grantors', 'grantors: up to 8 service:… or app:app_… subjects');
        if (has('aliases') && (!Array.isArray(b.aliases) || b.aliases.length > 8 || b.aliases.some((x) => !/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(String(x))))) fail(422, 'inventory.bad_alias', 'aliases: up to 8 lower-case ids');
    }

    /** A definition in the kind's namespace, by the kind's issuer (services and apps; creators open with the Workshop). */
    async function createDefinition(requester, b, { status = null, creditName = null } = {}) {
        if (!b || typeof b !== 'object') fail(400, 'request.bad_body', 'send inventory.definition-request@1');
        const kind = await getKind(b.kind);
        if (!kind) fail(422, 'inventory.unknown_kind', `no kind ${b.kind}`);
        // The Workshop (ADR-054 §6): any person submits a definition of a Workshop kind, issued by and credited to them,
        // in review until staff publish it: an image, common, with a cap they choose.
        const workshop = !!kind.workshop && PERSON_RE.test(requester);
        if (kind.issuer !== requester && !workshop) fail(403, 'inventory.not_issuer', `only ${kind.issuer} defines ${kind.id} items${kind.workshop ? '' : ' (community items open with the Workshop, ADR-054 §6)'}`);
        if (workshop) {
            if (!b.art || typeof b.art !== 'object' || !/^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(b.art.media_id || '')) || Object.keys(b.art).length !== 1) fail(422, 'inventory.bad_art', 'a Workshop item is one reviewed image: art is { media_id }');
            if (!(Number.isInteger(b.supply_cap) && b.supply_cap >= 1 && b.supply_cap <= WORKSHOP.maxCap)) fail(422, 'inventory.bad_supply', `a Workshop item has a cap from 1 to ${WORKSHOP.maxCap}`);
            if (b.grantors !== undefined || b.aliases !== undefined || b.publish) fail(422, 'request.bad_body', 'a Workshop item is submitted for review, with no grantors or aliases');
            await checkWorkshopQuota(requester);
            b = { ...b, rarity: 'common' };
        }
        checkDefinitionBody(b);
        await checkAttributes(kind.id, b.attributes || {});
        const id = s.newId('itd');
        const now = s.iso();
        const st = workshop ? 'in_review' : (status || (b.publish ? 'published' : 'draft'));
        return await s.tx(async () => {
            await db.exec(`INSERT INTO inventory_definitions (id, kind, name, description, art, rarity, attributes, issuer, supply_cap, status, created_at, updated_at, published_at, grantors, credit_subject, credit_name)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, $12, $13, $14, $15)`,
            [id, kind.id, b.name.trim(), b.description || null, JSON.stringify(b.art), b.rarity, JSON.stringify(b.attributes || {}), requester, b.supply_cap || null, st, now, st === 'published' ? now : null, JSON.stringify(b.grantors || []),
                workshop ? requester.slice('user:'.length) : null, workshop && creditName ? String(creditName).slice(0, 64) : null]);
            for (const alias of b.aliases || []) {
                const taken = await db.maybe('SELECT definition_id FROM inventory_definition_aliases WHERE issuer = $1 AND alias = $2', [requester, alias]);
                if (taken) fail(409, 'inventory.alias_taken', `${alias} already names ${taken.definition_id}`);
                await db.exec('INSERT INTO inventory_definition_aliases (issuer, alias, definition_id) VALUES ($1, $2, $3)', [requester, alias, id]);
            }
            await ledger('defined', { definition: id, actor: requester, detail: { kind: kind.id, status: st } });
            if (st === 'published') await emit('inventory.definition.published', { subject: { type: 'item_definition', id }, visibility: 'public', actor: requester, payload: { definition_id: id, kind: kind.id, name: b.name.trim(), rarity: b.rarity, issuer: requester } });
            return await getDefinition(id);
        });
    }

    /** Edit a definition its issuer owns: name, description and art any time; rarity, attributes and cap until it is published. */
    async function updateDefinition(requester, id, b) {
        if (!b || typeof b !== 'object') fail(400, 'request.bad_body', 'send the fields to change');
        return await s.tx(async () => {
            const cur = await db.maybe('SELECT d.*, k.workshop FROM inventory_definitions d JOIN inventory_kinds k ON k.id = d.kind WHERE d.id = $1 FOR UPDATE OF d', [String(id || '')]);
            if (!cur) fail(404, 'inventory.definition_not_found', 'no such definition');
            if (cur.issuer !== requester) fail(403, 'inventory.not_issuer', 'only its issuer edits a definition');
            if (cur.workshop && PERSON_RE.test(requester)) return await updateWorkshopItem(requester, cur, b);
            checkDefinitionBody(b, { partial: true });
            const locked = cur.status === 'published' || cur.status === 'retired';
            for (const k of ['rarity', 'attributes', 'supply_cap', 'kind']) if (locked && b[k] !== undefined) fail(409, 'inventory.published', `${k} cannot change once the item is published (its owners rely on it)`);
            if (b.attributes !== undefined) await checkAttributes(cur.kind, b.attributes);
            let status = cur.status;
            if (b.status === 'retired') status = 'retired';
            else if (b.publish && cur.status === 'draft') status = 'published';
            else if (b.status !== undefined && b.status !== cur.status && b.status !== 'retired') fail(422, 'inventory.bad_status', 'status: retired, or publish: true on a draft');
            const now = s.iso();
            // grantors change any time, published or not: they say who may grant the item, not what it is (ADR-054 §3).
            const grantors = b.grantors !== undefined ? b.grantors : (cur.grantors || []);
            await db.exec(`UPDATE inventory_definitions SET name = $2, description = $3, art = $4, rarity = $5, attributes = $6, supply_cap = $7, status = $8,
                updated_at = $9, published_at = COALESCE(published_at, CASE WHEN $8 = 'published' THEN $9 END), grantors = $10 WHERE id = $1`,
            [cur.id, b.name !== undefined ? b.name.trim() : cur.name, b.description !== undefined ? b.description : cur.description,
                JSON.stringify(b.art !== undefined ? b.art : cur.art), b.rarity !== undefined ? b.rarity : cur.rarity,
                JSON.stringify(b.attributes !== undefined ? b.attributes : cur.attributes), b.supply_cap !== undefined ? b.supply_cap : cur.supply_cap, status, now, JSON.stringify(grantors)]);
            const grantorsChanged = b.grantors !== undefined && JSON.stringify(grantors) !== JSON.stringify(cur.grantors || []);
            await ledger(status !== cur.status ? status : 'edited', { definition: cur.id, actor: requester, ...(grantorsChanged ? { detail: { grantors } } : {}) });
            if (status === 'published' && cur.status !== 'published') {
                await emit('inventory.definition.published', { subject: { type: 'item_definition', id: cur.id }, visibility: 'public', actor: requester, payload: { definition_id: cur.id, kind: cur.kind, name: b.name !== undefined ? b.name.trim() : cur.name, rarity: b.rarity || cur.rarity, issuer: cur.issuer } });
            }
            return await getDefinition(cur.id);
        });
    }

    /**
     * The Workshop's submission limits for a person (at most WORKSHOP.inReview waiting, WORKSHOP.perDay a day). Throws
     * the same 429 the submission would; the submit page asks before it uploads the image, so a person over a limit
     * stores nothing in OpenVibe.Media.
     */
    async function checkWorkshopQuota(requester) {
        const waiting = Number(await db.value("SELECT count(*) FROM inventory_definitions WHERE issuer = $1 AND status = 'in_review'", [requester]));
        if (waiting >= WORKSHOP.inReview) fail(429, 'inventory.review_queue_full', `at most ${WORKSHOP.inReview} items in review at once`);
        const today = Number(await db.value('SELECT count(*) FROM inventory_definitions WHERE issuer = $1 AND left(created_at, 10) = $2::text', [requester, s.iso().slice(0, 10)]));
        if (today >= WORKSHOP.perDay) fail(429, 'inventory.submissions_today', `at most ${WORKSHOP.perDay} submissions a day`);
    }

    /**
     * A Workshop item edited by its creator (ADR-054 §6). Staff review is the only way to publish and takedown the only
     * way to retire, so the creator never changes the status directly. They edit a draft (a rejected item), and
     * `publish: true` on a draft resubmits it for review, within the in-review cap. In review or published, the item
     * stays as reviewed: its name, words and image do not change.
     */
    async function updateWorkshopItem(requester, cur, b) {
        const allowed = ['name', 'description', 'art', 'publish'];
        const extra = Object.keys(b).filter((k) => !allowed.includes(k));
        if (extra.length) fail(422, 'request.bad_body', `a Workshop item's creator changes only its name, description and image (not ${extra.join(', ')})`);
        if (cur.status !== 'draft') fail(409, 'inventory.review_locked', `the item is ${cur.status}: staff publish and retire Workshop items, and a reviewed item does not change`);
        checkDefinitionBody(b, { partial: true });
        if (b.art !== undefined && (!b.art || typeof b.art !== 'object' || !/^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(b.art.media_id || '')) || Object.keys(b.art).length !== 1)) {
            fail(422, 'inventory.bad_art', 'a Workshop item is one reviewed image: art is { media_id }');
        }
        let status = 'draft';
        if (b.publish) {
            const waiting = Number(await db.value("SELECT count(*) FROM inventory_definitions WHERE issuer = $1 AND status = 'in_review'", [requester]));
            if (waiting >= WORKSHOP.inReview) fail(429, 'inventory.review_queue_full', `at most ${WORKSHOP.inReview} items in review at once`);
            status = 'in_review';
        }
        const now = s.iso();
        await db.exec(`UPDATE inventory_definitions SET name = $2, description = $3, art = $4, status = $5, updated_at = $6,
            review_note = CASE WHEN $5 = 'in_review' THEN NULL ELSE review_note END WHERE id = $1`,
        [cur.id, b.name !== undefined ? b.name.trim() : cur.name, b.description !== undefined ? b.description : cur.description,
            JSON.stringify(b.art !== undefined ? b.art : cur.art), status, now]);
        await ledger(status === 'in_review' ? 'resubmitted' : 'edited', { definition: cur.id, actor: requester });
        return await getDefinition(cur.id);
    }

    // ── Grants ────────────────────────────────────────────
    /**
     * One instance of a published definition the requester issued, to a person. → { instance, created }.
     * origin 'migrated' is the migration's alone (scripts/import-live.js), never the API's.
     */
    async function grant(requester, b, { allowMigrated = false } = {}) {
        if (!b || typeof b !== 'object') fail(400, 'request.bad_body', 'send inventory.grant-request@1');
        if (!DEF_RE.test(String(b.definition_id || ''))) fail(422, 'inventory.bad_definition', 'definition_id is an itd_ id');
        if (!SUBJECT_RE.test(String(b.subject || ''))) fail(422, 'inventory.bad_subject', 'items go to people: a usr_ subject');
        const key = String(b.idempotency_key || '');
        if (key.length < 8 || key.length > 128) fail(422, 'inventory.bad_key', 'idempotency_key is 8 to 128 characters');
        const origin = b.origin || 'granted';
        if (!['granted', 'earned'].concat(allowMigrated ? ['migrated'] : []).includes(origin)) fail(422, 'inventory.bad_origin', 'origin is granted or earned (nothing is bought or traded, ADR-054 §5)');
        if (b.reason !== undefined && (typeof b.reason !== 'string' || b.reason.length > 200)) fail(422, 'inventory.bad_reason', 'reason is at most 200 characters');
        // A lease (12-09, memberships): the item ends at expires_at, an ISO-8601 instant from now to 400 days ahead.
        let expiresAt = null;
        if (b.expires_at !== undefined && b.expires_at !== null) {
            const at = Date.parse(String(b.expires_at));
            const nowMs = Date.parse(s.iso());
            if (!Number.isFinite(at) || at <= nowMs || at > nowMs + 400 * 86_400_000) fail(422, 'inventory.bad_lease', 'expires_at is an ISO-8601 instant from now to 400 days ahead');
            expiresAt = new Date(at).toISOString();
        }
        return await s.tx(async () => {
            const prior = await db.maybe('SELECT instance_id FROM inventory_grants WHERE issuer = $1 AND idempotency_key = $2', [requester, key]);
            if (prior) return { instance: instanceRow(await db.maybe('SELECT * FROM inventory_instances WHERE id = $1', [prior.instance_id])), created: false };
            const def = await db.maybe('SELECT * FROM inventory_definitions WHERE id = $1 FOR UPDATE', [b.definition_id]);
            if (!def) fail(404, 'inventory.definition_not_found', 'no such definition');
            const isGrantor = Array.isArray(def.grantors) && def.grantors.includes(requester);
            if (def.issuer !== requester && !isGrantor) fail(403, 'inventory.not_issuer', `only ${def.issuer}${(def.grantors || []).length ? ' and the grantors it names' : ''} grant this item`);
            if (def.status !== 'published') fail(409, 'inventory.not_published', `the item is ${def.status}`);
            // A creator gives their Workshop item (ADR-054 §6): granted, never earned, at most 100 gifts a day.
            if (PERSON_RE.test(requester)) {
                if (origin !== 'granted') fail(422, 'inventory.bad_origin', 'a creator gives an item: origin granted');
                const today = Number(await db.value('SELECT count(*) FROM inventory_grants WHERE issuer = $1 AND left(created_at, 10) = $2::text', [requester, s.iso().slice(0, 10)]));
                if (today >= WORKSHOP.giftsPerDay) fail(429, 'inventory.gifts_today', `at most ${WORKSHOP.giftsPerDay} gifts a day`);
            }
            const kind = await getKind(def.kind);
            if (b.attributes !== undefined) await checkAttributes(kind.id, { ...def.attributes, ...b.attributes });
            if (!kind.stackable) {
                const buying = await db.maybe('SELECT id FROM inventory_store_purchases WHERE subject = $1 AND definition_id = $2 AND instance_id IS NULL', [b.subject, def.id]);
                if (buying) fail(409, 'inventory.purchase_pending', 'This person has a pending store purchase; finish it before granting');
                const have = await db.maybe("SELECT * FROM inventory_instances WHERE definition_id = $1 AND owner_subject = $2 AND state = 'owned' AND (expires_at IS NULL OR expires_at > $3) LIMIT 1", [def.id, b.subject, s.iso()]);
                if (have && have.expires_at && (!expiresAt || expiresAt > have.expires_at)) {
                    // Held on a lease already: a forever grant makes it forever, a later lease extends it.
                    await db.exec('UPDATE inventory_instances SET expires_at = $2, updated_at = $3 WHERE id = $1', [have.id, expiresAt, s.iso()]);
                    have.expires_at = expiresAt;
                }
                if (have) {
                    await db.exec('INSERT INTO inventory_grants (issuer, idempotency_key, instance_id, created_at) VALUES ($1, $2, $3, $4)', [requester, key, have.id, s.iso()]);
                    return { instance: instanceRow(have), created: false };
                }
            }
            if (def.supply_cap != null && Number(def.supply_issued) >= Number(def.supply_cap)) fail(409, 'inventory.supply_exhausted', `all ${def.supply_cap} have been given`);
            const serial = def.supply_cap != null ? Number(def.supply_issued) + 1 : null;
            const id = s.newId('inv');
            const now = s.iso();
            await db.exec('UPDATE inventory_definitions SET supply_issued = supply_issued + 1 WHERE id = $1', [def.id]);
            await db.exec(`INSERT INTO inventory_instances (id, definition_id, owner_subject, origin, state, attributes, serial, acquired_at, updated_at, expires_at)
                VALUES ($1, $2, $3, $4, 'owned', $5, $6, $7, $7, $8)`, [id, def.id, b.subject, origin, JSON.stringify(b.attributes || {}), serial, allowMigrated && b.acquired_at ? b.acquired_at : now, expiresAt]);
            await db.exec('INSERT INTO inventory_grants (issuer, idempotency_key, instance_id, created_at) VALUES ($1, $2, $3, $4)', [requester, key, id, now]);
            await ledger(origin, { owner: b.subject, instance: id, definition: def.id, actor: requester, reason: b.reason || null });
            await emit('inventory.item.granted', { subject: { type: 'user', id: b.subject }, visibility: 'subject', actor: requester,
                payload: { instance_id: id, definition_id: def.id, kind: def.kind, owner: b.subject, origin, issuer: def.issuer } });   // a grantor is the event's actor
            return { instance: instanceRow(await db.maybe('SELECT * FROM inventory_instances WHERE id = $1', [id])), created: true };
        });
    }

    /**
     * Leases that ended (migration 0010): revoked, unequipped, written in the ledger and announced, at most `limit` a
     * pass. The reads already leave them out from their end; this tidies their state. → { expired }.
     */
    async function expireLeases({ limit = 500 } = {}) {
        const now = s.iso();
        const due = await db.many("SELECT id, owner_subject, definition_id FROM inventory_instances WHERE state = 'owned' AND expires_at IS NOT NULL AND expires_at <= $1 ORDER BY expires_at LIMIT $2", [now, limit]);
        for (const inst of due) {
            await s.tx(async () => {
                const done = await db.maybe("UPDATE inventory_instances SET state = 'revoked', updated_at = $2 WHERE id = $1 AND state = 'owned' RETURNING id", [inst.id, now]);
                if (!done) return;
                await db.exec('DELETE FROM inventory_equipped WHERE instance_id = $1', [inst.id]);
                await ledger('revoked', { owner: inst.owner_subject, instance: inst.id, definition: inst.definition_id, actor: 'service:inventory', reason: 'the lease ended' });
                await emit('inventory.item.revoked', { subject: { type: 'user', id: inst.owner_subject }, visibility: 'subject', actor: 'service:inventory',
                    payload: { instance_id: inst.id, definition_id: inst.definition_id, owner: inst.owner_subject, reason: 'the lease ended' } });
            });
        }
        return { expired: due.length };
    }

    /** An issuer uses up (consume) or takes back (revoke) an instance of an item it issued. */
    async function consume(requester, instanceId, { revoke = false, reason = null } = {}) {
        if (!INST_RE.test(String(instanceId || ''))) fail(404, 'inventory.instance_not_found', 'no such instance');
        return await s.tx(async () => {
            const inst = await db.maybe('SELECT i.*, d.issuer FROM inventory_instances i JOIN inventory_definitions d ON d.id = i.definition_id WHERE i.id = $1 FOR UPDATE OF i', [instanceId]);
            if (!inst) fail(404, 'inventory.instance_not_found', 'no such instance');
            if (inst.issuer !== requester) fail(403, 'inventory.not_issuer', `only ${inst.issuer} consumes or revokes this item`);
            if (inst.state !== 'owned') fail(409, 'inventory.not_owned', `the instance is ${inst.state}`);
            const state = revoke ? 'revoked' : 'consumed';
            await db.exec('UPDATE inventory_instances SET state = $2, updated_at = $3 WHERE id = $1', [inst.id, state, s.iso()]);
            await db.exec('DELETE FROM inventory_equipped WHERE instance_id = $1', [inst.id]);
            await ledger(state, { owner: inst.owner_subject, instance: inst.id, definition: inst.definition_id, actor: requester, reason });
            const payload = revoke
                ? { instance_id: inst.id, definition_id: inst.definition_id, owner: inst.owner_subject, reason: String(reason || 'revoked by its issuer').slice(0, 200) }
                : { instance_id: inst.id, definition_id: inst.definition_id, owner: inst.owner_subject, issuer: requester };
            await emit(revoke ? 'inventory.item.revoked' : 'inventory.item.consumed', { subject: { type: 'user', id: inst.owner_subject }, visibility: 'subject', actor: requester, payload });
            return instanceRow(await db.maybe('SELECT * FROM inventory_instances WHERE id = $1', [inst.id]));
        });
    }

    // ── Reading ───────────────────────────────────────────
    /** inventory.inventory@1. own: every state; public: owned instances of published or retired items. */
    async function inventory(subject, { own = false, cursor = null, limit = 100, kind = null } = {}) {
        if (!SUBJECT_RE.test(String(subject || ''))) fail(404, 'inventory.unknown_subject', 'a usr_ subject');
        const after = decodeCursor(cursor);
        const n = Math.max(1, Math.min(200, Number(limit) || 100));
        const rows = await db.many(`SELECT i.* FROM inventory_instances i JOIN inventory_definitions d ON d.id = i.definition_id
            WHERE i.owner_subject = $1 AND ($2::boolean OR (i.state = 'owned' AND d.status IN ('published', 'retired') AND (i.expires_at IS NULL OR i.expires_at > $7)))
              AND ($3::text IS NULL OR d.kind = $3)
              AND ($4::text IS NULL OR (i.acquired_at, i.id) < ($4, $5))
            ORDER BY i.acquired_at DESC, i.id DESC LIMIT $6`, [subject, own, kind, after ? after.at : null, after ? after.id : null, n + 1, s.iso()]);
        const page = rows.slice(0, n);
        const defIds = [...new Set(page.map((r) => r.definition_id))];
        const defs = defIds.length ? await db.many('SELECT * FROM inventory_definitions WHERE id = ANY($1::text[])', [defIds]) : [];
        const aliases = await aliasesOf(defIds);
        return {
            subject,
            instances: page.map(instanceRow),
            definitions: Object.fromEntries(defs.map((d) => [d.id, definitionRow(d, aliases.get(d.id) || [])])),
            next_cursor: rows.length > n ? encodeCursor(page[page.length - 1]) : null,
        };
    }

    /** Many people's equipped sets (inventory.equipped@1 each), in one query. Unknown or empty subjects get {}. */
    async function equipped(subjects) {
        const list = [...new Set((subjects || []).map(String))].filter((x) => SUBJECT_RE.test(x)).slice(0, 100);
        if (!list.length) return [];
        const rows = await db.many(`SELECT e.owner_subject, e.kind, e.slot, e.instance_id, e.updated_at, i.definition_id, d.art->>'token' AS token, d.art->>'media_id' AS media_id
            FROM inventory_equipped e JOIN inventory_instances i ON i.id = e.instance_id JOIN inventory_definitions d ON d.id = i.definition_id
            WHERE e.owner_subject = ANY($1::text[]) AND i.state = 'owned' AND (i.expires_at IS NULL OR i.expires_at > $2) ORDER BY e.owner_subject, e.kind, e.slot`, [list, s.iso()]);
        const by = new Map(list.map((x) => [x, { subject: x, slots: {}, updated_at: null }]));
        for (const r of rows) {
            const e = by.get(r.owner_subject);
            e.slots[`${r.kind}:${r.slot}`] = { instance_id: r.instance_id, definition_id: r.definition_id, ...(r.token ? { token: r.token } : {}), ...(r.media_id ? { media_id: r.media_id } : {}) };
            if (!e.updated_at || r.updated_at > e.updated_at) e.updated_at = r.updated_at;
        }
        const fallback = s.iso();
        return [...by.values()].map((e) => ({ ...e, updated_at: e.updated_at || fallback }));
    }

    /** Equip an owned instance in a slot of its kind, or clear the slot (instance_id null). → inventory.equipped@1. */
    async function equip(subject, actor, b) {
        if (!SUBJECT_RE.test(String(subject || ''))) fail(403, 'inventory.no_subject', 'equipping is for a person');
        if (!b || typeof b !== 'object') fail(400, 'request.bad_body', 'send inventory.equip-request@1');
        const kind = await getKind(b.kind);
        if (!kind) fail(422, 'inventory.unknown_kind', `no kind ${b.kind}`);
        if (!kind.slots.includes(b.slot)) fail(422, 'inventory.bad_slot', `${kind.id} has the slots ${kind.slots.join(', ') || '(none: not equippable)'}`);
        await s.tx(async () => {
            if (b.instance_id === null) {
                const cur = await db.maybe('DELETE FROM inventory_equipped WHERE owner_subject = $1 AND kind = $2 AND slot = $3 RETURNING instance_id', [subject, kind.id, b.slot]);
                if (cur) {
                    await ledger('unequipped', { owner: subject, instance: cur.instance_id, actor, detail: { kind: kind.id, slot: b.slot } });
                    await emit('inventory.item.unequipped', { subject: { type: 'user', id: subject }, visibility: 'public', actor, payload: { kind: kind.id, slot: b.slot, owner: subject } });
                }
                return;
            }
            const inst = await db.maybe(`SELECT i.*, d.kind FROM inventory_instances i JOIN inventory_definitions d ON d.id = i.definition_id
                WHERE i.id = $1 AND i.owner_subject = $2 AND i.state = 'owned' AND (i.expires_at IS NULL OR i.expires_at > $3)`, [String(b.instance_id || ''), subject, s.iso()]);
            if (!inst) fail(409, 'inventory.not_owned', 'you do not own that item (or it was used up)');
            if (inst.kind !== kind.id) fail(422, 'inventory.wrong_kind', `that item is a ${inst.kind}, not a ${kind.id}`);
            const now = s.iso();
            await db.exec(`INSERT INTO inventory_equipped (owner_subject, kind, slot, instance_id, updated_at) VALUES ($1, $2, $3, $4, $5)
                ON CONFLICT (owner_subject, kind, slot) DO UPDATE SET instance_id = excluded.instance_id, updated_at = excluded.updated_at`, [subject, kind.id, b.slot, inst.id, now]);
            await ledger('equipped', { owner: subject, instance: inst.id, definition: inst.definition_id, actor, detail: { kind: kind.id, slot: b.slot } });
            await emit('inventory.item.equipped', { subject: { type: 'user', id: subject }, visibility: 'public', actor, payload: { instance_id: inst.id, definition_id: inst.definition_id, kind: kind.id, slot: b.slot, owner: subject } });
        });
        return (await equipped([subject]))[0];
    }

    // ── The Workshop (ADR-054 §6) ─────────────────────────
    /**
     * Staff decide on a Workshop item in review: publish it (common unless they choose a rarity) or reject it with a
     * reason. A rejected item goes back to draft with the note, which only its creator sees.
     */
    async function review(reviewer, id, b) {
        if (!b || !['publish', 'reject'].includes(b.decision)) fail(422, 'inventory.bad_review', 'decision is publish or reject');
        if (b.decision === 'reject' && !(typeof b.reason === 'string' && b.reason.trim() && b.reason.length <= 300)) fail(422, 'inventory.bad_review', 'a rejection says why, in at most 300 characters');
        if (b.rarity !== undefined && !RARITY.includes(b.rarity)) fail(422, 'inventory.bad_rarity', `rarity is one of ${RARITY.join(', ')}`);
        return await s.tx(async () => {
            const cur = await db.maybe('SELECT * FROM inventory_definitions WHERE id = $1 FOR UPDATE', [String(id || '')]);
            if (!cur) fail(404, 'inventory.definition_not_found', 'no such definition');
            if (cur.status !== 'in_review') fail(409, 'inventory.not_in_review', `the item is ${cur.status}`);
            const now = s.iso();
            const publish = b.decision === 'publish';
            await db.exec(`UPDATE inventory_definitions SET status = $2, rarity = $3, review_note = $4, reviewed_by = $5, reviewed_at = $6, updated_at = $6,
                published_at = CASE WHEN $2 = 'published' THEN $6 ELSE published_at END WHERE id = $1`,
            [cur.id, publish ? 'published' : 'draft', publish && b.rarity ? b.rarity : cur.rarity, publish ? null : b.reason.trim(), reviewer, now]);
            await ledger(publish ? 'published' : 'rejected', { definition: cur.id, actor: reviewer, reason: publish ? null : b.reason.trim() });
            if (publish) await emit('inventory.definition.published', { subject: { type: 'item_definition', id: cur.id }, visibility: 'public', actor: reviewer, payload: { definition_id: cur.id, kind: cur.kind, name: cur.name, rarity: b.rarity || cur.rarity, issuer: cur.issuer } });
            return await getDefinition(cur.id);
        });
    }

    /**
     * Staff take a published Workshop item down (ADR-054 §6): retire it (nobody gives it any more; owned copies stay),
     * or, when it breaks the rules, also revoke every copy (taken off whoever wears it). Recorded in the ledger with the
     * reason; each revoked copy also emits inventory.item.revoked to its owner.
     */
    async function takedown(staff, id, { revoke = false, reason } = {}) {
        if (!(typeof reason === 'string' && reason.trim() && reason.length <= 300)) fail(422, 'inventory.bad_review', 'a takedown says why, in at most 300 characters');
        return await s.tx(async () => {
            const cur = await db.maybe('SELECT d.*, k.workshop FROM inventory_definitions d JOIN inventory_kinds k ON k.id = d.kind WHERE d.id = $1 FOR UPDATE OF d', [String(id || '')]);
            if (!cur || !cur.workshop) fail(404, 'inventory.definition_not_found', 'no such Workshop item');
            if (cur.status !== 'published' && cur.status !== 'retired') fail(409, 'inventory.not_published', `the item is ${cur.status}`);
            const now = s.iso();
            await db.exec("UPDATE inventory_definitions SET status = 'retired', updated_at = $2 WHERE id = $1", [cur.id, now]);
            await ledger('retired', { definition: cur.id, actor: staff, reason: reason.trim() });
            let revoked = 0;
            if (revoke) {
                const owned = await db.many("SELECT id, owner_subject FROM inventory_instances WHERE definition_id = $1 AND state = 'owned'", [cur.id]);
                for (const inst of owned) {
                    await db.exec("UPDATE inventory_instances SET state = 'revoked', updated_at = $2 WHERE id = $1", [inst.id, now]);
                    await db.exec('DELETE FROM inventory_equipped WHERE instance_id = $1', [inst.id]);
                    await ledger('revoked', { owner: inst.owner_subject, instance: inst.id, definition: cur.id, actor: staff, reason: reason.trim() });
                    await emit('inventory.item.revoked', { subject: { type: 'user', id: inst.owner_subject }, visibility: 'subject', actor: staff, payload: { instance_id: inst.id, definition_id: cur.id, owner: inst.owner_subject, reason: reason.trim().slice(0, 200) } });
                    revoked++;
                }
            }
            return { definition: await getDefinition(cur.id), revoked };
        });
    }

    /** Workshop items: the review queue (staff), a creator's own (any status, with the review note), or the published ones. */
    async function workshopItems({ status = null, issuer = null, limit = 100 } = {}) {
        const rows = await db.many(`SELECT d.* FROM inventory_definitions d JOIN inventory_kinds k ON k.id = d.kind
            WHERE k.workshop AND ($1::text IS NULL OR d.status = $1) AND ($2::text IS NULL OR d.issuer = $2)
            ORDER BY CASE WHEN d.status = 'in_review' THEN d.created_at END ASC, d.updated_at DESC LIMIT $3`,
        [status, issuer, Math.max(1, Math.min(500, Number(limit) || 100))]);
        return rows.map((r) => ({ ...definitionRow(r), ...(r.review_note ? { review_note: r.review_note } : {}) }));
    }

    return {
        listKinds, getKind, upsertKind, listDefinitions, getDefinition, byAlias, createDefinition, updateDefinition,
        grant, consume, inventory, holdings, equipped, equip, ledger, review, workshopItems, takedown, checkWorkshopQuota, expireLeases,
    };
}

module.exports = { createInventory, InventoryError, actorOf, SUBJECT_RE, DEF_RE, INST_RE, RARITY, WORKSHOP };
