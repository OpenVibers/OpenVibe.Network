'use strict';
/**
 * The sign-in page's provider buttons, rendered on the server (plan §AB.20). The page has to be indexable: a crawler
 * does not run login.js, so the sentence a search engine reads ("Sign in to OpenVibe with Google, Discord, Twitch …")
 * and one link per switched-on provider are in the HTML as it leaves the server, not added by script.
 *
 * Only providers the owner has set up are drawn (config.isEnabled): a button that leads to "not configured" is worse
 * than no button, and so is one whose app the provider itself switched off (health.js). When none is, the section is
 * left out and the page reads as it did before.
 *
 *   const { html, providers } = await signInPage({ db, baseUrl, file })
 */
const fs = require('fs');
const path = require('path');
const configNs = require('./config');

const LOGIN = path.join(__dirname, '..', '..', '..', 'public', 'login.html');
const MARK = '<!--OV:SIGNIN-PROVIDERS-->';
let cache = { mtimeMs: -1, source: '' };

function source(file = LOGIN) {
    const { mtimeMs } = fs.statSync(file);
    if (cache.mtimeMs !== mtimeMs || cache.file !== file) cache = { mtimeMs, file, source: fs.readFileSync(file, 'utf8') };
    return cache.source;
}

const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** "Google, Discord and Twitch": a list a person and a crawler both read as one sentence. */
function listNames(names) {
    if (names.length <= 1) return names[0] || '';
    if (names.length === 2) return `${names[0]} and ${names[1]}`;
    return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The glyph for one provider: Shared's brand mark where it exists, the preset's generic icon otherwise. */
function glyph(p, config) {
    if (config.icon && config.icon.brand) return `<i data-ov-brand="${esc(config.icon.brand)}" aria-hidden="true"></i>`;
    const name = (config.icon && config.icon.icon) || 'globe';
    return `<i data-ov-icon="${esc(name)}" aria-hidden="true"></i>`;
}

/**
 * One provider's button. With one provider it says the whole thing ("Sign in with Steam"); with two or more they sit
 * two to a row under the sentence that already says "Sign in to OpenVibe with …", so each shows its name alone and
 * keeps the full words for screen readers.
 */
function button(p, count, href) {
    const label = count > 1 ? `<span>${esc(p.name)}</span>` : `<span>Sign in with ${esc(p.name)}</span>`;
    const aria = count > 1 ? ` aria-label="Sign in with ${esc(p.name)}" title="${esc(p.name)}"` : '';
    return `<a class="provider-btn" href="${esc(href)}" data-provider="${esc(p.id)}" rel="nofollow"${aria}>${glyph(p, p)}${label}</a>`;
}

const NOTE = 'New here? Your first sign-in with any of these makes your account.';
/**
 * The section's inside (12-10, the owner: the providers above the form were "so cluttered … move it below and improve
 * it"): it comes after the forms, opened by its own "or continue with"; two or more providers are one row of their
 * marks, each named for screen readers and on hover; the sentence naming them all is kept for screen readers and search.
 */
function inner(providers, hrefFor = (p) => `/api/auth/connect/${encodeURIComponent(p.id)}`) {
    const names = providers.map((p) => p.name);
    const many = providers.length > 1;
    return `<div class="divider providers-or"><span>or continue with</span></div>`
        + `<h2 class="providers-head${many ? ' sr-only' : ''}" id="providers-head">Sign in to OpenVibe with ${esc(listNames(names))}</h2>`
        + `<div class="provider-list${many ? ' is-marks' : ''}">${providers.map((p) => button(p, providers.length, hrefFor(p))).join('')}</div>`
        + `<p class="providers-note">${NOTE}</p>`;
}

// The place the providers go when none is offered as the page leaves the server: empty and hidden, so it reads as before,
// but there for login.js to fill. The page is cached (a minute, and longer in a browser's back-forward cache): without
// it, a page drawn while the only provider was unavailable could never show that provider again once it is back.
const MOUNT = '<section class="providers" id="signin-providers" hidden></section>';

function section(providers) {
    if (!providers.length) return '';
    return `<section class="providers" id="signin-providers" aria-labelledby="providers-head">${inner(providers)}</section>`;
}

/**
 * Replace the head's description and the card's provider marker; leave everything else exactly as the file wrote it.
 * `mount`: the sign-in view, which keeps an empty place for providers when none is offered now (MOUNT).
 */
function render(src, providers, { mount = false } = {}) {
    const names = providers.map((p) => p.name);
    const description = names.length
        ? `Sign in to OpenVibe with ${listNames(names)} — one account across OpenVibe.Live, OpenVibe.Tools, OpenVibe.Games and OpenVibe.Media.`
        : null;
    // The look before first paint, as on every other page (UI note #435): the person's theme, not a fixed dark one.
    let html = require('../../look-boot').apply(src);
    if (description) {
        html = html.replace(/(<meta name="description" content=")[^"]*(">)/, `$1${esc(description)}$2`)
            .replace(/(<meta property="og:description" content=")[^"]*(">)/, `$1${esc(description)}$2`);
    }
    if (!html.includes(MARK)) return html;      // an older page: the server-side buttons are simply not there
    return html.replace(MARK, () => (providers.length || !mount ? section(providers) : MOUNT));
}

/** The page as it goes out, with the providers this Network offers today. */
async function signInPage({ db, baseUrl, file = LOGIN, providers: wanted = true, returnTo = '', path = '' } = {}) {
    let providers = [];
    if (wanted) {
        try {
            const store = await configNs.forDb(db, baseUrl);
            const all = await store.get();
            // Only an answer confirmed for the settings in use hides a provider; a record that cannot be read hides
            // nothing (the same as GET /api/auth/connect, index.js snapshot).
            const off = await require('./health').unavailable(db, store).catch(() => new Map());
            providers = (all && all.signin_switch === false) ? [] : configNs.enabledProviders(store).filter((p) => !off.has(p.id));
        } catch { /* a fresh database without the namespace: no buttons, the page still works */ }
    }
    let html = render(source(file), providers, { mount: !!wanted });
    const walletPath = /^\/wallet(?:[/?#]|$)/.test(String(returnTo));
    if (path === '/login' && walletPath) {
        html = html.replace('<p class="login-purpose" id="login-purpose" hidden></p>', '<p class="login-purpose" id="login-purpose">Sign in to open your Wallet and see your balance.</p>');
    }
    return { html, providers };
}

module.exports = { signInPage, render, section, inner, button, listNames, MARK, MOUNT };
