/**
 * Observances (the anniversary timeline posts) are not an option on every server yet: only the
 * servers listed here see the page and the dashboard link. Add a server's id to open it up; the
 * page's load and save both check this, so hiding the link is not the only gate.
 */
const OBSERVANCE_GUILDS: ReadonlySet<string> = new Set([
	'1009583217948491928', // *Space
]);

export const observancesAvailable = (guildId: unknown): boolean =>
	OBSERVANCE_GUILDS.has(String(guildId ?? ''));
