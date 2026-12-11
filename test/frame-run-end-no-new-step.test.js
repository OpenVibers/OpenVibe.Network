'use strict';
// A run that ends with no new step still ends its stream (12-11, Codex's trace on openvibe.codes: a Codes task's last
// step came while it still ran, then it finished with no new step; the Frame read the run only on fresh steps, never
// said done, and the composer showed Working until a reload). The Frame reads the run every few seconds without fresh
// steps too, and sends run { status: done } and end.
const assert = require('assert');
const http = require('http');
const express = require('express');
const { createFrameRuns } = require('../server/frame/runs');

const TOKEN = 'Bearer tok_person_1234567890';
const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve(s)); });
const sendJson = (res, status, body) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };

(async () => {
    const started = Date.now();
    // The task's two steps exist from the start; it reads done 2 s later, with no step added.
    const status = () => (Date.now() - started > 2000 ? 'done' : 'running');
    const codes = await listen((req, res) => {
        const u = new URL(req.url, 'http://x');
        // Codes answers a run in AG-UI shape, its steps inside: both steps exist from the start; it succeeds 2 s later.
        if (u.pathname === '/api/v1/runs/tsk_CODES1') {
            return sendJson(res, 200, { id: 'tsk_CODES1', title: 'hello.txt', status: status() === 'done' ? 'succeeded' : 'running', started_at: '2026-12-11T01:54:40Z',
                ...(status() === 'done' ? { ended_at: '2026-12-11T01:55:21Z' } : {}),
                steps: [{ kind: 'tool', title: 'Edit', text: 'Edited hello.txt', status: 'done' }, { kind: 'think', text: 'Done: one line added.', status: 'done' }] });
        }
        return sendJson(res, 404, { error: 'not found' });
    });
    const urls = { codes: `http://127.0.0.1:${codes.address().port}`, chat: 'http://127.0.0.1:9', actor: 'http://127.0.0.1:9' };
    const frame = createFrameRuns({ svcUrl: (name, fallback) => urls[name] || fallback, personOf: async () => ({ subject_id: 'usr_01K9R2V6M8Q4T0B7C3D5E9F2GH' }), log: { warn() {} }, since: 0 });
    const app = express();
    app.use('/api/frame/runs', frame.router);
    const server = await listen(app);
    try {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/frame/runs/codes:tsk_CODES1/events`, { headers: { authorization: TOKEN } });
        assert.strictEqual(r.status, 200);
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let text = '';
        const end = Date.now() + 15000;
        while (Date.now() < end && !/event: end/.test(text)) {
            const { value, done } = await reader.read();
            if (done) break;
            text += dec.decode(value, { stream: true });
        }
        try { await reader.cancel(); } catch { /* closed */ }
        const events = text.split('\n\n').filter(Boolean).map((b) => ({ event: (/^event: (.+)$/m.exec(b) || [])[1], data: JSON.parse((/^data: (.+)$/m.exec(b) || [, '{}'])[1]) }));
        const ended = events.find((e) => e.event === 'end');
        assert.ok(ended, `the stream ends though no step came after the run finished (${events.map((e) => e.event).join(',')})`);
        assert.strictEqual(ended.data.status, 'done');
        const lastRun = events.filter((e) => e.event === 'run').pop();
        assert.ok(lastRun && lastRun.data.run.status === 'done', 'the run reads done before the end');
        assert.ok(Date.now() - started < 9000, 'within a few seconds of finishing');
        console.log('frame-run-end-no-new-step: a run that finishes with no new step ends its stream');
    } finally {
        server.close(); codes.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
