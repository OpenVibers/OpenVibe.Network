'use strict';

// The first AI-at-work milestone is an anonymous read boundary, not a consumer. Only a
// server-provided reader of verified public rollups may supply rows; production has no
// reader until the consent/visibility-aware rollup is installed. No raw events enter here.
const MOUNT = '/api/v1/ai/activity';
const HOUR = 3600000;
const WINDOW_HOURS = 24;
const SITES = new Set(['ai', 'blog', 'bot', 'codes', 'live', 'media']);
const KINDS = new Set(['agent_work', 'ai_run', 'ai_clip', 'chat_summary', 'blog_draft', 'image', 'coding_task', 'lending']);
const ROW_KEYS = new Set(['site', 'kind', 'hour', 'count', 'visibility', 'public_verified', 'finalized']);
const MAX_BUCKETS = SITES.size * KINDS.size * WINDOW_HOURS;
const UTC_HOUR = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):00:00\.000Z$/;
const UNAVAILABLE = Symbol('ai.activity_unavailable');

function project(rows, to) {
    const buckets = new Map(), duplicate = new Set();
    const from = to - WINDOW_HOURS * HOUR;
    for (const row of rows) {
        if (!row || typeof row !== 'object' || Object.keys(row).some(key => !ROW_KEYS.has(key))
            || row.visibility !== 'public' || row.public_verified !== true || row.finalized !== true
            || !SITES.has(row.site) || !KINDS.has(row.kind)
            || typeof row.hour !== 'string' || !UTC_HOUR.test(row.hour)
            || !Number.isSafeInteger(row.count) || row.count < 1) continue;
        const at = Date.parse(row.hour);
        if (!(at >= from && at < to) || new Date(at).toISOString() !== row.hour) continue;
        const id = row.hour + '/' + row.site + '/' + row.kind;
        if (duplicate.has(id)) continue;
        if (buckets.has(id)) { buckets.delete(id); duplicate.add(id); continue; }
        // Each kind is floored independently. No separate exact total can undo suppression.
        buckets.set(id, { site: row.site, kind: row.kind, hour: row.hour, count: row.count < 3 ? 'a few' : row.count });
    }
    return {
        as_of: new Date(to).toISOString(), window_hours: WINDOW_HOURS, timezone: 'UTC',
        buckets: [...buckets.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => row),
    };
}

function mount(app, {
    // Readers must current-verify public visibility and supply immutable, finalized UTC-hour
    // rollups. If one is withdrawn, remove its bucket rather than publishing a revised count.
    // No person is ever a public aggregate dimension; exclude private/unlisted work upstream.
    readClosedPublicRollups = async () => [], clock = Date.now, intervalMs = 15000, readMs = 1500, lifetimeMs = 5 * 60000,
} = {}) {
    let active = 0;
    async function snapshot() {
        const to = Math.floor(clock() / HOUR) * HOUR;
        const controller = new AbortController();
        let timer;
        try {
            const rows = await Promise.race([
                Promise.resolve().then(() => readClosedPublicRollups({ from: to - WINDOW_HOURS * HOUR, to, signal: controller.signal })),
                new Promise(resolve => {
                    timer = setTimeout(() => { controller.abort(); resolve(UNAVAILABLE); }, readMs);
                    timer.unref();
                }),
            ]);
            // A failed, late or malformed read is an outage, never "nothing was published".
            // An answer that arrives after the timeout is dropped with the aborted read.
            if (!Array.isArray(rows) || rows.length > MAX_BUCKETS) return UNAVAILABLE;
            return project(rows, to);
        } catch { return UNAVAILABLE; }
        finally { clearTimeout(timer); }
    }
    function headers(req, res, next) {
        res.set('Cache-Control', 'no-store, no-transform');
        if (Object.keys(req.query || {}).length) return res.status(400).json({ error: 'ai.activity_query_not_supported' });
        return next();
    }

    app.get(MOUNT, headers, async (req, res) => {
        const current = await snapshot();
        if (current === UNAVAILABLE) return res.set('Retry-After', '15').status(503).json({ error: 'ai.activity_unavailable' });
        res.json(current);
    });
    app.get(MOUNT + '/stream', headers, (req, res) => {
        if (req.method === 'HEAD') return res.type('text/event-stream').end();
        if (active >= 64) return res.set('Retry-After', '15').status(503).end();
        let stopped = false, busy = false, waitingForDrain = false, timer, expiry, last;
        active++;
        const onDrain = () => { waitingForDrain = false; };
        function stop() {
            if (stopped) return;
            stopped = true;
            active--;
            clearInterval(timer);
            clearTimeout(expiry);
            res.removeListener('drain', onDrain);
        }
        function end() {
            stop();
            if (res.writableEnded || res.destroyed) return;
            if (waitingForDrain) res.destroy(); // Don't extend the stream lifetime waiting on a stalled reader.
            else res.end();
        }
        res.once('close', stop);
        res.once('finish', stop);
        res.type('text/event-stream').set('X-Accel-Buffering', 'no');
        res.flushHeaders();
        async function tick() {
            if (busy || waitingForDrain || stopped) return;
            busy = true;
            try {
                const current = await snapshot();
                if (stopped) return;
                // No frame for an outage: an empty frame would read as "nothing published". The
                // client's next GET answers 503 and shows the outage instead of stale counts.
                if (current === UNAVAILABLE) return end();
                const next = JSON.stringify(current);
                const frame = next === last ? ': keep-alive\n\n' : 'event: activity\ndata: ' + next + '\n\n';
                last = next;
                // A false result means these bytes were queued, not rejected. Hold at most one frame
                // in the writer, then let the next poll read a fresh projection when it can be sent.
                if (!res.write(frame)) {
                    waitingForDrain = true;
                    res.once('drain', onDrain);
                }
            } catch { end(); }
            finally { busy = false; }
        }
        timer = setInterval(tick, intervalMs);
        expiry = setTimeout(end, lifetimeMs);
        timer.unref();
        expiry.unref();
        void tick();
    });
}

module.exports = { MOUNT, mount };
