'use strict';

/**
 * Pastes alike as one card ("12 more like this"): the card carries `more_alike` (how many more) and `alike_url`
 * (Community's list of them), fields feed.item@1 does not define at the pinned Contracts (its top level allows no other
 * field). Until a pin defines `more_alike`, the feed folds nothing: a row is never left out without its card saying so.
 * The collector stores the mark either way (sources.js), and the search examples leave marked rows out either way.
 * `cardsKnown` is read at each request, so a test can switch it on.
 */
const contracts = require('openvibe-contracts');

const cardsKnown = (() => { try { return !!contracts.schema('feed.item@1')?.properties?.more_alike; } catch { return false; } })();

// Community's public list of one key's pastes (OpenVibe.Community #819); the key is checked where it is stored.
const ALIKE_KEY = /^[A-Za-z0-9_-]{1,64}$/;
const alikeUrl = (key) => `https://openvibe.community/pastes?open=${encodeURIComponent(key)}#alike-${encodeURIComponent(key)}`;

/** Community's `alike` of one entry → { key, count } or null (no mark, or one this does not read). */
function markOf(alike) {
    if (!alike || typeof alike !== 'object') return null;
    const key = typeof alike.key === 'string' && ALIKE_KEY.test(alike.key) ? alike.key : null;
    const count = Number(alike.count);
    return key && Number.isSafeInteger(count) && count >= 1 ? { key, count } : null;
}

module.exports = { cardsKnown, ALIKE_KEY, alikeUrl, markOf };
