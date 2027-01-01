'use strict';
/**
 * The privacy page's line for the OpenVibe exit's abuse log (server/link/exit.js, link_exit_log): a row of "How long we
 * keep things", before "Your account". Shared's template serves every site; only Network keeps this log, so the row is
 * added here, as the AI companies section is (./ai-companies.js).
 */
const WHAT = 'Browsing through an OpenVibe exit';
const HOW = 'When a desk you use browses through one of OpenVibe’s exits, we keep a private record of each connection: the session, your account, the site’s name and port, when it started and ended, and how many bytes went through. It is there to answer complaints about that address. Only staff who handle abuse can read it. It is in your data download. It is deleted after 30 days, or with your account, unless a complaint holds it; then it is kept until that complaint is settled.';
const ROW = `<tr><th scope="row">${WHAT}</th><td>${HOW}</td></tr>`;

/** The page with the row in its keep table; a page without that table is unchanged. */
function insert(html) {
    const table = /(<h2 id="[^"]+">How long we keep things<\/h2><div class="ov-legal-keep"><table>[\s\S]*?)(<tr><th scope="row">Your account<\/th>|<\/tbody>)/.exec(html);
    if (!table || html.includes(ROW)) return html;
    const at = table.index + table[1].length;
    return html.slice(0, at) + ROW + html.slice(at);
}

module.exports = { insert, WHAT, HOW };
