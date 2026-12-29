'use strict';
/**
 * The publication reviewer queue (plan 2026-10-22 §"Publications", lines 947-952): one page for
 * everything OpenVibe.Wiki, Blog, News and Trade hold for a person's review, oldest first.
 *
 * Why here: OpenVibe.Publishing is code, never a runtime (its README: no port, domain, database or
 * API of its own), so the queue is hosted by the service that already gives staff one console for
 * every product — Network's admin — and uses the products' own gate reasons and review routes.
 *
 *   GET  /admin/review        the queue, grouped by site, noindex, staff only
 *   POST /admin/review/action approve (indexable) or keep hidden, through the owning service's own
 *                             review route. The product checks the person's role again and writes
 *                             its own append-only review log; Network never invents a decision.
 *
 * Each service exposes GET /api/v1/review-queue to a staff/editor user token (its own check), and
 * the existing review routes do the work. The token forwarded is the signed-in person's, renewed by
 * Network's requireAuth, so a role granted a moment ago counts upstream.
 *
 * Beyond publications (plan new 328): Network's own community themes join the same inbox as one more
 * section. Each source keeps its reviewer role: publications need staff.editorial.manage, themes the
 * admin role that guards /api/admin/themes; a person sees and decides only the sections their role
 * opens, so this list never lets one product's reviewer approve another's. The theme decision is the
 * theme source's own (themes/routes.js reviewTheme: its reason rule and reviewed_by record). No alerts.
 *
 * App access requests are one more: a developer app's capability waiting in dev_grants. Today only the
 * project's owner or admin approves one (developer/store.js decideGrant; staff do not), so the section
 * lists only the requests of projects where the signed-in person holds that role, and each decision is
 * decideGrant's own: its role check, allowance rule and dev_audit row. No alerts.
 *
 * OpenVibe.Media's images held by the unsafe-image review are one more section, read-only: staff holding
 * staff.content.moderate see them (Media checks it again on its own GET /api/v1/review-queue). The list decides
 * nothing for Media: each image links to OpenVibe.Vision's operator review, where its decision is made and logged.
 * Off until NETWORK_REVIEW_MEDIA=1. No alerts.
 */
const crypto = require('crypto');
const express = require('express');
const contracts = require('openvibe-contracts');
const kit = require('openvibe-shared/kit');
const shell = require('openvibe-shared/shell');
const themeSource = require('../themes/routes');
const devStore = require('../developer/store');
const devPolicy = require('../developer/policy');

const SITES = [
    { id: 'wiki', name: 'OpenVibe.Wiki', env: 'OV_WIKI_INTERNAL_URL', fallback: 'http://127.0.0.1:4800' },
    { id: 'blog', name: 'OpenVibe.Blog', env: 'OV_BLOG_INTERNAL_URL', fallback: 'http://127.0.0.1:4810' },
    { id: 'news', name: 'OpenVibe.News', env: 'OV_NEWS_INTERNAL_URL', fallback: 'http://127.0.0.1:4820' },
    { id: 'trade', name: 'OpenVibe.Trade', env: 'OV_TRADE_INTERNAL_URL', fallback: 'http://127.0.0.1:4860' },
];
const SITE_BY_ID = new Map(SITES.map((s) => [s.id, s]));
// Network's own review category: read from its database, decided by its own function, admins only.
const THEMES = Object.freeze({ id: 'themes', name: 'Community themes', empty: 'No theme waits for review.' });
// Network's developer apps: decided by the project's owner or admin, through decideGrant.
const GRANTS = Object.freeze({ id: 'grants', name: 'App access requests', empty: 'No app in your projects waits for access.' });
const GRANT_ROWS = 500;           // a person's own projects; the oldest first
// Read-only: no form, no decision through Network. Media sends only pending and hidden images; anything else
// (a quarantine is Vision's operator report, never a broad inbox) is dropped here as well.
const MEDIA = Object.freeze({
    id: 'media', name: 'OpenVibe.Media', env: 'OV_MEDIA_INTERNAL_URL', fallback: 'http://127.0.0.1:4100', service: 'media',
    // A staff-map role (contracts.staff), not a service capability: the key is not `capability` so the contracts
    // check (which reads `capability: '…'` as a route guard of Network's own) does not mistake it for one.
    readOnly: true, staffCapability: 'staff.content.moderate', switch: 'NETWORK_REVIEW_MEDIA',
    empty: 'No image waits for the image check.',
});
const VISION_REVIEW = 'https://openvibe.vision/review';
const MEDIA_STATES = Object.freeze({
    pending: { url: VISION_REVIEW, what: 'OpenVibe.Vision has not checked it yet, so nobody sees it. Its operator decides there.' },
    hidden: { url: `${VISION_REVIEW}?category=sex_acts`, what: 'OpenVibe.Vision hid it. Its operator confirms or overrules that there.' },
});
const KIND_LABEL = Object.freeze({
    wiki_page: 'Wiki page', blog_draft: 'Blog draft', blog_post: 'Blog post',
    ai_brief: 'AI brief', news_story: 'News story', company_page: 'Company page', market_brief: 'Market brief', community_theme: 'Theme', app_grant: 'App access',
    media_image: 'Image',
});
const KINDS = new Set(Object.keys(KIND_LABEL).filter((k) => k !== 'community_theme' && k !== 'app_grant' && k !== 'media_image'));   // what a publication may send
const DECISIONS = new Set(['approved', 'rejected']);
const FIRST = 6;                  // per site before the rest fold behind "More (N)"
const MAX_ITEMS = 2000;           // a service that answers too much cannot exhaust the page

const esc = kit.esc;
const ageText = (iso, now) => {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    const mins = Math.max(0, Math.floor((now - ms) / 60000));
    if (mins < 60) return `${mins || 1} min`;
    const hours = Math.floor(mins / 60);
    if (hours < 48) return `${hours} h`;
    const days = Math.floor(hours / 24);
    if (days < 60) return `${days} day${days === 1 ? '' : 's'}`;
    const months = Math.floor(days / 30);
    return `${months} month${months === 1 ? '' : 's'}`;
};

