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
`canonical` only when its manifest says its domain serves the service; then `alias`, `redirect` (with its target),
`door`, `not-live`, `retired`, or `unknown` when nothing here explains it. Each row says which repository installs
its vhost and which certificate a local 443 block uses. It exits 1 on a problem: a live claim on a host that is
redirected, a redirect off the owned zones, a vhost using another name's certificate, a vhost outside the owned
zones, or two manifests on one host. It sends no request and asks no DNS server, so it says nothing about the
registrar, the zone or mail: those stay operator checks.
