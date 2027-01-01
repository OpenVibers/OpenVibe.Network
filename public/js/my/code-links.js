'use strict';
// Linked Services, the places with no app here (server/identity/code-links.js): each is a row under Connected accounts,
// after the places linked through their own page. Link opens a sheet of three steps, one in view at a time:
//   1 Profile  the person names their profile there     POST /api/v1/me/code-links/:place/code
//   2 Copy     they copy the code onto it and save
//   3 Check    Network looks for it                     POST /api/v1/me/code-links/:place/check
// Every way it can fail has its own plain words (CL_WHY). One search field (lsFilter) covers every place in the
// section: the sign-in apps first, then the connected ones, then these.

let _clPlaces = [], _clLinks = [], _cl = null;

// What to ask for, an example, and where the code goes. A place the server adds later still works with the defaults.
const CL_ASK = {
    gitlab: { label: 'Your GitLab name', hint: 'Like alice, or gitlab.com/alice.', where: 'your GitLab bio (or Website)' },
    forgejo: { label: 'Your profile address', hint: 'Like codeberg.org/alice, or your own Forgejo or Gitea server.', where: 'your Description (or Website) there', keys: 'codeberg forgejo gitea git' },
    mastodon: { label: 'Your Mastodon handle', hint: 'Like @alice@mastodon.social.', where: 'your bio or one of your profile fields', keys: 'fediverse' },
    bluesky: { label: 'Your Bluesky handle', hint: 'Like alice.bsky.social, or your own domain.', where: 'your Bluesky bio', keys: 'bsky atproto' },
    lichess: { label: 'Your Lichess name', hint: 'Like alice.', where: 'your Lichess bio', keys: 'chess' },
    website: { label: 'Your website', hint: 'Like alice.example.', site: true, keys: 'site web domain keyoxide' },
    lemmy: { label: 'Your Lemmy name', hint: 'Like alice@lemmy.world.', where: 'your Lemmy bio', keys: 'fediverse' },
    peertube: { label: 'Your PeerTube account', hint: 'Like alice@framatube.org.', where: 'your account description', keys: 'fediverse video' },
    huggingface: { label: 'Your Hugging Face name', hint: 'Like alice.', where: 'your bio (AI & ML interests)', keys: 'hf ai models' },
    nostr: { label: 'Your Nostr address', hint: 'Like alice@example.com (your NIP-05 name).', where: 'your profile\'s About', keys: 'nip05 npub zap' },
};
const clAsk = (p) => CL_ASK[p.id] || { label: 'Your profile', hint: '', where: 'your bio there' };
const clName = (p) => (p.site ? 'your website' : p.name);

// Each reason the server gives, in plain words; `step` is where the person goes to fix it.
const CL_WHY = {
    bad_profile: (p) => ({ text: `That does not look like a ${clName(p)} profile. ${clAsk(p).hint}`, step: 1 }),
    no_code: () => ({ text: 'That code ran out (a code works for 30 minutes, once) or was for another profile. Get a new one.', step: 1 }),
    not_found: (p) => ({ text: p.site ? 'That website has no /.well-known/openvibe.txt yet. Put the file there and check again.' : `${p.name} has no profile by that name. Check the spelling.`, step: p.site ? 3 : 1 }),
    code_missing: (p) => ({ text: `The code is not on it yet. Save ${p.site ? 'the file' : 'your profile'} there, wait a moment and press Check again.`, step: 3 }),
    linked_elsewhere: () => ({ text: 'That profile is linked to another OpenVibe account. Unlink it there first.', step: 1 }),
    refused: (p) => ({ text: `${p.site ? 'That website' : p.name} did not let us look. The profile may be private.`, step: 3 }),
    unreachable: (p) => ({ text: `${p.site ? 'That website' : p.name} did not answer. Try again in a few minutes.`, step: 3 }),
    not_allowed: () => ({ text: 'That address cannot be reached from OpenVibe. Use a public address.', step: 1 }),
    anon: () => ({ text: 'Linking a profile needs a full account. Sign in first.', step: 1 }),
};
function clWhy(err, p) {
    const reason = err && err.data && err.data.reason;
    if (CL_WHY[reason]) return CL_WHY[reason](p);
    if (err && err.status === 429) return { text: 'That was a lot of tries. Wait a minute and try again.', step: null };
    if (err && (err.network || !err.status)) return { text: 'You seem to be offline. Try again.', step: null };
    return { text: 'That did not work. Try again.', step: null };
}

