/* ════════════════════════════════════════════════════
   My machines: the owner's switch for routes (plan routes 12-22, R5). A machine of yours carries other people's
   OpenVibe connections only after you switch it on here (link_egress_devices.routes_on, off by default); switching it
   off ends what it carries. GET / PUT /api/v1/me/route-sharing (server/link/routing-admin.js), which answers only while
   NETWORK_ROUTES is on: until then no switch is drawn. One read per drawing of the list; machines.js calls
   mcRouteSwitch(m) in each card's "For other people". Classic script; uses machines.js's mcRow, mcEl and mcSay.
   ════════════════════════════════════════════════════ */
let mcRouteRead = null;
let mcRouteReadAt = 0;
function mcRouteSharing() {
    // A read at most every 30 s: every card drawn in one pass shares it.
    if (!mcRouteRead || Date.now() - mcRouteReadAt > 30000) {
        mcRouteReadAt = Date.now();
        mcRouteRead = apiFetch('/api/v1/me/route-sharing').catch(() => null);
    }
    return mcRouteRead;
}

function mcRouteSwitch(m) {
    if (!m || !m.principal_id) return null;
    const slot = mcEl('div', 'mc-route-sharing', [], { hidden: '' });
    mcRouteSharing().then((out) => {
        const mine = out && Array.isArray(out.machines) ? out.machines.find((x) => x.node_id === m.principal_id) : null;
        if (!mine) { slot.remove(); return; }
        const name = m.name || 'This computer';
        const row = mcRow(`mc-${m.id}-routes`, 'fa-globe', 'Carry other people\u2019s OpenVibe connections', out.explanation, mine.routes_on, async (box) => {
            box.disabled = true;
            try {
                const saved = await apiFetch(`/api/v1/me/route-sharing/${encodeURIComponent(m.principal_id)}`, { method: 'PUT', body: JSON.stringify({ on: box.checked }) });
                box.checked = saved.routes_on === true;
                mine.routes_on = box.checked;
                mcSay(box.checked ? `Saved. Other people\u2019s OpenVibe connections may go out through ${name}.` : `Saved. ${name} carries no one else\u2019s connections, and what it carried has ended.`);
            } catch (e) {
                box.checked = !box.checked;
                mcSay((e && e.status === 409) ? `${name} has not connected through Link yet. Start Link on it, then try again.` : ((e && e.message) || 'That did not save. Try again.'), true);
            }
            box.disabled = !mine.linked && !box.checked;
        }, { disabled: !mine.linked && !mine.routes_on, hint: mine.linked ? 'Off by default. Off again ends what it carries.' : 'Start Link on this computer first: then this switch works.' });
        // The network's own glyph (data-ov-icon), in place of the Font Awesome name mcRow draws.
        const ic = row.querySelector('.mc-role-ic');
        if (ic) ic.replaceChildren(mcEl('i', '', [], { 'data-ov-icon': 'route', 'aria-hidden': 'true' }));
        slot.replaceChildren(row);
        slot.hidden = false;
    });
    return slot;
}
