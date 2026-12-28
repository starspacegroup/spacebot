/**
 * Finds automations whose configured channel is gone.
 *
 * The synced directory (`guild_channels`) answers most ids. It does not hold
 * threads, so an id it lacks is confirmed with Discord before it is flagged.
 * Any answer other than "no such channel" or "another server" flags nothing.
 */
import { channelGuildId } from '$lib/automation/channel-scope.js';
import { getGuildChannels } from '$lib/db/guild-channels.js';

const SNOWFLAKE = /(?<!\d)\d{17,20}(?!\d)/g;
/** Discord requests one page load may spend. */
const LOOKUP_LIMIT = 10;

/** Every channel id an automation's actions name. */
export function configuredChannelIds(actionConfig: any): string[] {
	const ids = new Set<string>();
	const add = (value: unknown) => {
		for (const id of String(value ?? '').match(SNOWFLAKE) ?? []) ids.add(id);
	};
	const visit = (config: any) => {
		if (!config || typeof config !== 'object') return;
		// "The channel that triggered it" leaves a stale channel_id behind.
		if (config.channel_source !== 'trigger') add(config.channel_id);
		add(config.channel_ids);
	};
	// Stacked actions replace the top-level settings, as in the engine.
	if (Array.isArray(actionConfig?.actions)) {
		for (const action of actionConfig.actions) visit(action?.config);
	} else {
		visit(actionConfig);
	}
	return [...ids];
}

async function isGone(
	botToken: string,
	channelId: string,
	guildId: string,
	fetchImpl: typeof fetch
): Promise<boolean> {
	try {
		const res = await fetchImpl(`https://discord.com/api/v10/channels/${channelId}`, {
			headers: { Authorization: `Bot ${botToken}` },
			signal: AbortSignal.timeout(3000),
		});
		if (res.status === 404) return true;
		if (!res.ok) return false;
		return channelGuildId(await res.json()) !== guildId;
	} catch {
		return false;
	}
}

/** Missing channel ids, keyed by automation id. Automations with none are absent. */
export async function findMissingChannels(
	db: any,
	botToken: string | null | undefined,
	guildId: string,
	automations: { id: number; action_config?: any }[],
	fetchImpl: typeof fetch = fetch
): Promise<Record<number, string[]>> {
	const out: Record<number, string[]> = {};
	if (!db || !botToken || !automations?.length) return out;

	const known = new Set((await getGuildChannels(db, guildId)).map((c) => c.channelId));
	const wanted = automations.map((a) => ({
		id: a.id,
		channels: configuredChannelIds(a.action_config).filter((id) => !known.has(id)),
	}));
	const unknown = [...new Set(wanted.flatMap((w) => w.channels))].slice(0, LOOKUP_LIMIT);
	const answers = await Promise.all(
		unknown.map((id) => isGone(botToken, id, guildId, fetchImpl))
	);
	const gone = new Set(unknown.filter((_, i) => answers[i]));

	for (const { id, channels } of wanted) {
		const missing = channels.filter((c) => gone.has(c));
		if (missing.length) out[id] = missing;
	}
	return out;
}