function clGlyph(m) {
    return m && m.brand ? `<i data-ov-brand="${esc(m.brand)}" aria-hidden="true"></i>` : `<i data-ov-icon="${esc((m && m.icon) || 'link')}" aria-hidden="true"></i>`;
}

async function loadCodePlaces() {
    const list = document.getElementById('code-places-list');
    if (!list || isAnonSession()) return;
    try {
        const out = await apiFetch('/api/v1/me/code-links');
        _clPlaces = out.places || [];
        _clLinks = out.links || [];
        drawCodePlaces();
    } catch (err) {
        list.innerHTML = '<p class="muted" style="font-size:13px">The places you link with a code could not be read just now. Reload the page to try again.</p>';
        clShowBox(true);
    }
}

function clShowBox(on) {
    const box = document.getElementById('connected-accounts');
    if (!box) return;
    box.dataset.code = on ? '1' : '';
    box.hidden = !on && !box.dataset.apps;
}

function drawCodePlaces() {
    const list = document.getElementById('code-places-list');
    list.innerHTML = _clPlaces.map((p) => {
        const l = _clLinks.find((x) => x.place === p.id);
        const id = esc(p.id), name = esc(p.name);
        let who = 'not linked · with a code', act = `<button class="btn" type="button" aria-label="Link ${name}" onclick="clOpen('${id}')">Link</button>`;
        if (l) {
            const handle = esc(l.name ? (p.site ? l.name : '@' + l.name) : 'linked');
            const unlink = `<button class="btn" type="button" aria-label="Unlink ${name}" onclick="clUnlink('${id}')">Unlink</button>`;
            if (!l.lapsed) { who = `${handle} · checked`; act = unlink; } else {
                // Only the person sees a lapsed link; everybody else no longer does (server/auth/routes.js card, /@name).
                who = `${handle} · ${l.lapsed === 'changed' ? 'that name is someone else’s now, check again' : 'no longer there'} · hidden from others`;
                act = `<span class="cl-row-acts"><button class="btn" type="button" aria-label="Check ${name} again" onclick="clOpen('${id}', true)">Check again</button>${unlink}</span>`;
            }
        }
        return `<div class="linked-item signin-method code-place${l && l.lapsed ? ' is-lapsed' : ''}" data-place="${id}" data-keys="${esc(clAsk(p).keys || '')}">
            <span class="svc-icon">${clGlyph(p.mark)}</span>
            <div class="svc-text"><div class="svc-name">${name}</div><div class="svc-user">${who}</div></div>
            ${act}</div>`;
    }).join('');
    clShowBox(_clPlaces.length > 0);
    lsFilter();
}

// One search over every place in Linked Services: a group with nothing left hides, and "no place" says so.
function lsFilter() {
    const input = document.getElementById('ls-search');
    const q = (input ? input.value : '').trim().toLowerCase();
    let shown = 0;
    for (const group of ['ls-signin', 'connected-accounts']) {
        const box = document.getElementById(group);
        if (!box) continue;
        const rows = box.querySelectorAll('.signin-method');
        let here = 0;
        rows.forEach((r) => {
            const name = ((r.querySelector('.svc-name') || {}).textContent || '') + ' ' + (r.dataset.keys || '') + ' ' + (r.dataset.place || r.dataset.provider || '');
            r.hidden = !!q && !name.toLowerCase().includes(q);
            if (!r.hidden) here++;
        });
        box.classList.toggle('ls-empty', !!q && !here);
        shown += here;
    }
    const none = document.getElementById('ls-none');
    if (none) none.hidden = !q || shown > 0;
}

function clOpen(id, again = false) {
    const p = _clPlaces.find((x) => x.id === id);
    const sheet = document.getElementById('cl-sheet');
    if (!p || !sheet) return;
    const link = _clLinks.find((x) => x.place === id);
    _cl = { place: p, code: null };
    const ask = clAsk(p);
    document.getElementById('cl-title').textContent = again ? `Check ${p.name} again` : `Link ${clName(p)}`;
    document.getElementById('cl-profile-label').textContent = ask.label;
    document.getElementById('cl-hint').textContent = ask.hint;
    const input = document.getElementById('cl-profile');
    input.value = again && link ? (link.url || '') : '';
    input.setAttribute('inputmode', p.site ? 'url' : 'text');
    clStep(1);
    if (!sheet.open) sheet.showModal();
    input.focus({ preventScroll: true });
}

