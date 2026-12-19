# Connect app and OAuth readiness

**Reviewed:** 2026-12-19

## Production check

The read-only request `GET https://openvibe.network/api/v1/connect/catalogue` returned **HTTP 401** without a signed-in session. The route is intentionally session-protected; this proves only that the unauthenticated request did not expose the personal catalogue. It does not verify configured provider credentials, a user's connection state, or a completed OAuth consent/callback. No authenticated account was available for an end-to-end check. No credential values, environment contents, or personal Connect data were read.

## Code readiness

The checked-in registry loads ten app definitions. These are implementation facts, not proof that a provider account or production credential is configured.

| App | Auth in Connect | Actions | Readiness note |
| --- | --- | ---: | --- |
| AI | BYOK link | 0 | Link-based definition; no provider OAuth client in this registry. |
| Discord | Bot token | 3 | Person-supplied credential flow. |
| GitHub | Token | 6 | Person-supplied credential flow. |
| Google | API key | 2 | Person-supplied credential flow. |
| Linear | API key / optional OAuth | 4 | OAuth implementation is configuration-gated; client availability and consent are unverified. |
| Notion | Token / optional OAuth | 4 | OAuth implementation is configuration-gated; client availability and consent are unverified. |
| Slack | Bot token | 4 | Person-supplied credential flow. |
| Steam | API key | 3 | Connect requires the person's Steam Web API key. Steam OpenID sign-in is a separate account-login flow and does not establish this key or test these Connect actions. |
| Todoist | API key | 4 | Person-supplied credential flow. |
| Trello | API key | 5 | Person-supplied credential flow. |

The catalogue, credential test-before-store flow, metadata-only credential listing, OAuth callback and revocation paths are present in `server/connect/apps/`, `server/connect/routes.js`, and `server/connect/oauth.js`. OAuth buttons are exposed only when the server has the provider's configured client. Production configuration was not inspected, so availability is **unknown** for both optional OAuth clients.

## Owner action needed

Choose whether to enable Notion OAuth and Linear OAuth for the owner's test account, and whether to connect Steam's Web API using the owner's Steam key. Recommendation: run one consent or test-before-store flow per selected provider using the owner's own accounts; approve only the scopes needed for the listed actions, then record pass/fail and revoke any test connection. Do not put credentials in this document, source control, command output, or a public issue.

The app's Connect catalogue currently distinguishes credential type and actions, but it does not claim that any of these ten providers is connected for a person. No OAuth choice or account connection was made during this read-only review.
