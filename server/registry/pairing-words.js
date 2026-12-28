'use strict';
/**
 * What pairing a computer means, in one line (change list 13, the owner): the one place its words live. The machines
 * hub's pairing step on openvibe.link/machines draws it from the pairing's answer, and OpenVibe Link reads the same
 * words from GET /api/v1/machines/pairing-words, so the hub and Link's own pairing screen never say it two ways.
 *
 * It is true of what the code does by default, and test/machines-pairing-words.test.js checks that against the code:
 *   - its internet connection: your own agents browse from your computer's internet unless you turn it off
 *     (link_egress_settings.egress_via_link defaults to true, migration 0106; the switch is on openvibe.link/#browsing);
 *   - its files you allow: only once you turn on "Let my agents use this computer" on its card (Bot reports
 *     agent_computer, off until then), and then only the folders Link's computer plugin is set to;
 *   - nobody else: every switch on a machine's "For others" tab is off until you turn it on (shared desks, desktops and
 *     jobs, and link_access_settings, where a missing row is all off).
 *
 * Each link is a phrase of the sentence, so a client that cannot draw links still says the whole line. A link whose
 * switch belongs to one machine names it when the machine is known (#machine-<id>-you / -others on the hub), and goes to
 * the hub otherwise.
 */

const HUB = 'https://openvibe.link/machines';
const MACHINE = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/;
const TEXT = 'Your own agents can use this computer, its files you allow and its internet connection. Nobody else can, unless you switch sharing on.';

/** The line and its links, for one machine (Bot's dev_… id) or for a computer not paired yet. */
function pairingWords(machine) {
    const id = typeof machine === 'string' && MACHINE.test(machine) ? machine : null;
    const card = (tab) => (id ? `${HUB}#machine-${id}-${tab}` : HUB);
    return {
        text: TEXT,
        links: [
            { switch: 'files', text: 'its files you allow', href: card('you') },
            { switch: 'internet', text: 'its internet connection', href: 'https://openvibe.link/#browsing' },
            { switch: 'sharing', text: 'switch sharing on', href: card('others') },
        ],
        ...(id ? { machine: id } : {}),
    };
}

module.exports = { pairingWords, TEXT, HUB };
