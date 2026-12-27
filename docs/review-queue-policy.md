# Review decisions and rollout

The queue at `/admin/review` contains decisions a person must own. It identifies the title, opening lines, link and reason, and saves either one item or all actionable rows in a group without navigation. Failed requests leave undecided rows present. Every action still passes the source service's authorization and revision checks.

| Source | Decision | Why / implementation |
| --- | --- | --- |
| Wiki AI pages and AI-assisted imports | Automatic | Independent cited-source check, one repair, dated hold and 30-day expiry. `OpenVibe.Wiki/server/wiki/ai-editor.js`. |
| News AI briefs and AI/hybrid story revisions | Automatic | Same checks; source-cluster changes invalidate a brief verdict. `OpenVibe.News/server/domain/briefs.js` and `automatic-revisions.js`. |
| Blog AI/hybrid posts, including devblogs | Automatic quality check | Private drafts still require their owner's publication choice. `OpenVibe.Blog/server/domain/automatic-revisions.js`. |
| Trade company context and market briefs | Person | Financial information can affect money decisions. Explicit `financial_publication` reason and publication action. `OpenVibe.Trade/server/domain/context.js`, `market-briefs.js`. |
| Community themes | Automatic | `server/themes/routes.js`: existing safe-variable validation decides new and pending submissions, recording a dated reason. Staff moderation remains available. |
| Media pending machine checks | Automatic | Media/Vision own the automated classifier. Network excludes pending rows from the human queue. |
| Media hidden/adult decisions | Person, in Vision | Content and legal classification require the responsible moderator; Network remains read-only (`NETWORK_REVIEW_MEDIA=1`). |
| App capability grants | Person | Account/access authority belongs to the project's owner/admin. `server/developer/store.js` and `server/admin/review-queue.js`. |
| Reports about people | Person | Existing moderation process, separate from publication quality: `server/identity/user-reports.js`. |
| Appeals | Person | No appeal producer exists in this publication queue; this change does not automate moderation appeals. |
| Account recovery/access | Person | Existing owner/account process, separate from this queue: `server/admin/routes.js`. |

The source inventory is the `SITES` array, themes, grants and optional Media adapter in `server/admin/review-queue.js`. Zone's old Wiki address is a legacy source URL, not a separate review producer. Quality rows are excluded at both their source and Network; an old browser POST cannot turn them into a human approval.

## Feed behavior

`server/feed/store.js` forms complete groups before pagination: more than two of the same kind and person (or, without a person, site), within one hour anchored at the newest item. Each card names the first three members and links to `/api/v1/feed/groups/:id` for every member. Visibility, blocks and Following apply before grouping and again on the group route. Cards and member pages remain newest first; legacy wall cards also name the first three. Shared's existing group rendering is used; no Shared files or footer buttons change.

Wiki decisions and automatic repairs emit search-index events only. `server/feed/sources.js` reconciles old Wiki cards against the exact public page identity and original publication time, clears a person's credit from AI text, and removes newly-created approval activity from the current feed by restoring the original time. It does not delete genuine page entries. Failed or unverifiable lookups retry. The worker revisits a bounded batch until the backlog is reconciled; this is deployed behavior, not a claim that production was already changed.

## Deployment order and verification

1. OpenVibe.AI: live-source reader, writer-model exclusion, automatic evidence and repair workflows. A distinct configured model and source network access must work.
2. OpenVibe.Wiki, OpenVibe.News and OpenVibe.Blog: migrations and enabled workers. OpenVibe.Trade can ship alongside them for financial reasons/title/excerpt. Verify the existing 5 Wiki pages and 25 News briefs resolve to a passing receipt or an explicit dated hold; unknown writer provenance triggers one remake before checking.
3. OpenVibe.Network: queue policy/UI, automatic themes, feed grouping and Wiki reconciliation. Verify no approval-time cards remain and public AI authors name the site.

No library release or version bump is required: the pinned Shared already renders `group.items`. Deploy no part of this set merely because the PR exists. The implementation run opens reviewable PRs only; live backlog processing and production cleanup happen after the authorized deployment.

Addresses: `https://openvibe.network/admin/review`, `https://openvibe.network/api/v1/feed`, the group links returned there, `https://openvibe.wiki`, `https://openvibe.news/briefs`, `https://openvibe.blog/devblog`, and `https://openvibe.trade`.

Local regression tests cover dated independent evidence, one repair/expiry, stale revision protection, no product events, original publication dates/site authors, queue failures/group refresh, chronology and 121 members across pages. Real Chrome runs at 390/1280 dark/light for public disclosures and group pages, plus 768 for the queue. Full suites run through the pipeline after push. Live model factual accuracy and the production backlog are not claimed from fixture tests.
