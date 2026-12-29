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
// Every judgement below that the page or /avatar also makes is asked of their own code (pageFacts, shownAvatar,
// sizedAvatar), so this readback and what the public is served cannot drift apart. A served picture is also measured
// (server/profile/brand-picture.js): another shape than the approved OpenVibe mark, or smaller than the largest size a
// place asks for, is not complete.
const usernames = require('../identity/usernames');
const { profileUrl, avatarUrl } = require('./links');
const { pageFacts, PROFILE_AVATAR } = require('./public');
const { shownAvatar, sizedAvatar } = require('./avatar');
const picture = require('./brand-picture');

const MAX = 20;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const PLACEHOLDER_RE = /\b(lorem|ipsum|todo|tbd|placeholder|coming soon|description here|bio here|test account)\b/i;
const SHORT_BIO = 40;
// Where the picture is seen. `request` is the resolution asked of /avatar (s=); `display` is the size it is drawn at
// there, which is not the same: the profile page asks for 160 and draws 112, or 92 on a phone (PROFILE_AVATAR, the
// numbers the page's own CSS uses). A name in chat or a side rail asks for and draws 32.
const SLOTS = [
    { slot: 'profile', request: PROFILE_AVATAR.request, display: [
        { px: PROFILE_AVATAR.wide, on: `wider than ${PROFILE_AVATAR.phoneMax} px` },
        { px: PROFILE_AVATAR.phone, on: `${PROFILE_AVATAR.phoneMax} px wide or less` }] },
    { slot: 'chat', request: 32, display: [{ px: 32, on: 'every screen' }] },
];
// The most pixels any place asks /avatar for: /avatar asks openvibe.media for twice the size, for sharp screens.
const NEED_PX = Math.max(...SLOTS.map((s) => s.request)) * 2;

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

/** One brand account's readback → its fields and an overall state: complete only when every field is ok. `stored` is
 *  the served picture's measured size (brand-picture.measure); a served picture without one is not complete. */