/** A URL kept only when it is an https URL or a same-site path. */
const safeUrl = (u) => {
    const s = String(u == null ? '' : u).trim();
    if (/^https:\/\//i.test(s)) return s;
    if (/^\/[^/]/.test(s)) return s;
    return '#';
};

/** Where a source is reached. A service Network already resolves (its URL registry, an admin's override included,
 *  into config.services) is asked where every other Network call to it goes, read now; else the env, else loopback. */
function serviceBase(site, env = process.env, config = null) {
    const resolved = site.service && config && config.services && config.services[site.service] ? config.services[site.service].internalUrl : null;
    return String(resolved || env[site.env] || site.fallback).replace(/\/+$/, '');
}

/** One item from a service, defensively shaped: a bad row is skipped, never rendered as trusted. */
function itemOf(raw, site, now) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.site !== site.id || !KINDS.has(raw.kind)) return null;
    if (typeof raw.id !== 'string' || !raw.id || raw.id.length > 200) return null;
    if (typeof raw.title !== 'string' || !raw.title) return null;
    const createdAt = new Date(raw.createdAt);
    if (!Number.isFinite(createdAt.getTime())) return null;
    const revision = raw.revision == null ? null : Number(raw.revision);
    if (revision != null && !Number.isInteger(revision)) return null;
    const reasons = Array.isArray(raw.reasons) ? raw.reasons.filter((r) => r && typeof r.text === 'string').slice(0, 6).map((r) => ({ code: String(r.code || ''), text: r.text.slice(0, 300) })) : [];
    // Which kind of review an item already had (a service adds this): the AI editor's decision, or a
    // person's. Anything else is ignored — an item is still shown, just without the fact.
    const kind = raw.reviewed && typeof raw.reviewed === 'object' ? raw.reviewed.kind : null;
    const decision = raw.reviewed && typeof raw.reviewed === 'object' ? raw.reviewed.decision : null;
    const reviewed = (kind === 'ai_editor' || kind === 'person') && (decision === 'approved' || decision === 'rejected') ? {
        kind, decision,
        by: typeof raw.reviewed.by === 'string' ? raw.reviewed.by.slice(0, 120) : null,
        label: typeof raw.reviewed.label === 'string' ? raw.reviewed.label.slice(0, 300) : null,
    } : null;
    return {
        site: site.id, kind: raw.kind, id: raw.id, title: raw.title.slice(0, 300),
        excerpt: String(raw.excerpt || raw.summary || raw.firstLines || '').slice(0, 700),
        revision, state: typeof raw.state === 'string' ? raw.state : null, ref: typeof raw.ref === 'string' ? raw.ref : null,
        url: safeUrl(raw.url).startsWith('/') ? `https://openvibe.${site.id}${safeUrl(raw.url)}` : safeUrl(raw.url),
        editUrl: raw.editUrl == null ? null : safeUrl(raw.editUrl).startsWith('/') ? `https://openvibe.${site.id}${safeUrl(raw.editUrl)}` : safeUrl(raw.editUrl),
        createdAt: createdAt.toISOString(), age: ageText(createdAt.toISOString(), now),
        reasons: reasons.length ? reasons : [{ code: 'noindex_requested', text: 'Waiting for a person\'s review.' }],
        reviewed,
    };
}

/** One of Media's held images: shown, never decided here; its link is Vision's operator review, not Media's URL. */
function mediaItemOf(raw, now) {
    if (!raw || typeof raw !== 'object' || raw.site !== MEDIA.id || raw.kind !== 'media_image' || raw.state === 'pending') return null;
    const state = MEDIA_STATES[raw.state] ? raw.state : null;
    if (!state || typeof raw.id !== 'string' || !raw.id || raw.id.length > 200) return null;
    if (typeof raw.title !== 'string' || !raw.title) return null;
    const createdAt = new Date(raw.createdAt);
    if (!Number.isFinite(createdAt.getTime())) return null;
    const reasons = Array.isArray(raw.reasons) ? raw.reasons.filter((r) => r && typeof r.text === 'string').slice(0, 6).map((r) => ({ code: String(r.code || ''), text: r.text.slice(0, 300) })) : [];
    return {
        site: MEDIA.id, kind: 'media_image', id: raw.id, title: raw.title.slice(0, 300), revision: null, state, ref: null,
        url: MEDIA_STATES[state].url, editUrl: null, readOnly: true,
        createdAt: createdAt.toISOString(), age: ageText(createdAt.toISOString(), now),
        reasons: reasons.length ? reasons : [{ code: 'review_' + state, text: 'Held by the image check.' }],
        reviewed: null,
    };
}

/** The true number a read-only source holds (Media lists at most 500), or null when it did not say. */
function reportedTotal(data, shown) {
    const c = data && data.counts && typeof data.counts === 'object' ? Object.entries(data.counts).filter(([state]) => state !== 'pending').map(([, n]) => n) : null;
    if (!c || !c.length || !c.every((n) => Number.isInteger(n) && n >= 0)) return null;
    const sum = c.reduce((a, b) => a + b, 0);
    return sum >= shown ? sum : null;
}

/** Fetch every site's queue in parallel; a down service becomes a visible section error, not a blank page. */
async function collect({ token, fetchImpl = globalThis.fetch, now = Date.now(), timeoutMs = 5000, env = process.env, sources = SITES, config = null } = {}) {
    const errors = [];
    const items = [];
    const totals = {};
    await Promise.all(sources.map(async (site) => {
        const base = serviceBase(site, env, config);
        try {
            const res = await fetchImpl(`${base}/api/v1/review-queue`, {
                headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
                redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
            });
            if (!res.ok) { errors.push({ site: site.id, name: site.name, status: res.status }); return; }
            const data = await res.json();
            // An answer without a list is a broken source, never "nothing is waiting".
            if (!data || !Array.isArray(data.items)) { errors.push({ site: site.id, name: site.name, status: res.status }); return; }
            const rows = data.items.slice(0, MAX_ITEMS);
            let kept = 0;
            for (const row of rows) { if (['wiki', 'blog', 'news'].includes(site.id)) continue; const item = site.readOnly ? mediaItemOf(row, now) : itemOf(row, site, now); if (item) { items.push(item); kept += 1; } }
            if (site.readOnly) totals[site.id] = reportedTotal(data, kept) ?? kept;
        } catch {
            errors.push({ site: site.id, name: site.name, status: 0 });
        }
    }));
    items.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.site < b.site ? -1 : a.site > b.site ? 1 : 0));
    return { items, errors, counts: Object.fromEntries(sources.map((s) => [s.id, totals[s.id] != null ? totals[s.id] : items.filter((i) => i.site === s.id).length])) };
}

