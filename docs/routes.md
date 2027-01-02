# Routes in Network (plan routes 12-22, R2)

A **route** says what one kind of outgoing connection is for (`relay.example`), the hosts and ports it may reach, and an
ordered pool of **locations** it may leave from. An admin sets them up in one place; every site that uses
`openvibe-sdk/routes` follows within seconds. Code: [server/link/routing.js](../server/link/routing.js). Shapes:
openvibe-contracts `network.route*@1`, `network.route.changed`, `network.route.refused`.

Off unless `NETWORK_ROUTES` is on. Off means nothing below is mounted.

| Call | Who |
|---|---|
| `GET/PUT/DELETE /api/v1/admin/routes[/:name]` | a staff admin, signed in (`network.routes.manage`) |
| `GET/PUT/DELETE /api/v1/admin/route-locations[/:id]` | a staff admin, signed in |
| `GET /api/v1/routes`, `GET /api/v1/routes/:name` | `network.routes.read` |
| `POST /api/v1/routes/:name/open`, `POST /api/v1/routes/:name/health` | `network.routes.use` |
| `POST /api/v1/admin/routes/:name/test`, `GET /api/v1/admin/routes/:name/history` | a staff admin, signed in (the admin page) |
| `GET /api/v1/me/route-sharing`, `PUT /api/v1/me/route-sharing/:node` | the machine's owner, signed in (My machines) |

A first-party service (`svc:…`) sees OpenVibe's own routes (project `null`). A developer app sees its own project's
routes only (the `prj_…` in its token); another project's route is 404.

## Rules that are not options

- **A refusal is an answer.** A health report with state `refused` (401, 403, 429, a ban, a stop) pauses the whole
  route, ends every credential on it, sends `network.route.refused` and `network.route.changed` (`paused`). Open then
  answers 403 `route.paused` for every location. Only an admin's `resume` with the revision they read lifts it.
- Only the hosts and ports the route lists, written by an admin only. A credential names one host and one port; the
  location's recheck (`POST /api/v1/link-egress/open` with `route`) gets exactly that back.
- `official_only` routes (signed-in traffic) leave through official locations and `direct` only.
- A location's label must say whose machine it is: `official` is a platform node (or `direct`/`hosted`), `community`
  a person's node, `yours` a project's node. A person's machine carries nothing until its owner switches it on
  (`link_egress_devices.routes_on`, off by default, the switch on My machines), and stops when their monthly allowance is 0.
  Switching it off ends every route credential through that machine.
- A revoked node carries nothing: no credential is issued for it and an issued one is refused on recheck.
- A caller sees a location as id, kind, label, region and state only: never its node, its address or its owner.
- A cap is never got around by moving to another location: 429 `route.cap_reached`.

## The admin page (R5)

Admin → Routes ([public/js/admin/routes.js](../public/js/admin/routes.js), [server/link/routing-admin.js](../server/link/routing-admin.js))
is listed only for a staff admin, and only where `GET /api/v1/admin/routes` answers (so never while `NETWORK_ROUTES` is
off). Each route shows its live state, its pool in order (drag by the handle, or the arrow keys, to reorder), the pause a
refusal set with its reason and **Resume**, **Test** and **History**; below them every location with **On** and **Drain**.
Every change sends the revision the page read; a change someone made first is read again, never written over.

- **Test** answers what a site asking now would get (a location, `direct`, wait, or no) and, for each location, why it
  would be skipped (off, draining, resting after failures, not official, its owner has not switched it on, offline, full).
  It only decides: nothing connects and no credential is made.
- **History** is the route's `network.route.changed` and `network.route.refused` events, newest first, 30 at a time.
  They are kept in `network_route_events`, written in the same transaction as the event (the outbox is only a queue),
  for 90 days: an hourly cleanup deletes older ones (as `link_exit_log` is pruned), and the feed never shows one that
  waits for it. The cleanup runs whether `NETWORK_ROUTES` is on or not, so rows from a time it was on still go.
- **New route** and **Edit** ([public/js/admin/route-form.js](../public/js/admin/route-form.js)) send the whole route
  (`network.route-manage-request@1`): title, name (new only; a route keeps its name), hosts and ports (host names only,
  never an address), tunnel or connector, the strategy (with minutes for Takes turns, and a weight from 1 to 1000 for
  each location while it is Shared by weight; weights are dropped otherwise), the locations in the pool, what happens
  when none can carry it, the caps (connections at once, GB a month; empty is no limit), Carries sign-ins and On. A new
  route is off unless the admin switches it on. An edit names the revision the page read; a pause is left as it is
  (only Resume lifts it). A form that is open survives the 20-second refresh.
- **My machines** shows each of the person's Link machines the switch, in the plan's words: "Other people's OpenVibe
  connections go out through this computer's internet, so those sites see your address."

Who may use an exit stays in the `link_egress_*` tables: a route credential is a `link_egress_sessions` row
(`route`, `route_location`, `route_host`, `route_port`), the relay comes from the node's egress heartbeat
(`PUT /api/v1/link/self/egress/heartbeat`). While `NETWORK_ROUTES` is on, OpenVibe's own and a project's nodes heartbeat
too (answered `{ "routes_only": true }`, no person's settings); with it off only a person's machine does. The recheck
applies the same rules as issuance, `official_only` and the location's ports included, so an admin's change ends the
credentials it no longer allows at their next open, not at their five-minute expiry.

## Grants proposed, not given

No service holds `network.routes.*` yet. Proposed, for the owner to decide in
[server/identity/principals.js](../server/identity/principals.js) when each piece ships:

- `svc:live`: `network.routes.read`, `network.routes.use` (R6, chat relays through the SDK, `direct` first).
- OpenRestream's service principal: `network.routes.read`, `network.routes.use` (R7, RTMP outputs).
- Apps: the capabilities are `planned` in Contracts, so no project can be granted them until Contracts marks them
  active.
