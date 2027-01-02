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

function section(providers, hrefFor) {
    if (!providers.length) return '';
    return `<section class="providers" id="signin-providers" aria-labelledby="providers-head">${inner(providers, hrefFor)}</section>`;
}

/**
 * Replace the head's description and the card's provider marker; leave everything else exactly as the file wrote it.
 * `hrefFor`: each provider's start link (default /api/auth/connect/<id>). `mount`: the sign-in view, which keeps an
 * empty place for providers when none is offered now (MOUNT).
 */
function render(src, providers, hrefFor, { mount = false } = {}) {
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
    return html.replace(MARK, () => (providers.length || !mount ? section(providers, hrefFor) : MOUNT));
}

/** The page as it goes out, with the providers this Network offers today. */
async function signInPage({ db, baseUrl, file = LOGIN, providers: wanted = true, returnTo = '', path = '', url = '', phone = false } = {}) {
    let providers = [];
    if (wanted) {
        try {
            const store = await configNs.forDb(db, baseUrl);
            const all = await store.get();
            // Only an answer confirmed for the settings in use hides a provider; a record that cannot be read hides
            // nothing (the same as GET /api/auth/connect, index.js snapshot).
            const off = await require('./health').unavailable(db, store).catch(() => new Map());
            providers = (all && all.signin_switch === false) ? [] : configNs.enabledProviders(store).filter((p) => p.signin !== false && !off.has(p.id));
        } catch { /* a fresh database without the namespace: no buttons, the page still works */ }
    }
    // On /login each link already carries what login.js providerStartUrl() adds, so the first paint (and a page
    // whose refresh of the list fails) sends the sign-in back to the same place as the refreshed buttons.
    const query = path === '/login' ? loginQuery(url) : '';
    let html = render(source(file), providers, query ? (p) => providerHref(p.id, query) : undefined, { mount: !!wanted });
    const purpose = path === '/login' ? loginPurpose(returnTo) : '';
    if (purpose) {
        html = html.replace('<p class="login-purpose" id="login-purpose" hidden></p>', () => `<p class="login-purpose" id="login-purpose">${esc(purpose)}</p>`);
    }
    html = html.replace(PHONE_LINE_MARK, () => (phone && path === '/login' ? PHONE_LINE : ''))
        .replace(PHONE_MARK, () => (phone && path === '/login' ? PHONE_PANEL : ''));
    return { html, providers };
}

// Sign in with your phone (server/auth/qr-page-signin.js): a quiet panel beside the form from 700 px, one line under
// the buttons below that. Empty until js/login-phone.js has a code; the words are here so the first paint has them.
const PHONE_LINE_MARK = '<!--OV:PHONE-SIGNIN-LINE-->';
const PHONE_MARK = '<!--OV:PHONE-SIGNIN-->';
const PHONE_LINE = '<button type="button" class="phone-signin-open" id="phone-signin-open" aria-controls="phone-signin" aria-expanded="false">Show a code for another phone</button>';
const PHONE_PANEL = `<aside class="phone-signin" id="phone-signin" aria-labelledby="phone-signin-title">
        <h2 id="phone-signin-title">Or sign in with your phone</h2>
        <div class="phone-signin-qr" id="phone-signin-qr" role="img" aria-label="Sign-in code"></div>
        <p class="phone-signin-number" id="phone-signin-number" hidden>Number <b id="phone-signin-digits"></b></p>
        <p class="phone-signin-line" id="phone-signin-line" aria-live="polite">Scan it with the camera of a phone where you are signed in</p>
        <button type="button" class="phone-signin-again" id="phone-signin-again" hidden>Show a new code</button>
    </aside>
    <script src="/js/login-phone.js" defer></script>`;

/**
 * Where /login sends a sign-in that is not an app's, read from the request URL exactly as public/js/login.js
 * requestedReturn() reads location.search: the first ?return=, or the first ?next= when ?return= is missing or empty.
 * The purpose line is chosen from this one value, so it never names a page the sign-in does not return to.
 */
function loginReturnTarget(url) {
    const query = new URLSearchParams(loginQuery(url));
    // An app's sign-in (login.js isOAuth: client_id and redirect_uri) finishes at the app, never at ?return=.
    if (query.has('client_id') && query.has('redirect_uri')) return '';
    return query.get('return') || query.get('next') || '';
}

/** The request URL's query string without '?' or a fragment, as location.search reads it in the browser. */
function loginQuery(url) {
    const s = String(url || '');
    const at = s.indexOf('?');
    return at < 0 ? '' : s.slice(at + 1).split('#')[0];
}

/**
 * One provider's start link from /login?<query>, built as public/js/login.js providerStartUrl() builds it: an app's
 * authorize query (client_id and redirect_uri) rides as ?app=; otherwise the one target (loginReturnTarget) rides as
 * ?return=, validated by the same rule the start route applies (routes.js safeReturn), plus everywhere=1.
 */
function providerHref(id, query) {
    const q = new URLSearchParams(query);
    const out = new URLSearchParams();
    if (q.has('client_id') && q.has('redirect_uri')) out.set('app', query);
    else {
        const back = q.get('return') || q.get('next') || '';
        if (back) out.set('return', require('./routes').safeReturn(back));
        if (q.get('everywhere') === '1') out.set('everywhere', '1');
    }
    const tail = out.toString();
    return `/api/auth/connect/${encodeURIComponent(id)}${tail ? `?${tail}` : ''}`;
}

/**
 * Why /login asks, for a local return the sign-in page can name: the Wallet, or a Vibes Pay link (/pay/:id) a guest
 * opened from another site. The same two sentences are in public/js/login.js. Anything else keeps the generic page,
 * and so does a target login.js would not return to as it is (a backslash or a control character sends it to /).
 */
function loginPurpose(returnTo) {
    const to = landingPath(returnTo);
    if (/^\/wallet(?:[/?#]|$)/.test(to)) return 'Sign in to open your Wallet and see your balance.';
    if (/^\/pay\/[^/?#]+\/?(?:[?#]|$)/.test(to)) return 'Sign in to see this payment. Nothing is paid until you confirm it.';
    return '';
}

/**
 * The page a local return really opens, as the browser resolves it (public/js/login.js landingPath): dot segments,
 * plain or percent-encoded, are applied first, so /pay/%2e%2e is the home page and /x/../wallet is the Wallet. '' for
 * anything that is not a path on this site, or that login.js would send to / (a backslash or a control character).
 */
function landingPath(returnTo) {
    const to = String(returnTo || '');
    if (!to.startsWith('/') || to.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(to)) return '';
    try {
        const u = new URL(to, 'https://openvibe.network');
        return u.origin === 'https://openvibe.network' ? u.pathname + u.search + u.hash : '';
    } catch { return ''; }
}

module.exports = { signInPage, loginReturnTarget, loginPurpose, landingPath, providerHref, render, section, inner, button, listNames, MARK, MOUNT };
