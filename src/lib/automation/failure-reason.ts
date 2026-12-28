/** The known causes behind a recorded automation error, for a plain explanation. */
export type FailureKind = 'channelGone' | 'noAccess' | 'noPermission';

export function failureKind(message: string | null | undefined): FailureKind | null {
	if (!message) return null;
	if (/channel not found|unknown channel/i.test(message)) return 'channelGone';
	if (/missing access/i.test(message)) return 'noAccess';
	if (/missing permissions/i.test(message)) return 'noPermission';
	return null;
}

/** For a channel the live check confirmed is gone. */
export const CHANNEL_GONE_EN =
	'Its channel does not exist in this server. Edit the automation and pick another one.';

export const FAILURE_HINTS_EN: Record<FailureKind, string> = {
	channelGone:
		'The bot could not find the channel. Check that it still exists and that the bot can see it.',
	noAccess: 'The bot cannot see the channel. Give it access to the channel.',
	noPermission:
		'The bot lacks a permission for this action. Check its role and the channel permissions.',
};

/** A card that already warns about a gone channel does not say so a second time. */
export function repeatsChannelWarning(
	message: string | null | undefined,
	channelMissing: boolean
): boolean {
	return channelMissing && failureKind(message) === 'channelGone';
}