/**
 * One page of pending community themes as inbox items, oldest first, with the true number pending and the cursor of
 * the next page (`after` is the last id of the page before); a database failure is a visible section error.
 */
async function collectThemes({ db, now = Date.now(), after = null }) {
    try {
        const { themes: rows, total, next } = await themeSource.listForReview(await db, 'pending', { after });
        const items = rows.map((t) => {
            const at = new Date(/T/.test(String(t.created_at)) ? t.created_at : `${String(t.created_at).replace(' ', 'T')}Z`);
            if (!Number.isFinite(at.getTime())) return null;
            return {
                site: THEMES.id, kind: 'community_theme', id: String(t.id), title: String(t.name).slice(0, 300),
                revision: null, state: null, ref: null, url: '/admin#themes', editUrl: null,
                createdAt: at.toISOString(), age: ageText(at.toISOString(), now),
                reasons: [{ code: 'theme_pending', text: `/${t.slug} · ${t.mode === 'light' ? 'light' : 'dark'} · by ${t.author || 'unknown'}. Nobody else sees it until it is approved.` }],
                reviewed: null,
            };
        }).filter(Boolean);
        return { items, errors: [], total, next, after: after ? String(after) : null };
    } catch {
        return { items: [], errors: [{ site: THEMES.id, name: THEMES.name, status: 0 }], total: 0, next: null, after: null };
    }
}

/**
 * The access requests of every active project where `subject` is owner or admin, as inbox items, oldest first (at most
 * GRANT_ROWS of them), with the true number waiting: one developer may ask for every capability on every app.
 */
async function collectGrants({ db, subject, settings, now = Date.now() }) {
    try {
        const from = `FROM dev_grants g JOIN dev_apps a ON a.id = g.app_id JOIN dev_projects p ON p.id = a.project_id
                JOIN dev_project_members m ON m.project_id = p.id AND m.subject_id = ? AND m.role IN ('owner', 'admin')
                WHERE g.status = 'requested' AND a.revoked_at IS NULL AND p.archived_at IS NULL`;
        const rows = await db.prepare(`SELECT g.app_id, g.capability, g.requested_by, g.requested_at, a.name AS app_name, a.environment,
                    p.id AS project_id, p.name AS project_name, p.allowance,
                    (SELECT u.username FROM users u WHERE g.requested_by = 'user:' || u.subject_id LIMIT 1) AS asked_by
                ${from}
                ORDER BY g.requested_at, g.app_id, g.capability LIMIT ?`).all(subject, GRANT_ROWS);
        const total = rows.length < GRANT_ROWS ? rows.length : Number((await db.prepare(`SELECT COUNT(*) AS n ${from}`).get(subject)).n);
        const items = rows.map((r) => {
            const at = new Date(r.requested_at);
            if (!Number.isFinite(at.getTime())) return null;
            const cap = contracts.capabilities.get(r.capability);
            // decideGrant's own allowance rule, said before the button: outside it, only Deny can work.
            const inside = devPolicy.allowanceFor({ allowance: r.allowance }, { environment: r.environment }, settings).has(r.capability);
            return {
                site: GRANTS.id, kind: 'app_grant', id: r.capability, title: `${r.app_name} asks for ${r.capability}`.slice(0, 300),
                revision: null, state: inside ? 'inside' : 'outside', ref: `${r.project_id}/${r.app_id}`, url: null, editUrl: null,
                createdAt: at.toISOString(), age: ageText(at.toISOString(), now),
                reasons: [
                    { code: 'grant_requested', text: `${r.project_name} · ${r.environment} app · asked by ${r.asked_by || 'a member'}` },
                    ...(cap && cap.description ? [{ code: 'capability', text: cap.description }] : []),
                    inside ? { code: 'inside_allowance', text: 'Inside the project\'s allowance.' }
                        : { code: 'beyond_allowance', text: 'Outside the project\'s allowance: staff must add it before it can be approved.' },
                ],
                reviewed: null,
            };
        }).filter(Boolean);
        return { items, errors: [], total: Math.max(total, items.length) };
    } catch {
        return { items: [], errors: [{ site: GRANTS.id, name: GRANTS.name, status: 0 }], total: 0 };
    }
}

function kindOf(kind) { return KIND_LABEL[kind] || kind; }

function themeForms(item, csrf) {
    const base = { csrf, site: item.site, kind: item.kind, id: item.id };
    const approve = kit.action({ action: '/admin/review/action', hidden: { ...base, decision: 'approved' }, label: 'Approve theme', icon: 'check', kind: 'primary', small: true });
    // The theme source refuses a rejection without a reason, so the form asks for one.
    const hidden = Object.entries({ ...base, decision: 'rejected' }).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
    const reject = `<form class="ovk-inline rq-reject" method="post" action="/admin/review/action">${hidden}`
        + `<input class="rq-note" name="note" required pattern=".*\\S.*" maxlength="300" placeholder="Why not?" aria-label="Why it is rejected (needed)">`
        + kit.button({ label: 'Reject', icon: 'ban', kind: 'quiet', small: true }) + '</form>';
    return `<span class="rq-actions">${approve}${reject}</span><small class="rq-what">${esc('Approving puts it in the public theme list. Rejecting keeps it private to its author, with your reason.')}</small>`;
}

function grantForms(item, csrf) {
    const [project, app] = String(item.ref || '').split('/');
    const base = { csrf, site: item.site, kind: item.kind, id: item.id, project: project || '', app: app || '' };
    const approve = item.state === 'inside'
        ? kit.action({ action: '/admin/review/action', hidden: { ...base, decision: 'approved' }, label: 'Approve access', icon: 'check', kind: 'primary', small: true }) : '';
    const deny = kit.action({ action: '/admin/review/action', hidden: { ...base, decision: 'rejected' }, label: 'Deny', icon: 'ban', kind: 'quiet', small: true });
    const what = item.state === 'inside'
        ? 'Approving lets the app ask for this in its next token. Deny keeps it out.'
        : 'Deny closes the request. It cannot be approved until staff add it to the project\'s allowance.';
    return `<span class="rq-actions">${approve}${deny}</span><small class="rq-what">${esc(what)}</small>`;
}

