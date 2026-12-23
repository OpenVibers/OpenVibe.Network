'use strict';

// The words of a notification mail, in Shared's one mail frame (openvibe-shared/email): the person's theme, what
// happened, the facts, what they can click and what happens next, and a true line on why it was mailed. Pure: it reads
// nothing and sends nothing, so every template can be checked without a mail leaving the house.

const mail = require('openvibe-shared/email');

const HOME = 'https://openvibe.network';
const SITE = { name: 'OpenVibe', url: HOME, logo: `${HOME}/assets/logo-192.png` };
const MANAGE = { label: 'Change what is mailed to you', href: `${HOME}/notifications` };

/** A notification's structured data, whether the queue handed it JSON or an object. */
function richOf(notification) {
    const rc = notification && notification.rich_content;
    if (!rc) return {};
    if (typeof rc === 'object') return rc;
    try { return JSON.parse(rc) || {}; } catch { return {}; }
}

/** An absolute https link, a Network path made absolute, or null (the frame drops anything else). */
function href(u) {
    const s = String(u == null ? '' : u).trim();
    if (/^\/(?!\/)/.test(s)) return HOME + s;
    return /^https:\/\//i.test(s) ? s : null;
}

const STATE = { firing: 'Alert', reminded: 'Still failing', resolved: 'Resolved' };

/** The facts of an operator alert that came without its own (a plain Prometheus rule): impact, target, release, since. */
function opsFacts(rich) {
    return [
        rich.severity ? { label: 'Severity', value: String(rich.severity) } : null,
        rich.service ? { label: 'Service', value: String(rich.service) } : null,
        Array.isArray(rich.sites) && rich.sites.length ? { label: 'Sites', value: rich.sites.join(', ') } : null,
        rich.summary ? { label: 'What', value: String(rich.summary) } : null,
        rich.release ? { label: 'Release', value: String(rich.release).slice(0, 7) } : null,
        rich.since ? { label: 'Since', value: String(rich.since) } : null,
    ].filter(Boolean);
}

function toneOf(notification, rich) {
    if (rich.kind === 'ops_alert') {
        if (rich.state === 'resolved') return 'good';
        return rich.severity === 'critical' ? 'alert' : 'warning';
    }
    return { critical: 'alert', high: 'warning' }[notification.priority] || 'plain';
}

/** Why this mail came: urgent mail comes on its own; everything else only because email is on for its kind. */
function whyOf(notification) {
    return notification.priority === 'critical'
        ? 'You get this by email because it is urgent.'
        : 'You get this by email because email is on for this kind of notice.';
}

/**
 * One notification mail: { html, text }.
 * theme: a theme's id or its { mode, variables } (the person's own); anything else is the default theme.
 */
function notificationMail({ notification, theme = null, why = null }) {
    const n = notification || {};
    const rich = richOf(n);
    const ops = rich.kind === 'ops_alert';
    const facts = (Array.isArray(rich.facts) ? rich.facts : ops ? opsFacts(rich) : [])
        .filter((f) => f && f.label && f.value != null && f.value !== '')
        .map((f) => ({ label: String(f.label), value: String(f.value), ...(href(f.href) ? { href: href(f.href) } : {}) }));
    const actions = (Array.isArray(rich.actions) ? rich.actions : [])
        .map((a) => ({ label: a && a.label ? String(a.label) : '', href: href(a && a.href) }))
        .filter((a) => a.label && a.href);
    const url = href(n.url);
    const help = ops ? href(rich.runbook_url) : null;
    if (url && !actions.some((a) => a.href === url)) actions.push({ label: url === help ? 'Open the status page' : 'Open it', href: url });
    if (help && !actions.some((a) => a.href === help)) actions.push({ label: 'Open the status page', href: help });
    const next = (Array.isArray(rich.next) ? rich.next : rich.next ? [rich.next] : []).map(String).filter(Boolean);
    const title = String(n.title || 'Notification');
    return mail.frame({
        theme,
        site: SITE,
        tone: toneOf(n, rich),
        kicker: ops ? STATE[rich.state] || null : n.priority === 'critical' ? 'Urgent' : null,
        title,
        lead: n.message ? String(n.message) : null,
        facts,
        actions,
        next,
        why: why || whyOf(n),
        manage: MANAGE,
        preheader: n.message ? String(n.message).slice(0, 140) : title,
    });
}

/**
 * One digest mail: { html, text }. Each item is a notification row (title, service, url), oldest first as the digest
 * job hands them over (server/notifications/digest.js), so a cut list holds the oldest and the rest are newer.
 */
function digestMail({ items = [], total = items.length, theme = null }) {
    const count = Number(total) || 0;
    const more = Math.max(0, count - items.length);
    return mail.frame({
        theme,
        site: SITE,
        title: `Your OpenVibe digest: ${count} new`,
        lead: more ? `The oldest ${items.length} are here, and ${more} newer wait in your notifications.` : null,
        facts: items.map((n) => ({ label: n.service ? String(n.service) : 'OpenVibe', value: String(n.title || 'Notification'), ...(href(n.url) ? { href: href(n.url) } : {}) })),
        actions: [{ label: 'Open your notifications', href: `${HOME}/notifications` }],
        why: 'You get this because you chose a digest for these notices.',
        manage: MANAGE,
    });
}

module.exports = { notificationMail, digestMail, richOf };
