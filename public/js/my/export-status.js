/* ═══════════════════════════════════════════════════════════
   OpenVibe.Network — account hub (/my): what a built data export holds (W3-RIGHTS-02).
   network.account-export@1 services[]: a missing service did not answer; a received one with a non-empty truncated
   list cut those files at a limit; with an empty list it sent everything; without a list it said neither. Each gets
   its own sentence, so a cut is never read as complete and a missing service never as a cut. The README in the
   .zip says the same. Classic script, global scope: my/profile.js calls exportStatusLines.
   ═══════════════════════════════════════════════════════════ */
function exportStatusLines(services) {
    const list = Array.isArray(services) ? services : [];
    const missing = list.filter((s) => s.status === 'missing').map((s) => s.service);
    const got = list.filter((s) => s.status === 'received');
    const cut = got.filter((s) => Array.isArray(s.truncated) && s.truncated.length);
    const lines = [];
    if (missing.length) lines.push(`Missing: ${missing.join(', ')} did not answer in time, so nothing of theirs is in this copy. Ask again tomorrow for a complete copy.`);
    if (cut.length) lines.push(`Cut at a limit, so these files are not whole: ${cut.map((s) => `${s.service} (${s.truncated.join(', ')})`).join('; ')}.`);
    if (!missing.length && !cut.length && got.length) {
        lines.push(got.every((s) => Array.isArray(s.truncated))
            ? 'Complete: every service sent all of its files.'
            : 'Every service answered, and none said a file was cut.');
    }
    return lines;
}
if (typeof module !== 'undefined' && module.exports) module.exports = { exportStatusLines };