function actionForms(item, csrf) {
    if (item.kind === 'community_theme') return themeForms(item, csrf);
    if (item.kind === 'app_grant') return grantForms(item, csrf);
    const base = { csrf, site: item.site, kind: item.kind, id: item.id, revision: item.revision == null ? '' : String(item.revision), ref: item.ref || '', state: item.state || '' };
    // What Approve does, beside it (UI note #310, Codex 12-09: a draft offered "Approve (indexable)" with no word on
    // whether it publishes). Approving records a person's review: search engines may index the item; a draft stays a
    // draft until it is published (each product's own review route; publishing is a separate step).
    const draft = item.state === 'draft' || item.state === 'scheduled';
    const approve = kit.action({ action: '/admin/review/action', hidden: { ...base, decision: 'approved' }, label: item.site === 'trade' ? 'Approve publication' : draft ? 'Approve for search' : 'Approve for search now', icon: 'check', kind: 'primary', small: true });
    const keep = kit.action({ action: '/admin/review/action', hidden: { ...base, decision: 'rejected' }, label: 'Keep hidden', icon: 'ban', kind: 'quiet', small: true });
    const what = item.site === 'trade'
        ? 'Approving publishes this financial information and opens it to search. Keep hidden leaves it unpublished.'
        : draft
        ? 'Approving lets search engines index it once it is published. It does not publish it: it stays a draft.'
        : 'Approving lets search engines index it now. Keep hidden keeps it out of search.';
    return `<span class="rq-actions">${approve}${keep}</span><small class="rq-what">${esc(what)}</small>`;
}

/** A read-only row's trail: where the decision is made, never a form. */
function decideElsewhere(item) {
    const go = kit.button({ label: 'Decide in OpenVibe.Vision', href: item.url, kind: 'quiet', small: true });
    return `<span class="rq-actions">${go}</span><small class="rq-what">${esc(MEDIA_STATES[item.state].what)}</small>`;
}

function itemRow(item, csrf) {
    const href = item.editUrl || item.url;
    const title = href ? `<a href="${esc(safeUrl(href))}">${esc(item.title)}</a>` : esc(item.title);
    const why = item.reasons.map((r) => r.text).join(' · ');
    // Which kind of review the item already had: a person's, or the AI editor's (with its date).
    const who = item.reviewed ? (item.reviewed.kind === 'ai_editor' ? 'the AI editor' : 'a person') : null;
    const reviewedText = item.reviewed
        ? (item.reviewed.label || `${item.reviewed.decision === 'approved' ? 'Checked' : 'Kept hidden'} by ${who}`)
        : '';
    const meta = [
        item.age ? `${item.age} waiting` : '',
        who ? `last review by ${who}` : '',
    ].filter(Boolean).join(' · ');
    return `<article class="rq-item" data-review-id="${esc(item.id)}">
        <div class="rq-content"><h3>${title}</h3><p class="rq-meta">${esc(kindOf(item.kind))} · <time datetime="${esc(item.createdAt)}">${esc(meta)}</time></p>
        ${item.excerpt ? `<p class="rq-excerpt">${esc(item.excerpt)}</p>` : ''}
        <p class="rq-reason">${esc(why)}</p>${reviewedText ? `<p>${esc(reviewedText)}</p>` : ''}</div>
        <div class="rq-controls">${item.readOnly ? decideElsewhere(item) : actionForms(item, csrf)}</div></article>`;
}

/** Links to the next page of a source longer than one page (themes), and back to its oldest. */
function pageLinks(site, items, paging) {
    if (!paging || (!paging.next && !paging.after)) return '';
    const shown = items.length;
    const links = [
        paging.after ? `<a href="/admin/review#rq-${esc(site.id)}">Back to the oldest</a>` : '',
        paging.next ? `<a href="/admin/review?${esc(site.id)}_after=${encodeURIComponent(paging.next)}#rq-${esc(site.id)}">Next page</a>` : '',
    ].filter(Boolean).join(' · ');
    return `<p class="rq-pages">${esc(`This page shows ${shown} of the ${paging.count} waiting.`)} ${links}</p>`;
}

function siteSection(site, items, csrf, paging = null) {
    const count = paging ? paging.count : items.length;
    // A read-only source says some wait but sent none this page can show: never "nothing is waiting".
    const unshown = site.readOnly && !items.length && count > 0
        ? kit.empty({ title: `${count} waiting, none shown`, text: `${site.name} says ${count} wait, but sent none this page can show. Reload to ask again.` })
        : null;
    const list = items.length ? kit.list(items.slice(0, FIRST).map((i) => itemRow(i, csrf))) : unshown || kit.empty({ title: 'Nothing is waiting', text: site.empty || `${site.name} has no page waiting for a person's review.` });
    const rest = items.slice(FIRST);
    const more = rest.length ? kit.fold({
        id: `rq-${site.id}-more`,
        title: `More (${rest.length})`,
        meta: `${count} in all`,
        body: kit.list(rest.map((i) => itemRow(i, csrf))),
    }) : '';
    // A read-only source lists only its oldest rows (Media at most 500) and has no next page here.
    const cut = site.readOnly && items.length && count > items.length ? `<p class="rq-pages">${esc(`This shows the oldest ${items.length} of the ${count} waiting.`)}</p>` : '';
    return kit.section({ id: `rq-${site.id}`, title: site.name, count, note: count ? 'Oldest first' : '', body: (items.some((i) => !i.readOnly) ? `<p class="rq-group"><button type="button" class="ovk-btn" data-review-group="approved">Approve this group (${items.length})</button> <button type="button" class="ovk-btn" data-review-group="rejected">Keep this group hidden</button></p>` : '') + list + more + (site.readOnly ? cut : pageLinks(site, items, paging)) });
}