function clClose() {
    const sheet = document.getElementById('cl-sheet');
    if (sheet && sheet.open) sheet.close();
    _cl = null;
}

function clStep(n) {
    for (const i of [1, 2, 3]) document.getElementById('cl-panel-' + i).hidden = i !== n;
    document.querySelectorAll('#cl-sheet .cl-steps li').forEach((li) => {
        const at = Number(li.dataset.step);
        if (at === n) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
        li.classList.toggle('is-done', at < n);
    });
    clSay('');
    const focus = n === 1 ? 'cl-profile' : n === 2 ? 'cl-copy' : 'cl-check';
    if (document.getElementById('cl-sheet').open) document.getElementById(focus).focus({ preventScroll: true });
}

function clSay(text) {
    const msg = document.getElementById('cl-msg');
    msg.textContent = text;
    msg.hidden = !text;
}

async function clGetCode(ev) {
    if (ev) ev.preventDefault();
    if (!_cl) return;
    const p = _cl.place, btn = document.getElementById('cl-get');
    const profile = document.getElementById('cl-profile').value.trim();
    if (!profile) return clSay(`${clAsk(p).label} first. ${clAsk(p).hint}`);
    btn.disabled = true;
    try {
        const out = await apiFetch('/api/v1/me/code-links/' + encodeURIComponent(p.id) + '/code', { method: 'POST', body: JSON.stringify({ profile }) });
        _cl.code = out.code;
        _cl.profile = profile;
        document.getElementById('cl-code').textContent = out.code;
        let site = '';
        try { site = new URL(out.profile).origin; } catch { /* the server always sends an https address */ }
        document.getElementById('cl-where').textContent = p.site
            ? `Put this code in a file at ${site}/.well-known/openvibe.txt.`
            : `Put this code in ${clAsk(p).where}, and save.`;
        const until = new Date(out.expires_at);
        document.getElementById('cl-expires').textContent = `It works once, until ${until.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. Once linked, you can take it off.`;
        const open = document.getElementById('cl-open');
        open.href = /^https:\/\//.test(out.profile || '') ? out.profile : '#';
        open.textContent = p.site ? 'Open your website' : 'Open your profile';
        document.getElementById('cl-copy').textContent = 'Copy';
        clStep(2);
    } catch (err) {
        const why = clWhy(err, p);
        clSay(why.text);
    } finally { btn.disabled = false; }
}

async function clCopy() {
    if (!_cl || !_cl.code) return;
    const btn = document.getElementById('cl-copy');
    try {
        await navigator.clipboard.writeText(_cl.code);
        btn.textContent = 'Copied';
    } catch {
        // No clipboard here (an old browser, or it was refused): the code is selected for a long press or Ctrl+C.
        const range = document.createRange();
        range.selectNodeContents(document.getElementById('cl-code'));
        const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
        clSay('Copying did not work here. The code is selected: copy it yourself.');
    }
}

async function clCheck() {
    if (!_cl) return;
    const p = _cl.place, btn = document.getElementById('cl-check');
    btn.disabled = true;
    clSay('');
    try {
        await apiFetch('/api/v1/me/code-links/' + encodeURIComponent(p.id) + '/check', { method: 'POST', body: JSON.stringify({ profile: _cl.profile }) });
        clClose();
        toast(`Linked. It shows on your profile with “Checked”. You can take the code off ${p.site ? 'your website' : p.name} now.`, 'success');
        loadCodePlaces();
    } catch (err) {
        const why = clWhy(err, p);
        if (why.step && why.step !== 3) clStep(why.step);
        clSay(why.text);
    } finally { btn.disabled = false; }
}

async function clUnlink(id) {
    const p = _clPlaces.find((x) => x.id === id);
    if (!p || !confirm(`Unlink ${clName(p)}? It comes off your profile. You can link it again any time.`)) return;
    try {
        const out = await apiFetch('/api/v1/me/code-links/' + encodeURIComponent(id), { method: 'DELETE' });
        toast(out.unlinked ? 'Unlinked.' : 'That was not linked.', 'success');
    } catch (err) { toast(err.message || 'Could not unlink it. Try again.', 'error'); }
    loadCodePlaces();
}

if (typeof document !== 'undefined' && document.getElementById('cl-sheet')) {
    document.getElementById('cl-sheet').addEventListener('close', () => { _cl = null; });
}
