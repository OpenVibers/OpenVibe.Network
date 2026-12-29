# AI at work

`/ai` shows the last 24 completed hours of successful service work, with comparisons to the preceding day and the same window a week earlier. The chart and work cards can show 24 hours, 7 days or 30 days. Longer charts use consecutive 24-hour bins ending at the snapshot's UTC hour; they are not local calendar days. Counts are workflow steps, not publications. Small fixed workflow/hour cells are omitted by AI before any totals are made.

The page is server-rendered, up to 1280 px wide. Shared `OVMetrics.stacked` adds a scale, exact hover/tap details and arrow/Home/End keyboard selection. Previous/next buttons are 44 px. The HTML keeps an exact table without JavaScript. Cards use Shared site marks, metric figure styles and spark curves, with equal heights within each grid row. Motion is opt-in through `html[data-ov-motion=full]`.

The earlier agent-page middleware lets `/ai` reach this handler. Its automatic Markdown twin reads the same HTML, preserving range queries and public examples instead of rendering a separate snapshot.

Network reads AI's `/api/v1/work-day` once per five minutes, shares concurrent requests and retains the last good snapshot for at most 24 hours. Its cutoff is always printed. A failed initial read is unavailable, not zero. Recorded duration and execution-location coverage are shown only when AI supplies them; language counts are not recorded and are omitted.

## Public examples

`server/ai-work-examples.js` reads existing anonymous lists, projects only title/link/publication time/image, and keeps results for one minute. It sends no identity, rejects redirects, bounds response size and time, and drops examples on refresh failure. No detail page is fetched. No user-requested outputs or private source APIs are used.

- Live: `/api/content/moments?type=clips&sort=new&limit=2`, only `kind: clip, ai: true`, never personal captures; links go to the clip's OpenVibe.Video page (`/c/<id>` or `/watch?v=<watch id>`) the feed names, and a clip without one is left out; its source feed checks public stream visibility.
- The Rundown: `/api/rundown/topics?sort=recent&limit=2`, anonymous topics already restricted to public live segments.
- Food: `/recipes/library`, newest published AI library dishes, not personal recipe suggestions.
- Blog: `/desks`, the newest approved published desk results, excluding satire.
- Trade: `/`, the reviewed daily `/market/YYYY-MM-DD` brief in the published brief section, not the unreviewed teaser. Reader-requested company briefs are excluded.
- Tours: no examples yet. Current public city/place lists do not identify published AI summaries; fetching a place detail can generate a summary. No discovery/generation is triggered to fill this card.

Empty lists produce no examples section. These lists are independent of the selected count period. The latest dated item across them is the feed highlight; undated Food items are still shown in their card but cannot outrank a dated result.

`GET /api/v1/ai/work` exposes the same snapshot's daily total, prior-day and prior-week totals, cutoff and latest public example. It is anonymous, CORS-readable by the existing first-party allow-list, cached for 60 seconds and returns 503 when counts are unavailable. Shared's For you feed reads it without credentials. Search, filtered, glimpse and disabled highlights do not initiate this read. Neither endpoint exposes run records or internal execution details.

## Release order

1. Deploy the OpenVibe.AI aggregate extension (compatible top-level daily fields, stronger hourly suppression).
2. Merge and release the Shared chart/feed changes as a new library tag. This work does not bump a library version.
3. Pin that released Shared tag in Network in the normal pin round, then deploy this Network change. Its current unchanged pin has a readable HTML/table fallback but does not supply the new interactive chart.
4. Pin the same Shared release in other feed hosts to activate their daily highlight. Their totals come from Network, not independent AI calls.

Public addresses: `https://openvibe.network/ai`, `https://openvibe.network/ai?range=7d`, `https://openvibe.network/ai?range=30d`, `https://openvibe.network/api/v1/ai/work`.

Checks: `ov test test/ai-activity-page.test.js test/ai-work-examples-public-lists.test.js`; combined real-Chrome review uses the unreleased Shared worktree at 390 and 1280 px in dark/light. Shared owns the chart interaction and feed integration tests. No production deployment is part of these changes.
