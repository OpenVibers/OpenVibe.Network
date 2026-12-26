'use strict';
/**
 * A promotional API credit among a coding agent's windows is no plan window (plan card 59, W3-USAGE-04). A window
 * resets: what was used comes back at its reset. A credit expires: what is left is lost and nothing comes back. Links
 * from before Codes #802 still report credits among the windows, so every Network reader of those windows asks here:
 * the menu's AI plans (server/usage/routes.js) and the Frame's harnesses and coding road (server/frame/resources.js).
 *
 * The same rule as Codes' engine/credit-expiry.js isCreditExpiry: an item is a credit when its expiry reads as a date
 * and its kind, type or category says credit, grant, promo, bonus or trial, or it has no reset. With no readable
 * expiry it stays the window it says it is (a "credits" plan that resets is one).
 *
 *   isCredit(item)        is a reported item a credit rather than a window?
 *   plansOf(windows)      the windows to read as plan windows: the plan windows when there is one, else the credits as
 *                         the only budget the agent has, with no reset (a spent one must still read as spent, never
 *                         as "no limit"; Codes' budgetOf answers the same from a newer Link).
 */
const CREDIT = /credit|grant|promo|bonus|trial/i;
const LABELS = ['kind', 'type', 'category'];
const EXPIRY = ['expires_at', 'expiresAt', 'expires'];
const RESET = ['resets_at', 'reset_at', 'resets', 'resetAt'];
const RESET_FIELDS = new Set(RESET);

const has = (v) => v != null && !(typeof v === 'string' && !v.trim());
const first = (item, keys) => {
    for (const k of keys) if (has(item[k])) return item[k];
    return undefined;
};

/** An expiry that reads as a date: epoch seconds or milliseconds, or a date string Date reads. */
function dated(v) {
    if (typeof v === 'number' || (typeof v === 'string' && /^\s*\d{1,16}\s*$/.test(v))) return Number.isFinite(Number(v)) && Number(v) > 0;
    return typeof v === 'string' && Number.isFinite(Date.parse(v));
}

function isCredit(item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    if (!dated(first(item, EXPIRY))) return false;
    if (LABELS.some((k) => typeof item[k] === 'string' && CREDIT.test(item[k]))) return true;
    return first(item, RESET) === undefined;
}

function plansOf(windows) {
    const list = (Array.isArray(windows) ? windows : []).filter((w) => w && typeof w === 'object');
    const plans = list.filter((w) => !isCredit(w));
    if (plans.length) return plans;
    return list.map((w) => Object.fromEntries(Object.entries(w).filter(([k]) => !RESET_FIELDS.has(k))));
}

module.exports = { isCredit, plansOf };
