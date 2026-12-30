/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — admin panel (/admin): the analytics tab and its charts.
   Split out of admin.html. Classic scripts, global scope: they rely on
   admin/core.js's helpers (api, esc, toast, API, token) and on the
   tabLoaders map in admin/boot.js (loaded last). No ES modules.
   ═══════════════════════════════════════════════════════════════ */
// ═══════════════════════════════════════════════════════════════
// Analytics
// ═══════════════════════════════════════════════════════════════
let analyticsCurrentSubTab = 'overview';
let analyticsCharts = {};
const CHART_COLORS = {
    accent: '#8b5cf6',
    accentLight: '#a78bfa',
    success: '#2ecc71',
    danger: '#e74c3c',
    warning: '#f59e0b',
    info: '#3498db',
    purple: '#9b59b6',
    pink: '#e84393',
    teal: '#00cec9',
    navy: '#2d3436',
};
const PIE_COLORS = ['#8b5cf6', '#3498db', '#2ecc71', '#e74c3c', '#9b59b6', '#f59e0b', '#e84393', '#00cec9', '#1abc9c', '#fd79a8'];

function getAnalyticsDays() {
    return parseInt(document.getElementById('analytics-period')?.value) || 30;
}

/** Parse the period select value into {days, hours, qs} */
function getAnalyticsPeriod() {
    const val = document.getElementById('analytics-period')?.value || '30';
    if (val.endsWith('h')) {
        const hours = parseInt(val);
        return { days: Math.ceil(hours / 24), hours, qs: `days=${Math.ceil(hours / 24)}&hours=${hours}` };
    }
    if (val.endsWith('d')) {
        const d = parseInt(val);
        const hours = d * 24;
        return { days: d, hours, qs: `days=${d}&hours=${hours}` };
    }
    const days = parseInt(val) || 30;
    return { days, hours: null, qs: `days=${days}` };
}

function showAnalyticsSubTab(tab, btn) {
    analyticsCurrentSubTab = tab;
    document.querySelectorAll('#analytics-sub-tabs button').forEach(b => b.classList.remove('active'));
    btn?.classList.add('active');
    document.getElementById('analytics-overview').style.display = tab === 'overview' ? 'block' : 'none';
    const serviceNames = ['live','openvibe-network','tools','games','media'];
    document.getElementById('analytics-service-detail').style.display = serviceNames.includes(tab) ? 'block' : 'none';
    document.getElementById('analytics-bots-detail').style.display = tab === 'bots' ? 'block' : 'none';
    if (tab === 'overview') loadAnalyticsOverview();
    else if (tab === 'bots') loadBotAnalysis();
    else loadServiceAnalytics(tab);
    _syncAdminUrl();
}

function reloadAnalytics() {
    if (analyticsCurrentSubTab === 'overview') loadAnalyticsOverview();
    else if (analyticsCurrentSubTab === 'bots') loadBotAnalysis();
    else loadServiceAnalytics(analyticsCurrentSubTab);
    _syncAdminUrl(true); // period lives in ?last= — replace, don't stack history
}

async function loadAnalytics() {
    loadAnalyticsOverview();
}

function destroyChart(id) {
    if (analyticsCharts[id]) { analyticsCharts[id].destroy(); delete analyticsCharts[id]; }
}

function createChart(canvasId, config) {
    destroyChart(canvasId);
    const ctx = document.getElementById(canvasId);
    if (!ctx) return null;
    // Default dark theme
    config.options = config.options || {};
    config.options.responsive = true;
    config.options.maintainAspectRatio = true;
    config.options.plugins = config.options.plugins || {};
    config.options.plugins.legend = config.options.plugins.legend || { labels: { color: '#b0b0b8', font: { size: 11 } } };
    if (config.options.scales) {
        for (const [, axis] of Object.entries(config.options.scales)) {
            axis.ticks = axis.ticks || {};
            axis.ticks.color = axis.ticks.color || '#707080';
            axis.grid = axis.grid || {};
            axis.grid.color = axis.grid.color || 'rgba(42,42,58,0.5)';
        }
    }
    analyticsCharts[canvasId] = new Chart(ctx, config);
    return analyticsCharts[canvasId];
}

function fmtNum(n) { return (n || 0).toLocaleString(); }

