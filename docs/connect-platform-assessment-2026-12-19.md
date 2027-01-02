# OpenVibe Connect platform assessment

**Reviewed:** 2026-12-19. This records current implementation and public vendor claims for a later owner choice. No vendor was selected, no provider account was connected, and no credentials were read or sent.

## Current OpenVibe Connect

Network has ten app definitions and 35 named actions across AI, Discord, GitHub, Google, Linear, Notion, Slack, Steam, Todoist, and Trello. Each action declares an input schema, a risk (`read`, `write`, `send`, `delete`, or `pay`), and a provider-specific request. The app catalogue, per-person credential vault, test-before-store path, and API gateway are implemented in `server/connect/apps/` and `server/connect/routes.js`.

Notion and Linear have optional, configuration-gated OAuth implementations. The other listed app definitions use BYOK, tokens, API keys, or bot tokens. Steam OpenID is a separate Network account sign-in and does not connect the Steam Web API key. A read-only production request to the personal Connect catalogue returned HTTP 401 without a signed-in session; no authenticated account journey was available to verify end to end. See the separate readiness record planned in PR #1516 for its app-by-app auth inventory.

This is a first-party credential and permission boundary with a focused catalog, not evidence that all listed apps have approved OAuth clients or successful live connections.

## Alternatives checked

| Option | Current published capability and operating model | Published price checked 2026-12-19 | Main decision point |
| --- | --- | --- | --- |
| Keep first-party OpenVibe Connect | Existing ten-app catalog, per-person credential handling, fixed provider hosts, risk-labelled actions, and Network authorization. The owner controls app credentials and can add integrations incrementally. | No connector-vendor fee. Internal engineering and operations cost are not measured here. | Requires owner-approved OAuth applications and end-to-end account proof; current evidence does not show all ten flows working in production. |
| Nango Cloud | Vendor advertises 1,800+ APIs/MCPs, 27,000+ tools/triggers/syncs, managed authentication, UI components, logs, and audit features. Cloud means adding a third-party credential processor and service dependency. | Free tier lists 10 connections, 10k tool calls, 20k webhooks, 20k proxy requests, and 10 sync hours/10 GB monthly. Pay-as-you-go is $50/month with $50 usage credits; usage includes $0.29/connection/month and $0.001/tool call. | Fastest apparent route to broad managed OAuth, but map the ten required apps and confirm credential custody, data handling, usage budget, and exit/export before any account data is sent. Nango's full BYOC/self-managed plans are Enterprise; its free self-hosted edition is limited to Auth and Proxy. |
| Open Connector | Vendor describes an AGPL-3.0 self-hostable OAuth/token layer, encrypted Postgres vault, MCP gateway, audit trail, and Composio-compatible API. Self-host uses OpenVibe's own OAuth apps and keys; it does not remove provider registration/approval work. Cloud is listed as Public Beta with Managed OAuth. | Self-hosted core is listed as free under AGPL-3.0. Cloud Free lists 50k calls/month; Pro $29/month for 250k; Scale $199/month for 2.5M. | Better fit to in-house credential custody if its implementation and provider coverage pass review. The AGPL-3.0 and beta/managed-service terms need owner legal and security review before adopting or sending credentials. |

Vendor capabilities and prices above are statements from their current public pages, not an independent security audit or an app-by-app compatibility test. Coverage for the exact ten Network apps, migration behavior, token export, rate limits, approval semantics, and production failure handling remain unverified for both alternatives.

Sources: [Nango pricing](https://nango.dev/pricing), [Nango self-hosting limits](https://nango.dev/docs/guides/platform/self-hosting/self-hosting), [Open Connector pricing](https://openconnector.dev/pricing), [Open Connector self-hosting](https://openconnector.dev/self-hosted-ai-agents), [Open Connector's Composio compatibility claims](https://openconnector.dev/composio-alternative).

## Recommendation and owner choice

Recommendation: keep the first-party Connect boundary for now, complete one owner-approved Notion or Linear OAuth journey and one representative credential-based app flow, then re-evaluate based on actual coverage and maintenance effort. Do not send user credentials to either platform before the owner approves the data boundary and provider-app ownership.

If a third-party evaluation is authorized, compare a sandboxed Open Connector self-host trial (subject to AGPL review) against Nango Cloud (subject to credential-custody and budget approval). Neither is selected by this assessment. A public feature count alone does not establish that either fits Network's per-person access, risk approvals, or app-specific scopes.

## Evidence still needed

1. Owner chooses the app(s) and test accounts for a real consent and callback proof.
2. Verify the chosen OAuth client is available without exposing its value; record only present/absent and successful callback outcome.
3. Exercise the least-privilege approval, one safe read action, credential revocation, and resulting audit record.
4. If considering an alternative, verify exact required app coverage, data-processing terms, credential/token export, and license obligations before any real credential is used.
