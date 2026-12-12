# Member names and avatars

Every member shown on a server's dashboard goes through one path, so it reads the same everywhere.

- **Names:** use `MemberName.svelte`. It shows the member's current name in that server (nickname, then global name, then username) and opens a card on hover. It links to the member page.
- **Pictures:** use `use:memberAvatar` from `$lib/members/avatar-action.ts` on an `<img>`. It shows the current picture (server picture, then their own). An animated picture stays still until the pointer is over its row, as in Discord. `getAvatarUrl` returns the still version unless its `animated` argument is true.
- **Log targets:** `targetIsMember` (`$lib/members/target.ts`) says whether a log entry's target is a person, because targets can also be channels or roles.

Both look members up with one batched request per page: `GET /api/admin/<serverId>/members?ids=…`.

## Privacy

Names are per server. That endpoint answers only a server admin (`refuseUnlessGuildAdmin`) or a superadmin, and reads only rows for the server in the URL. A manager of server A cannot ask about server B, and a nickname from B never appears under A. `src/tests/members-api-isolation.test.ts` checks this. Pages outside a server's admin area (profiles, account) do not use these components; a profile shows only when its owner chose to make it public.
