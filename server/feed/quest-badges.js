'use strict';

// The public Quest catalogue emblem, on a host each OpenVibe site can draw. Unlike
// the store-picture relay, there is no address or signature supplied by the reader:
// the operator config selects one origin, and the public quest ID selects one path.
const LIMIT = 64 * 1024;
const DEADLINE = 5000;
const TYPE = 'image/svg+xml';
const validId = id => typeof id === 'string' && id.length >= 1 && id.length <= 80 && !/[^a-z0-9-]/.test(id);

function configuredOrigin(base) {
    try {
        const u = new URL(base);
        if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null;
        return u.origin;
    } catch { return null; }
}

function createQuestBadges({ questUrl, fetchImpl = globalThis.fetch } = {}) {
    const origin = configuredOrigin(questUrl);

    async function handle(req, res) {
        const id = req.params.id;
        const fail = status => { if (!res.destroyed) res.status(status).set('Cache-Control', 'no-store').end(); };
        // Express can decode/accept variants; admit only the one canonical, strictly
        // bounded path, without reusing a caller's query, host, headers or cookies.
        if (!origin || !validId(id) || req.path !== '/badges/quests/' + id + '.svg') return fail(404);
        const address = new URL('/quests/' + id + '/badge.svg?shape=square', origin);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), DEADLINE);
        const onClose = () => controller.abort();
        res.once('close', onClose);
        try {
            const upstream = await fetchImpl(address.href, {
                method: 'GET', headers: { Accept: TYPE }, credentials: 'omit',
                redirect: 'error', signal: controller.signal,
            });
            if (upstream.status === 404 || upstream.status === 410) return fail(404);
            if (upstream.status !== 200 || String(upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() !== TYPE) return fail(502);
            const length = Number(upstream.headers.get('content-length'));
            if (length > LIMIT || !upstream.body) return fail(502);
            let size = 0;
            const parts = [], reader = upstream.body.getReader();
            // Bound decoded bytes as they arrive; Content-Length may be absent, compressed
            // or untrustworthy. The same absolute deadline covers both headers and body.
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value.byteLength > LIMIT - size) return fail(502);
                if (value.byteLength) { size += value.byteLength; parts.push(Buffer.from(value)); }
            }
            if (controller.signal.aborted) return fail(504);
            if (!size) return fail(502);
            if (res.destroyed) return;
            res.status(200).set({
                'Content-Type': TYPE,
                'Content-Length': String(size),
                'Cache-Control': 'public, max-age=86400',
                'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
                'X-Content-Type-Options': 'nosniff',
                'Cross-Origin-Resource-Policy': 'cross-origin',
                'Access-Control-Allow-Origin': '*',
            }).end(Buffer.concat(parts, size));
        } catch {
            // Never relay an upstream error document or address.
            return fail(controller.signal.aborted ? 504 : 502);
        } finally {
            clearTimeout(timer);
            res.removeListener('close', onClose);
            // Also releases an unread, oversized, refused or disconnected response.
            controller.abort();
        }
    }

    return { handle };
}

module.exports = { createQuestBadges };