function verdict(want, u, stored) {
    const base = { handle: want.handle, expected_name: want.name, profile_url: profileUrl(want.handle) };
    if (!u) return { ...base, state: 'missing', fields: [], say: 'No public profile has this handle.' };
    if (u.moved_to) return { ...base, state: 'partial', moved_to: profileUrl(u.moved_to), fields: [], say: `This handle now points to @${u.moved_to}. List the new handle and update every link to it.` };
    const isPublic = !!Number(u.profile_public);
    const page = pageFacts(u, isPublic);
    const fields = [];
    const name = String(u.display_name || u.handle);
    if (name === want.name) fields.push(field('name', 'ok', name, 'Shows the listed name.'));
    else if (name.toLowerCase() === want.name.toLowerCase()) fields.push(field('name', 'partial', name, `Capital letters differ from ${want.name}.`));
    else fields.push(field('name', 'missing', name, /[^A-Za-z0-9_]/.test(want.name)
        ? `Shows ${name}. A Network name cannot hold ${want.name}: list the form it accepts.` : `Shows ${name}, not ${want.name}.`));
    // The picture as /avatar serves it for each place: the address the place asks for (request_px) and the sizes it is
    // drawn at there (display). An address /avatar never redirects to shows the letter there.
    const pic = String(u.avatar_url || '');
    const sizes = SLOTS.map((s) => ({ slot: s.slot, request_px: s.request, display: s.display.map((d) => ({ ...d })), url: avatarUrl(u, s.request) }));
    if (!pic) fields.push(field('picture', 'missing', sizes, 'Shows the plain letter, not a brand picture.'));
    else if (!shownAvatar(pic)) fields.push(field('picture', 'missing', sizes, 'The stored picture is not on openvibe.media, so the plain letter shows. Set the picture again.'));
    else {
        // Served: measured against the approved mark too. Complete only when it is resized per place and the right
        // shape and size.
        const resized = sizedAvatar(pic, SLOTS[1].request) !== pic;
        const fit = picture.judge(stored, NEED_PX);
        const say = [resized ? '' : 'Shown as stored, never resized. Set it again so it stays sharp at every size.', fit.say,
            resized && fit.state === 'ok' ? 'Look at it at every size it is drawn before calling it done.' : ''].filter(Boolean).join(' ');
        const f = field('picture', resized && fit.state === 'ok' ? 'ok' : 'partial', sizes, say);
        const mark = picture.approved()[0];
        f.stored = stored && stored.width ? { width: stored.width, height: stored.height, type: stored.type } : null;
        f.approved = { name: mark.name, width: mark.width, height: mark.height };
        fields.push(f);
    }
    const color = String(u.profile_color || '');
    fields.push(COLOR_RE.test(color) ? field('colour', 'ok', color, 'The top band uses this colour.')
        : field('colour', 'missing', null, 'The top band uses the default colour.'));
    const bio = page.bio;
    if (!bio) fields.push(field('description', 'missing', null, isPublic ? 'No description shows.' : 'A hidden profile shows no description.'));
    else if (PLACEHOLDER_RE.test(bio)) fields.push(field('description', 'partial', bio, 'Reads like a placeholder.'));
    else if (bio.length < SHORT_BIO) fields.push(field('description', 'partial', bio, 'Too short to say what this account is.'));
    else fields.push(field('description', 'ok', bio, 'Shows a full description.'));
    // The links the page draws: the first 8 stored, https only, no user or password in them.
    const links = page.links.map((l) => l.href);
    const unshown = page.publicLinks.length - links.length;
    fields.push(links.length ? field('links', 'ok', links, `${links.length} link${links.length === 1 ? '' : 's'} show.${unshown > 0 ? ` ${unshown} stored link${unshown === 1 ? ' does' : 's do'} not.` : ''}`)
        : field('links', 'missing', null, !isPublic ? 'A hidden profile shows no links.'
            : unshown > 0 ? `No links show: none of the first 8 stored is a plain https address (${unshown} stored).` : 'No links show.'));
    fields.push(isPublic ? field('public', 'ok', true, 'Everyone sees the full page.')
        : field('public', 'missing', false, 'Hidden: only the name and picture show.'));
    // The page's own rule (pageFacts): indexed only when public, not a test account, and it has a page description
    // or any stored link.
    fields.push(page.indexable ? field('search', 'ok', true, 'Search engines may list it.')
        : field('search', 'missing', false, page.isTest ? 'A test account is never listed by search engines.'
            : 'Search engines are told not to list it until it is public with a page description or a link.'));
    const state = fields.every((f) => f.state === 'ok') ? 'complete' : 'partial';
    return { ...base, state, fields };
}

/** Reads each listed handle's stored public fields now (SELECT only), measures each served picture (one GET to
 *  openvibe.media each, at once) and judges them. */
async function readBack(db, list, fetchImpl = globalThis.fetch) {
    const rows = [];
    for (const want of list) {
        const rec = await usernames.lookup(db, want.handle, { profile: true });
        if (!rec) { rows.push([want, null]); continue; }
        if (rec.renamed) { rows.push([want, { moved_to: rec.current }]); continue; }
        const row = await db.prepare('SELECT avatar_url FROM users WHERE id = ?').get(rec.id);
        rows.push([want, { ...rec, username: rec.current, handle: rec.current, avatar_url: row ? row.avatar_url : null }]);
    }
    const sizes = await Promise.all(rows.map(([, u]) => (u && shownAvatar(u.avatar_url) ? picture.measure(u.avatar_url, fetchImpl) : null)));
    return rows.map(([want, u], i) => verdict(want, u, sizes[i]));
}

function router({ db, list = () => '', now = () => new Date(), fetchImpl = globalThis.fetch } = {}) {
    const r = require('express').Router();
    r.get('/', async (req, res, next) => {
        try {
            res.set('Cache-Control', 'no-store');
            const wanted = parseList(list());
            if (!wanted.length) return res.json({ enabled: false, profiles: [] });
            res.json({ enabled: true, checked_at: now().toISOString(), profiles: await readBack(db, wanted, fetchImpl) });
        } catch (err) { next(err); }
    });
    return r;
}

module.exports = { parseList, verdict, readBack, router, SLOTS, NEED_PX };
