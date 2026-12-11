# How the dashboard loads

**Accent colour.** A server's colour comes from its icon, worked out in the browser. The hue and button colours are stored in `localStorage` (`spacebot:guild-hues:v1`). The script in `app.html` sets them before first paint on `/admin/<serverId>/…`, so a reload does not flash the default palette. The first visit to a server with no stored colour still shows the default one briefly.

**Access checks.** Every admin API route uses `refuseUnlessGuildAdmin`. It asks Discord for the user's servers and the bot's servers. Requests made together share one call, and a rate limit or 5xx is retried once. If Discord cannot be reached and nothing is remembered, the answer is **503** (try again), never 403. A 403 always means the person is not an admin of that server.

**Client requests.** Panels use `fetchRetry` (`$lib/fetch-retry`): it retries 429, 502, 503, 504 and dropped connections twice, with a short wait. Real answers are returned at once.

**Statistics page.** `fetchStatsPageLiveData` starts the queries straight away. The Discord refresh runs alongside them, and the summary-table aggregation runs after them (through `waitUntil`), so the page is one visit behind on the newest readings and never waits for them. Finished answers are kept in memory and in the Workers Cache API (`stats-shared-cache.ts`), which every instance in a data centre shares. Answers with a failed part are not cached.
