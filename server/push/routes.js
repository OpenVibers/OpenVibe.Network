'use strict';

const express = require('express');
const router = express.Router();
const pushService = require('./push-service');

// All routes require auth (middleware applied by parent)

/** GET /api/push/vapid-key — return the public VAPID key for client subscription */
router.get('/vapid-key', async (req, res) => {
    const key = await pushService.getPublicKey();
    if (!key) return res.status(503).json({ error: 'Push notifications not configured' });
    res.json({ publicKey: key });
});

/** POST /api/push/subscribe — save a PushSubscription; optional source: where it was turned on from (counted only) */
router.post('/subscribe', async (req, res) => {
    try {
        const { subscription, source } = req.body;
        if (!subscription) return res.status(400).json({ error: 'Missing subscription' });
        await pushService.subscribe(req.user.id, subscription, { source });
        res.json({ success: true });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

/** POST /api/push/unsubscribe — remove a PushSubscription */
router.post('/unsubscribe', async (req, res) => {
    const { endpoint } = req.body;
    if (!endpoint) return res.status(400).json({ error: 'Missing endpoint' });
    await pushService.unsubscribe(req.user.id, endpoint);
    res.json({ success: true });
});

/**
 * GET /api/push/status — check subscription + live notification preferences.
 * Both choices are awaited: the reads are async, and an unawaited one was a Promise, so "stream" always read as off
 * and "stream_live_all" never as on. No saved row is the default (stream on, every go-live off); a read that fails,
 * or no notification service, answers 503 rather than passing the defaults off as the person's choice.
 */
router.get('/status', async (req, res) => {
    const notifService = req.app.locals.notificationService;
    if (!notifService) return res.status(503).json({ error: 'Notification service unavailable' });
    let subs, streamPref, allLivePref;
    try {
        const db = req.app.locals.db;
        [subs, streamPref, allLivePref] = await Promise.all([
            db.prepare('SELECT id, endpoint, created_at FROM push_subscriptions WHERE user_id = ?').all(req.user.id),
            notifService._getPrefByCategory.get(req.user.id, 'stream'),
            notifService._getPrefByCategory.get(req.user.id, 'stream_live_all'),
        ]);
    } catch {
        return res.status(503).json({ error: 'Push status unavailable' });
    }
    streamPref = streamPref || { enabled: 1 };
    allLivePref = allLivePref || { enabled: 0 };

    res.json({
        ok: true,
        subscribed: subs.length > 0,
        subscription_count: subs.length,
        preferences: {
            stream_enabled: !!streamPref.enabled,
            stream_live_all: !!allLivePref.enabled,
        },
    });
});

/**
 * PUT /api/push/live-preferences — every go-live on or off ({ stream_live_all: true|false }).
 * The value goes to setPreference as sent, so it is read by the same rule as PUT /api/notifications/preferences:
 * true/false (1/0 and their strings) or null (off); anything else is a 400. It was `!!value`, so "false" (or "off",
 * or {}) turned every go-live ON. A save that fails answers 503, never ok: the choice was not kept.
 */
router.put('/live-preferences', async (req, res) => {
    const { stream_live_all } = req.body || {};
    const notifService = req.app.locals.notificationService;
    if (!notifService) return res.status(503).json({ error: 'Notification service unavailable' });

    if (stream_live_all !== undefined) {
        try {
            await notifService.setPreference(req.user.id, 'stream_live_all', {
                enabled: stream_live_all,
                sound: 1,
                toasts: 1,
            });
        } catch (err) {
            if (err && err.status === 400) return res.status(400).json({ error: 'stream_live_all must be true or false' });
            return res.status(503).json({ error: 'Could not save the go-live choice' });
        }
    }

    res.json({ ok: true });
});

module.exports = router;
