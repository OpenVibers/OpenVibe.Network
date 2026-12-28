'use strict';

/**
 * Rich achievement cards (docs/achievement-cards.md) enter with the Contracts release that defines feed.achievement@1,
 * the feed.item@1 achievements field and quest.completed@1 (OpenVibe.Contracts #637). Until the pin carries them the
 * feed keeps its old wire shape and Network neither subscribes to nor maps those events: asking the pinned library
 * about a contract it does not know throws, and a throw there fails the whole feed page or the Events inbox.
 */
const contracts = require('openvibe-contracts');

const known = (name) => { try { return !!contracts.schema(name); } catch { return false; } };
const consumed = (() => {
    try { return new Set(require('openvibe-contracts/manifests/services/network.json').eventsConsumed || []); } catch { return new Set(); }
})();

// A card may carry achievements only when both the item contract and the achievement contract know them.
const cardsKnown = known('feed.achievement@1') && !!contracts.schema('feed.item@1')?.properties?.achievements;
const questCompletedKnown = known('quest.completed@1') && cardsKnown;

/** The feed sources whose public rows are achievement cards: one Quest group, a Games level or unlock, an Inventory item. */
const isAchievementRef = (service, type) => (service === 'quest' && type === 'achievement')
    || (service === 'games' && (type === 'level' || type === 'achievement'))
    || (service === 'inventory' && type === 'item');

/** The Events topics this feature adds, each only once the pinned Contracts declare that Network consumes it. */
const achievementTopics = () => [
    ...(questCompletedKnown && consumed.has('quest.completed') ? ['quest.completed'] : []),
    ...(consumed.has('community.comment.created') ? ['community.comment.created'] : []),
];

module.exports = { cardsKnown, questCompletedKnown, isAchievementRef, achievementTopics };