// ── Insights: sign-ups, how each service is used and where it fails (last 24 h), and a way to ask Vibe what to fix ──
const INSIGHTS_CHAT = 'https://openvibe.chat';
let lastInsights = null;
async function loadInsights() {
    const el = document.getElementById('analytics-insights'); if (!el) return;
    el.innerHTML = '<div class="loading">Loading insights...</div>';
    let ins;
    try { ins = (await api('/api/admin/analytics/insights')).insights; } catch (e) { el.innerHTML = `<p class="muted">Insights could not be loaded: ${esc(e.message)}</p>`; return; }
    lastInsights = ins;
    const u = ins.users || {};
    const tot = ins.totals || { requests: 0, server_errors: 0 };
    const rate = tot.requests ? (tot.server_errors / tot.requests * 100) : 0;
    const max = Math.max(1, ...(u.daily || []).map((d) => d.n));
    const tile = (label, value, sub = '') => `<div class="stat-card"><div class="stat-value">${value}</div><div class="stat-label">${esc(label)}</div>${sub ? `<div class="muted" style="font-size:12px">${sub}</div>` : ''}</div>`;
    const svcRows = (ins.services || []).slice(0, 20).map((s) => {
        const pct = s.requests ? (s.server_errors / s.requests * 100) : 0;
        return `<tr><td>${esc(s.service)}</td><td style="text-align:right">${fmtNum(s.requests)}</td><td style="text-align:right">${fmtNum(s.client_errors)}</td><td style="text-align:right;${pct >= 1 ? 'color:var(--danger-text, var(--danger))' : ''}">${fmtNum(s.server_errors)}${s.server_errors ? ` <small class="muted">(${pct.toFixed(2)}%)</small>` : ''}</td><td style="text-align:right;${(s.p95_ms || 0) > 1500 ? 'color:var(--warning-text, var(--warning))' : ''}">${s.p95_ms != null ? fmtNum(s.p95_ms) + ' ms' : '—'}</td></tr>`;
    }).join('');
    el.innerHTML = `<div class="card" style="margin-bottom:16px">
        <h3 style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between"><span><i class="fa-solid fa-lightbulb"></i> Insights <small class="muted">last 24 hours · ${esc(new Date(ins.generated_at).toLocaleTimeString())}</small></span>
            <button class="btn btn-primary" id="insights-ask" type="button"><i class="fa-solid fa-wand-magic-sparkles"></i> Ask Vibe what to fix</button></h3>
        <p class="admin-intro">These counts summarize sign-ups and service health over the last 24 hours. Review rising errors or slow responses before asking Vibe to investigate; more errors mean more failed requests.</p><div class="stats-grid">${tile('New sign-ups today', fmtNum(u.new_1d))}${tile('New this week', fmtNum(u.new_7d), `${fmtNum(u.new_30d)} in 30 days · ${fmtNum(u.total)} accounts`)}${tile('Requests', fmtNum(tot.requests), `${(ins.services || []).length} services`)}${tile('Server errors', fmtNum(tot.server_errors), `${rate.toFixed(3)}% of requests`)}</div>
        ${(u.daily || []).length ? `<div style="margin:10px 0 4px" class="muted">Sign-ups per day (14 days)</div><div style="display:flex;align-items:flex-end;gap:4px;height:70px" role="img" aria-label="Sign-ups per day">${u.daily.map((d) => `<div title="${esc(d.day)}: ${d.n}" style="flex:1;background:var(--accent);opacity:.85;border-radius:3px 3px 0 0;height:${Math.max(4, Math.round(d.n / max * 100))}%"></div>`).join('')}</div>` : ''}
        ${ins.metrics_error ? `<p class="muted">${esc(ins.metrics_error)}</p>` : `
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));gap:16px;margin-top:12px">
            <div><h4 style="margin:4px 0">Services</h4><p class="admin-intro">These are the requests each service handled in the last 24 hours. Review the services with the most failures first.</p><table class="data-table" style="width:100%;font-size:13px"><tr><th style="text-align:left">Service</th><th style="text-align:right">Requests</th><th style="text-align:right">Rejected requests (4xx)</th><th style="text-align:right">Server failures (5xx)</th><th style="text-align:right">95% finish within (ms)</th></tr>${svcRows}</table></div>
            <div><h4 style="margin:4px 0">Most used</h4><p class="admin-intro">These are the pages and operations people used most often. Use them to see where people spend their time.</p><table class="data-table" style="width:100%;font-size:13px"><tr><th style="text-align:left">Where</th><th style="text-align:right">Requests</th></tr>${(ins.top_routes || []).map((r) => `<tr><td><code>${esc(r.service)}</code> ${esc(r.route)}</td><td style="text-align:right">${fmtNum(r.requests)}</td></tr>`).join('')}</table>
            <h4 style="margin:12px 0 4px">Where errors happen</h4><p class="admin-intro">These are the operations that failed at the server. Fix the cause before the next period, and check whether the failures concentrate in one service.</p>${(ins.error_routes || []).length ? `<table class="data-table" style="width:100%;font-size:13px"><tr><th style="text-align:left">Where</th><th style="text-align:right">Server failures (5xx)</th></tr>${ins.error_routes.map((r) => `<tr><td><code>${esc(r.service)}</code> ${esc(r.route)}</td><td style="text-align:right">${fmtNum(r.errors)}</td></tr>`).join('')}</table>` : '<p class="muted">No server errors in the last 24 hours.</p>'}</div>
        </div>`}
    </div>`;
    const ask = document.getElementById('insights-ask');
    if (ask) ask.addEventListener('click', askVibeToImprove);
}
/** The day's numbers go to the staff room's queue as a task for Vibe (OpenVibe.Actor, as the admin who asked). */
async function askVibeToImprove() {
    const ins = lastInsights; if (!ins) return;
    const lines = [
        `Platform numbers for the last 24 hours (${ins.generated_at}):`,
        `Sign-ups: ${ins.users && ins.users.new_1d} today, ${ins.users && ins.users.new_7d} this week, ${ins.users && ins.users.total} accounts.`,
        `Requests ${ins.totals ? ins.totals.requests : '?'}, server errors ${ins.totals ? ins.totals.server_errors : '?'}.`,
        'Services (requests / 4xx / 5xx / p95 ms):', ...(ins.services || []).slice(0, 15).map((s) => `- ${s.service}: ${s.requests} / ${s.client_errors} / ${s.server_errors} / ${s.p95_ms == null ? '?' : s.p95_ms}`),
        'Most used:', ...(ins.top_routes || []).slice(0, 12).map((r) => `- ${r.service} ${r.route}: ${r.requests}`),
        'Server errors by place:', ...((ins.error_routes || []).length ? ins.error_routes.slice(0, 12).map((r) => `- ${r.service} ${r.route}: ${r.errors}`) : ['- none']),
    ];
    try {
        const res = await fetch(INSIGHTS_CHAT + '/api/chat/rooms/staff/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
            body: JSON.stringify({ kind: 'answer', title: 'From today\'s numbers: the three fixes or improvements worth doing first, and why', details: lines.join('\n').slice(0, 5800) }) });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || ('OpenVibe.Chat answered ' + res.status));
        toast('Asked Vibe in the staff room: the answer comes back there in a minute or two');
    } catch (e) { toast(e.message, 'error'); }
}

// ── The menu: the shared menu's anonymous clicks, per section and per destination site, this week over last week ──
const MENU_SECTION_LABEL = { places: 'Your places', here: 'On this site', next: 'Next from here', discover: 'New to you', you: 'You', tools: 'Tools', recent: 'Recent searches', all: 'Every OpenVibe site', back: 'Jump back in', live: 'Live now' };
async function loadMenu() {
    const el = document.getElementById('analytics-menu'); if (!el) return;
    el.innerHTML = '<div class="loading">Loading the menu…</div>';
    let menu;
    try { menu = (await api('/api/admin/analytics/menu')).menu; } catch (e) { el.innerHTML = `<p class="muted">The menu counts could not be loaded: ${esc(e.message)}</p>`; return; }
    const change = (n) => n > 0 ? `+${fmtNum(n)}` : n < 0 ? `−${fmtNum(-n)}` : '0';
    const table = (heading, rows, labelOf) => rows.length
        ? `<table class="data-table" style="width:100%;font-size:13px"><tr><th style="text-align:left">${esc(heading)}</th><th style="text-align:right">Last 7 days</th><th style="text-align:right">Previous 7 days</th><th style="text-align:right">Change</th></tr>${rows.map((r) => `<tr><td>${esc(labelOf(r.name))}</td><td style="text-align:right">${fmtNum(r.this_week)}</td><td style="text-align:right">${fmtNum(r.last_week)}</td><td style="text-align:right">${change(r.this_week - r.last_week)}</td></tr>`).join('')}</table>`
        : '<p class="muted">No clicks recorded in these two weeks.</p>';
    const totals = menu.totals && menu.totals.sections ? menu.totals.sections : { this_week: 0, last_week: 0 };
    el.innerHTML = `<div class="card" style="margin-bottom:16px">
        <h3><i class="fa-solid fa-bars"></i> The menu <small class="muted">${esc(menu.week.current)} to today · previous seven days</small></h3>
        <p class="admin-intro">These are the menu's anonymous clicks: which part of the menu people used and which site they chose. Counts only, never a person; week over week shows whether the menu is spreading traffic.</p>
        <p class="muted" style="margin:4px 0 10px">This week: ${fmtNum(totals.this_week)} sends · previous week: ${fmtNum(totals.last_week)}.</p>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr));gap:16px">
            <div>${table('Section', menu.sections || [], (id) => MENU_SECTION_LABEL[id] || id)}</div>
            <div>${table('Destination site', menu.sites || [], (id) => id)}</div>
        </div>
    </div>`;
}

