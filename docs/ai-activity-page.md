# AI at work (`/ai`)

What AI did for OpenVibe's sites in the last 24 completed hours, for anyone, drawn on the server by
[server/ai-activity-page.js](../server/ai-activity-page.js).

- **Where the counts come from:** OpenVibe.AI's `GET /api/v1/work-day`: finished runs of the sites' own work, by workflow
  and by hour. No person, prompt, answer, model or cost is in it, and what people ask AI for themselves is not counted.
- **Words:** `AREAS` gives each workflow its words and the site it was done for. A workflow without words is not shown and
  is in no number: a new one needs a line there.
- **Small counts:** AI sends no number for one to four; the page says "a few".
- **When AI does not answer:** the last good answer stands for up to a day; without one the page says the counts can't be
  read, never a zero.

`GET /api/v1/ai/activity` ([ai-activity.md](ai-activity.md)) is a separate, consent-aware feed of events. The page does not
read it.
