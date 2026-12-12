/* ════════════════════════════════════════════════════
   OpenVibe.Network — admin panel: the Hosting tab, live (the owner, 2026-12-12: "Remove and/or rewrite this page based on
   latest info and make it dynamically detect specs … and consider the shared nodes"). Production as measured now
   (GET /api/admin/hosting-plan, server/admin/hosting-plan.js) and the shared nodes with what their Link reported
   (GET /api/v1/machines, Bot's registry through Network's hub). Read again every 30 s while the tab is open.
   Classic script; uses core.js's api() and esc().
   ════════════════════════════════════════════════════ */
let hostingTimer = null;
async function loadHosting() {
    const c = document.getElementById('hosting-content');
    if (!c) return;
    if (!c.dataset.ready) { c.dataset.ready = '1'; c.innerHTML = '<div class="loading">Measuring…</div>'; }
    const [p, m] = await Promise.all([
        api('/api/admin/hosting-plan').catch((err) => ({ error: err.message })),
        api('/api/v1/machines').catch((err) => ({ error: err.message })),
    ]);
    c.innerHTML = renderHosting(p, m);
    const again = c.querySelector('[data-hp-again]');
    if (again) again.addEventListener('click', () => loadHosting());
    clearTimeout(hostingTimer);
    // Only while the tab is the one shown, and the page is in view.
    hostingTimer = setTimeout(() => { const sec = document.getElementById('sec-hosting'); if (sec && sec.offsetParent && !document.hidden) loadHosting(); }, 30000);
}