function renderPage({ items, errors, counts, csrf, config, now = Date.now(), saved = null, sources = SITES, total = items.length, paging = {}, back = { href: '/admin', label: 'Admin' } }) {
    // Stacked sections, oldest waiting first; a site with nothing waiting sits at the end.
    const failed = new Set(errors.map((e) => e.site));
    const grouped = sources.filter((site) => !failed.has(site.id)).map((site) => ({ site, items: items.filter((i) => i.site === site.id) }))
        .sort((a, b) => (a.items[0] ? Date.parse(a.items[0].createdAt) : Infinity) - (b.items[0] ? Date.parse(b.items[0].createdAt) : Infinity));
    const stats = kit.stats([
        [total, 'waiting for review'],
        ...sources.map((s) => [counts[s.id] || 0, s === THEMES ? 'Themes' : s === GRANTS ? 'App access' : s === MEDIA ? 'Images' : s.name.replace('OpenVibe.', '')]),
    ], { label: 'Review queue numbers' });
    const notices = [
        saved && saved.error ? kit.notice({ kind: 'error', text: saved.error }) : '',
        saved && saved.ok ? kit.notice({ kind: 'ok', text: saved.ok }) : '',
        ...errors.map((e) => kit.notice({ kind: 'warn', text: `${e.name} did not answer${e.status ? ` (${e.status})` : ''}; its section is missing.` })),
    ].join('');
    const empty = !total && !errors.length
        ? kit.empty({ title: 'Nothing is waiting', text: sources.length === 1 && sources[0] === MEDIA ? MEDIA.empty : sources.length === 1 && sources[0] === GRANTS ? 'Every app access request in your projects has a decision.' : sources.includes(THEMES) && sources.length === 1 ? 'Every community theme has a decision.' : 'No decision needs a person. Automatic content checks run in the owning sites.', icon: 'check' })
        : '';
    const body = `<main class="rq"><p id="rq-status" role="status" aria-live="polite"></p>
${kit.head({ title: 'Review queue', sub: 'Decisions about access, people, law and money. Oldest first.', back })}
${notices}
${stats}
${empty || grouped.map(({ site, items: rows }) => siteSection(site, rows, csrf, paging[site.id] || null)).join('\n')}
</main>`;
    return shell.page({
        name: 'network', service: 'network',
        title: 'Review queue', siteName: 'OpenVibe.Network',
        description: 'Legal, financial and account access decisions that need a person.',
        canonical: `${String(config.baseUrl || 'https://openvibe.network').replace(/\/+$/, '')}/admin/review`,
        robots: 'noindex, nofollow',
        head: `<link rel="stylesheet" href="/shared/kit.css">
<script src="/shared/kit-web.js" defer></script>
<script src="/js/review-queue.js" defer></script>
<style>
.rq{max-width:900px;margin:0 auto;padding:16px}
.rq-item{display:grid;grid-template-columns:minmax(0,1fr);gap:14px;padding:20px 16px;border-bottom:1px solid var(--ovk-line)}
.rq-content,.rq-controls{min-width:0;overflow-wrap:anywhere}
.rq-content h3 a{color:var(--ovk-text);text-decoration:underline;text-underline-offset:3px}
.rq-content h3{font-size:18px;line-height:1.45;margin:0 0 8px;white-space:normal}
.rq-content p{margin:8px 0;line-height:1.5;white-space:normal}
.rq-meta{color:var(--ovk-muted);font-size:13px}
.rq-controls .rq-actions{justify-content:flex-start}.rq-controls .rq-what{text-align:left;max-width:none}
.rq-group{display:flex;flex-wrap:wrap;gap:10px;padding:0 16px}.rq-group button{min-height:44px;white-space:normal;border:1px solid var(--ovk-line);background:var(--ovk-input);color:var(--ovk-text);padding:10px 16px;border-radius:24px;font:inherit;cursor:pointer}
.rq .ovk-list{display:block}.rq-excerpt{max-width:70ch}
.rq .ovk-head{margin-bottom:12px}
.rq-actions{display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end}
.rq-actions form{margin:0}
.rq-what{display:block;margin-top:6px;max-width:320px;font-size:12px;line-height:1.4;color:var(--ovk-muted,#94a3b8);text-align:right}
.rq .ovk-row-trail{max-width:100%}
.rq-pages{margin:12px 0 0;color:var(--ovk-muted,#94a3b8)}
.rq-pages a{display:inline-flex;align-items:center;min-height:44px;padding:0 4px}
.rq-reject{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.rq-note{min-height:44px;min-width:0;width:12em;max-width:100%;padding:8px 10px;border-radius:var(--ovk-radius-sm,8px);border:1px solid var(--ovk-line);background:var(--ovk-input);color:var(--ovk-text);font:inherit}
@media (max-width:599px){
.rq .ovk-stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));margin:12px 0;padding:0;overflow:visible;gap:8px}
.rq .ovk-row--static{flex-direction:column;align-items:stretch;gap:6px}
.rq .ovk-row-main{width:100%}
.rq .ovk-row-trail{width:100%}
.rq .ovk-row-top{flex-wrap:wrap}
.rq .ovk-row-top strong{flex:1 1 100%;white-space:normal;overflow:visible;text-overflow:clip;overflow-wrap:anywhere}
.rq .ovk-row-top strong a{display:block;overflow-wrap:anywhere}
.rq .ovk-row-sub>span:first-child{white-space:normal;overflow:visible}
.rq-actions{justify-content:flex-start}
.rq-what{max-width:none;text-align:left}
.rq-reject{width:100%}
.rq-note{flex:1 1 10em}
}
</style>`,
        body,
        navLinks: [{ label: back.label, href: back.href }],
        navbar: { service: 'network' },
        footer: { service: 'network', variant: 'compact' },
    });
}

