/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — account hub (/my): themes, the theme customizer and theme submissions.
   Split out of my.html. Classic scripts, global scope: they rely on
   my/core.js's helpers (apiFetch, getAuthToken, showSection, API) and on
   my/boot.js (loaded last), which starts the page. No ES modules.
   ═══════════════════════════════════════════════════════════════ */
function avatarPlaceholder(user, size = 96) {
    const label = (user?.display_name || user?.username || 'H').trim();
    const initial = label.charAt(0).toUpperCase() || 'H';
    const bg = user?.profile_color || '#8b5cf6';
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><rect width="100%" height="100%" rx="${Math.round(size / 2)}" fill="${bg}"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" font-family="Inter, Arial, sans-serif" font-size="${Math.round(size * 0.42)}" font-weight="700" fill="#fff">${initial}</text></svg>`;
    return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
}

function avatarSrc(user, size = 96) {
    return user?.avatar_url || avatarPlaceholder(user, size);
}

function themePreviewColors(theme) {
    const vars = theme?.variables || {};
    const preview = Array.isArray(theme?.preview_colors) && theme.preview_colors.length
        ? theme.preview_colors
        : [vars['--bg-primary'], vars['--accent'], vars['--bg-card']].filter(Boolean);
    return [preview[0] || '#202331', preview[1] || '#8b5cf6', preview[2] || '#181a24'];
}

function applyThemeToPage(theme) {
    const vars = theme?.variables || {};
    // The shared loader applies every token (the canvas behind the page, --on-accent, the browser UI);
    // this page's own short names follow below.
    if (typeof OpenVibeThemeLoader !== 'undefined' && OpenVibeThemeLoader.applyVars) OpenVibeThemeLoader.applyVars(vars);
    Object.entries(LOCAL_THEME_MAP).forEach(([localVar, themeVar]) => {
        const value = vars[themeVar];
        if (value) document.documentElement.style.setProperty(localVar, value);
    });
}

function updateThemeSummary(theme) {
    const currentName = document.getElementById('theme-current-name');
    const swatches = document.querySelectorAll('#theme-current-swatch span');
    if (!currentName || swatches.length < 3) return;
    currentName.textContent = theme?.name || 'Vibe';
    if (typeof myRowState === 'function' && !(typeof isAnonSession === 'function' && isAnonSession())) myRowState('themes', `Theme: ${theme?.name || 'Vibe'}`);
    themePreviewColors(theme).forEach((color, index) => {
        if (swatches[index]) swatches[index].style.background = color;
    });
}

// ── Seasonal themes (openvibe-shared theme-loader Seasons) ──────────────────────
// During a season its theme (Pumpkin Night in October, Frost in December) stands in for the default theme unless the
// person turns seasonal themes off; the switch is the `seasonal` display preference, saved to the account.
const SEASON_MONTHS = { halloween: 'October', winter: 'December' };
/** The theme the Shared loader is previewing on this page (its "Trying …" bar), or null. */
function themeBeingTried() {
    try { return (typeof OpenVibeThemeLoader !== 'undefined' && OpenVibeThemeLoader.try && OpenVibeThemeLoader.try.current()) || null; } catch { return null; }
}