// ── Go-live alerts after a Follow: of the people who followed, how many added a device for alerts within a day (a time
// proxy: Network is not told which switch turned a device on), never notices sent; a day still running is pending ──
async function loadFollowAlerts() {
    const el = document.getElementById('analytics-follow-alerts'); if (!el) return;
    el.innerHTML = '<div class="loading">Loading alerts after a follow…</div>';
    let fa;
    try { fa = (await api('/api/admin/analytics/follow-alerts')).follow_alerts; } catch (e) { el.innerHTML = `<p class="muted">The alert counts could not be loaded: ${esc(e.message)}</p>`; return; }
    const pct = (w) => w.uptake_pct == null ? '–' : `${w.uptake_pct}%`;
    const h = fa.uptake_hours;
    const rows = [
        ['People who followed', 'followers'], ['Follows still on', 'follows'], ['Already had alerts on a device', 'already_on'],
        [`Added a device within ${h} h of a follow`, 'turned_on'], ['… of them, a further device', 'another_device'],
        [`Still inside the ${h} h (pending)`, 'pending'], ['Counted in the share', 'decided'], ['Devices added (any reason)', 'devices_added'],
    ];
    const bs = fa.by_source || null;
    const srcRows = [['The Follow offer', 'follow_offer'], ['The bell', 'bell'], ['A settings page', 'settings'], ['Not said', 'unknown'], ['All', 'total']];
    // The offer's count starts the first day a page said 'follow_offer' (offer_counted_since): before it, its devices are among 'Not said', not zero.
    // A week the server did not measure for a source is null: "not counted", never 0; a week counted from inside it says from when.
    const num = (w, k) => w[k] == null ? 'not counted' : fmtNum(w[k]);
    const cell = (w, k) => `${num(w, k)}${w[k] != null && bs.since && bs.since[k] && bs.since[k] > w.from ? ` (from ${esc(bs.since[k])})` : ''}`;
    const offer = !bs ? '' : (!bs.offer_counted_since
        ? `<p class="muted" style="margin:4px 0 10px">Turned on from the Follow offer: not counted yet. No page has said a device was turned on from the Follow offer${bs.counted_since ? ', so its devices are among "Not said"' : ''}.</p>`
        : `<p style="margin:4px 0 6px"><strong>Turned on from the Follow offer: ${num(bs.this_week, 'follow_offer')} devices</strong> in the last 7 days · ${num(bs.last_week, 'follow_offer')} the 7 before. <span class="muted">Counted since ${esc(bs.offer_counted_since)}; days before that are missing.</span></p>`)
        + (!bs.counted_since ? '' : `<p class="muted" style="margin:0 0 6px">Sources counted since ${esc(bs.counted_since)}.</p>
        <table class="data-table" style="width:100%;font-size:13px;margin-bottom:12px"><tr><th style="text-align:left">Devices turned on from</th><th style="text-align:right">Last 7 days</th><th style="text-align:right">Previous 7 days</th></tr>${srcRows.map(([label, k]) => `<tr><td>${esc(label)}</td><td style="text-align:right">${cell(bs.this_week, k)}</td><td style="text-align:right">${cell(bs.last_week, k)}</td></tr>`).join('')}</table>`);
    el.innerHTML = `<div class="card" style="margin-bottom:16px">
        <h3><i class="fa-solid fa-bell"></i> Alerts after a follow <small class="muted">${esc(fa.this_week.from)} to today · previous seven days</small></h3>
        <p class="admin-intro">After a follow, the channel offers go-live alerts on that device. The first count is devices turned on from that offer, as the page says, not notices sent. Below it, a time proxy: devices people added within ${h} hours of a follow, from any switch. People whose ${h} hours are still running are pending and left out of the share. Counts only, never a person.</p>
        ${offer}
        <p class="muted" style="margin:4px 0 10px">Now: ${fmtNum(fa.now.people_with_push)} people have alerts on ${fmtNum(fa.now.devices)} devices · share who added a device this week: ${pct(fa.this_week)} · previous week: ${pct(fa.last_week)}.</p>
        <table class="data-table" style="width:100%;font-size:13px"><tr><th style="text-align:left">Count</th><th style="text-align:right">Last 7 days</th><th style="text-align:right">Previous 7 days</th></tr>${rows.map(([label, k]) => `<tr><td>${esc(label)}</td><td style="text-align:right">${fmtNum(fa.this_week[k])}</td><td style="text-align:right">${fmtNum(fa.last_week[k])}</td></tr>`).join('')}</table>
    </div>`;
}

// One line on OpenVibe.Network's own hourly and daily counts, checked every hour against the raw requests
// (server/analytics/rollup-check.js). A check that could not run is said so, never shown as complete. `unknown` is the
// overview's days whose visitors are not known (kept in the database): said in every case, also before the first
// check after a start and after a check that rebuilt nothing.
function rollupHealthLine(r, unknown) {
    const who = "OpenVibe.Network's own counts";
    const days = (list) => esc([...new Set(list.map((p) => String(p).slice(5, 10)))].join(', '));
    const unknownDays = Array.isArray(unknown) ? unknown : (r?.visitors_unknown || []);
    const visitors = unknownDays.length ? ` Visitors for ${days(unknownDays)} are not known: that day's private visitor keys were already deleted.` : '';
    if (!r) return `${who} are checked 10 minutes after a start, then every hour.${visitors}`;
    if (r.complete == null) return `${who} could not be checked (${esc(r.error || 'no answer')}). The next check is within the hour.${visitors}`;
    const at = esc(String(r.checked_at || '').slice(11, 16));
    const periods = (list) => days(list.map((g) => g.period));
    let line = r.complete ? `${who}, ${esc(r.from.slice(5))} to ${esc(r.to.slice(5))}: every day is complete (checked ${at} UTC).`
        : `${who} are still incomplete for ${periods(r.incomplete)} (checked ${at} UTC). The next check is within the hour.`;
    if (r.rebuilt?.length) line += ` Counted again from the raw requests: ${periods(r.rebuilt)}.`;
    return line + visitors;
}

