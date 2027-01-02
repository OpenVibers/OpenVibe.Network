/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — openvibe.my's top card (ask 152 §1): the same person the bar shows, on every tab.
   Your picture (the bar's: your own, else the drawing your name makes), name, @name, role, your standing as one chip,
   your status; one line of counts (followers, following: only numbers that are there and not 0); your two balances and
   Wallet; up to six of your items (worn first, then newest, "+12" on the last), each opening your inventory.
   Reads: the follower count is public (GET /api/v1/follows/channel/<you>); your items and what you wear come through
   Network's own relay of OpenVibe.Inventory (/api/frame/wallet/…), the reads the wallet sheet makes. Following comes from
   today.js's live-follows answer and the standing chip from standing.js's answer: no request of their own.
   Classic script: my/core.js's apiFetch and MY_HOST. No ES modules.
   ═══════════════════════════════════════════════════════════════ */
const ME_TILES = 6;
const ME_MEDIA = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
const ME_SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const meNums = { followers: null, following: null };
let meFor = null;

function meEl(tag, cls, text, attrs) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    for (const k in attrs || {}) n.setAttribute(k, attrs[k]);
    return n;
}
const meInventoryUrl = () => (typeof MY_HOST !== 'undefined' && MY_HOST ? '/inventory' : 'https://openvibe.my/inventory');
const mePublicUrl = (user) => `https://openvibe.network/@${encodeURIComponent(String(user.username || '').toLowerCase())}`;

/** The picture, as the bar draws it: your own, else (or when it breaks) your name's drawing (OV.face), else the letter. */
function meFace(img, user) {
    const letter = typeof avatarPlaceholder === 'function' ? avatarPlaceholder(user, 96) : '';
    const face = (broken) => { try { return !!(globalThis.OV && typeof globalThis.OV.face === 'function' && globalThis.OV.face(img, user, 72, broken)); } catch { return false; } };
    // A drawing asked for earlier (a picture since taken out) never lands on the new picture: faces.js checks this mark.
    img.removeAttribute('data-ov-face');
    img.removeAttribute('data-ov-face-drawn');
    img.onerror = () => { img.onerror = null; img.src = letter; face(true); };
    img.src = user.avatar_url || letter;
    if (!user.avatar_url) face(false);
}

/** One line of counts, each a link; a count that is 0 or not known is left out, and so is the line. */
function meDrawNums() {
    const line = document.getElementById('me-nums');
    if (!line) return;
    const user = typeof currentUser !== 'undefined' ? currentUser : null;
    const out = [];
    const add = (n, one, many, href) => {
        if (!(Number.isInteger(n) && n > 0)) return;
        const a = meEl('a', 'me-num', null, { href });
        a.append(meEl('b', '', n.toLocaleString()), ` ${n === 1 ? one : many}`);
        out.push(a);
    };
    if (user && user.username && !user.is_anon) add(meNums.followers, 'follower', 'followers', mePublicUrl(user));
    add(meNums.following, 'following', 'following', '#td-now');
    line.replaceChildren(...out);
    line.hidden = out.length === 0;
}

/** today.js hands over its live-follows answer: how many you follow. */
function meFollowing(live) {
    meNums.following = live && Number.isInteger(live.following) ? live.following : null;
    meDrawNums();
}

/** standing.js hands over its answer: the level your session carries (else the new one) as one chip. */
function meStanding(doc) {
    const chip = document.getElementById('me-standing');
    if (!chip) return;
    const v = doc && typeof stView === 'function' ? stView(doc) : null;
    const level = v && (v.inForce || v.now);
    chip.hidden = !level;
    if (!level) return;
    // "New" alone beside a name reads as a badge for something new: that level says "New member"; the others their own word.
    const word = level.name === 'New' ? 'New member' : level.name;
    if (typeof myRowState === 'function') myRowState('standing', `Standing: ${word}`);
    chip.textContent = word;
    chip.setAttribute('aria-label', `Your standing: ${word}`);
}

