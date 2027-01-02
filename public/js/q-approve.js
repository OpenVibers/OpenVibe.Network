'use strict';
/* Sign in with your phone, the phone's half (server/auth/qr-page-signin.js). /q#p.<id>.<secret>: the secret is read
   from the fragment and the address bar loses it at once. Signed in here, the phone says what asks and when, offers
   three numbers and two answers. Not signed in, it keeps the request in this tab (sessionStorage, never a URL, so no
   server log sees it) and comes back to it after the sign-in. */
(function () {
    var KEY = 'ov_qrp';
    var hash = String(location.hash || '');
    var held = '';
    try { held = sessionStorage.getItem(KEY) || ''; } catch (e) { /* no storage */ }
    if (!/^#p\./.test(hash) && (hash || !held)) return;   // the other direction's link: q.html's own script
    var ref = /^#p\./.test(hash) ? hash.slice(3) : held;
    try { history.replaceState(null, '', '/q'); } catch (e) { /* keep going */ }
    var dot = ref.indexOf('.');
    var ask = { id: dot > 0 ? ref.slice(0, dot) : '', secret: dot > 0 ? ref.slice(dot + 1) : '' };
    var $ = function (id) { return document.getElementById(id); };
    var forget = function () { try { sessionStorage.removeItem(KEY); } catch (e) { /* nothing kept */ } };
    var show = function (id) {
        ['state-scan', 'state-code', 'state-done', 'state-stopped', 'page-ask', 'page-signin'].forEach(function (s) { $(s).hidden = s !== id; });
    };
    var stop = function (title, text) { forget(); $('stopped-title').textContent = title; $('stopped-text').textContent = text; show('state-stopped'); };
    var gone = function () { stop('This code ran out or was used.', 'Show a new code on the other screen.'); };
    var foot = document.querySelector('.foot');
    if (foot) foot.textContent = 'Only the screen that shows this code can be signed in.';

    function needSignIn(d) {
        try { sessionStorage.setItem(KEY, ask.id + '.' + ask.secret); } catch (e) { /* the request cannot wait here */ }
        var again = d && d.error === 'reauth_required';
        $('page-signin-title').textContent = again ? 'Sign in again on this phone' : 'You are not signed in on this phone';
        $('page-signin-text').textContent = again
            ? 'Your account asks for a recent sign-in before you say yes. Then you come back to this request.'
            : 'Sign in here first. An anon cannot say yes. Then you come back to this request.';
        var url = null;
        try { url = new URL(d && d.reauth_url, location.origin); } catch (e) { url = null; }
        if (again && url && url.origin === location.origin) $('page-signin-go').href = url.pathname + url.search;
        show('page-signin');
    }

    function post(path, body) {
        return fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
            .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { status: r.status, d: d }; }); });
    }
    function refused(r) {
        if (r.status === 401 || (r.status === 403 && r.d.error === 'full_session_required')) { needSignIn(r.d); return true; }
        if (r.status === 404) { gone(); return true; }
        if (r.status === 429) { stop('Too many tries.', 'Wait a few minutes, then show a new code on the other screen.'); return true; }
        return false;
    }

    /** "Chrome on Windows" from Network's "Windows · Chrome", and the time it asked in this phone's own clock. */
    function what(d) {
        var parts = String(d.device || '').split(' · ');
        var who = parts.length === 2 && parts[1] !== 'Browser' ? parts[1] + (parts[0] !== 'Device' ? ' on ' + parts[0] : '') : 'A browser';
        var at = String(d.asked_at || '');
        var when = new Date(/Z$|[+-]\d\d:?\d\d$/.test(at) ? at.replace(' ', 'T') : at.replace(' ', 'T') + 'Z');
        var time = isNaN(when) ? '' : ', at ' + when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        return who + ' asks to sign in to your account' + time + '.';
    }

    var picked = '';
    function render(d) {
        $('page-what').textContent = what(d);
        var box = $('page-picks');
        box.textContent = '';
        (d.choices || []).forEach(function (n) {
            var b = document.createElement('button');
            b.type = 'button'; b.className = 'pick'; b.textContent = String(n);
            b.setAttribute('aria-pressed', 'false');
            b.addEventListener('click', function () {
                picked = String(n);
                box.querySelectorAll('.pick').forEach(function (o) { o.setAttribute('aria-pressed', String(o === b)); });
                $('page-yes').disabled = false;
            });
            box.appendChild(b);
        });
        show('page-ask');
    }

    function answer(yes) {
        $('page-yes').disabled = true; $('page-no').disabled = true;
        post('/auth/qr/page/answer', { id: ask.id, secret: ask.secret, approve: yes, code: yes ? picked : undefined }).then(function (r) {
            if (r.status === 403 && r.d.error === 'wrong_number') return stop('That was not the number.', 'Nothing was signed in. Show a new code on the other screen to try again.');
            if (refused(r)) return;
            if (r.status !== 200) throw new Error('answer ' + r.status);
            if (r.d.state === 'approved') { forget(); $('state-done').querySelector('.big').textContent = 'Yes, sent'; $('state-done').querySelector('.muted').textContent = 'The other screen is signing in now.'; show('state-done'); return; }
            stop('Nothing was signed in.', 'You said no. The code on the other screen no longer works.');
        }).catch(function () { $('page-no').disabled = false; $('page-yes').disabled = !picked; });
    }
    $('page-yes').addEventListener('click', function () { if (picked) answer(true); });
    $('page-no').addEventListener('click', function () { answer(false); });

    if (!/^[0-9A-Z]{26}$/.test(ask.id) || !/^[0-9a-f]{32}$/.test(ask.secret)) return gone();
    post('/auth/qr/page/view', ask).then(function (r) {
        if (refused(r)) return;
        if (r.status !== 200) throw new Error('view ' + r.status);
        render(r.d);
    }).catch(function () { stop('This code could not be read.', 'Show a new code on the other screen.'); });
})();
