'use strict';
/** Public menu day counts. People are the footer's and the feed's (frame/people-counts.js): people_today the day's
 * distinct people, people_here_now the last 30 minutes', also the first of the small cards (stats). The other cards are
 * the public feed's (frame/today-counts.js). Report's /api/v1/stats gives the day's new accounts (joined_today);
 * unsupported daily stream, post and video counts stay null until Report publishes them. */
const express = require('express');
const { localStats } = require('./today-counts');
const { secondsLeft } = require('./people-counts');

const DAY = 86_400_000;
const TTL = 5 * 60_000;
const MAX_STALE = 60 * 60_000;
const count = (v) => Number.isSafeInteger(Number(v)) && Number(v) >= 0 && v != null ? Number(v) : null;

function createToday({ db, reportUrl, fetchImpl = globalThis.fetch, now = Date.now, people = null } = {}) {
    let cached = null, expires = 0, inflight = null, lastLocal = null;
    async function read() {
        const base = String(reportUrl || 'http://127.0.0.1:5080').replace(/\/$/, '');
        const get = async (days) => {
            const r = await fetchImpl(`${base}/api/v1/stats?days=${days}`, { signal: AbortSignal.timeout(5000) });
            return r.ok ? await r.json() : null;
        };
        const started = now();
        const today = new Date(started).toISOString().slice(0, 10);
        const first = new Date(Date.parse(`${today}T00:00:00Z`) - 13 * DAY).toISOString().slice(0, 10);
        // Report normalises all windows except 7, 30 and 90 days to 30; use its 30-day series and select 14 dates.
        // `ended`: each finished day's people as that day ended; a day that could not be read is null, never a zero.
        const [fourteen, local, ended] = await Promise.all([
            get(30).catch(() => null),
            db ? localStats(db, started).catch(() => null) : null,
            people ? people.daily(first).catch(() => null) : null,
        ]);
        const measured = now();
        if (local) lastLocal = { at: started, stats: local };
        if (lastLocal && measured >= lastLocal.at + MAX_STALE) lastLocal = null;
        expires = Math.min(measured + TTL, lastLocal ? lastLocal.at + MAX_STALE : Infinity);
        const history = (rows) => Array.isArray(rows) ? rows.filter(r => r && typeof r.day === 'string') : [];
        const joined = new Map(history(fourteen?.accounts?.daily).map((x) => [x.day, count(x.n)]));
        const activity = new Map(history(fourteen?.activity_daily).map((x) => [x.day, x]));
        const series = Array.from({ length: 14 }, (_, i) => {
            const day = new Date(Date.parse(`${today}T00:00:00Z`) - (13 - i) * DAY).toISOString().slice(0, 10);
            const a = activity.get(day) || {};
            return { day, people: ended ? ended.get(day) ?? null : null, joined: joined.get(day) ?? null,
                streams: count(a.streams), posts: count(a.posts), new_videos: count(a.new_videos) };
        });
        const a = activity.get(today) || {};
        return { title: 'OpenVibe in the last 24 hours', stats: lastLocal ? lastLocal.stats : [],
            day: today, people_today: null, people_here_now: null, joined_today: series[13].joined,
            streams_today: count(a.streams),
            posts_today: count(a.posts), new_videos_today: count(a.new_videos), series, updated_at: new Date(now()).toISOString() };
    }
    async function days() {
        if (cached && now() < expires && cached.day === new Date(now()).toISOString().slice(0, 10)) return cached;
        inflight = inflight || read().then((value) => { cached = value; return value; }).finally(() => { inflight = null; });
        return await inflight;
    }
    /** The day's part as kept for five minutes, and the people of this minute (the same reading the footer shows). */
    async function get() {
        let value = await days();
        if (!people) return value;
        let c = await people.read(now());
        // Midnight came in between: both parts again, so one answer never carries two days.
        if (c.day !== value.day) { value = await days(); c = await people.read(now()); }
        const n = c.today ? c.today.n : null, here = c.here_now ? c.here_now.n : null;
        // A reading that failed shows no card: an unknown number is never a zero.
        const card = here === null ? [] : [{ id: 'now', label: 'Here now', value: here, series: Array(14).fill(null), href: 'https://openvibe.network/' }];
        return { ...value, stats: [...card, ...value.stats], people_today: n, people_here_now: here,
            series: value.series.map((x) => (x.day === c.day ? { ...x, people: n } : x)) };
    }
    const router = express.Router();
    router.get('/', async (_req, res) => {
        try {
            const value = await get();
            // Its people numbers are this minute's: no copy is kept past the minute (frame/people-counts.js), and none of an
            // answer they are missing from.
            const at = now(), keep = Math.min(secondsLeft(at), Math.max(0, Math.floor((expires - at) / 1000)));
            const whole = !people || (value.people_here_now !== null && value.people_today !== null);
            res.set({ 'Cache-Control': whole ? `public, max-age=${keep}` : 'no-store', 'Access-Control-Allow-Origin': '*',
                'Cross-Origin-Resource-Policy': 'cross-origin' }).json(value);
        } catch (err) {
            console.error('[FrameToday] read:', err);
            res.status(503).json({ error: 'frame.today_unavailable' });
        }
    });
    return { router, get };
}

module.exports = { createToday };
