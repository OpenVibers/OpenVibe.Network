(function () {
    'use strict';

    // Keep the public vocabulary in sync with network.ai-activity-summary@1. Nothing
    // received from the server is markup, a URL, a label, or an account identifier.
    const SITES = new Map([['ai', 'OpenVibe.AI'], ['blog', 'OpenVibe.Blog'], ['bot', 'OpenVibe.Bot'],
        ['codes', 'OpenVibe.Codes'], ['live', 'OpenVibe.Live'], ['media', 'OpenVibe.Media']]);
    const KINDS = new Map([['agent_work', 'Agent work'], ['ai_run', 'AI runs'], ['ai_clip', 'AI clips'],
        ['chat_summary', 'Chat summaries'], ['blog_draft', 'Blog drafts'], ['image', 'Images'],
        ['coding_task', 'Coding tasks'], ['lending', 'Machine lending']]);
    const API = '/api/v1/ai/activity';
    const HOUR = 3600000;
    const WINDOW_HOURS = 24;
    const MAX_BUCKETS = SITES.size * KINDS.size * WINDOW_HOURS;
    const MAX_FRAME = 256 * 1024;
    const UTC_HOUR = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):00:00\.000Z$/;
    const dateFormat = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' });
    const numberFormat = new Intl.NumberFormat('en');

    function exactKeys(value, keys) {
        return value && typeof value === 'object' && !Array.isArray(value) &&
            Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
    }

    function hourOf(value) {
        if (typeof value !== 'string' || !UTC_HOUR.test(value)) return NaN;
        const at = Date.parse(value);
        return Number.isFinite(at) && new Date(at).toISOString() === value ? at : NaN;
    }

    // Reject the entire response on unexpected dimensions. Selectively accepting a
    // malformed projection can mislabel an incomplete window as authoritative.
    function snapshotOf(value) {
        if (!exactKeys(value, ['as_of', 'window_hours', 'timezone', 'buckets']) ||
            value.window_hours !== WINDOW_HOURS || value.timezone !== 'UTC' ||
            !Array.isArray(value.buckets) || value.buckets.length > MAX_BUCKETS) return null;
        const to = hourOf(value.as_of);
        if (!Number.isFinite(to)) return null;
        const seen = new Set();
        const buckets = [];
        for (const row of value.buckets) {
            if (!exactKeys(row, ['site', 'kind', 'hour', 'count']) || !SITES.has(row.site) || !KINDS.has(row.kind)) return null;
            const at = hourOf(row.hour);
            if (!(at >= to - WINDOW_HOURS * HOUR && at < to)) return null;
            if (row.count !== 'a few' && (!Number.isSafeInteger(row.count) || row.count < 3)) return null;
            const key = row.hour + '/' + row.site + '/' + row.kind;
            if (seen.has(key)) return null;
            seen.add(key);
            buckets.push({ site: row.site, kind: row.kind, hour: row.hour, count: row.count });
        }
        buckets.sort((a, b) => b.hour.localeCompare(a.hour) || a.site.localeCompare(b.site) || a.kind.localeCompare(b.kind));
        return { as_of: value.as_of, buckets };
    }

    function request(fetchImpl, path, type, signal) {
        return fetchImpl(path, { headers: { Accept: type }, signal, credentials: 'omit', cache: 'no-store', redirect: 'error' });
    }

    function bodyReader(response, type) {
        if (!response.ok || (response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase() !== type || !response.body) {
            if (response.body) void response.body.cancel().catch(() => {});
            throw new Error('AI activity unavailable');
        }
        return response.body.getReader();
    }

    async function readSnapshot(fetchImpl, signal) {
        const reader = bodyReader(await request(fetchImpl, API, 'application/json', signal), 'application/json');
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let raw = '', bytes = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                bytes += value.byteLength;
                if (bytes > MAX_FRAME) throw new Error('AI activity response too large');
                raw += decoder.decode(value, { stream: true });
            }
            const snapshot = snapshotOf(JSON.parse(raw + decoder.decode()));
            if (!snapshot) throw new Error('Invalid AI activity response');
            return snapshot;
        } finally { void reader.cancel().catch(() => {}); }
    }

    function eventFrame(raw) {
        let event = '';
        const data = [];
        for (const line of raw.split(/\r?\n/)) {
            if (line === '' || line.startsWith(':')) continue;
            if (line.startsWith('event:')) event = line.slice(6).replace(/^ /, '');
            else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        }
        if (event !== 'activity') return null;
        const snapshot = snapshotOf(JSON.parse(data.join('\n')));
        if (!snapshot) throw new Error('Invalid AI activity frame');
        return snapshot;
    }

    async function readStream(fetchImpl, signal, onFrame) {
        const reader = bodyReader(await request(fetchImpl, API + '/stream', 'text/event-stream', signal), 'text/event-stream');
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let raw = '';
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                raw += decoder.decode(value, { stream: true });
                let delimiter;
                while ((delimiter = /\r?\n\r?\n/.exec(raw))) {
                    if (delimiter.index > MAX_FRAME) throw new Error('AI activity frame too large');
                    const frame = raw.slice(0, delimiter.index);
                    raw = raw.slice(delimiter.index + delimiter[0].length);
                    const snapshot = eventFrame(frame);
                    if (snapshot || frame === ': keep-alive') onFrame(snapshot);
                }
                if (raw.length > MAX_FRAME) throw new Error('AI activity frame too large');
            }
        } finally { void reader.cancel().catch(() => {}); }
    }

    function mount(doc, win) {
        const board = doc.getElementById('aia-buckets');
        const status = doc.getElementById('aia-status');
        const windowLabel = doc.getElementById('aia-window');
        if (!board || !status || !windowLabel) return;
        let active = null, again = null, paused = false, rendered = '', failures = 0, nextStreamAt = 0;
        const element = (tag, text, className) => {
            const node = doc.createElement(tag);
            if (text !== undefined) node.textContent = text;
            if (className) node.className = className;
            return node;
        };
        const state = (kind, message) => {
            status.dataset.state = kind;
            if (status.textContent !== message) status.textContent = message;
        };
        const clear = () => {
            rendered = '';
            windowLabel.hidden = true;
            windowLabel.textContent = '';
            board.replaceChildren();
        };

        function render(snapshot) {
            const signature = JSON.stringify(snapshot);
            if (signature === rendered) return;
            rendered = signature;
            const end = Date.parse(snapshot.as_of);
            windowLabel.textContent = dateFormat.format(end - WINDOW_HOURS * HOUR) + ' to ' + dateFormat.format(end) + ' UTC';
            windowLabel.hidden = false;
            state(snapshot.buckets.length ? 'ready' : 'empty', snapshot.buckets.length
                ? 'Published counts, newest completed hours first.'
                : 'No public counts were published for this window.');
            const groups = doc.createDocumentFragment();
            let lastHour, list;
            for (const bucket of snapshot.buckets) {
                if (bucket.hour !== lastHour) {
                    lastHour = bucket.hour;
                    const group = element('section', undefined, 'aia-hour');
                    const heading = element('h3');
                    const time = element('time', dateFormat.format(Date.parse(bucket.hour)) + ' UTC');
                    time.dateTime = bucket.hour;
                    heading.append(time);
                    list = element('ul', undefined, 'aia-grid');
                    // Keep list semantics in browsers that remove them for list-style:none.
                    list.setAttribute('role', 'list');
                    group.append(heading, list);
                    groups.append(group);
                }
                const card = element('li', undefined, 'aia-bucket');
                card.append(element('span', SITES.get(bucket.site), 'aia-site'),
                    element('span', KINDS.get(bucket.kind)),
                    element('strong', typeof bucket.count === 'number' ? numberFormat.format(bucket.count) : bucket.count, 'aia-count'));
                list.append(card);
            }
            board.replaceChildren(groups);
        }

        function stop() {
            clearTimeout(again);
            again = null;
            const previous = active;
            active = null;
            if (previous) previous.abort();
            clear();
            state('loading', 'Checking for published activity…');
        }

        async function start() {
            if (paused || doc.hidden || active || again) return;
            const lease = new AbortController();
            active = lease;
            const fetchImpl = win.fetch.bind(win);
            let deadline, lifetime, lastWindow = '', firstFrame = false, checked = false, triedStream = false, ended = false;
            function arm(ms) {
                clearTimeout(deadline);
                deadline = setTimeout(() => lease.abort(), ms);
            }
            function accept(snapshot) {
                if (active !== lease || lease.signal.aborted) return;
                if (snapshot.as_of < lastWindow) throw new Error('AI activity window moved backwards');
                lastWindow = snapshot.as_of;
                render(snapshot);
            }
            try {
                arm(8000);
                accept(await readSnapshot(fetchImpl, lease.signal));
                if (active !== lease || lease.signal.aborted) return;
                checked = true;
                failures = 0;
                if (Date.now() < nextStreamAt) return; // periodic GET while the stream is unavailable
                triedStream = true;
                arm(8000);                     // initial stream frame, not just headers
                lifetime = setTimeout(() => { ended = true; lease.abort(); }, 5 * 60000 + 5000); // the page's own cap is planned too
                await readStream(fetchImpl, lease.signal, snapshot => {
                    if (active !== lease || lease.signal.aborted) return;
                    if (snapshot) {
                        accept(snapshot);
                        firstFrame = true;
                        failures = 0;
                    }
                    if (firstFrame) arm(40000); // the server sends a frame or keepalive every 15s
                });
                // The server closes each stream after 5 minutes on purpose. A clean close after
                // a valid frame keeps what is shown; only an error or a stale stream clears it.
                ended = true;
            } catch {
                // Invalid/missing data is an outage, never a count of zero.
            } finally {
                clearTimeout(deadline);
                clearTimeout(lifetime);
                if (active === lease) {
                    active = null;
                    lease.abort();
                    if (triedStream) nextStreamAt = Date.now() + (firstFrame ? 15000 : 60000);
                    if (!checked || (firstFrame && !ended)) {
                        clear();
                        state('unavailable', 'Published activity is unavailable right now. Checking again shortly.');
                    }
                    // A capacity-limited or absent SSE route cannot turn a valid, recent GET into an
                    // outage. Keep polling; if a GET fails or an established stream goes stale, clear it.
                    failures = checked ? 0 : Math.min(3, failures + 1);
                    const delay = checked ? (firstFrame ? 2000 : 15000) : 15000 * (2 ** (failures - 1));
                    again = setTimeout(() => { again = null; void start(); }, delay);
                }
            }
        }

        doc.addEventListener('visibilitychange', () => { if (doc.hidden) stop(); else void start(); });
        win.addEventListener('pagehide', () => { paused = true; stop(); });
        win.addEventListener('pageshow', () => { paused = false; void start(); });
        void start();
    }

    if (typeof module !== 'undefined' && module.exports) module.exports = { eventFrame, mount, readSnapshot, readStream, snapshotOf };
    else if (typeof document !== 'undefined') mount(document, window);
}());