function renderHosting(p, m) {
    const gb = (b) => (b == null ? '—' : b >= 1e12 ? `${(b / 1e12).toFixed(1)} TB` : `${Math.round(b / 1e9)} GB`);
    const gbMb = (mb) => (mb == null ? '—' : mb >= 1024 ? `${Math.round(mb / 1024)} GB` : `${mb} MB`);
    const ago = (iso) => { const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000); return !Number.isFinite(s) ? '' : s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`; };
    const up = (s) => { const d = Math.floor(s / 86400); return d >= 1 ? `${d} ${d === 1 ? 'day' : 'days'}` : s >= 3600 ? `${Math.floor(s / 3600)} h` : `${Math.floor(s / 60)} min`; };
    const bar = (used, total) => { const pct = total ? Math.max(0, Math.min(100, Math.round((used / total) * 100))) : 0; return `<span class="hp-bar${pct >= 90 ? ' is-bad' : pct >= 75 ? ' is-warn' : ''}" role="img" aria-label="${pct}% used"><span style="width:${pct}%"></span></span>`; };
    const fact = (value, label, note, extra = '') => `<div class="stat-card hp-fact"><b>${esc(value)}</b><span>${esc(label)}</span>${extra}${note ? `<small>${esc(note)}</small>` : ''}</div>`;
    let out = '';
    const pr = p && p.production;
    if (!pr) out += `<p class="hp-note is-bad">Production could not be measured${p && p.error ? `: ${esc(p.error)}` : ''}.</p>`;
    else {
        const memUsed = pr.memory.total - pr.memory.available;
        out += `<div class="hp-headrow"><h3 class="hp-h"><i class="fa-solid fa-server" aria-hidden="true"></i> Production · ${esc(pr.host || '')}</h3>
<button type="button" class="btn btn-sm" data-hp-again><i class="fa-solid fa-rotate" aria-hidden="true"></i> Measure again</button></div>
<p class="hp-lede">Every site, PostgreSQL, Valkey, Media and streaming on one machine. Measured ${esc(ago(pr.measured_at))}; up ${esc(up(pr.uptime_s))}; ${esc(pr.platform || '')}.</p>
${(pr.looks || []).length ? `<ul class="hp-looks">${pr.looks.map((l) => `<li class="is-${esc(l.level)}">${esc(l.text)}</li>`).join('')}</ul>` : '<p class="hp-note is-good">Nothing needs a look.</p>'}
<div class="hp-facts">
${fact(`${pr.cpu.threads || '?'} threads`, 'CPU', `${pr.cpu.model || ''}${pr.cpu.load ? ` · load ${pr.cpu.load.join(' / ')} (1, 5, 15 min)` : ''}`, pr.cpu.threads ? bar(Math.min(pr.cpu.load[1] || 0, pr.cpu.threads), pr.cpu.threads) : '')}
${fact(gb(pr.memory.total), 'Memory', `${gb(pr.memory.available)} available`, bar(memUsed, pr.memory.total))}
${pr.disks.map((d) => fact(gb(d.total), `${d.label} disk`, `${gb(d.free)} free`, bar(d.total - d.free, d.total))).join('')}
${pr.postgres ? fact(gb(pr.postgres.bytes), 'PostgreSQL', pr.postgres.scope === 'all' ? `${pr.postgres.databases} databases` : 'Network\'s own database (no right to size the others)') : ''}
${fact(String(pr.services.length || '—'), 'Services running', pr.services.length ? 'openvibe-* units' : 'systemd was not readable here')}
${pr.gpus.length ? pr.gpus.map((g) => fact(gbMb(g.vram_mb), 'GPU', `${g.name}${g.busy_pct != null ? ` · ${g.busy_pct}% busy` : ''}`)).join('') : ''}
</div>
${pr.services.length ? `<details class="hp-fold"><summary>The ${pr.services.length} services</summary><p class="hp-svcs">${pr.services.map((s) => `<code>${esc(s.replace(/^openvibe-/, ''))}</code>`).join(' ')}</p></details>` : ''}`;
    }
    // The shared nodes: the admin's own machines (ov-node-01 and the rest), as their Link reported them.
    out += '<h3 class="hp-h"><i class="fa-solid fa-network-wired" aria-hidden="true"></i> Shared nodes</h3>';
    const list = m && Array.isArray(m.machines) ? m.machines.filter((x) => !x.revoked_at) : null;
    if (!list) out += `<p class="hp-note">The machines could not be read${m && m.error ? `: ${esc(m.error)}` : ''}.</p>`;
    else if (!list.length) out += '<p class="hp-note">No machines paired yet: pair one on <a href="https://openvibe.link/machines">openvibe.link/machines</a>.</p>';
    else {
        const sorted = list.slice().sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || String(a.name || '').localeCompare(String(b.name || '')));
        out += `<p class="hp-lede">${sorted.filter((x) => x.online).length} of ${sorted.length} online. What each Link last reported; jobs, desks and models go to the ones that offer them.</p><div class="hp-nodes">${sorted.map((x) => {
            const s = x.specs || {};
            const roles = [x.shared_jobs && 'jobs', (x.shared_desks || x.shared_desktops) && 'desks', x.ai_models && 'AI models', x.agent_computer && 'agent computer', x.watch_probe && 'watch probe'].filter(Boolean);
            const gpus = Array.isArray(s.gpus) ? s.gpus : [];
            return `<section class="card hp-node${x.online ? ' is-on' : ''}"><div class="hp-node-head"><span class="hp-dot" aria-hidden="true"></span><b>${esc(x.name || x.id)}</b><span class="hp-node-state">${x.online ? 'online' : 'offline'}</span></div>
<p class="hp-node-words">${esc(x.specs_words || [s.os_name, s.os_version].filter(Boolean).join(' ') || 'No specs reported yet (Link v0.66 or later sends them).')}</p>
<dl class="hp-node-facts">${s.cpu && s.cpu.model ? `<dt>CPU</dt><dd>${esc(s.cpu.model)}${s.cpu.threads ? ` · ${s.cpu.threads} threads` : ''}</dd>` : ''}${s.memory_mb ? `<dt>Memory</dt><dd>${esc(gbMb(s.memory_mb))}</dd>` : ''}${gpus.length ? `<dt>GPU</dt><dd>${gpus.map((g) => `${esc(g.model)}${g.vram_mb ? ` · ${esc(gbMb(g.vram_mb))}` : ''}`).join('<br>')}</dd>` : ''}${s.disk_total_gb ? `<dt>Disk</dt><dd>${esc(Math.round(s.disk_free_gb || 0))} of ${esc(Math.round(s.disk_total_gb))} GB free</dd>` : ''}<dt>Offers</dt><dd>${roles.length ? esc(roles.join(', ')) : 'nothing shared'}</dd></dl>
${x.specs_at ? `<p class="hp-node-at">Specs from ${esc(ago(x.specs_at))}</p>` : ''}</section>`;
        }).join('')}</div>`;
    }
    const live = (p && p.live) || {};
    const links = [...(live.compute || []), ...(live.database || [])];
    if (links.length) out += `<p class="hp-live"><i class="fa-solid fa-chart-line" aria-hidden="true"></i> Today's prices, from the providers' own catalogs: ${links.map(([t, u]) => `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(t)}</a>`).join(' · ')}</p>`;
    const hist = (p && p.history) || [];
    if (hist.length) out += `<details class="hp-fold"><summary>History</summary><ul class="hp-history">${hist.map((h) => `<li><b>${esc(h.at)}</b> ${esc(h.text)}</li>`).join('')}</ul></details>`;
    return out;
}
