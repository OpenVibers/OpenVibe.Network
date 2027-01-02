'use strict';
/* Sign in with your phone (server/auth/qr-page-signin.js). The panel beside the form (one line under the buttons
   below 700 px) makes its code only once it is seen, after the page has loaded, polls every two seconds while the tab
   is visible and stops while it is hidden, renews a code that ran out at most ten times, then offers a button. A yes
   on the phone finishes like the password form: the same saved account and the same way back (login.js). */
(function () {
    var panel = document.getElementById('phone-signin');
    if (!panel) return;
    var opener = document.getElementById('phone-signin-open');
    var drop = function () { panel.remove(); if (opener) opener.remove(); };
    // A re-authentication must be a real sign-in: a code never is one.
    if (new URLSearchParams(location.search).get('reauth') === '1') return drop();
    var $ = function (id) { return document.getElementById(id); };
    var qrBox = $('phone-signin-qr'), number = $('phone-signin-number'), digits = $('phone-signin-digits');
    var line = $('phone-signin-line'), again = $('phone-signin-again');
    var LINE = line.textContent, MAX_RENEW = 10;
    var renewals = 0, seen = false, stopped = false, busy = false, expiresAt = 0, timer = null, gen = 0;

    var live = function () { return seen && !stopped && document.visibilityState === 'visible'; };
    var clearTimer = function () { if (timer) { clearTimeout(timer); timer = null; } };
    var schedule = function (ms) { clearTimer(); if (live()) timer = setTimeout(poll, ms); };
    function halt(text) {
        stopped = true; clearTimer();
        qrBox.textContent = ''; number.hidden = true;
        line.textContent = text; again.hidden = false;
    }

    async function start() {
        if (busy) return;
        busy = true; clearTimer();
        try {
            var r = await fetch('/auth/qr/page/start', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            if (r.status === 404) return drop();   // switched off since this page was cached
            if (!r.ok) return halt(r.status === 429 ? 'Too many codes from here. Try again in a few minutes.' : 'The code could not be made.');
            var d = await r.json();
            gen += 1;                              // an answer about the code before this one is ignored (poll)
            qrBox.innerHTML = d.qr_svg;            // Network's own SVG of its own link: no person's words in it
            digits.textContent = d.code;
            number.hidden = false; again.hidden = true; line.textContent = LINE;
            stopped = false;
            expiresAt = Date.parse(d.expires_at);
            schedule(2000);
        } catch (e) {
            halt('The code could not be made.');
        } finally { busy = false; }
    }

    function renew() {
        if (renewals >= MAX_RENEW) return halt('The code ran out.');
        renewals += 1;
        start();
    }

    async function poll() {
        timer = null;
        if (!live()) return;
        if (Date.now() >= expiresAt) return renew();
        var status = 0, d = null, mine = gen;
        try {
            var r = await fetch('/auth/qr/page/status', { credentials: 'same-origin', cache: 'no-store' });
            status = r.status;
            d = r.ok ? await r.json() : null;
        } catch (e) { /* a dropped line: try again a little later */ }
        if (mine !== gen || stopped) return;
        if (status === 404) return renew();
        if (d && d.state === 'denied') return halt('The phone said no. Nothing was signed in.');
        if (d && d.state === 'used' && d.signed_in) return signedIn(d);
        schedule(status === 200 ? 2000 : 4000);
    }

    function signedIn(d) {
        stopped = true; clearTimer();
        qrBox.textContent = ''; number.hidden = true;
        line.textContent = 'Signed in. One moment…';
        var data = { token: d.token, user: d.user };
        if (typeof finishSignIn !== 'function') { location.href = '/'; return; }
        try { localStorage.setItem('ov_token', d.token); saveAccount(d.user, d.token); } catch (e) { /* the cookie is the sign-in */ }
        guardScheduledDeletion(d.token, function () { return finishSignIn(data); });
    }

    again.addEventListener('click', function () { renewals = 0; stopped = false; start(); });
    document.addEventListener('visibilitychange', function () {
        if (!live()) { clearTimer(); return; }
        if (Date.now() >= expiresAt) renew(); else poll();
    });
    if (opener) opener.addEventListener('click', function () {
        panel.classList.add('open');
        opener.setAttribute('aria-expanded', 'true');
        opener.hidden = true;
        panel.tabIndex = -1;
        panel.focus({ preventScroll: true });
        panel.scrollIntoView({ block: 'nearest' });
    });

    function watch() {
        if (!('IntersectionObserver' in window)) { seen = true; start(); return; }
        var io = new IntersectionObserver(function (entries) {
            if (!entries.some(function (e) { return e.isIntersecting; })) return;
            io.disconnect();
            seen = true;
            start();
        });
        io.observe(panel);
    }
    // After the form is usable: the page's load, then a quiet moment.
    var go = function () { (window.requestIdleCallback || setTimeout)(watch, { timeout: 1500 }); };
    if (document.readyState === 'complete') go(); else window.addEventListener('load', go, { once: true });
})();