/** Your items, worn ones first, then newest: [{ name, art, worn }]. */
function meWornFirst(inv, equipped) {
    const defs = (inv && inv.definitions) || {};
    const worn = new Set(Object.values((equipped && equipped.slots) || {}).map((s) => s && s.instance_id).filter(Boolean));
    return ((inv && Array.isArray(inv.instances)) ? inv.instances : [])
        .filter((i) => i && i.state === 'owned' && defs[i.definition_id])
        .map((i) => ({ id: i.id, name: String(defs[i.definition_id].name || 'Item'), art: defs[i.definition_id].art || {}, worn: worn.has(i.id), at: String(i.acquired_at || '') }))
        .sort((a, b) => (b.worn - a.worn) || b.at.localeCompare(a.at));
}

/** One tile: the item's picture (OpenVibe.Media) over its emoji, else its emoji, else its name's first letter in its effect. */
function meTile(item, href) {
    const a = meEl('a', 'me-tile', null, { href, title: item.worn ? `${item.name} (worn)` : item.name, 'aria-label': item.worn ? `${item.name}, worn` : item.name });
    if (item.worn) a.classList.add('is-worn');
    const art = item.art;
    const emoji = typeof art.emoji === 'string' && art.emoji ? art.emoji.slice(0, 12) : '';
    const fx = !emoji && /^name-fx-[a-z0-9-]{1,40}$/.test(String(art.token || '')) ? ` ov-fx ${art.token}` : '';
    a.append(meEl('span', `me-tile-e${fx}`, emoji || item.name.charAt(0).toUpperCase()));
    if (ME_MEDIA.test(String(art.media_id || ''))) {
        // Media's 96 px raster, as the wallet sheet draws it (openvibe-shared ov-wallet.js); until it is here, the emoji.
        const img = meEl('img', '', null, { src: `https://openvibe.media/o/${art.media_id}?w=96`, alt: '', width: '36', height: '36', decoding: 'async' });
        img.onload = () => img.classList.add('is-in');
        img.onerror = () => img.remove();
        a.append(img);
    }
    return a;
}

/** What you wear: up to six tiles, the last saying how many more; empty and failed are one quiet line. */
function meDrawWear(items) {
    const box = document.getElementById('me-wear');
    if (!box) return;
    box.removeAttribute('aria-busy');
    const href = meInventoryUrl();
    if (!Array.isArray(items) || !items.length) {
        const p = meEl('p', 'me-wear-none', items ? 'Nothing yet' : 'Your items did not load');
        p.append(' · ', meEl('a', '', 'See items', { href }));
        box.replaceChildren(p);
        return;
    }
    const shown = items.slice(0, ME_TILES);
    const tiles = shown.map((it) => meTile(it, href));
    const more = items.length - shown.length;
    if (more > 0) {
        const last = tiles[tiles.length - 1];
        last.append(meEl('b', 'me-tile-more', `+${more}`));
        last.setAttribute('aria-label', `${last.getAttribute('aria-label')}, and ${more} more`);
    }
    box.replaceChildren(...tiles);
}

/** The card for this person: drawn by renderHeader, its reads asked once per account. */
function meCard(user) {
    if (!user || (document.body && document.body.classList.contains('link-hub'))) return;
    const img = document.getElementById('user-avatar');
    if (img) meFace(img, user);
    const pub = document.getElementById('me-public');
    if (pub && user.username && !user.is_anon) pub.href = mePublicUrl(user);
    meDrawNums();
    if (user.is_anon || meFor === String(user.id)) return;
    meFor = String(user.id);
    const subject = String(user.subject_id || '');
    if (!ME_SUBJECT.test(subject)) { meDrawWear(null); return; }
    const quiet = (p) => p.catch(() => null);
    quiet(apiFetch(`/api/v1/follows/channel/${subject}`)).then((doc) => {
        meNums.followers = doc && Number.isInteger(doc.followers) ? doc.followers : null;
        meDrawNums();
    });
    Promise.all([apiFetch('/api/frame/wallet/api/v1/me/items?limit=100'), quiet(apiFetch(`/api/frame/wallet/api/v1/people/${subject}/equipped`))])
        .then(([inv, eq]) => meDrawWear(meWornFirst(inv, eq)), () => meDrawWear(null));
}
