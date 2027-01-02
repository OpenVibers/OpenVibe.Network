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
  (`link_egress_devices.routes_on`, off by default, nothing writes it yet), and stops when their monthly allowance is 0.
- A revoked node carries nothing: no credential is issued for it and an issued one is refused on recheck.
- A caller sees a location as id, kind, label, region and state only: never its node, its address or its owner.
- A cap is never got around by moving to another location: 429 `route.cap_reached`.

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