async function loadAnalyticsOverview() {
    loadInsights();
    loadMenu();
    loadFollowAlerts();
    const period = getAnalyticsPeriod();
    const statsEl = document.getElementById('analytics-stats');
    statsEl.innerHTML = '<div class="loading">Loading analytics...</div>';
    // The counts line belongs to one answer: cleared while loading, and never left from an earlier one above an error.
    const rollupsEl = document.getElementById('analytics-rollups');
    if (rollupsEl) rollupsEl.innerHTML = '';
    try {
        const data = await api(`/api/admin/analytics/overview?${period.qs}`);
        const ov = data.overview;
        const t = ov.totals || {};
        if (rollupsEl) rollupsEl.innerHTML = rollupHealthLine(ov.rollups, ov.visitors_unknown);
        // A day whose visitors are not known is a gap in the visitor lines, not a 0.
        const visitorsOf = (d) => (d.visitors_unknown ? null : (d.unique_visitors || 0));
        const someVisitorsUnknown = (ov.visitors_unknown || []).length > 0;
        const bw = ov.bandwidth || {};

        statsEl.innerHTML = [
            { icon: 'fa-eye', label: 'Page Views', value: fmtNum(t.total_pageviews) },
            { icon: 'fa-code', label: 'API Calls', value: fmtNum(t.total_api_calls) },
            { icon: 'fa-users', label: someVisitorsUnknown ? 'Unique Visitors (some days not known)' : 'Unique Visitors', value: fmtNum(t.total_unique_visitors) },
            { icon: 'fa-id-card', label: 'Sessions', value: fmtNum(ov.sessionCount || 0) },
            { icon: 'fa-robot', label: 'Bot Hits', value: fmtNum(t.total_bot_hits) },
            { icon: 'fa-circle-exclamation', label: 'Errors', value: fmtNum(t.total_errors) },
            { icon: 'fa-gauge-high', label: 'Avg Response', value: (t.avg_response_ms || 0) + 'ms' },
            { icon: 'fa-arrow-up-from-bracket', label: 'Est. Bandwidth', value: fmtBytes(bw.estimated_bytes) },
        ].map(s => `<div class="stat-card"><div class="value">${s.value}</div><div class="label"><i class="fa-solid ${s.icon}"></i> ${s.label}</div></div>`).join('');

        // Real-time card
        const rt = ov.realtime || {};
        const rtCard = document.getElementById('analytics-realtime-card');
        if (rt.requests > 0) {
            rtCard.style.display = 'block';
            document.getElementById('analytics-realtime').innerHTML = `
                <div style="display:flex;gap:24px;font-size:14px">
                    <span><strong style="color:var(--accent-light)">${fmtNum(rt.requests)}</strong> requests</span>
                    <span><strong style="color:var(--success-text, var(--success))">${fmtNum(rt.visitors)}</strong> visitors</span>
                    <span><strong style="color:var(--danger-text, var(--danger))">${fmtNum(rt.bots)}</strong> bots</span>
                </div>`;
        } else {
            rtCard.style.display = 'none';
        }

        // Traffic trend chart — use timeBuckets for sub-day, dailyTrend for multi-day
        const buckets = ov.timeBuckets || [];
        const trend = ov.dailyTrend || [];
        const useSubDay = period.hours && period.hours < 24 && buckets.length > 0;
        const trendData = useSubDay ? buckets : trend;
        const trendLabels = useSubDay
            ? trendData.map(d => { const parts = d.bucket?.split(' '); return parts?.[1] || d.bucket; })
            : trendData.map(d => d.date?.slice(5) || '');
        if (trendData.length) {
            createChart('chart-traffic-trend', {
                type: 'line',
                data: {
                    labels: trendLabels,
                    datasets: [
                        { label: 'Page Views', data: trendData.map(d => d.pageviews), borderColor: CHART_COLORS.accent, backgroundColor: 'rgba(139,92,246,0.1)', fill: true, tension: 0.3 },
                        { label: 'API Calls', data: trendData.map(d => d.api_calls), borderColor: CHART_COLORS.info, backgroundColor: 'rgba(52,152,219,0.1)', fill: true, tension: 0.3 },
                        { label: 'Visitors', data: trendData.map(visitorsOf), borderColor: CHART_COLORS.success, backgroundColor: 'rgba(46,204,113,0.1)', fill: true, tension: 0.3 },
                    ],
                },
                options: { scales: { x: {}, y: { beginAtZero: true } } },
            });
        }

        // Service comparison bar chart
        const svcs = ov.services || [];
        if (svcs.length) {
            createChart('chart-service-compare', {
                type: 'bar',
                data: {
                    labels: svcs.map(s => s.label || s.name),
                    datasets: [
                        { label: 'Page Views', data: svcs.map(s => s.total_pageviews || 0), backgroundColor: CHART_COLORS.accent },
                        { label: 'API Calls', data: svcs.map(s => s.total_api_calls || 0), backgroundColor: CHART_COLORS.info },
                        { label: 'Bot Hits', data: svcs.map(s => s.total_bot_hits || 0), backgroundColor: CHART_COLORS.danger },
                    ],
                },
                options: { scales: { x: {}, y: { beginAtZero: true } } },
            });
        }

        // ── Unique Visitors Trend (dedicated chart) ──────────
        if (trendData.length) {
            createChart('chart-visitors-trend', {
                type: 'line',
                data: {
                    labels: trendLabels,
                    datasets: [
                        { label: 'Unique Visitors', data: trendData.map(visitorsOf), borderColor: CHART_COLORS.success, backgroundColor: 'rgba(46,204,113,0.15)', fill: true, tension: 0.3, pointRadius: 3 },
                    ],
                },
                options: {
                    scales: { x: {}, y: { beginAtZero: true } },
                    plugins: { legend: { display: false } },
                },
            });
        }

        // ── Logged-in vs Anonymous Trend ─────────────────────
        const authTrend = ov.authTrend || [];
        if (authTrend.length) {
            const authLabels = useSubDay
                ? authTrend.map(d => { const parts = d.bucket?.split(' '); return parts?.[1] || d.bucket; })
                : authTrend.map(d => d.bucket?.slice(5) || '');
            createChart('chart-auth-trend', {
                type: 'line',
                data: {
                    labels: authLabels,
                    datasets: [
                        { label: 'Logged-in Visitors', data: authTrend.map(d => d.auth_visitors || 0), borderColor: CHART_COLORS.accent, backgroundColor: 'rgba(139,92,246,0.15)', fill: true, tension: 0.3, pointRadius: 2 },
                        { label: 'Anonymous Visitors', data: authTrend.map(d => d.anon_visitors || 0), borderColor: '#6c6c80', backgroundColor: 'rgba(108,108,128,0.15)', fill: true, tension: 0.3, pointRadius: 2 },
                    ],
                },
                options: { scales: { x: {}, y: { beginAtZero: true, stacked: true } }, plugins: { legend: { position: 'bottom' } } },
            });
        }

        // ── Per-Service Traffic Share (doughnut) ─────────────
        if (svcs.length) {
            const svcTraffic = svcs.map(s => (s.total_pageviews || 0) + (s.total_api_calls || 0)).filter(v => v > 0);
            const svcLabelsFiltered = svcs.filter((s, i) => svcTraffic.length > i && ((s.total_pageviews || 0) + (s.total_api_calls || 0)) > 0);
            if (svcTraffic.length) {
                createChart('chart-service-share', {
                    type: 'doughnut',
                    data: {
                        labels: svcLabelsFiltered.map(s => s.label || s.name),
                        datasets: [{ data: svcLabelsFiltered.map(s => (s.total_pageviews || 0) + (s.total_api_calls || 0)), backgroundColor: PIE_COLORS.slice(0, svcLabelsFiltered.length), borderWidth: 0 }],
                    },
                    options: { plugins: { legend: { position: 'bottom' } } },
                });
            }

            // Per-service visitors doughnut
            const svcVis = svcs.filter(s => (s.total_unique_visitors || 0) > 0);
            if (svcVis.length) {
                createChart('chart-service-visitors', {
                    type: 'doughnut',
                    data: {
                        labels: svcVis.map(s => s.label || s.name),
                        datasets: [{ data: svcVis.map(s => s.total_unique_visitors || 0), backgroundColor: PIE_COLORS.slice(0, svcVis.length), borderWidth: 0 }],
                    },
                    options: { plugins: { legend: { position: 'bottom' } } },
                });
            }
        }

        // ── Per-Service Traffic Over Time (stacked area) ─────
        const perSvcTrend = ov.perServiceTrend || [];
        if (perSvcTrend.length) {
            // Build unified labels from all series
            const labelSet = new Set();
            for (const s of perSvcTrend) {
                for (const d of s.data) labelSet.add(d.date || d.bucket);
            }
            const labels = Array.from(labelSet).sort();
            const fmtLabel = (l) => useSubDay ? (l.split(' ')[1] || l) : (l.slice(5) || l);
            const datasets = perSvcTrend.map((s, i) => {
                const dataMap = new Map(s.data.map(d => [d.date || d.bucket, (d.pageviews || 0) + (d.api_calls || 0)]));
                const color = PIE_COLORS[i % PIE_COLORS.length];
                return {
                    label: s.label || s.name,
                    data: labels.map(l => dataMap.get(l) || 0),
                    borderColor: color,
                    backgroundColor: color + '33',
                    fill: true,
                    tension: 0.3,
                    pointRadius: 1,
                };
            });
            createChart('chart-per-service-trend', {
                type: 'line',
                data: { labels: labels.map(fmtLabel), datasets },
                options: { scales: { x: {}, y: { beginAtZero: true, stacked: true } }, plugins: { legend: { position: 'bottom' } } },
            });
        }

        // ── Service table with auth breakdown columns ────────
        const tblEl = document.getElementById('analytics-service-table');
        tblEl.innerHTML = svcs.length ? `
            <table class="admin-table">
                <thead><tr><th>Service</th><th>Views</th><th>API</th><th>Visitors</th><th>Logged-in</th><th>Anon</th><th>Bots</th><th>Errors</th><th>Avg ms</th></tr></thead>
                <tbody>${svcs.map(s => {
                    const auth = s.authBreakdown || {};
                    return `
                    <tr>
                        <td><strong>${esc(s.label || s.name)}</strong></td>
                        <td>${fmtNum(s.total_pageviews)}</td>
                        <td>${fmtNum(s.total_api_calls)}</td>
                        <td>${fmtNum(s.total_unique_visitors)}</td>
                        <td style="color:var(--accent-light)">${fmtNum(auth.unique_authenticated_users)}</td>
                        <td style="color:var(--text-secondary)">${fmtNum(auth.anonymous)}</td>
                        <td>${fmtNum(s.total_bot_hits)}</td>
                        <td>${fmtNum(s.total_errors)}</td>
                        <td>${s.avg_response_ms || 0}ms</td>
                    </tr>`;
                }).join('')}</tbody>
            </table>` : '<p class="muted">No traffic recorded for this period. Choose a longer time range or return after visits are recorded.</p>';

        // Bot ratio donut
        const totalHuman = (t.total_pageviews || 0) + (t.total_api_calls || 0);
        const totalBots = t.total_bot_hits || 0;
        if (totalHuman > 0 || totalBots > 0) {
            createChart('chart-bot-ratio', {
                type: 'doughnut',
                data: {
                    labels: ['Human Traffic', 'Bot Traffic'],
                    datasets: [{ data: [totalHuman, totalBots], backgroundColor: [CHART_COLORS.success, CHART_COLORS.danger], borderWidth: 0 }],
                },
                options: { plugins: { legend: { position: 'bottom' } } },
            });
        }

        // Bandwidth & usage card
        const bwEl = document.getElementById('analytics-bandwidth');
        bwEl.innerHTML = `
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-size:13px">
                <div><strong style="color:var(--accent-light)">${fmtNum(bw.total_requests)}</strong><br><span class="muted">Total Requests</span></div>
                <div><strong style="color:var(--accent-light)">${fmtBytes(bw.estimated_bytes)}</strong><br><span class="muted">Est. Transfer</span></div>
                <div><strong style="color:var(--info-text, var(--info))">${fmtNum(bw.page_requests)}</strong><br><span class="muted">Page Loads</span></div>
                <div><strong style="color:var(--info-text, var(--info))">${fmtNum(bw.api_requests)}</strong><br><span class="muted">API Requests</span></div>
                <div><strong style="color:var(--success-text, var(--success))">${fmtNum(ov.sessionCount || 0)}</strong><br><span class="muted">Unique Sessions</span></div>
                <div><strong style="color:var(--success-text, var(--success))">${fmtNum(t.total_unique_users || 0)}</strong><br><span class="muted">Logged-in Users</span></div>
            </div>`;

    } catch (e) {
        statsEl.innerHTML = `<p class="muted">Error: ${esc(e.message)}</p>`;
        if (rollupsEl) rollupsEl.innerHTML = `OpenVibe.Network's own counts are not shown: the overview could not be loaded (${esc(e.message)}).`;
    }
}

