# Public profile pictures and feed destinations

Network owns whether a profile picture is public. Pics renders the same Media URL;
it does not upload it, create a `pics_images` row or publish another feed item.
Community keeps `{service: network, type: avatar, id: source_id}` and Media keeps
`network:avatar:<source_id>` for views. Existing numeric keys survive; new pictures
use the Media object ID so a replacement cannot inherit the previous conversation.

## Publication and removal

Migration 0166 only links existing public feed rows whose picture still matches an
active public account. It never creates a feed row from an account's avatar alone.
Legacy non-object pictures remain Network-only. The sharing preference defaults to
on, appears under the avatar field, persists, and is included in account export.
Turning it off withdraws the current picture from both public pages; later picture
changes can still appear in Network's feed alone. Turning it on does not republish
an old picture. A new, different public picture is needed.

Changing/clearing the avatar, making the profile private, banning, merging,
marking it a test account, deleting the account, opting out, or the owner's/staff's
Remove action withdraws the feed reference; clearing the test flag does not bring it
back. Database triggers cover writers outside the avatar route. The avatar route reads
the account again under its row lock before it writes the feed row, so an opt-out or
another withdrawal that lands between the avatar write and the feed row withdraws the
new picture too, and the feed never keeps a card linking to a Pics page that is gone.
A feed answer asks Media once per picture (it re-reads only the database after its
other work), so a slow Media costs one 2.5-second timeout, not two.
Hard account deletion also deletes the feed rows. Withdrawn objects cannot be
republished by selecting the same object again. Media's public object route is
checked at its configured origin (not an edge cache) before returning a native
picture; a Media takedown therefore removes it from both public views. No stale
picture is served when Media cannot confirm it; the picture API returns 503 and
Pics shows an unavailable state instead of an empty gallery or a deletion. The picture API and Pics pages use
no-store; a signed-out feed, wall, search or examples answer that holds a shared picture is `no-store` too, while one
without is still `public, max-age=30` and a person's own stays `private, no-store`. An already opened browser page is
refreshed to see the new state.

Pics and Community consult Network on every read/action. There is no second
publication flag, delayed privacy mirror, new event bus or second interaction
store. The existing feed/source pipeline remains in place. Public records contain
only the picture/public name plus the existing subject, timestamp and interaction
reference needed for links, ordering and following. No email, biography or account
settings are sent. Community's browser reference allowlist now admits
`network/avatar`, only after a fresh public-feed check. This is a new reference
type, not a service capability grant. Pics forwards the person's existing session
for follows, comments, likes and owner/staff withdrawal. Public reads and Media
availability checks have no credential. No new service-to-service right is added.

The editor action opens Studio `/photo` without a source image. There is no
existing per-person permission granting others reference-image use, so public
visibility is not treated as that permission.

## Every feed kind

Inventory: `server/feed/api.js` KINDS, `sources.js`, `site-feeds.js`, and
`openvibe-shared/ov-home.js`. Generic site publishers already require a URL on
their own site. Destination links below do not claim an object was copied there.

| Kind | Destination | Result |
| --- | --- | --- |
| post | Community, or the originating site's post | Existing post URL; keep origin for generic site feeds. |
| pic | Pics | Shared public avatar opens `/faces/<object>`; other off-Pics pictures gain More on Pics. |
| clip | Video | Off-Video cards gain More on Video; existing playback URL remains. |
| video | Video | Same link-only change as clips. |
| live | Live | Existing channel URL. |
| stream | Live | Existing replay URL. |
| rundown | Live | Existing episode `/rundown/e/<id>` URL. |
| quest | Quest | Existing badge/quest URL. |
| member | Network | Existing `/stats` destination for grouped membership counts. |
| chat | Chat | Reserved kind; no dedicated reader in sources.js; keep publisher URL. |
| event | Today | Existing event URL. |
| wiki | Wiki | Existing page URL. |
| update | Blog or originating site | Existing blog post / publisher update URL; never assume every update is a blog. |
| work | Work | Generic publisher's job URL. |
| deal | Deals / Coupons | External shop cards gain More on Deals; existing Deals/Coupons URLs need no extra link. |
| news | News | External articles gain More on News while keeping the original article URL. |
| report | Report | Existing stats, traffic or home destination. |
| poll | Originating site | Generic publisher's poll URL; no universal poll destination is invented. |
| game | Games | Existing achievement/game URL. |
| meme | Meme | Existing `/m/<slug>`; off-site cards gain More on Meme. |
| paste | Community | Existing paste URL; legacy off-site cards gain More on Community. |
| episode | Live | Reserved alias; current episode reader emits rundown. |
| space | Space | Existing public app URL. |
| avatar | Network / Pics when explicitly shared | Reserved kind; current avatar writer emits pic, gated as above. |
| banner | Network | Reserved kind; no automatic photo publication. |
| follow | Network or originating site | Reserved kind; keep publisher's public destination. |
| site | Originating site | Existing site link. |
| music (no dedicated kind) | Music | Needs an explicit public source/object contract before sharing tracks or interactions. |
| recipe (no dedicated kind) | Recipes | Needs a recipe producer/object contract; generic posts alone do not establish that content type. |

## Larger follow-ups, in priority order

1. An explicit per-person reference-image permission and Studio's source handoff,
   including revocation, before seeding Make one like it with somebody's image.
2. Canonical Video pages for Live clips/recordings that still link to Live, sharing
   the original interactions and takedown state as this profile-picture path does.
3. Public Music and Recipes producers with canonical detail links and ownership /
   withdrawal contracts; do not infer them from arbitrary post text.
4. Canonical Deals and News detail links for external offers/articles; the link-only
   navigation added here already makes those sites discoverable.

## Release and verification

Release Contracts (the three `network.profile-picture*` schemas), then Shared
(destination navigation and styles). No library version or consumer pin is changed
in these PRs. The release/pin round must make the new Shared assets available to
Network's feed before enabling the new picture URLs. No SDK release is needed.
Deploy Community's uncached visibility gate, then MediaHub's Pics routes, then
Network's migration/API/picture writer. Pics shows an unavailable notice until the
Network API is present. Do not roll Network back to a writer that ignores the
sharing preference while leaving the public Pics projection active.

Named tests cover migration of existing references, private/nonpublic exclusions,
account state changes, opt-out, owner/staff removal, Media takedown/unavailability,
withdrawal during an awaited read, account export, shared comments/likes/views,
follow/session forwarding, and an uncertain preference save. Real Chrome checks
the actual styles and renderers at 390 and 1280 px in dark/light. Local services
and public-image fixtures are used; these are not production/account verification.
