/** The known causes behind a recorded automation error, for a plain explanation. */
export type FailureKind = 'channelGone' | 'noAccess' | 'noPermission';

export function failureKind(message: string | null | undefined): FailureKind | null {
	if (!message) return null;
	if (/channel not found|unknown channel/i.test(message)) return 'channelGone';
	if (/missing access/i.test(message)) return 'noAccess';
	if (/missing permissions/i.test(message)) return 'noPermission';
	return null;
}

export const FAILURE_HINTS_EN: Record<FailureKind, string> = {
	channelGone:
		'The channel does not exist in this server. Edit the automation and pick another one.',
	noAccess: 'The bot cannot see the channel. Give it access to the channel.',
	noPermission:
		'The bot lacks a permission for this action. Check its role and the channel permissions.',
};