async function loadServiceAnalytics(serviceName) {
    const period = getAnalyticsPeriod();
    const statsEl = document.getElementById('svc-analytics-stats');
    statsEl.innerHTML = '<div class="loading">Loading...</div>';
    try {
        const data = await api(`/api/admin/analytics/service/${serviceName}?${period.qs}`);
        const a = data.analytics;
        const s = a.summary || {};
        const bw = a.bandwidth || {};
        const auth = a.authBreakdown || {};
        const vis = a.visitorTypes || {};
        const rp = a.responsePercentiles || {};

        // Stat cards — more metrics
        statsEl.innerHTML = [
            { icon: 'fa-eye', label: 'Page Views', value: fmtNum(s.total_pageviews) },
            { icon: 'fa-code', label: 'API Calls', value: fmtNum(s.total_api_calls) },
            { icon: 'fa-users', label: 'Unique Visitors', value: fmtNum(s.total_unique_visitors) },
            { icon: 'fa-user', label: 'Logged-in Users', value: fmtNum(s.total_unique_users) },
            { icon: 'fa-id-card', label: 'Sessions', value: fmtNum(a.sessionCount || 0) },
            { icon: 'fa-robot', label: 'Bot Hits', value: fmtNum(s.total_bot_hits) },
            { icon: 'fa-circle-exclamation', label: 'Errors', value: fmtNum(s.total_errors) },
            { icon: 'fa-gauge-high', label: 'Avg Response', value: (s.avg_response_ms || 0) + 'ms' },
            { icon: 'fa-arrow-up-from-bracket', label: 'Est. Bandwidth', value: fmtBytes(bw.estimated_bytes) },
            // New vs returning needs a visitor identity that outlives a day; ADR-021 analytics keeps none.
            vis.new_visitors != null ? { icon: 'fa-user-plus', label: 'New Visitors', value: fmtNum(vis.new_visitors) } : null,
        ].filter(Boolean).map(s => `<div class="stat-card"><div class="value">${s.value}</div><div class="label"><i class="fa-solid ${s.icon}"></i> ${s.label}</div></div>`).join('');

        // For sub-day ranges, use timeBuckets for the "daily" chart
        const isSubDay = period.hours && period.hours < 24;
        const buckets = a.timeBuckets || [];

        // Daily / fine-grained traffic chart
        if (isSubDay && buckets.length) {
            document.getElementById('svc-hourly-title').textContent = 'Traffic (' + period.hours + 'h)';
            createChart('chart-svc-daily', {
                type: 'line',
                data: {
                    labels: buckets.map(b => { const parts = b.bucket?.split(' '); return parts?.[1] || b.bucket; }),
                    datasets: [
                        { label: 'Page Views', data: buckets.map(b => b.pageviews), borderColor: CHART_COLORS.accent, backgroundColor: 'rgba(139,92,246,0.1)', fill: true, tension: 0.3, pointRadius: 2 },
                        { label: 'API Calls', data: buckets.map(b => b.api_calls), borderColor: CHART_COLORS.info, tension: 0.3, pointRadius: 2 },
                        { label: 'Visitors', data: buckets.map(b => b.unique_visitors), borderColor: CHART_COLORS.success, tension: 0.3, pointRadius: 2 },
                        { label: 'Bots', data: buckets.map(b => b.bot_hits), borderColor: CHART_COLORS.danger, borderDash: [5,5], tension: 0.3, pointRadius: 1 },
                    ],
                },
                options: { scales: { x: {}, y: { beginAtZero: true } } },
            });
        } else {
            document.getElementById('svc-hourly-title').textContent = 'Hourly (24h)';
            const daily = a.daily || [];
            if (daily.length) {
                createChart('chart-svc-daily', {
                    type: 'line',
                    data: {
                        labels: daily.map(d => d.date.slice(5)),
                        datasets: [
                            { label: 'Page Views', data: daily.map(d => d.pageviews), borderColor: CHART_COLORS.accent, backgroundColor: 'rgba(139,92,246,0.1)', fill: true, tension: 0.3, pointRadius: 2 },
                            { label: 'API Calls', data: daily.map(d => d.api_calls), borderColor: CHART_COLORS.info, tension: 0.3, pointRadius: 2 },
                            { label: 'Visitors', data: daily.map(d => d.unique_visitors), borderColor: CHART_COLORS.success, tension: 0.3, pointRadius: 2 },
                            { label: 'Bots', data: daily.map(d => d.bot_hits), borderColor: CHART_COLORS.danger, borderDash: [5,5], tension: 0.3, pointRadius: 1 },
                        ],
                    },
                    options: { scales: { x: {}, y: { beginAtZero: true } } },
                });
            }
        }

        // Hourly bar chart
        const hourly = a.hourly || [];
        if (hourly.length) {
            createChart('chart-svc-hourly', {
                type: 'bar',
                data: {
                    labels: hourly.map(h => h.hour?.slice(11, 16) || ''),
                    datasets: [
                        { label: 'Page Views', data: hourly.map(h => h.pageviews), backgroundColor: 'rgba(139,92,246,0.7)' },
                        { label: 'API Calls', data: hourly.map(h => h.api_calls), backgroundColor: 'rgba(52,152,219,0.7)' },
                    ],
                },
                options: { scales: { x: {}, y: { beginAtZero: true } }, plugins: { legend: { position: 'bottom' } } },
            });
        }

        // Response time percentiles
        const rpEl = document.getElementById('svc-response-percentiles');
        if (rp.p50 !== undefined) {
            const pctBar = (label, val, max) => {
                const pct = max > 0 ? Math.min(100, (val / max) * 100) : 0;
                const color = val < 100 ? 'var(--success)' : val < 300 ? 'var(--accent-light)' : val < 1000 ? 'var(--warning)' : 'var(--danger)';
                return `<div style="margin:6px 0"><div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:2px"><span class="muted">${label}</span><strong>${val}ms</strong></div><div class="storage-bar"><div class="storage-bar-fill" style="width:${pct}%;background:${color}"></div></div></div>`;
            };
            rpEl.innerHTML = pctBar('Median (p50)', rp.p50, rp.max) + pctBar('p90', rp.p90, rp.max) + pctBar('p95', rp.p95, rp.max) + pctBar('p99', rp.p99, rp.max) + pctBar('Max', rp.max, rp.max);
        } else {
            rpEl.innerHTML = '<p class="muted">No response times recorded. Choose a longer time range or check that the service is reporting requests.</p>';
        }

        // Peak hours chart
        const peakHours = a.peakHours || [];
        if (peakHours.length) {
            createChart('chart-svc-peak-hours', {
                type: 'bar',
                data: {
                    labels: peakHours.map(h => h.hour_of_day + ':00'),
                    datasets: [
                        { label: 'Hits', data: peakHours.map(h => h.hits), backgroundColor: 'rgba(139,92,246,0.7)' },
                        { label: 'Visitors', data: peakHours.map(h => h.visitors), backgroundColor: 'rgba(46,204,113,0.5)' },
                    ],
                },
                options: { scales: { x: {}, y: { beginAtZero: true } }, plugins: { legend: { position: 'bottom' } } },
            });
        }

        // Devices pie
        const devices = a.deviceBreakdown || [];
        if (devices.length) {
            createChart('chart-svc-devices', {
                type: 'doughnut',
                data: {
                    labels: devices.map(d => d.device_type || 'unknown'),
                    datasets: [{ data: devices.map(d => d.cnt), backgroundColor: PIE_COLORS.slice(0, devices.length), borderWidth: 0 }],
                },
                options: { plugins: { legend: { position: 'bottom' } } },
            });
        }

        // Browsers pie
        const browsers = a.browserBreakdown || [];
        if (browsers.length) {
            createChart('chart-svc-browsers', {
                type: 'doughnut',
                data: {
                    labels: browsers.map(d => d.browser || 'unknown'),
                    datasets: [{ data: browsers.map(d => d.cnt), backgroundColor: PIE_COLORS.slice(0, browsers.length), borderWidth: 0 }],
                },
                options: { plugins: { legend: { position: 'bottom' } } },
            });
        }

        // OS pie
        const oses = a.osBreakdown || [];
        if (oses.length) {
            createChart('chart-svc-os', {
                type: 'doughnut',
                data: {
                    labels: oses.map(d => d.os || 'unknown'),
                    datasets: [{ data: oses.map(d => d.cnt), backgroundColor: PIE_COLORS.slice(0, oses.length), borderWidth: 0 }],
                },
                options: { plugins: { legend: { position: 'bottom' } } },
            });
        }

        // Bandwidth & sessions card
        const bsEl = document.getElementById('svc-bandwidth-sessions');
        bsEl.innerHTML = `
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;font-size:13px">
                <div><strong style="color:var(--accent-light)">${fmtBytes(bw.estimated_bytes)}</strong><br><span class="muted">Est. Transfer</span></div>
                <div><strong style="color:var(--accent-light)">${fmtNum(bw.total_requests)}</strong><br><span class="muted">Total Requests</span></div>
                <div><strong style="color:var(--info-text, var(--info))">${fmtNum(bw.page_requests)}</strong><br><span class="muted">Page Loads</span></div>
                <div><strong style="color:var(--info-text, var(--info))">${fmtNum(bw.api_requests)}</strong><br><span class="muted">API Requests</span></div>
                <div><strong style="color:var(--success-text, var(--success))">${fmtNum(a.sessionCount || 0)}</strong><br><span class="muted">Sessions</span></div>
                ${vis.new_visitors != null
                    ? `<div><strong style="color:var(--success-text, var(--success))">${fmtNum(vis.new_visitors)}</strong> new / <strong>${fmtNum(vis.returning_visitors)}</strong> returning<br><span class="muted">Visitors</span></div>`
                    : '<div><strong class="muted">Not measured</strong><br><span class="muted" title="ADR-021: no visitor identity outlives a day">New / returning</span></div>'}
            </div>`;

        // Auth vs anonymous chart
        const authCount = auth.authenticated || 0;
        const anonCount = auth.anonymous || 0;
        if (authCount > 0 || anonCount > 0) {
            createChart('chart-svc-auth', {
                type: 'doughnut',
                data: {
                    labels: ['Authenticated (' + fmtNum(auth.unique_authenticated_users) + ' users)', 'Anonymous'],
                    datasets: [{ data: [authCount, anonCount], backgroundColor: [CHART_COLORS.accent, '#4a4a5a'], borderWidth: 0 }],
                },
                options: { plugins: { legend: { position: 'bottom' } } },
            });
        }

        // Top pages
        const pages = a.topPages || [];
        document.getElementById('svc-top-pages').innerHTML = pages.length ? `
            <table class="admin-table">
                <thead><tr><th>Path</th><th>Hits</th><th>Visitors</th></tr></thead>
                <tbody>${pages.slice(0, 15).map(p => `
                    <tr><td style="max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(p.path)}">${esc(p.path)}</td><td>${fmtNum(p.hits)}</td><td>${fmtNum(p.visitors)}</td></tr>
                `).join('')}</tbody>
            </table>` : '<p class="muted">No requests recorded. Choose a longer time range or another service.</p>';

        // Top API endpoints
        const apiEndpoints = a.topApiEndpoints || [];
        document.getElementById('svc-top-api').innerHTML = apiEndpoints.length ? `
            <table class="admin-table">
                <thead><tr><th>Endpoint</th><th>Method</th><th>Hits</th><th>Avg ms</th><th>Errors</th></tr></thead>
                <tbody>${apiEndpoints.slice(0, 15).map(e => `
                    <tr>
                        <td style="max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(e.path)}">${esc(e.path)}</td>
                        <td><span class="badge badge-info">${esc(e.method)}</span></td>
                        <td>${fmtNum(e.hits)}</td>
                        <td>${e.avg_ms || 0}ms</td>
                        <td style="color:${e.errors > 0 ? 'var(--danger)' : 'inherit'}">${fmtNum(e.errors)}</td>
                    </tr>
                `).join('')}</tbody>
            </table>` : '<p class="muted">No API requests recorded. Choose a longer time range or another service.</p>';

        // Referers
        const refs = a.topReferers || [];
        document.getElementById('svc-top-referers').innerHTML = refs.length ? `
            <table class="admin-table">
                <thead><tr><th>Referer</th><th>Hits</th></tr></thead>
                <tbody>${refs.slice(0, 10).map(r => `
                    <tr><td style="max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(r.referer)}">${esc(r.referer)}</td><td>${fmtNum(r.hits)}</td></tr>
                `).join('')}</tbody>
            </table>` : '<p class="muted">No referring websites recorded. Try a longer range; direct visits may have no referring address.</p>';

        // Slowest endpoints
        const slow = a.slowestEndpoints || [];
        document.getElementById('svc-slowest').innerHTML = slow.length ? `
            <table class="admin-table">
                <thead><tr><th>Endpoint</th><th>Method</th><th>Avg ms</th><th>Max ms</th><th>Hits</th></tr></thead>
                <tbody>${slow.slice(0, 10).map(e => `
                    <tr>
                        <td style="max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(e.path)}">${esc(e.path)}</td>
                        <td><span class="badge badge-warning">${esc(e.method)}</span></td>
                        <td style="color:${e.avg_ms > 500 ? 'var(--danger)' : e.avg_ms > 200 ? 'var(--warning)' : 'inherit'}">${e.avg_ms || 0}ms</td>
                        <td style="color:var(--danger-text, var(--danger))">${e.max_ms || 0}ms</td>
                        <td>${fmtNum(e.hits)}</td>
                    </tr>
                `).join('')}</tbody>
            </table>` : '<p class="muted">No requests recorded. Choose a longer time range or another service.</p>';

        // Status codes
        const statuses = a.statusCodes || [];
        if (statuses.length) {
            const statusColors = { '2xx': CHART_COLORS.success, '3xx': CHART_COLORS.info, '4xx': CHART_COLORS.warning, '5xx': CHART_COLORS.danger, 'other': '#707080' };
            createChart('chart-svc-status', {
                type: 'bar',
                data: {
                    labels: statuses.map(s => s.group_code),
                    datasets: [{ label: 'Count', data: statuses.map(s => s.cnt), backgroundColor: statuses.map(s => statusColors[s.group_code] || '#707080') }],
                },
                options: { scales: { x: {}, y: { beginAtZero: true } }, plugins: { legend: { display: false } } },
            });
        }

        // Countries
        const countries = a.countryBreakdown || [];
        document.getElementById('svc-countries').innerHTML = countries.length ? `
            <table class="admin-table">
                <thead><tr><th>Country</th><th>Hits</th></tr></thead>
                <tbody>${countries.slice(0, 15).map(c => `
                    <tr><td>${esc(c.country || 'Unknown')}</td><td>${fmtNum(c.cnt)}</td></tr>
                `).join('')}</tbody>
            </table>` : '<p class="muted">No country information recorded. Check whether the edge service supplies country information, then return after new visits.</p>';
    } catch (e) {
        statsEl.innerHTML = `<p class="muted">Error: ${esc(e.message)}</p>`;
    }
}

