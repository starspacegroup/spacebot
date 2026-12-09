/** A rule in one plain sentence, for the list and the live preview in the editor. English only. */

import type { Rule } from './engine.js';

type TokenLook = { name: string; plural: string; emoji: string };

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

export function describeRule(rule: Rule, token: TokenLook, channelName?: (id: string) => string) {
	const what = `${rule.amount} ${token.emoji ? `${token.emoji} ` : ''}${plural(rule.amount, token.name, token.plural)}`;
	const names = (ids: string[]) =>
		ids.length <= 3 && channelName
			? ids.map((id) => channelName(id)).join(', ')
			: `${ids.length} ${plural(ids.length, 'channel', 'channels')}`;
	const where =
		rule.channelMode === 'only'
			? ` in ${names(rule.channelIds)}`
			: rule.channelMode === 'except'
				? ` everywhere except ${names(rule.channelIds)}`
				: '';
	const notes: string[] = [];
	if (rule.kind === 'message') {
		if (rule.minLength > 0) notes.push(`at least ${rule.minLength} characters`);
		if (rule.cooldownSeconds > 0)
			notes.push(`counted at most once every ${rule.cooldownSeconds} s`);
	} else {
		if (rule.skipAlone) notes.push('not while alone');
		if (rule.skipMuted) notes.push('not while muted');
	}
	if (rule.dailyCap !== null) notes.push(`up to ${rule.dailyCap} a day`);
	if (rule.excludedRoleIds.length) {
		notes.push(
			`not for ${rule.excludedRoleIds.length} ${plural(rule.excludedRoleIds.length, 'role', 'roles')}`
		);
	}
	const unit =
		rule.kind === 'message'
			? rule.every === 1
				? 'for every message'
				: `for every ${rule.every} messages`
			: rule.every === 1
				? 'for every minute in voice'
				: `for every ${rule.every} minutes in voice`;
	return `${what} ${unit}${where}${notes.length ? ` (${notes.join(', ')})` : ''}${rule.enabled ? '' : ' - paused'}`;
}
