'use strict';
(() => {
    const form = document.querySelector('[data-egress-settings]');
    if (!form) return;
    const status = form.querySelector('[data-egress-status]');
    const url = '/api/v1/me/nodes/egress';
    let loaded = false;
    // The line under the switch says what the switch does now, On or Off (12-13: it always read "Off: …" while it was on).
    const now = form.querySelector('[data-egress-now]');
    const sayNow = () => {
        if (now) now.textContent = form.elements.enabled.checked
            ? 'On: while this computer is on, your agents browse from its internet.'
            : "Off: your agents always use OpenVibe's address.";
    };
    form.elements.enabled.addEventListener('change', sayNow);

    // 12-19 (the owner: "add opposite … sites should use yours or specific machine"): one list of site rules, each site
    // with its own way out: OpenVibe's address, your address (whichever of your computers is on) or one machine of yours.
    // Picked from the shared dropdown (ov-drop.js, loaded on first use as the navbar does).
    const list = form.querySelector('[data-rules]');
    const pickNew = form.querySelector('[data-pick-new]');
    const pickOffline = form.querySelector('[data-pick-offline]');
    const addButton = form.querySelector('[data-rule-add]');
    const siteInput = form.elements.site || null;
    const glyphs = (() => {
        try { return JSON.parse((typeof document.getElementById === 'function' && document.getElementById('np-glyphs') || {}).textContent || '{}'); } catch { return {}; }
    })();
    let machines = [];
    let rules = [];
    let newVia = 'home';
    const SITE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
    const cleanSite = (v) => String(v || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '');
    const viaName = (via) => via === 'openvibe' ? "OpenVibe's address" : via === 'home' ? 'Your address'
        : ((machines.find((m) => m.id === via) || {}).name || 'One of your machines');
    const viaGlyph = (via) => glyphs[via === 'openvibe' ? 'cloud' : via === 'home' ? 'home' : 'computer'] || '';
    const offlineNames = { openvibe: "Use OpenVibe's address", wait: 'Wait for my computer' };

    function loadDrop() {
        if (window.OVDrop) return Promise.resolve(window.OVDrop);
        return new Promise((resolve) => {
            let tag = document.getElementById('ov-drop-loader');
            if (!tag) {
                tag = document.createElement('script');
                tag.id = 'ov-drop-loader'; tag.src = '/shared/ov-drop.js'; tag.async = true;
                document.head.appendChild(tag);
            }
            tag.addEventListener('load', () => resolve(window.OVDrop), { once: true });
            setTimeout(() => resolve(window.OVDrop), 3000);
        });
    }
    function choose(anchor, items, label) {
        loadDrop().then((drop) => { if (drop) drop.open(anchor, items, { label, minWidth: 240 }); });
    }
    const viaItems = (current, onPick) => [
        { label: 'Your address', sub: 'Whichever of your computers is on', icon: glyphs.home, current: current === 'home', onClick: () => onPick('home') },
        ...machines.map((m) => ({ label: m.name, sub: m.online ? 'Online now' : 'Offline right now', icon: glyphs.computer, current: current === m.id, onClick: () => onPick(m.id) })),
        null,
        { label: "OpenVibe's address", sub: 'Never your home internet', icon: glyphs.cloud, current: current === 'openvibe', onClick: () => onPick('openvibe') },
    ];
    function setPickLabel(button, text, via) {
        const label = button && button.querySelector('[data-pick-label]');
        if (label) label.textContent = text;
        if (button && via) button.dataset.via = via === 'openvibe' || via === 'home' ? via : 'machine';
    }

    function row(rule) {
        const li = document.createElement('li');
        li.className = 'np-rule';
        const ic = document.createElement('span'); ic.className = 'np-rule-ic'; ic.innerHTML = glyphs.globe || '';
        const name = document.createElement('span'); name.className = 'np-rule-site'; name.textContent = rule.site;
        const pick = document.createElement('button');
        pick.type = 'button'; pick.className = 'np-pick np-pick--via'; pick.setAttribute('aria-haspopup', 'menu');
        pick.setAttribute('aria-label', `Which way ${rule.site} goes: ${viaName(rule.via)}`);
        pick.innerHTML = `<span class="np-pick-ic">${viaGlyph(rule.via)}</span><span data-pick-label></span>${glyphs.chevron || ''}`;
        setPickLabel(pick, viaName(rule.via), rule.via);
        pick.addEventListener('click', () => choose(pick, viaItems(rule.via, (via) => { rule.via = via; render(); }), `Which way ${rule.site} goes`));
        const remove = document.createElement('button');
        remove.type = 'button'; remove.className = 'np-icon-b'; remove.setAttribute('aria-label', `Remove ${rule.site}`);
        remove.innerHTML = glyphs.close || '×';
        remove.addEventListener('click', () => { rules = rules.filter((r) => r !== rule); render(); });
        li.append(ic, name, pick, remove);
        return li;
    }
    function render() {
        if (!list) return;
        if (!rules.length) {
            const li = document.createElement('li');
            li.className = 'np-rule-empty';
            li.textContent = 'No site rules yet: every site follows the switch above.';
            list.replaceChildren(li);
            return;
        }
        list.replaceChildren(...rules.map(row));
    }
    function addRule() {
        if (!siteInput) return;
        const site = cleanSite(siteInput.value);
        if (!SITE.test(site)) { if (status) status.textContent = 'Type a site like mybank.com.'; siteInput.focus(); return; }
        const have = rules.find((r) => r.site === site);
        if (have) have.via = newVia; else rules.push({ site, via: newVia });
        siteInput.value = '';
        if (status) status.textContent = '';
        render();
    }
    if (addButton) addButton.addEventListener('click', addRule);
    if (siteInput) siteInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addRule(); } });
    if (pickNew) pickNew.addEventListener('click', () => choose(pickNew, viaItems(newVia, (via) => { newVia = via; setPickLabel(pickNew, viaName(via), via); }), 'Which way the new site goes'));
    if (pickOffline) pickOffline.addEventListener('click', () => choose(pickOffline, Object.entries(offlineNames).map(([value, label]) => ({
        label, icon: value === 'wait' ? glyphs.computer : glyphs.cloud, current: form.elements.offline.value === value,
        onClick: () => { form.elements.offline.value = value; setPickLabel(pickOffline, label); },
    })), 'When my computer is offline'));
    form.querySelectorAll && form.querySelectorAll('[data-step]').forEach((b) => b.addEventListener('click', () => {
        const v = Math.max(0, Math.min(10000, (Number(form.elements.cap.value) || 0) + Number(b.dataset.step)));
        form.elements.cap.value = String(v);
    }));

    fetch(url, { credentials: 'same-origin', cache: 'no-store' }).then(async r => {
        if (!r.ok) throw Error('Sign in to change your browsing settings.');
        const p = await r.json();
        form.elements.enabled.checked = p.egress_via_link;
        form.elements.offline.value = p.offline_choice;
        setPickLabel(pickOffline, offlineNames[p.offline_choice] || offlineNames.openvibe);
        form.elements.cap.value = p.monthly_bytes / 1e9;
        machines = Array.isArray(p.machines) ? p.machines : [];
        rules = [...(p.excluded_sites || []).map((site) => ({ site, via: 'openvibe' })), ...(p.site_routes || []).map((r) => ({ site: r.site, via: r.via }))];
        if (form.elements.sites) form.elements.sites.value = (p.excluded_sites || []).join(', ');
        render();
        sayNow();
        loaded = true;
    }).catch(e => { if (status) status.textContent = e.message; render(); });
    form.addEventListener('submit', async e => {
        e.preventDefault();
        if (!loaded) { status.textContent = 'Sign in to change your browsing settings.'; return; }
        // 12-24: a site in the box that is not a site ("mybank") keeps its warning and saves nothing; it used to send
        // the old rules and say "saved", so the person believed that site had its own rule.
        // What is in the box decides, not what is left once cleaned: "https://" or "/mybank" clean to nothing and are
        // still not a site.
        const typed = siteInput ? String(siteInput.value || '').trim() : '';
        if (typed && !SITE.test(cleanSite(typed))) { addRule(); return; }
        if (typed) addRule();
        const excluded = list ? rules.filter((r) => r.via === 'openvibe').map((r) => r.site)
            : String((form.elements.sites || {}).value || '').split(/[\s,]+/).filter(Boolean);
        try {
            const r = await fetch(url, { method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ egress_via_link: form.elements.enabled.checked, offline_choice: form.elements.offline.value,
                    monthly_bytes: Math.round(Number(form.elements.cap.value) * 1e9), excluded_sites: excluded,
                    site_routes: rules.filter((x) => x.via !== 'openvibe').map((x) => ({ site: x.site, via: x.via })) }) });
            status.textContent = r.ok ? 'Browsing settings saved.' : 'Check the limit and site names, then try again.';
        } catch { status.textContent = 'Your settings could not be saved. Try again.'; }
    });
})();
