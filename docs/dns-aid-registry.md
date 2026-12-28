# DNS-AID registry and generator

Network can serve a read-only catalog at /api/v1/registry/dns-aid on the configured
registry host. Unset NETWORK_DNSAID_REGISTRY_JSON leaves Network unchanged. Invalid
configuration leaves the route unmounted. No account data or external requests are involved.

The operator supplies the public zone and verifies the actual TLS, ALPN and endpoint paths.
Here is an example value for NETWORK_DNSAID_REGISTRY_JSON (reserved example hosts, not
production settings):

    {
      "zone": "example.test",
      "registry": { "target": "catalog.example.test", "alpn": ["h2"] },
      "endpoints": [
        { "name": "agent", "target": "pages.example.test", "alpn": ["h2"],
          "protocol": "agent", "path": "/.well-known/agent.json" },
        { "name": "tools", "service": "mcp", "target": "tools.example.test", "alpn": ["h2"],
          "port": 8443, "path": "/mcp" }
      ]
    }

Use the same JSON with zoneText(zone, endpoints, { registry }) from server/dnsaid.js to
render records locally. The registry must serve HTTPS on the configured host and port
before DNS publication. The generator requires a registry rather than borrowing the first
leaf. It renders data only and does not publish or query DNS.

The [DNS for AI Discovery draft](https://datatracker.ietf.org/doc/html/draft-mozleywilliams-dawn-dnsaid-00#section-3.2)
starts with a direct SVCB query for _index._agents.<zone>. OpenVibe also emits an AliasMode
pointer at _agents.<zone> to the same name. Read the index SVCB and its TXT path, then GET
the derived HTTPS URL. The catalog is OpenVibe-specific JSON (version, zone, entries). After
selecting an entry, resolve its exact owner for SVCB and companion TXT. Parents do not answer
child queries. Use the advertised port, with 443 the generator's default.

The [Common Agent DNS Discovery Parameters draft](https://datatracker.ietf.org/doc/html/draft-blwm-dawn-common-discovery-parameters-00#section-3.2)
carries each TXT field in a separate character-string: first txtvers=1, then proto and
path when present. Do not concatenate fields. As the [IANA SVCB registry](https://www.iana.org/assignments/dns-svcb/dns-svcb.xhtml)
has not assigned the draft proto/path keys, the SVCB only carries standard transport
parameters and never requires unknown values. The advertised path is percent-encoded and
at most 250 octets so path= plus the value fits one string. The HTTPS catalog replaces the
old concatenated v=1 leaf list.

For an MCP leaf use a JSON-RPC POST to the advertised path, not a GET. The
[runbook](dns-aid-runbook.md#verify) checks `initialize` only for legacy Streamable HTTP;
modern stateless endpoints use `server/discover` with a compatible client. Failure of the
legacy check does not justify removing a modern leaf. Network's own agent descriptor names
OpenVibe.Services' MCP endpoint, not the catalog hostname. The runbook (superseding the closed
#1559) follows this catalog and decodes TXT fields individually. Actual host configuration
and DNS publication remain operator actions.

## Domain inventory

`node scripts/domain-inventory.js` (or `--json`) lists every owned host with one role, read from this checkout
only: the owned zones, the Contracts manifests, the Frame's doors and the vhosts in `deploy/nginx/`. A host is
`canonical` only when its manifest is live and declares a public site that serves the service
(`exposure.publicSite: service`, the proof the registry and the Frame use); a live state without it stays `unknown`.
The other roles are `alias`, `redirect` (with its target), `door`, `not-live`, `retired`, or `unknown` when nothing
here explains the host. Every row has the same fields: the manifest's lifecycle (status, exposure and its label),
the repository and files that install its vhost, every certificate the local TLS blocks declare, what each block
answers on its own listeners (`serves`, `redirects`, `same-host` or `nothing`), and every route's redirect with its
listener (`location = /` and `location /` are listed apart). The role follows the HTTPS listeners; plain HTTP decides
only when nothing listens with TLS, so an HTTP-only redirect never relabels a host its HTTPS block serves. Listeners
that answer differently (two blocks on one name, nginx's implicit `*:80` included) are all listed, none is picked,
and that is a problem. Relative (`/path`), `$scheme://$host` and scheme-relative (`//host`) targets resolve against
the host they come from, and a server-level `return` answers before any location. The files are read the way nginx
reads them (quoted words keep their braces and `#`), so every redirect nginx can answer is listed: `return URL` (a
302), a rewrite to an absolute URL or with `redirect`/`permanent`, an `error_page` to a URL (a 302 or its `=30x`),
and one inside an `if`, a nested location or the acme-challenge location (a rewrite of some paths, an `if` or an
error page is marked conditional and never makes a whole-host redirect). A regex location that matches every URI
(`~ ^/`) answers the whole host before `location /`. Every `server_name` directive counts, and a wildcard (`*.x`,
`.x`, `x.*`) must stay inside the owned zones; the redirects of a block named only by a wildcard, a regex or `_` are
checked too, with `$host` as whichever host was asked for. `${var}` reads as `$var`. A server `root` serves only
what no location answers itself, so it does not hide a whole-host redirect. `$server_name` is the block's first name;
a variable inside a target's host (`https://a.test$arg_x`) or a target that is a variable (`$arg_next`) has no
readable host and is a problem. certbot's re-issued lineage (`<name>-0001`) is the name's own directory. A retired or not-live host keeps
its role and lifecycle when a vhost redirects it. Ownership (an owned zone, a manifest's domain or a door) is fixed before any vhost is read, so
the order of files and blocks changes nothing. IPv4 and IPv6 `listen` lines are parsed the same way. A certificate
directory under `/etc/letsencrypt/live/` is only a name: a certificate in the name's own directory or its parent's
has coverage `unverified`; one this checkout cannot name, another name's, or none declared is `unknown`, and so is
the host when any of its certificates is. It exits 1 on a problem: a live claim on a host that is redirected, a
redirect off the owned zones or to a host it cannot read, a vhost using another name's certificate, a vhost outside the owned zones, listeners
that answer one host differently, or two manifests on one host. It sends no request and asks no DNS server, so it says nothing about the
registrar, the zone, mail or a certificate's real names: those stay operator checks.
