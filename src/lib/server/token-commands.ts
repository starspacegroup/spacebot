/**
 * The optional token commands, OFF until a server turns them on from Commands:
 *
 *   /balance      what you hold (only you see it)
 *   /leaderboard  who holds the most of a token
 *   /give         add or take tokens from a member (starts at Manage Server; the server decides
 *                 who else may use it, the same gate as every command)
 */

import { log } from '../log.js';
import { getCommandByName } from '../db/commands.js';
import { adjustBalance, findToken, getBalances, leaderboard, listTokens } from '../db/tokens.js';
import { LIMITS } from '../tokens/engine.js';
import { sendAnnouncements } from './token-announce.js';

const NO_MENTIONS = { parse: [] as string[] };

export const TOKEN_COMMANDS = ['balance', 'leaderboard', 'give'] as const;
export const isTokenCommand = (name: unknown) => TOKEN_COMMANDS.includes(name as any);

const reply = (content: string, ephemeral: boolean) => ({
	type: 4,
	data: { content, allowed_mentions: NO_MENTIONS, ...(ephemeral ? { flags: 64 } : {}) },
});

const label = (t: { name: string; emoji: string }) => `${t.emoji ? `${t.emoji} ` : ''}${t.name}`;

/** Returns the reply, or null when the command is not ours (the server has its own of that name). */
export async function handleTokenCommand(
	body: any,
	env: { botToken?: string; db?: any },
	after: (work: Promise<unknown>) => void
) {
	const data = body.data ?? {};
	const guildId = String(body.guild_id ?? '');
	if (!env.db || !/^\d{17,20}$/.test(guildId)) return reply('Use this in a server.', true);
	try {
		const cmd = await getCommandByName(env.db, data.name, guildId);
		// A server's own command of the same name is theirs: it runs as it always did.
		if (cmd && cmd.guild_id !== '__built_in__' && !cmd.is_built_in) return null;
		if (!cmd) return reply(`/${data.name} is not turned on in this server.`, true);
		const opts = Object.fromEntries((data.options ?? []).map((o: any) => [o.name, o.value]));
		const tokens = (await listTokens(env.db, guildId)).filter((t) => t.enabled);
		if (!tokens.length) return reply('This server has no tokens yet.', true);

		// Which token: the one named, else (for balance) all of them, else the first.
		const named = opts.token === undefined ? null : findToken(tokens, opts.token);
		if (opts.token !== undefined && !named) {
			return reply(
				`I do not know a token called "${String(opts.token).slice(0, 40)}". This server has: ${tokens.map((t) => t.name).join(', ')}.`,
				true
			);
		}

		if (data.name === 'balance') {
			const userId = String(body.member?.user?.id ?? body.user?.id ?? '');
			const held = await getBalances(env.db, guildId, userId);
			const lines = (named ? [named] : tokens).map((t) => {
				const b = held.get(t.id);
				return `${label(t)}: **${b?.balance ?? 0}**${b && b.lifetime > b.balance ? ` (${b.lifetime} earned in total)` : ''}`;
			});
			return reply(lines.join('\n'), true);
		}

		if (data.name === 'leaderboard') {
			const token = named ?? tokens[0];
			const top = await leaderboard(env.db, guildId, token.id, 10);
			if (!top.length) return reply(`Nobody holds any ${token.plural} yet.`, false);
			const rows = top.map((r, i) => `${i + 1}. <@${r.userId}> — **${r.balance}**`);
			return reply(`**${label(token)} leaderboard**\n${rows.join('\n')}`, false);
		}

		if (data.name === 'give') {
			const token = named ?? tokens[0];
			const userId = String(opts.user ?? '');
			const amount = Number(opts.amount);
			if (!/^\d{17,20}$/.test(userId)) return reply('Pick a member.', true);
			if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > LIMITS.maxBalance) {
				return reply(
					'Give a whole number other than 0 (a negative one takes tokens back).',
					true
				);
			}
			const target = data.resolved?.users?.[userId];
			if (!data.resolved?.members?.[userId])
				return reply('That person is not in this server.', true);
			if (target?.bot) return reply('Bots do not hold tokens.', true);
			const actorId = String(body.member?.user?.id ?? '');
			const result = await adjustBalance(
				env.db,
				token,
				userId,
				amount > 0 ? 'give' : 'take',
				Math.abs(amount),
				actorId,
				opts.reason ? String(opts.reason).slice(0, 200) : null
			);
			if (result.applied > 0 && env.botToken) {
				after(
					sendAnnouncements(env.db, env.botToken, [
						{
							guildId,
							token,
							userId,
							userName: String(target?.global_name ?? target?.username ?? ''),
							amount: result.applied,
							before: result.before,
							after: result.after,
							reason: 'manual',
						},
					])
				);
			}
			const moved = Math.abs(result.applied);
			const text =
				result.applied === 0
					? `Nothing changed: <@${userId}> already ${amount > 0 ? 'holds the most the cap allows' : 'has 0'}.`
					: `${result.applied > 0 ? 'Gave' : 'Took'} ${moved} ${moved === 1 ? token.name : token.plural} ${result.applied > 0 ? 'to' : 'from'} <@${userId}>. They now have **${result.after}**.`;
			return reply(text, true);
		}
	} catch (err) {
		log.error('[Tokens] command failed:', err);
	}
	return reply('Something went wrong. Try again.', true);
}
