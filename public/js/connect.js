/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — Connect (Compute plan E7): the Apps page.

   The catalogue, the walkthrough, the paste box, the test result, the connected
   list with the grants per caller, the log and the approvals. Everything here
   is a small, quiet piece of the page: the page itself is the kit's own markup.

   Classic script, no modules. The token is the page cookie (ov_token), the
   session the server drew this page for (server/connect/page.js), and nothing
   else: a token kept in localStorage outlives a sign-out that cleared only the
   cookies, and would go on acting (and reading) as the person signed out.
   ═══════════════════════════════════════════════════════════════ */
(function () {
    'use strict';

    var API = '/api/v1/connect';

    function token() {
        try {
            var m = document.cookie.match(/(?:^|; )ov_token=([^;]*)/);
            if (m && m[1]) return decodeURIComponent(m[1]);
        } catch (e) { /* no cookie */ }
        return null;
    }

    /**
     * The account a session token is for: its `sub` (the server checks the token; this only tells one account from
     * another, so a renewal of the same session is the same account). Null when it cannot be read.
     */
    function accountOf(t) {
        try {
            var part = String(t).split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
            var claims = JSON.parse(atob(part + '==='.slice((part.length + 3) % 4)));
            var id = claims.sub !== undefined && claims.sub !== null ? claims.sub : claims.id;
            return id === undefined || id === null ? null : String(id);
        } catch (e) { return null; }
    }

    function api(path, opts) {
        opts = opts || {};
        var headers = { 'Content-Type': 'application/json' };
        // opts.token: the session a caller already checked (watchApprovals). The cookie is read again otherwise, and
        // another tab can move it in between: the request would then go as an account the caller never checked.
        var t = opts.token || token();
        if (t) headers.Authorization = 'Bearer ' + t;
        return fetch(API + path, {
            method: opts.method || 'GET',
            headers: headers,
            credentials: opts.credentials || 'include',
            body: opts.body ? JSON.stringify(opts.body) : undefined,
        }).then(function (res) {
            return res.text().then(function (text) {
                var data = null;
                try { data = text ? JSON.parse(text) : null; } catch (e) { data = { error: 'connect.failed', detail: text.slice(0, 200) }; }
                if (!res.ok) {
                    var err = new Error((data && (data.detail || data.error)) || ('The call failed (' + res.status + ')'));
                    err.status = res.status;
                    err.code = data && data.error;
                    throw err;
                }
                return data;
            });
        });
    }

    function el(tag, attrs, kids) {
        var n = document.createElement(tag);
        attrs = attrs || {};
        Object.keys(attrs).forEach(function (k) {
            var v = attrs[k];
            if (v === null || v === undefined) return;
            if (k === 'text') n.textContent = v;
            else if (k === 'class') n.className = v;
            else if (k.slice(0, 2) === 'on') n.addEventListener(k.slice(2), v);
            else n.setAttribute(k, v);
        });
        (kids || []).forEach(function (kid) { if (kid) n.append(kid); });
        return n;
    }

    /** A line under a control that says what went wrong, in place of a browser alert (11-18). */
    function sayNear(node, text) {
        var host = node && (node.closest('.ovk-grant-row, .ovk-row, li, p, div') || node.parentNode);
        if (!host) return;
        var box = host.querySelector(':scope > .ovk-result[data-ovk-near]');
        if (!box) { box = el('p', { class: 'ovk-result ovk-result--bad', 'data-ovk-near': '1', role: 'alert' }); host.append(box); }
        box.hidden = false;
        box.textContent = text;
    }

    /**
     * Ask in place (11-18, no browser confirm): the first tap turns the button into "Tap again to …" for four seconds;
     * the second does it.
     */
    function askTwice(btn, words, act) {
        if (btn.getAttribute('data-ovk-armed') === '1') {
            btn.removeAttribute('data-ovk-armed');
            btn.classList.remove('is-armed');
            if (btn.__ovkWas != null) btn.innerHTML = btn.__ovkWas;
            act();
            return;
        }
        btn.__ovkWas = btn.innerHTML;
        btn.setAttribute('data-ovk-armed', '1');
        btn.classList.add('is-armed');
        btn.textContent = words;
        clearTimeout(btn.__ovkT);
        btn.__ovkT = setTimeout(function () {
            if (btn.getAttribute('data-ovk-armed') !== '1') return;
            btn.removeAttribute('data-ovk-armed');
            btn.classList.remove('is-armed');
            btn.innerHTML = btn.__ovkWas;
        }, 4000);
    }

    function say(box, text, kind) {
        if (!box) return;
        box.hidden = false;
        box.textContent = text;
        box.className = 'ovk-result' + (kind ? ' ovk-result--' + kind : '');
    }

    // ── The catalogue: search over the folds ────────────────────
    function wireSearch() {
        var form = document.querySelector('.ovk-find');
        if (!form) return;
        var input = form.querySelector('input');
        form.addEventListener('submit', function (e) {
            e.preventDefault();
            filter(input ? input.value : '');
        });
        if (input) input.addEventListener('input', function () { filter(input.value); });
    }

    function filter(q) {
        var needle = String(q || '').trim().toLowerCase();
        document.querySelectorAll('.ovk-connect-grid > details').forEach(function (d) {
            var text = (d.textContent || '').toLowerCase();
            var title = (d.querySelector('summary') || {}).textContent || '';
            d.hidden = !!needle && text.indexOf(needle) === -1 && title.toLowerCase().indexOf(needle) === -1;
        });
    }

    // ── The paste box, the test call and the connect ───────────
    function wireConnect() {
        document.querySelectorAll('[data-ovk-connect]').forEach(function (form) {
            var app = form.getAttribute('data-ovk-connect');
            var box = form.querySelector('[data-ovk-result]');
            var values = function () {
                var out = {};
                form.querySelectorAll('[data-ovk-field]').forEach(function (input) {
                    out[input.getAttribute('data-ovk-field')] = input.value;
                });
                return out;
            };
            var test = form.querySelector('[data-ovk-test]');
            var save = form.querySelector('[data-ovk-save]');
            if (test) test.addEventListener('click', function () {
                say(box, 'Testing…');
                api('/apps/' + encodeURIComponent(app) + '/test', { method: 'POST', body: { credential: values() } })
                    .then(function (out) {
                        say(box, 'It works. ' + (out.summary || '') + ' Nothing is stored until you press Connect.', 'ok');
                    })
                    .catch(function (e) { say(box, 'The credential was refused: ' + e.message, 'bad'); });
            });
            if (save) save.addEventListener('click', function () {
                say(box, 'Testing…');
                api('/apps/' + encodeURIComponent(app) + '/connect', { method: 'POST', body: { credential: values() } })
                    .then(function () { window.location.reload(); })
                    .catch(function (e) { say(box, 'The credential was refused: ' + e.message, 'bad'); });
            });
        });
    }

    // ── Revoke a credential or a caller ─────────────────────────
    function wireRevoke() {
        document.querySelectorAll('[data-ovk-revoke]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var app = btn.getAttribute('data-ovk-revoke');
                var label = btn.getAttribute('data-ovk-label') || 'default';
                askTwice(btn, 'Tap again: the key is gone from OpenVibe', function () {
                    api('/credentials/' + encodeURIComponent(app) + '/' + encodeURIComponent(label), { method: 'DELETE' })
                        .then(function () { window.location.reload(); })
                        .catch(function (e) { sayNear(btn, e.message); });
                });
            });
        });
        document.querySelectorAll('[data-ovk-revoke-caller]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var id = btn.getAttribute('data-ovk-revoke-caller');
                askTwice(btn, 'Tap again: its grants go with it', function () {
                    api('/callers/' + encodeURIComponent(id), { method: 'DELETE' })
                        .then(function () { window.location.reload(); })
                        .catch(function (e) { sayNear(btn, e.message); });
                });
            });
        });
    }

    // ── A key for one caller of the person's own ───────────────
    function wireMakeKey() {
        var form = document.querySelector('[data-ovk-make-key]');
        if (!form) return;
        var box = form.querySelector('[data-ovk-key]');
        form.addEventListener('submit', function (e) {
            e.preventDefault();
            var name = (form.querySelector('input[name=name]') || {}).value || '';
            if (!name.trim()) { say(box, 'Give the caller a name.', 'bad'); return; }
            api('/callers', { method: 'POST', body: { name: name.trim() } })
                .then(function (out) {
                    say(box, 'Here is your key — it is shown once: ' + out.key, 'ok');
                    form.querySelector('input[name=name]').value = '';
                    if (window.OpenVibeKit && OpenVibeKit.enhance) OpenVibeKit.enhance(document.body);
                })
                .catch(function (e) { say(box, e.message, 'bad'); });
        });
    }

    // ── The grants: one caller, one app ─────────────────────────
    function loadGrants() {
        var panel = document.querySelector('[data-ovk-grants-panel]');
        if (!panel) return;
        Promise.all([api('/callers'), api('/credentials')]).then(function (res) {
            var callers = (res[0] && res[0].callers) || [];
            var creds = (res[1] && res[1].credentials) || [];
            var apps = [];
            // OpenVibe's own apps (Design, Vision) are the person's own account: always there to grant (2026-11-18).
            var own = [];
            try { own = JSON.parse(panel.getAttribute('data-ovk-first-party') || '[]') || []; } catch (e) { own = []; }
            own.forEach(function (a) { if (apps.indexOf(a) === -1) apps.push(a); });
            creds.forEach(function (c) { if (apps.indexOf(c.app) === -1) apps.push(c.app); });
            panel.replaceChildren();
            if (!apps.length) { panel.append(el('p', { class: 'ovk-note', text: 'Connect an app first, then give your callers a grant in it.' })); return; }
            var names = {};
            try { names = JSON.parse(panel.getAttribute('data-ovk-app-names') || '{}') || {}; } catch (e) { names = {}; }
            var rows = [];
            callers.forEach(function (call) {
                apps.forEach(function (app) {
                    rows.push(grantRow(call, app, names[app] || app, (call.grants || {})[app] || ''));
                });
            });
            if (!rows.length) { panel.append(el('p', { class: 'ovk-note', text: 'No callers yet.' })); return; }
            rows.forEach(function (r) { panel.append(r); });
        }).catch(function () { /* the page still works without the panel */ });
    }

    /**
     * One caller in one app (11-18: chips, not a browser drop-down): Off, Read, Read and write. The chip turns at once;
     * a refusal turns it back and says why under the row.
     */
    var LEVELS = [['', 'Off'], ['read', 'Read'], ['write', 'Read and write']];
    function grantRow(call, app, appName, level) {
        var chips = el('div', { class: 'ovk-seg', role: 'radiogroup', 'aria-label': call.name + ' in ' + appName });
        var row = el('div', { class: 'ovk-grant-row', 'data-ovk-grant': call.id, 'data-ovk-app': app },
            [el('div', { class: 'ovk-grant-what' }, [el('b', { class: 'ovk-grant-who', text: call.name }), el('span', { class: 'ovk-grant-app', text: appName })]), chips]);
        function paint(now) {
            chips.querySelectorAll('button').forEach(function (b) { b.setAttribute('aria-checked', b.getAttribute('data-level') === now ? 'true' : 'false'); });
        }
        LEVELS.forEach(function (opt) {
            chips.append(el('button', { type: 'button', role: 'radio', class: 'ovk-seg-b', 'data-level': opt[0], text: opt[1], onclick: function () {
                var was = level;
                if (opt[0] === was) return;
                level = opt[0];
                paint(level);
                var near = row.querySelector('.ovk-result[data-ovk-near]');
                if (near) near.hidden = true;
                api('/callers/' + encodeURIComponent(call.id) + '/grants', { method: 'PUT', body: { app: app, level: level || null } })
                    .catch(function (e) { level = was; paint(level); sayNear(row, e.message); });
            } }));
        });
        paint(level);
        return row;
    }

    // ── The approvals that wait for the person ─────────────────
    function wireApprovals() {
        document.querySelectorAll('[data-ovk-approval]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var id = btn.getAttribute('data-ovk-approval');
                var decision = btn.getAttribute('data-ovk-decision');
                api('/approvals/' + encodeURIComponent(id), { method: 'POST', body: { decision: decision } })
                    .then(function () { window.location.reload(); })
                    .catch(function (e) { sayNear(btn, e.message); });
            });
        });
    }

    /**
     * New approvals can arrive while the page is open: look now and then. The section is always on the page (hidden
     * while nothing waits): it shows when something waits, and empties and hides again at 0.
     *
     * The rows are the asks of the account the page was drawn for (the section's data-ovk-for), and only that account's
     * session looks: one the page cookie no longer holds (signed out, or switched to another account, here or in another
     * tab) sends no look, and the rows shown go at once, whatever a later look answers or fails with. A look answered
     * after the page cookie moved is not painted, and a refused session (401/403) takes the rows away too.
     */
    function watchApprovals() {
        var section = document.getElementById('ovk-needs-you');
        if (!section) return;
        var owner = section.getAttribute('data-ovk-for');
        var asked = 0, painted = 0;
        function paint(pending) {
            var count = section.querySelector('.ovk-count');
            if (count) count.textContent = String(pending.length);
            var list = section.querySelector('.ovk-list');
            if (!list) { list = el('ul', { class: 'ovk-list' }); section.append(list); }
            // 11-18: el() takes its children as a list; these rows passed them one by one and threw, so an
            // approval that arrived while the page was open never showed until a reload.
            list.replaceChildren.apply(list, pending.map(function (a) {
                return el('li', { class: 'ovk-row ovk-row--static' }, [
                    el('span', { class: 'ovk-row-main' }, [
                        el('span', { class: 'ovk-row-top' }, [el('strong', { text: a.summary || a.action })]),
                        el('span', { class: 'ovk-row-sub' }, [el('span', { text: a.action })])]),
                    el('span', { class: 'ovk-row-trail' }, [
                        el('button', { class: 'ovk-btn ovk-btn--primary ovk-btn--small', type: 'button', text: 'Allow', onclick: function (ev) { decide(a.id, 'approve', ev.currentTarget); } }),
                        el('button', { class: 'ovk-btn ovk-btn--quiet ovk-btn--small', type: 'button', text: 'Deny', onclick: function (ev) { decide(a.id, 'deny', ev.currentTarget); } })])]);
            }));
            section.hidden = !pending.length;
        }
        // The page's own session, now: the page cookie, when it is still the account the page was drawn for.
        function ownSession() {
            var t = token();
            return t && owner && accountOf(t) === owner ? t : null;
        }
        // Signed out, switched, or the session refused: every look still out is older than this, so none of them paints.
        function forget() { painted = asked; paint([]); }
        setInterval(function () {
            var as = ownSession();
            if (!as) { forget(); return; }
            var mine = ++asked;
            // The look goes with the Bearer alone, never the cookies: a look that renews the session answers with both
            // session cookies, and one that lands after a sign-out would write them back (signed in again, here and on
            // every site). With credentials 'omit' the browser neither sends nor stores a cookie for it. It goes as `as`,
            // the session just checked: api() reading the cookie again could find another account there (a switch in
            // another tab between the two reads, and back before the answer), whose asks would then be painted here.
            api('/approvals?state=pending', { credentials: 'omit', token: as }).then(function (out) {
                // A read that left before the one already shown says nothing newer; a reply without a list is no answer.
                if (mine <= painted || !out || !Array.isArray(out.approvals)) return;
                // Answered after the page cookie left the page's account (signed out or switched while it was out): not
                // painted, and what was shown goes too. A renewal of the same session meanwhile is still the account.
                if (!ownSession()) { forget(); return; }
                painted = mine;
                paint(out.approvals.filter(function (a) { return a && a.state === 'pending'; }));
            }).catch(function (e) {
                // The session is refused: what it showed is not the page's to show. Offline: the page keeps what it has
                // (the next look without the page's own session takes it away).
                if (e && (e.status === 401 || e.status === 403) && mine > painted) forget();
            });
        }, 5000);
    }

    function decide(id, decision, btn) {
        api('/approvals/' + encodeURIComponent(id), { method: 'POST', body: { decision: decision } })
            .then(function () { window.location.reload(); })
            .catch(function (e) { sayNear(btn, e.message); });
    }

    document.addEventListener('DOMContentLoaded', function () {
        wireSearch();
        wireConnect();
        wireRevoke();
        wireMakeKey();
        wireApprovals();
        loadGrants();
        watchApprovals();
    });
})();