/** HMAC over the person, purpose and expiry; the key is Network's signing key (never a new secret). */
function csrfToken(user, key, now = Date.now()) {
    const exp = Math.floor(now / 1000) + 3600;
    const body = `${user.id}.${exp}`;
    return `${body}.${crypto.createHmac('sha256', key).update(`review-queue:${body}`).digest('base64url')}`;
}
function csrfOk(token, user, key, now = Date.now()) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3 || String(parts[0]) !== String(user.id)) return false;
    const exp = Number(parts[1]);
    if (!Number.isInteger(exp) || exp < Math.floor(now / 1000)) return false;
    const want = crypto.createHmac('sha256', key).update(`review-queue:${parts[0]}.${parts[1]}`).digest('base64url');
    const a = Buffer.from(String(parts[2])), b = Buffer.from(want);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function createReviewQueueRouter({ requireAuth, config = {}, privateKey, db = null, fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 5000, env = process.env }) {
    const router = express.Router();
    const form = express.urlencoded({ extended: false, limit: '8kb' });
    const editorial = (req) => Boolean(req.user && req.tokenClaims && contracts.staff.can(req.tokenClaims, 'staff.editorial.manage'));
    // The same check as requireAdmin on /api/admin/themes: the theme source's reviewer role, not editorial staff's.
    const themeReviewer = (req) => Boolean(req.user && req.user.role === 'admin');
    const dbOf = (req) => (req.app.locals && req.app.locals.db) || db;
    const devSettings = (req) => devPolicy.settings((req.app.locals && req.app.locals.config) || config);
    // The role that approves an app's access today: owner or admin of an active project (decideGrant's need: 'admin').
    // → the person as a developer actor, or null. Being site staff adds nothing here, as in decideGrant.
    // A lookup that failed (the database dropped the query) is neither "no role" nor a thrown request: req.rqGrantFailed
    // is set, and the page, the count and the form each say it could not check.
    const grantActor = async (req) => {
        if (req.rqGrantActor !== undefined) return req.rqGrantActor;
        req.rqGrantActor = null;
        req.rqGrantFailed = false;
        if (!req.user || !dbOf(req)) return null;          // no developer database mounted: no projects to review
        try {
            const d = await dbOf(req);
            let actor = null;
            try { actor = await devStore.actorOf(d, req.user); } catch (err) { if (!(err instanceof devStore.DevError)) throw err; }
            if (actor && await d.prepare(`SELECT 1 FROM dev_project_members m JOIN dev_projects p ON p.id = m.project_id
                    WHERE m.subject_id = ? AND m.role IN ('owner', 'admin') AND p.archived_at IS NULL LIMIT 1`).get(actor.subject)) req.rqGrantActor = actor;
        } catch {
            req.rqGrantFailed = true;
        }
        return req.rqGrantActor;
    };
    // Media's images: its own reviewer capability, and only once the switch is on (off by default).
    const imageModerator = (req) => env[MEDIA.switch] === '1' && Boolean(req.user && req.tokenClaims && contracts.staff.can(req.tokenClaims, MEDIA.staffCapability));
    const anyReviewer = async (req) => editorial(req) || themeReviewer(req) || imageModerator(req) || Boolean(await grantActor(req));
    // Only the sections the person's own role opens: publications for editorial staff, themes for admins.
    // `themesAfter`: the theme page to show (the page's ?themes_after=); the totals always count every pending row.
    const gather = async (req, themesAfter = null) => {
        const sources = [];
        const paging = {};
        let got = { items: [], errors: [], counts: {} };
        if (editorial(req)) { got = await collect({ token: req.token, fetchImpl, now: now(), timeoutMs, env }); sources.push(...SITES); }
        if (imageModerator(req)) {
            // Media is asked with the person's own token at the address the rest of Network uses (config, read now).
            const m = await collect({ token: req.token, fetchImpl, now: now(), timeoutMs, env, sources: [MEDIA], config });
            got.items.push(...m.items); got.errors.push(...m.errors); got.counts[MEDIA.id] = m.counts[MEDIA.id]; sources.push(MEDIA);
            paging[MEDIA.id] = { count: m.counts[MEDIA.id], next: null, after: null };
            got.items.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.site < b.site ? -1 : a.site > b.site ? 1 : 0));
        }
        if (themeReviewer(req)) {
            const t = await collectThemes({ db: (req.app.locals && req.app.locals.db) || db, now: now(), after: themesAfter });
            got.items.push(...t.items); got.errors.push(...t.errors); got.counts[THEMES.id] = t.total; sources.push(THEMES);
            paging[THEMES.id] = { count: t.total, next: t.next, after: t.after };
            got.items.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.site < b.site ? -1 : a.site > b.site ? 1 : 0));
        }
        const actor = await grantActor(req);
        if (req.rqGrantFailed) got.errors.push({ site: GRANTS.id, name: GRANTS.name, status: 0 });
        if (actor) {
            const g = await collectGrants({ db: await dbOf(req), subject: actor.subject, settings: devSettings(req), now: now() });
            got.items.push(...g.items); got.errors.push(...g.errors); got.counts[GRANTS.id] = g.total; sources.push(GRANTS);
            paging[GRANTS.id] = { count: g.total, next: null, after: null };
            got.items.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.site < b.site ? -1 : a.site > b.site ? 1 : 0));
        }
        // The true number waiting: every publication item, every pending theme, every access request and every image
        // Media holds, not only the rows shown.
        const total = got.items.filter((i) => i.site !== THEMES.id && i.site !== GRANTS.id && i.site !== MEDIA.id).length
            + (got.counts[THEMES.id] || 0) + (got.counts[GRANTS.id] || 0) + (got.counts[MEDIA.id] || 0);
        return { ...got, sources, paging, total };
    };
    const refuse = (req, res) => {
        res.status(403).type('html').set('Cache-Control', 'no-store').send(shell.page({
            name: 'network', service: 'network', title: 'Staff only', robots: 'noindex, nofollow',
            canonical: `${String(config.baseUrl || 'https://openvibe.network').replace(/\/+$/, '')}/admin/review`,
            head: '<link rel="stylesheet" href="/shared/kit.css">',
            body: `<main class="rq"><p id="rq-status" role="status" aria-live="polite"></p><h1>Staff only</h1><p>Only OpenVibe editorial staff, moderators, admins and project owners use the review queue.</p><p><a href="/">OpenVibe.Network</a></p></main>`,
            navLinks: [{ label: 'Admin', href: '/admin' }],
        }));
    };
    // Nobody to judge: the projects could not be checked, and no other role opens the queue.
    const unchecked = (req, res) => {
        res.status(503).type('html').set('Cache-Control', 'no-store').set('Retry-After', '30').send(shell.page({
            name: 'network', service: 'network', title: 'Review queue', robots: 'noindex, nofollow',
            canonical: `${String(config.baseUrl || 'https://openvibe.network').replace(/\/+$/, '')}/admin/review`,
            head: '<link rel="stylesheet" href="/shared/kit.css">',
            body: `<main class="rq"><p id="rq-status" role="status" aria-live="polite"></p><h1>Review queue</h1><p>Your projects could not be checked just now. Nothing changed. Reload in a moment.</p><p><a href="/my">Account</a></p></main>`,
            navLinks: [{ label: 'Account', href: '/my' }],
        }));
    };
    const reviewer = (req, res, next) => anyReviewer(req).then((ok) => (ok ? next() : req.rqGrantFailed ? unchecked(req, res) : refuse(req, res)), next);
    const guard = [requireAuth, reviewer];
    // The page is a navigation: without a session (or with one that has ended) it goes to sign-in and comes back to this
    // address, the account it names kept; the count and the forms keep their 401.
    const pageAuth = (req, res, next) => {
        const json = res.json;
        res.json = function signInFirst(body) {
            res.json = json;
            if (res.statusCode === 401) return res.redirect(302, `/login?return=${encodeURIComponent(req.originalUrl)}`);
            return json.call(this, body);
        };
        requireAuth(req, res, (err) => { res.json = json; next(err); });
    };
    // ?account=<id>: the account the link was made for (the account page's App access card, on openvibe.my, whose session
    // is its own and may be another account than Network's). Another account signed in here sees none of the queue from
    // that link, only who is signed in and the ways on; a link without it opens the signed-in account's queue as before.
    const sameAccount = (req, res, next) => {
        if (req.query.account === undefined || String(req.query.account) === String(req.user.id)) return next();
        const name = req.user.username ? `@${req.user.username}` : 'another account';
        const signIn = `/login?return=${encodeURIComponent(req.originalUrl)}`;
        return res.status(409).type('html').set('Cache-Control', 'no-store').send(shell.page({
            name: 'network', service: 'network', title: 'Review queue', robots: 'noindex, nofollow',
            canonical: `${String(config.baseUrl || 'https://openvibe.network').replace(/\/+$/, '')}/admin/review`,
            head: '<link rel="stylesheet" href="/shared/kit.css">',
            body: `<main class="rq"><p id="rq-status" role="status" aria-live="polite"></p><h1>Another account is signed in here</h1>`
                + `<p>This link opens the review queue of the account you came from, but OpenVibe.Network is signed in as ${esc(name)}. Nothing is shown or decided for ${esc(name)} from it.</p>`
                + `<p><a href="${esc(signIn)}">Sign in with the account you came from</a> · <a href="/admin/review">Open the queue of ${esc(name)}</a></p></main>`,
            navLinks: [{ label: 'Account', href: '/my' }],
        }));
    };

    router.get('/', pageAuth, sameAccount, reviewer, async (req, res, next) => {
        try {
            const key = (req.app.locals && req.app.locals.privateKey) || privateKey;
            if (!key) throw new Error('the signing key is not loaded');
            const after = typeof req.query.themes_after === 'string' && req.query.themes_after ? req.query.themes_after.slice(0, 200) : null;
            const got = await gather(req, after);
            const saved = req.query.saved ? { ok: String(req.query.saved).slice(0, 300) } : null;
            const failed = req.query.error ? { error: String(req.query.error).slice(0, 300) } : null;
            res.set('Cache-Control', 'no-store').type('html').send(renderPage({
                ...got, csrf: csrfToken(req.user, key, now()), config, now: now(), saved: saved || failed,
                back: editorial(req) || themeReviewer(req) ? { href: '/admin', label: 'Admin' } : { href: '/my', label: 'Account' },
            }));
        } catch (err) {
            next(err);
        }
    });

    // How many wait and how old the oldest is, for the admin panel's Review queue tab (plan §K.3: the queue held 191,
    // the oldest 49 days old, and nobody was told). Gathered like the page, with the reviewer's own token; a JSON
    // answer, so someone who is not editorial staff gets a 403 to read, not the staff-only page.
    router.get('/count', requireAuth, async (req, res, next) => {
        try {
            if (req.query.only === GRANTS.id) {
                // The account page's App access card: only the project owner's or admin's requests, without asking the
                // publication services anything. Its own role check, and a failed check or read is said, never 0.
                const actor = await grantActor(req);
                if (req.rqGrantFailed) return res.status(503).set('Cache-Control', 'no-store').set('Retry-After', '30').json({ error: 'unavailable', detail: 'your projects could not be checked; try again' });
                if (!actor) return res.status(403).set('Cache-Control', 'no-store').json({ error: 'forbidden', detail: 'owner or admin of a project required' });
                const g = await collectGrants({ db: await dbOf(req), subject: actor.subject, settings: devSettings(req), now: now() });
                if (g.errors.length) return res.status(503).set('Cache-Control', 'no-store').set('Retry-After', '30').json({ error: 'unavailable', detail: 'the app access requests could not be read; try again' });
                const first = g.items.length ? Date.parse(g.items[0].createdAt) : NaN;
                // account_id: whose count this is, so the page shows it only under that account's name.
                return res.set('Cache-Control', 'no-store').json({
                    account_id: String(req.user.id), total: g.total, counts: { [GRANTS.id]: g.total },
                    oldest_at: Number.isFinite(first) ? new Date(first).toISOString() : null,
                    oldest_days: Number.isFinite(first) ? Math.max(0, Math.floor((now() - first) / 86400000)) : null,
                    unreachable: [],
                });
            }
            if (!await anyReviewer(req)) {
                if (req.rqGrantFailed) return res.status(503).set('Cache-Control', 'no-store').set('Retry-After', '30').json({ error: 'unavailable', detail: 'your projects could not be checked; try again' });
                return res.status(403).set('Cache-Control', 'no-store').json({ error: 'forbidden', detail: 'staff.editorial.manage or admin (or staff.content.moderate, when the Media section is on) required' });
            }
            const got = await gather(req);
            const oldest = got.items.length ? Date.parse(got.items[0].createdAt) : NaN;
            res.set('Cache-Control', 'no-store').json({
                total: got.total,
                counts: got.counts,
                oldest_at: Number.isFinite(oldest) ? new Date(oldest).toISOString() : null,
                oldest_days: Number.isFinite(oldest) ? Math.max(0, Math.floor((now() - oldest) / 86400000)) : null,
                unreachable: got.errors.map((e) => e.site),
            });
        } catch (err) {
            next(err);
        }
    });

    router.post('/action', ...guard, form, async (req, res, next) => {
        try {
            const key = (req.app.locals && req.app.locals.privateKey) || privateKey;
            if (!key || !csrfOk(req.body && req.body.csrf, req.user, key, now())) {
                return res.redirect(303, '/admin/review?error=' + encodeURIComponent('That form expired. Reload the queue and try again.'));
            }
            const b = req.body || {};
            const back = (k, text) => res.redirect(303, `/admin/review?${k}=` + encodeURIComponent(text));
            if (String(b.site || '') === THEMES.id) {
                // The theme source's role and its own decision; an editor who is not an admin cannot decide a theme here.
                if (!themeReviewer(req)) return back('error', 'Only an admin reviews community themes.');
                const decision = String(b.decision || '');
                if (String(b.kind || '') !== 'community_theme' || !b.id || !DECISIONS.has(decision)) return back('error', 'That item could not be read. Reload the queue and try again.');
                const [status, out] = await themeSource.reviewTheme(await ((req.app.locals && req.app.locals.db) || db), req.user.id, String(b.id), decision === 'approved' ? 'approve' : 'reject', b.note);
                if (status !== 200) return back('error', String((out && out.error) || 'The theme was not saved.').slice(0, 300));
                return back('saved', `${decision === 'approved' ? 'Approved' : 'Rejected'}: ${String(out.theme && out.theme.name || 'theme').slice(0, 100)}.`);
            }
            if (String(b.site || '') === GRANTS.id) {
                // decideGrant decides: the project's owner or admin, inside the allowance, with its own dev_audit row.
                const actor = await grantActor(req);
                if (!actor && req.rqGrantFailed) return back('error', 'Your projects could not be checked just now; nothing changed. Try again.');
                if (!actor) return back('error', 'Only a project\'s owner or admin decides its app access.');
                const decision = String(b.decision || '');
                const project = String(b.project || ''), appId = String(b.app || ''), capability = String(b.id || '');
                if (String(b.kind || '') !== 'app_grant' || !project || !appId || !capability || !DECISIONS.has(decision)) return back('error', 'That item could not be read. Reload the queue and try again.');
                // The first decision stands: a stale form never turns a denied or revoked request into an approval. decideGrant
                // checks that after its role check (a stranger to the project is told only "no such project") and in its update
                // (of two forms sent at once, one decides).
                const d = await dbOf(req);
                try {
                    await devStore.decideGrant(d, actor, project, appId, capability, decision === 'approved' ? 'approved' : 'denied', { ctx: req.ov || {}, settings: devSettings(req), pendingOnly: true });
                } catch (err) {
                    if (err instanceof devStore.DevError && (err.code === 'grant.not_pending' || err.code === 'grant.changed')) {
                        // Past the role check: this person may see the request's status.
                        const cur = await d.prepare('SELECT status FROM dev_grants WHERE app_id = ? AND capability = ?').get(appId, capability);
                        return back('error', `This request was already ${cur ? cur.status : 'decided'}; nothing changed.`);
                    }
                    if (err instanceof devStore.DevError) return back('error', String(err.detail || err.code).slice(0, 300));
                    throw err;
                }
                return back('saved', `${decision === 'approved' ? 'Approved' : 'Denied'}: ${capability.slice(0, 100)}.`);
            }
            // Media's images have no decision here at all: Vision's operator review makes it.
            if (String(b.site || '') === MEDIA.id) return back('error', 'Images are decided in OpenVibe.Vision, not here; nothing changed.');
            // Publications are editorial staff's to decide, whatever else the person may review.
            if (!editorial(req)) return back('error', 'Only editorial staff review the publications.');
            const site = SITE_BY_ID.get(String(b.site || ''));
            const kind = String(b.kind || '');
            const id = String(b.id || '');
            const decision = String(b.decision || '');
            const revision = Number(b.revision);
            const ref = String(b.ref || '');
            if (!site || !KINDS.has(kind) || !id || !DECISIONS.has(decision) || (b.revision !== '' && !Number.isInteger(revision))) {
                return res.redirect(303, '/admin/review?error=' + encodeURIComponent('That item could not be read. Reload the queue and try again.'));
            }
            if (['wiki', 'blog', 'news'].includes(site.id)) return back('error', 'This site checks AI text automatically. No manual quality approval is needed.');
            const base = serviceBase(site, env);
            const body = { decision, note: '' };
            let path;
            if (site.id === 'wiki' && kind === 'wiki_page' && Number.isInteger(revision)) path = `/api/v1/pages/${encodeURIComponent(id)}/revisions/${revision}/review`;
            else if (site.id === 'blog' && (kind === 'blog_draft' || kind === 'blog_post') && Number.isInteger(revision)) path = `/api/v1/posts/${encodeURIComponent(id)}/reviews`;
            else if (site.id === 'news' && kind === 'news_story' && Number.isInteger(revision)) path = `/api/v1/stories/${encodeURIComponent(id)}/reviews`;
            else if (site.id === 'news' && kind === 'ai_brief') path = `/api/v1/briefs/${encodeURIComponent(id)}/reviews`;
            else if (site.id === 'trade' && kind === 'market_brief') path = `/api/v1/market-briefs/${encodeURIComponent(id)}/review`;
            else if (site.id === 'trade' && kind === 'company_page' && Number.isInteger(revision) && ref) path = `/api/v1/instruments/${encodeURIComponent(ref)}/context/revisions/${revision}/review`;
            else return res.redirect(303, '/admin/review?error=' + encodeURIComponent('That item has no action for its kind.'));

            if (site.id === 'news' && kind === 'ai_brief') { body.kind = 'summary'; body.tone = 'neutral'; }
            if (site.id !== 'news' || kind !== 'ai_brief') body.revision = revision;
            const call = async (p, payload) => {
                const r = await fetchImpl(`${base}${p}`, {
                    method: 'POST', redirect: 'error',
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${req.token}` },
                    body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs),
                });
                if (!r.ok) {
                    const problem = await r.json().catch(() => null);
                    throw new Error((problem && (problem.detail || problem.title)) || `the service answered ${r.status}`);
                }
                return await r.json().catch(() => ({}));
            };
            await call(path, body);
            // A draft is reviewed and then published: the review alone leaves it a draft (still noindex).
            if (decision === 'approved' && site.id === 'blog' && kind === 'blog_draft') await call(`/api/v1/posts/${encodeURIComponent(id)}/publish`, { revision });
            if (decision === 'approved' && site.id === 'news' && kind === 'news_story' && b.state !== 'published') await call(`/api/v1/stories/${encodeURIComponent(id)}/publish`, { revision });
            const what = decision === 'approved' ? 'Approved' : 'Kept hidden';
            res.redirect(303, '/admin/review?saved=' + encodeURIComponent(`${what}: ${site.name}.`));
        } catch (err) {
            next(err);
        }
    });

    // A failed upstream write shows on the page, not as a stack trace.
    router.use((err, req, res, next) => {
        if (!err || res.headersSent) return next(err);
        res.redirect(303, '/admin/review?error=' + encodeURIComponent(String(err.message || 'The action did not complete').slice(0, 300)));
    });

    return router;
}

module.exports = { SITES, THEMES, GRANTS, MEDIA, KIND_LABEL, collect, collectThemes, collectGrants, itemOf, mediaItemOf, renderPage, createReviewQueueRouter, csrfToken, csrfOk, ageText };