function seasonLoader() { return (typeof OpenVibeThemeLoader !== 'undefined' && OpenVibeThemeLoader.seasons && OpenVibeThemeLoader.display) ? OpenVibeThemeLoader : null; }
function renderSeason() {
    const box = document.getElementById('theme-season');
    const L = seasonLoader();
    const now = L && L.seasons.now();
    if (!box) return;
    if (!now) { box.hidden = true; return; }
    const on = L.display.get().seasonal !== 'off';
    const showing = !!L.seasons.showing();
    const theme = availableThemes.find((t) => t.id === now.theme);
    box.hidden = false;
    box.innerHTML = '';
    const text = document.createElement('div');
    const h = document.createElement('strong');
    h.textContent = `${now.name}: ${theme ? theme.name : 'a seasonal theme'} is ${showing ? 'on' : on ? 'on for the default theme' : 'off'}`;
    const p = document.createElement('p');
    p.textContent = showing
        ? `Through ${SEASON_MONTHS[now.id] || 'the season'}, every OpenVibe site wears it in place of the default theme. Turn it off for your normal theme.`
        : on ? 'It shows when your theme is the default (Vibe). Your own theme stays as you picked it.'
            : 'You see your normal theme. Turn seasonal themes back on to see the season\'s theme on the default.';
    text.append(h, p);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn ${on ? 'btn-outline' : 'btn-primary'}`;
    btn.textContent = on ? 'Turn seasonal themes off' : 'Turn seasonal themes on';
    btn.addEventListener('click', () => { L.display.set({ seasonal: on ? 'off' : 'on' }); renderSeason(); });
    box.append(text, btn);
}
window.addEventListener('ov:season', () => renderSeason());

let themeKind = '';   // which themes the list shows: 'dark', 'light' or 'all'
function renderThemes() {
    renderSeason();
    const grid = document.getElementById('theme-grid');
    if (!grid) return;
    if (!availableThemes.length) {
        grid.innerHTML = '<div class="theme-empty">No themes available right now.</div>';
        return;
    }
    // Small swatches to tap, three beside each other on a phone: 55 cards with a button each were 13,000 px of scrolling.
    const isActive = (theme) => String(theme.id) === String(activeThemeId) || String(theme.slug) === String(activeThemeId);
    const mode = (theme) => (theme.mode === 'light' ? 'light' : 'dark');
    const mine = availableThemes.find(isActive);
    if (!themeKind) themeKind = mine ? mode(mine) : 'dark';   // opens on the kind you wear
    const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.themeId || document.activeElement.dataset.themeKind : '';
    const kinds = document.getElementById('theme-kinds');
    if (kinds) {
        kinds.hidden = false;
        kinds.replaceChildren(...[['dark', 'Dark'], ['light', 'Light'], ['all', 'All']].map(([id, word]) => {
            const b = document.createElement('button');
            b.type = 'button'; b.className = 'theme-kind'; b.dataset.themeKind = id;
            b.setAttribute('aria-pressed', String(themeKind === id));
            const n = document.createElement('small');
            n.textContent = String(id === 'all' ? availableThemes.length : availableThemes.filter((t) => mode(t) === id).length);
            b.append(word + ' ', n);
            b.addEventListener('click', () => { themeKind = id; renderThemes(); });
            return b;
        }));
    }
    grid.replaceChildren(...availableThemes.filter((t) => themeKind === 'all' || mode(t) === themeKind).map((theme) => {
        const [bg1, accent, bg2] = themePreviewColors(theme), on = isActive(theme), v = theme.variables || {};
        const tile = document.createElement('button');
        tile.type = 'button'; tile.className = 'theme-tile'; tile.dataset.themeId = theme.id;
        tile.setAttribute('aria-pressed', String(on));
        if (theme.description) tile.title = theme.description;
        const look = document.createElement('span');
        look.className = 'theme-look'; look.setAttribute('aria-hidden', 'true');
        for (const [name, value] of [['--theme-bg-1', bg1], ['--theme-bg-2', bg2], ['--theme-accent', accent], ['--theme-text', v['--text-primary'] || (mode(theme) === 'light' ? '#1b1b1f' : '#f2f2f5')]]) look.style.setProperty(name, value);
        const letters = document.createElement('b');
        letters.textContent = 'Aa';
        look.append(letters, document.createElement('i'));
        const name = document.createElement('span');
        name.className = 'theme-name'; name.textContent = theme.name;
        tile.append(look, name);
        if ((theme.tags || []).includes('seasonal')) { const s = document.createElement('small'); s.textContent = 'Seasonal'; tile.append(s); }
        tile.addEventListener('click', () => setTheme(theme.id));
        return tile;
    }));
    if (focused) [...document.querySelectorAll('#theme-grid .theme-tile, #theme-kinds .theme-kind')].find((b) => b.dataset.themeId === focused || b.dataset.themeKind === focused)?.focus({ preventScroll: true });
    updateThemeSummary(availableThemes.find((theme) => String(theme.id) === String(activeThemeId) || String(theme.slug) === String(activeThemeId)) || availableThemes[0]);
}

// At first paint only the account's own look: its choice and that one theme, for the page's colours and Look's row line.
// The list of every theme (up to 100) waits until Look first opens (loadThemeList, from my/core.js showSection).
async function loadThemes() {
    const grid = document.getElementById('theme-grid');
    if (!grid) return;
    try {
        const activeData = await apiFetch('/api/themes/me/active');
        activeThemeId = activeData.theme_id || 'vibe';
        activeCustomVars = (activeData.custom_variables && typeof activeData.custom_variables === 'object') ? activeData.custom_variables : {};
        const same = (theme) => theme && (String(theme.id) === String(activeThemeId) || String(theme.slug) === String(activeThemeId));
        let activeTheme = availableThemes.find(same);
        if (!activeTheme) {
            try { activeTheme = (await apiFetch('/api/themes/' + encodeURIComponent(activeThemeId))).theme || null; } catch { activeTheme = null; }
        }
        activeThemeVars = (activeTheme && activeTheme.variables) || {};
        const seasonShowing = seasonLoader() && seasonLoader().seasons.showing() && String(activeThemeId) === 'vibe';
        // A theme being tried (?ov-try=, the bar's Use it / Stop) keeps the page until it is used or stopped (12-13,
        // Codex's UI note #748: signed in, the bar said Trying Cloud while My painted the saved dark theme over it).
        const trying = themeBeingTried();
        if (activeTheme && !seasonShowing && !trying) applyThemeToPage(activeTheme);
        if (Object.keys(activeCustomVars).length && !trying) applyThemeToPage({ variables: Object.assign({}, activeThemeVars, activeCustomVars) });
        // The list came first (the address opened Look): draw it again with the account's theme marked.
        if (availableThemes.length) renderThemes(); else if (activeTheme) updateThemeSummary(activeTheme);
        renderThemeCustomizer();
    } catch (err) {
        console.error('Failed to load themes:', err);
        grid.innerHTML = '<div class="theme-empty">Unable to load themes right now.</div>';
    }
}

// Every theme, once, when Look first opens (an anon's too: the list is public). A failed read says so, and opening Look
// again asks again.
let themeListRead = null;
function loadThemeList() {
    const grid = document.getElementById('theme-grid');
    if (!grid || themeListRead) return themeListRead || Promise.resolve();
    if (typeof isAnonSession === 'function' && isAnonSession() && typeof OpenVibeThemeLoader !== 'undefined' && OpenVibeThemeLoader.getCurrent) activeThemeId = OpenVibeThemeLoader.getCurrent();
    themeListRead = apiFetch('/api/themes?limit=100').then((data) => {
        availableThemes = data.themes || [];
        renderThemes();
    }).catch((err) => {
        console.error('Failed to load themes:', err);
        themeListRead = null;
        grid.innerHTML = '<div class="theme-empty">Unable to load themes right now.</div>';
    });
    return themeListRead;
}

async function setTheme(themeId) {
    try {
        // An anon has no account to keep it: the look stays in this browser (below), as the bar's picker keeps it.
        const anon = typeof isAnonSession === 'function' && isAnonSession();
        if (!anon) await apiFetch('/api/themes/me', { method: 'PUT', body: JSON.stringify({ theme_id: themeId }) });
        activeThemeId = themeId;
        activeCustomVars = {}; // picking a preset clears custom overrides
        const activeTheme = availableThemes.find((theme) => String(theme.id) === String(themeId) || String(theme.slug) === String(themeId));
        if (activeTheme) {
            activeThemeVars = activeTheme.variables || {};
            renderThemeCustomizer();
            applyThemeToPage(activeTheme);
            localStorage.setItem('ov_theme', JSON.stringify({ id: activeTheme.id, slug: activeTheme.slug, name: activeTheme.name, variables: activeTheme.variables || {} }));
            // Sync theme choice via cookie + OpenVibeThemeLoader (host-only cookie here)
            if (typeof OpenVibeThemeLoader !== 'undefined') OpenVibeThemeLoader.save(activeTheme.slug || activeTheme.id, activeTheme.variables, anon ? { sync: false } : undefined);
            else document.cookie = `ov_theme_id=${encodeURIComponent(activeTheme.slug || activeTheme.id)};path=/;max-age=${365*24*60*60};SameSite=Lax${location.protocol === 'https:' ? ';Secure' : ''}`;
        }
        renderThemes();
    } catch (err) {
        alert('Error: ' + err.message);
    }
}

// ── Custom color editor ──────────────────────────────────────
let activeCustomVars = {};
let activeThemeVars = {};
const THEME_EDITABLE = [
    ['--bg-primary', 'Background'], ['--bg-secondary', 'Surface'], ['--bg-card', 'Card'],
    ['--bg-hover', 'Hover'], ['--accent', 'Accent'], ['--accent-light', 'Accent light'],
    ['--text-primary', 'Text'], ['--text-secondary', 'Muted text'], ['--border', 'Border'],
];
function _hexOrDefault(v) {
    if (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim())) return v.trim();
    if (typeof v === 'string' && /^#[0-9a-fA-F]{3}$/.test(v.trim())) {
        const h = v.trim().slice(1); return '#' + h.split('').map(c => c + c).join('');
    }
    return '#888888';
}
function renderThemeCustomizer() {
    const grid = document.getElementById('theme-custom-grid');
    if (!grid) return;
    grid.innerHTML = THEME_EDITABLE.map(([varName, label]) => {
        const val = _hexOrDefault(activeCustomVars[varName] || activeThemeVars[varName]);
        return `<label class="theme-custom-row">
            <input type="color" value="${val}" data-var="${varName}" oninput="_onCustomColorInput(this)">
            <span>${label}</span>
        </label>`;
    }).join('');
}
function toggleThemeCustomizer() {
    const box = document.getElementById('theme-customizer');
    const btn = document.getElementById('theme-custom-toggle');
    if (!box) return;
    const show = box.style.display === 'none';
    box.style.display = show ? '' : 'none';
    if (btn) btn.innerHTML = show ? '<i class="fa-solid fa-chevron-up"></i> Hide' : '<i class="fa-solid fa-pen"></i> Customize';
    if (show) renderThemeCustomizer();
}
function _onCustomColorInput(input) {
    const v = input.getAttribute('data-var');
    activeCustomVars[v] = input.value;
    // Live preview on this page.
    applyThemeToPage({ variables: Object.assign({}, activeThemeVars, activeCustomVars) });
}
async function saveCustomColors(btn) {
    if (btn) btn.disabled = true;
    try {
        await apiFetch('/api/themes/me', { method: 'PUT', body: JSON.stringify({ theme_id: activeThemeId, custom_variables: activeCustomVars }) });
        const merged = Object.assign({}, activeThemeVars, activeCustomVars);
        try { localStorage.setItem('ov_theme', JSON.stringify({ id: activeThemeId, variables: merged })); } catch {}
        if (typeof OpenVibeThemeLoader !== 'undefined') OpenVibeThemeLoader.save(activeThemeId, merged);
        alert('Custom theme saved — it will sync across the network.');
    } catch (err) { alert('Error: ' + err.message); }
    finally { if (btn) btn.disabled = false; }
}
// ── Share a theme (export, import, submit for review; WS-E task 2) ──
async function exportActiveTheme(btn) {
    if (btn) btn.disabled = true;
    try {
        const res = await fetch(API + '/api/themes/' + encodeURIComponent(activeThemeId) + '/export', { credentials: API_CREDENTIALS });
        if (!res.ok) throw new Error('This theme cannot be exported');
        const file = await res.json();
        if (activeCustomVars && Object.keys(activeCustomVars).length) file.variables = Object.assign({}, file.variables, activeCustomVars);
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }));
        a.download = (file.slug || 'theme') + '.openvibe-theme.json';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (err) { alert('Error: ' + err.message); }
    finally { if (btn) btn.disabled = false; }
}
async function importThemeFile(input) {
    const f = input.files && input.files[0];
    input.value = '';
    if (!f) return;
    try {
        const file = JSON.parse(await f.text());
        const out = await apiFetch('/api/themes/import', { method: 'POST', body: JSON.stringify(file) });
        alert('Imported "' + out.theme.name + '". It is waiting for review; you can use it now from your submissions.');
        loadThemeSubmissions();
    } catch (err) { alert('Import failed: ' + err.message); }
}
async function submitMyTheme(ev) {
    ev.preventDefault();
    const name = document.getElementById('theme-submit-name').value.trim();
    const slug = document.getElementById('theme-submit-slug').value.trim();
    const variables = Object.assign({}, activeThemeVars, activeCustomVars);
    try {
        await apiFetch('/api/themes', { method: 'POST', body: JSON.stringify({ name, slug, variables, mode: document.documentElement.dataset.mode === 'light' ? 'light' : 'dark' }) });
        ev.target.reset();
        loadThemeSubmissions();
    } catch (err) { alert('Not submitted: ' + err.message); }
}
async function loadThemeSubmissions() {
    const box = document.getElementById('theme-submissions');
    if (!box) return;
    let list = [];
    try { list = (await apiFetch('/api/themes/me/submissions')).themes || []; } catch { return; }
    box.replaceChildren();
    if (!list.length) return;
    const h = document.createElement('div');
    h.textContent = 'Your submissions';
    h.style.cssText = 'font-weight:600;margin-bottom:6px';
    box.appendChild(h);
    const labels = { pending: 'Waiting for review', approved: 'Approved', rejected: 'Not accepted' };
    for (const t of list) {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:6px 0;border-top:1px solid var(--border)';
        const n = document.createElement('strong'); n.textContent = t.name;
        const st = document.createElement('span'); st.textContent = labels[t.review_status] || t.review_status;
        st.style.cssText = 'font-size:0.8rem;color:var(--text-secondary)';
        row.append(n, st);
        if (t.review_note) { const note = document.createElement('span'); note.textContent = '— ' + t.review_note; note.style.cssText = 'font-size:0.8rem;color:var(--text-muted)'; row.appendChild(note); }
        if (t.review_status !== 'rejected') {
            const use = document.createElement('button'); use.type = 'button'; use.className = 'btn btn-outline'; use.textContent = 'Use';
            use.onclick = async () => { try { await apiFetch('/api/themes/me', { method: 'PUT', body: JSON.stringify({ theme_id: t.id }) }); location.reload(); } catch (err) { alert('Error: ' + err.message); } };
            row.appendChild(use);
        }
        box.appendChild(row);
    }
}
async function resetCustomColors(btn) {
    if (btn) btn.disabled = true;
    try {
        await apiFetch('/api/themes/me', { method: 'PUT', body: JSON.stringify({ theme_id: activeThemeId, custom_variables: null }) });
        activeCustomVars = {};
        applyThemeToPage({ variables: activeThemeVars });
        renderThemeCustomizer();
    } catch (err) { alert('Error: ' + err.message); }
    finally { if (btn) btn.disabled = false; }
}
