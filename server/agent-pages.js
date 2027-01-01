'use strict';
// The public pages the agent layer serves as HTML and as Markdown twins (openvibe-shared/agent-layer):
// the front door, open stats and the OpenVibeBot page. Each is rendered by the same server renderer the
// page itself uses, so the twin cannot drift from the page. Nothing here is personalised.
const home = require('./home/render');
const stats = require('./stats/open');
const bot = require('./bot/page');
const agentsPage = require('./agents/page');
const { stamp } = require('./shared-rev');

function createAgentPages({ openStats, release = null } = {}) {
    const releaseId = release && release.release;
    // Shared's agent layer writes these HTML bytes directly, not through res.send's stamp.
    // Give them the same first-paint head before the layer computes the response's own tag.

    async function renderPublicPage(path, { query } = {}) {
        if (path === '/') return { html: home.render({ releaseId }).html };
        if (path === '/stats') {
            const days = stats.windowOf(query && query.get('days'));
            let data = null;
            try { data = await openStats.collect(days); } catch { data = null; }
            return { html: stamp(stats.render(data, days, { releaseId })) };
        }
        // /ai has its own range-aware handler and public examples. The layer's automatic twin reads that same HTML.
        if (path === '/ai') return null;
        if (path === '/bot') return { html: stamp(bot.render({ releaseId })) };
        // /agents (12-17, M19): gathered live per site, cached an hour in the page module; never throws.
        if (path === '/agents') return { html: stamp(await agentsPage.renderPage({ releaseId })) };
        return null;
    }

    return { renderPublicPage };
}

module.exports = { createAgentPages };
