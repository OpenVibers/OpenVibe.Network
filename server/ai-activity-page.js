'use strict';

// UI consumer of network.ai-activity-summary@1. Does not install an API reader,
// collect events, or publish any data. No account context is required to serve it.
const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI at work · OpenVibe.Network</title>
<meta name="description" content="See published, anonymous AI activity across OpenVibe, one completed hour at a time.">
<meta name="robots" content="noindex, follow">
<meta name="color-scheme" content="dark light">
<link rel="canonical" href="https://openvibe.network/ai">
<!--ov:look-boot-->
<link rel="stylesheet" href="/css/ai-activity-page.css">
<script src="/shared/theme-loader.js" defer></script>
<script src="/js/ai-activity-page.js" defer></script>
</head>
<body>
<main class="aia-page">
  <nav class="aia-nav" aria-label="OpenVibe"><a href="/">OpenVibe.Network</a><a href="/privacy">Privacy</a></nav>
  <header class="aia-hero">
    <p class="aia-kicker">Around the network</p>
    <h1>AI at work</h1>
    <p>From clips to coding tasks, see the AI activity that OpenVibe sites have published. This view shows anonymous counts from the last 24 completed hours, in UTC.</p>
  </header>
  <section class="aia-board" aria-labelledby="aia-heading">
    <header class="aia-board-head">
      <h2 id="aia-heading">Published activity</h2>
      <p id="aia-window" hidden></p>
    </header>
    <p id="aia-status" class="aia-status" role="status" aria-live="polite">Activity updates are not loaded yet.</p>
    <noscript><p class="aia-status">Turn on JavaScript to see updated activity.</p></noscript>
    <div id="aia-buckets"></div>
  </section>
  <aside class="aia-note" aria-labelledby="aia-note-title">
    <h2 id="aia-note-title">What this page shows</h2>
    <p>Counts are shown by site, type of work, and completed hour. Small counts appear as “a few.” A missing count doesn’t mean nothing happened. Private and unlisted work isn’t counted here.</p>
  </aside>
</main>
</body>
</html>`;

function mount(app, { applyLook = require('./look-boot').apply } = {}) {
    const html = applyLook(HTML);
    app.get('/ai', (_req, res) => res.set('Cache-Control', 'public, max-age=0').type('html').send(html));
}

module.exports = { mount };
