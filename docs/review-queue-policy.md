# What the review queue asks a person

`/admin/review` lists only what a person has to decide:

| Where | Item | Who decides |
| --- | --- | --- |
| OpenVibe.Trade | Company pages and market briefs (financial information) | A person |
| OpenVibe.Network | App access to somebody's data | The project's owner or an admin |
| OpenVibe.Media | Flagged pictures | A moderator, on OpenVibe.Media |
| OpenVibe.Wiki, OpenVibe.Blog, OpenVibe.News | AI-written pages, posts and briefs | Each site's own AI editor: a yes goes to search, a no stays out of search and is looked at again by itself |
| OpenVibe.Network | Community themes | The checker of allowed theme values, when the theme is sent in |

Each row shows the linked title, the first lines and the reason. A whole group can be decided with one press; the page
does not reload, and a row that could not be saved stays. Every decision still passes the source site's own permission
and revision checks.

`server/feed/sources.js` gives a Wiki card in the feed the page's own publication date, so approving or checking many
pages at once does not put them all on top of the feed, and a page written by AI names the site, not the person who
pressed Approve.
