'use strict';
// ═══════════════════════════════════════════════════════════════
// Brand profiles, read back (plan new 373): for each brand account staff list, what the public really sees on
// openvibe.network/@name now, field by field, and whether it is complete. Read only: it never changes an account,
// and a note or an earlier attempt counts for nothing; only the stored public fields do.
//
//   NETWORK_BRAND_PROFILES=openvibe=OpenVibe,openvibehelp=OpenVibeHelp   handle=the exact name it should show
//   GET /api/admin/brand-profiles   (staff) { enabled, checked_at, profiles: [{ handle, state, fields, ... }] }
//
// Empty (the default): nothing is listed and nothing is read. A Network name is the handle's own letters (no dots or
// spaces), so OpenVibe.Network cannot be one: list the name the form accepts, never mark the dotted one done here.
// ═══════════════════════════════════════════════════════════════
const usernames = require('../identity/usernames');
const { profileUrl, avatarUrl } = require('./links');

const MAX = 20;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const MEDIA_OBJECT_RE = /^https:\/\/openvibe\.media\/o\/med_[A-Za-z0-9_-]+$/;
const PLACEHOLDER_RE = /\b(lorem|ipsum|todo|tbd|placeholder|coming soon|description here|bio here|test account)\b/i;
const SHORT_BIO = 40;
// Where the picture is seen, at its real size: the profile page and a name in chat or a side rail.
const SLOTS = [['profile', 160], ['chat', 32]];

/** 'a=A, b=B' → [{ handle, name }]: canonical handles, one each, at most 20; anything else is left out. */
function parseList(raw) {
    const out = [];
    const seen = new Set();
    for (const part of String(raw || '').split(',')) {
        const m = /^\s*([^=\s]+)\s*=\s*(\S(?:.*\S)?)\s*$/.exec(part);
        const handle = m && usernames.canonical(m[1]);
        if (!handle || seen.has(handle) || m[2].length > 64) continue;
        seen.add(handle);
        out.push({ handle, name: m[2] });
        if (out.length >= MAX) break;
    }
    return out;
}

const field = (name, state, shown, say) => ({ field: name, state, shown, say });

/** One brand account's readback → its fields and an overall state: complete only when every field is ok. */
function verdict(want, u) {
    const base = { handle: want.handle, expected_name: want.name, profile_url: profileUrl(want.handle) };
    if (!u) return { ...base, state: 'missing', fields: [], say: 'No public profile has this handle.' };
    if (u.moved_to) return { ...base, state: 'partial', moved_to: profileUrl(u.moved_to), fields: [], say: `This handle now points to @${u.moved_to}. List the new handle and update every link to it.` };
    const isPublic = !!Number(u.profile_public);
    const fields = [];
    const name = String(u.display_name || u.handle);
    if (name === want.name) fields.push(field('name', 'ok', name, 'Shows the listed name.'));
    else if (name.toLowerCase() === want.name.toLowerCase()) fields.push(field('name', 'partial', name, `Capital letters differ from ${want.name}.`));
    else fields.push(field('name', 'missing', name, /[^A-Za-z0-9_]/.test(want.name)
        ? `Shows ${name}. A Network name cannot hold ${want.name}: list the form it accepts.` : `Shows ${name}, not ${want.name}.`));
    const pic = String(u.avatar_url || '');
    const sizes = SLOTS.map(([slot, px]) => ({ slot, px, url: avatarUrl(u, px) }));
    if (!pic) fields.push(field('picture', 'missing', null, 'Shows the plain letter, not a brand picture.'));
    else if (!MEDIA_OBJECT_RE.test(pic)) fields.push(field('picture', 'partial', sizes, 'Stored outside openvibe.media. Set it again so it stays sharp at every size.'));
    else fields.push(field('picture', 'ok', sizes, 'Stored. Look at it at both sizes before calling it done.'));
    const color = String(u.profile_color || '');
    fields.push(COLOR_RE.test(color) ? field('colour', 'ok', color, 'The top band uses this colour.')
        : field('colour', 'missing', null, 'The top band uses the default colour.'));
    const bio = isPublic ? String(u.public_page_bio || u.bio || '').trim() : '';
    if (!bio) fields.push(field('description', 'missing', null, isPublic ? 'No description shows.' : 'A hidden profile shows no description.'));
    else if (PLACEHOLDER_RE.test(bio)) fields.push(field('description', 'partial', bio.slice(0, 280), 'Reads like a placeholder.'));
    else if (bio.length < SHORT_BIO) fields.push(field('description', 'partial', bio.slice(0, 280), 'Too short to say what this account is.'));
    else fields.push(field('description', 'ok', bio.slice(0, 280), 'Shows a full description.'));
    let links = [];
    try { links = typeof u.public_page_links === 'string' ? JSON.parse(u.public_page_links) : (u.public_page_links || []); } catch { links = []; }
    links = (Array.isArray(links) ? links : []).filter((l) => l && /^https:\/\//.test(String(l.url || '')));
    fields.push(isPublic && links.length ? field('links', 'ok', links.slice(0, 8).map((l) => String(l.url)), `${links.length} link${links.length === 1 ? '' : 's'} show.`)
        : field('links', 'missing', null, isPublic ? 'No links show.' : 'A hidden profile shows no links.'));
    fields.push(isPublic ? field('public', 'ok', true, 'Everyone sees the full page.')
        : field('public', 'missing', false, 'Hidden: only the name and picture show.'));
    // The page's own rule (server/profile/public.js renderPage): indexed only when public, not a test account, and it
    // has a page description or a link.
    const isTest = !!Number(u.is_test);
    const indexable = isPublic && !isTest && (!!String(u.public_page_bio || '').trim() || links.length > 0);
    fields.push(indexable ? field('search', 'ok', true, 'Search engines may list it.')
        : field('search', 'missing', false, isTest ? 'A test account is never listed by search engines.'
            : 'Search engines are told not to list it until it is public with a page description or a link.'));
    const state = fields.every((f) => f.state === 'ok') ? 'complete' : 'partial';
    return { ...base, state, fields };
}

/** Reads each listed handle's stored public fields now (SELECT only) and judges them. */
async function readBack(db, list) {
    const out = [];
    for (const want of list) {
        const rec = await usernames.lookup(db, want.handle, { profile: true });
        if (!rec) { out.push(verdict(want, null)); continue; }
        if (rec.renamed) { out.push(verdict(want, { moved_to: rec.current })); continue; }
        const row = await db.prepare('SELECT avatar_url FROM users WHERE id = ?').get(rec.id);
        out.push(verdict(want, { ...rec, username: rec.current, handle: rec.current, avatar_url: row ? row.avatar_url : null }));
    }
    return out;
}

function router({ db, list = () => '', now = () => new Date() } = {}) {
    const r = require('express').Router();
    r.get('/', async (req, res, next) => {
        try {
            res.set('Cache-Control', 'no-store');
            const wanted = parseList(list());
            if (!wanted.length) return res.json({ enabled: false, profiles: [] });
            res.json({ enabled: true, checked_at: now().toISOString(), profiles: await readBack(db, wanted) });
        } catch (err) { next(err); }
    });
    return r;
}

module.exports = { parseList, verdict, readBack, router, SLOTS };