async function loadBotAnalysis() {
    const period = getAnalyticsPeriod();
    const el = document.getElementById('bots-content');
    el.innerHTML = '<div class="loading">Loading bot analysis...</div>';
    try {
        const data = await api(`/api/admin/analytics/bots?${period.qs}`);
        const bots = data.bots || {};
        let html = '';

        for (const [svcName, svcBots] of Object.entries(bots)) {
            if (!svcBots) continue;
            const label = svcName === 'live' ? 'OpenVibe.Live' : svcName === 'openvibe-network' ? 'OpenVibe.Network' : svcName === 'tools' ? 'OpenVibe.Tools' : svcName === 'games' ? 'OpenVibe.Games' : svcName === 'media' ? 'OpenVibe.Media' : svcName;

            html += `<div class="card"><h3><i class="fa-solid fa-robot"></i> ${esc(label)}</h3><p class="admin-intro">These requests were classified as automated traffic for this service. Review the categories when investigating unusual load; higher counts mean more automated requests.</p>`;

            // Bot types
            const types = svcBots.botTypes || [];
            if (types.length) {
                html += `<h4 style="font-size:12px;color:var(--text-muted);margin:12px 0 8px">Bot types</h4><p class="admin-intro">These categories group recorded automated requests. Review the largest categories first when checking a traffic spike.</p>
                    <table class="admin-table"><thead><tr><th>Type</th><th>Hits</th><th>Sessions</th></tr></thead>
                    <tbody>${types.map(t => `<tr><td><span class="badge badge-danger">${esc(t.bot_type || 'unknown')}</span></td><td>${fmtNum(t.hits)}</td><td>${t.unique_sessions != null ? fmtNum(t.unique_sessions) : '-'}</td></tr>`).join('')}</tbody></table>`;
            }

            // Top bots by user-agent class (ADR-021: analytics stores no IP addresses)
            const topBots = svcBots.topBotIPs || [];
            if (topBots.length) {
                html += `<h4 style="font-size:12px;color:var(--text-muted);margin:12px 0 8px">Most active bots</h4><p class="admin-intro">These groups come from the identity a browser or bot reports. Use them to investigate heavy automated traffic; the reported identity can be inaccurate.</p>
                    <table class="admin-table"><thead><tr><th>User-agent class</th><th>Hits</th><th>Sessions</th><th>Type</th><th>First Seen</th><th>Last Seen</th></tr></thead>
                    <tbody>${topBots.slice(0, 15).map(b => `
                        <tr><td style="font-family:monospace;font-size:11px">${esc(b.ua_class || '-')}</td><td>${fmtNum(b.hits)}</td>
                        <td>${b.sessions != null ? fmtNum(b.sessions) : '-'}</td>
                        <td><span class="badge badge-warning">${esc(b.bot_type || '?')}</span></td>
                        <td style="font-size:11px">${b.first_seen ? timeAgo(b.first_seen) : '-'}</td>
                        <td style="font-size:11px">${b.last_seen ? timeAgo(b.last_seen) : '-'}</td></tr>
                    `).join('')}</tbody></table>`;
            }

            // High-volume sessions classified as human (rotating session ids, never an IP or user id)
            const suspicious = svcBots.suspiciousIPs || [];
            if (suspicious.length) {
                html += `<h4 style="font-size:12px;color:var(--text-muted);margin:12px 0 8px">Unusually busy browsing sessions</h4><p class="admin-intro">These high-volume sessions were classified as human traffic. Investigate them before taking action; a busy session alone does not prove abuse.</p>
                    <table class="admin-table"><thead><tr><th>Session</th><th>Total Hits</th><th>Errors</th><th>Unique Paths</th><th>Period</th></tr></thead>
                    <tbody>${suspicious.map(s => `
                        <tr><td style="font-family:monospace;font-size:11px">${esc(s.session_id || '-')}</td><td>${fmtNum(s.total_hits)}</td>
                        <td style="color:var(--danger-text, var(--danger))">${fmtNum(s.error_hits)}</td><td>${fmtNum(s.unique_paths)}</td>
                        <td style="font-size:11px">${s.first_seen ? timeAgo(s.first_seen) : '-'} — ${s.last_seen ? timeAgo(s.last_seen) : '-'}</td></tr>
                    `).join('')}</tbody></table>`;
            }

            // Bot trend
            const trend = svcBots.botTrend || [];
            if (trend.length) {
                const canvasId = `chart-bot-trend-${svcName}`;
                html += `<div style="margin-top:12px"><canvas id="${canvasId}" height="180"></canvas></div>`;
                // Queue chart creation after DOM update
                setTimeout(() => {
                    createChart(canvasId, {
                        type: 'line',
                        data: {
                            labels: trend.map(d => d.date?.slice(5) || ''),
                            datasets: [
                                { label: 'Human', data: trend.map(d => d.human_hits || 0), borderColor: CHART_COLORS.success, tension: 0.3, fill: true, backgroundColor: 'rgba(46,204,113,0.1)' },
                                { label: 'Bots', data: trend.map(d => d.bot_hits || 0), borderColor: CHART_COLORS.danger, tension: 0.3, fill: true, backgroundColor: 'rgba(231,76,60,0.1)' },
                            ],
                        },
                        options: { scales: { x: {}, y: { beginAtZero: true } }, plugins: { legend: { position: 'bottom' } } },
                    });
                }, 50);
            }

            html += '</div>';
        }

        el.innerHTML = html || '<p class="muted">No bot data available yet. Analytics data will appear once traffic is recorded.</p>';
    } catch (e) {
        el.innerHTML = `<p class="muted">Error: ${esc(e.message)}</p>`;
    }
}
