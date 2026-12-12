/**
 * The "Channel:" line of a log embed.
 *
 * The name and id are written out as text, because a `<#id>` mention renders as
 * "# unknown" once the channel is deleted (and always for a category), which
 * leaves the log saying nothing about what was removed. A mention is added only
 * when it will still resolve, so a live channel stays clickable.
 */

const CHANNEL_TYPE_LABELS: Record<number, string> = {
	0: 'text',
	2: 'voice',
	4: 'category',
	5: 'announcement',
	13: 'stage',
	15: 'forum',
};

const CATEGORY_TYPE = 4;

export function channelLogLine(
	event: { event_type?: string; channel_name?: string; channel_id?: string },
	details: { type?: number } | null | undefined
): string {
	const type = details?.type;
	const label = type !== undefined ? CHANNEL_TYPE_LABELS[Number(type)] : undefined;
	const gone = event.event_type === 'CHANNEL_DELETE';
	const mentionable = !gone && Number(type) !== CATEGORY_TYPE;

	let line = `**Channel:** ${Number(type) === CATEGORY_TYPE ? '' : '#'}${event.channel_name}`;
	if (label) line += ` · ${label}`;
	if (event.channel_id) {
		line += ` (\`${event.channel_id}\``;
		if (mentionable) line += ` · <#${event.channel_id}>`;
		line += ')';
	}
	return line + '\n';
}
