'use strict';
/**
 * The site descriptor the shared legal kit renders (openvibe-shared/legal). It carries one fact
 * about the network's own state: whether OpenVibe.Chat's public chat archive is live, so the
 * privacy page says what is true instead of calling a live archive a preparation
 * (plan-public-chat-1218 piece 5). The operator turns it on with OV_CHAT_ARCHIVE=1 when Chat's
 * archive is open; until then the page keeps the launch words.
 */
function legalSite(env = process.env) {
    const live = String((env && env.OV_CHAT_ARCHIVE) || '') === '1';
    return { id: 'network', service: 'network', host: 'openvibe.network', name: 'OpenVibe.Network', profile: 'account', archive: live ? 'live' : 'preparing' };
}

module.exports = { legalSite };
