/**
 * Contracts: what happens when an owner sends, a signer signs or declines, an owner voids, and
 * the sweep expires and reminds. The rules are in contracts/engine.ts; storage is db/contracts.ts.
 *
 * `rest` is the Discord REST client (direct messages and a notify channel), or null when no bot
 * token is set: nothing here depends on it, a message that cannot be sent is only logged, and the
 * owner can always copy a signer's link by hand.
 */

import { log } from '../log.js';
import {
	LIMITS,
	checkSubmission,
	fieldsFor,
	hashText,
	hashToken,
	mayNowSign,
	newToken,
	nextStatus,
	readyToSend,
	remindersDue,
	renderBody,
	type ContractInput,
} from '../contracts/engine.js';
import {
	addEvent,
	closeContract,
	contractToInput,
	countContracts,
	createContract,
	getContractById,
	getSignerByTokenHash,
	listFields,
	listSigners,
	markNotified,
	markReminded,
	markSent,
	markViewed,
	recordDeclined,
	recordSigned,
	setSignerToken,
	sweepCandidates,
	type Contract,
	type Field,
	type Signer,
} from '../db/contracts.js';
import { ECONSENT_CHECKBOX } from '../releases/record.js';

export interface Ctx {
	db: any;
	rest: any | null;
	origin: string;
}

export const signUrl = (origin: string, token: string) =>
	`${origin.replace(/\/$/, '')}/contract/${token}`;

const stamp = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);

async function dm(ctx: Ctx, userId: string | null, content: string): Promise<boolean> {
	if (!ctx.rest || !userId) return false;
	try {
		await ctx.rest.users.dm(userId, { content, allowed_mentions: { parse: [] } });
		return true;
	} catch (err: any) {
		log.warn(`[Contracts] Could not message ${userId}: ${err?.message}`);
		return false;
	}
}

async function tell(ctx: Ctx, c: Contract, content: string) {
	// The creator gets a direct message; a notify channel, if one is set, gets the same line.
	await dm(ctx, c.createdBy, content);
	if (ctx.rest && c.notifyChannelId)
		await ctx.rest.channels
			.send(c.notifyChannelId, { content, allowed_mentions: { parse: [] } })
			.catch(() => {});
}

async function serverName(ctx: Ctx, guildId: string): Promise<string> {
	try {
		return ((await ctx.rest?.guilds.fetch(guildId)) as any)?.name ?? 'this server';
	} catch {
		return 'this server';
	}
}

/** The message a Discord signer gets. */
function invitation(c: Contract, signer: Signer, server: string, link: string, reminder = false) {
	return (
		`${reminder ? '⏰ Reminder: ' : ''}**${c.title}** from ${server} is waiting for your signature, ${signer.name}.\n` +
		(c.message ? `> ${c.message.replace(/\n/g, '\n> ')}\n` : '') +
		`Read and sign it here: ${link}\n` +
		(c.expiresAt ? `It stays open until ${stamp(c.expiresAt)}.` : '')
	);
}

async function create(ctx: Ctx, guildId: string, input: ContractInput, userId: string) {
	if ((await countContracts(ctx.db, guildId)) >= LIMITS.contractsPerServer)
		return {
			ok: false as const,
			error: `A server can hold ${LIMITS.contractsPerServer} contracts. Delete a draft or an old one.`,
		};
	return { ok: true as const, id: await createContract(ctx.db, guildId, input, userId) };
}
export { create as createDraft };

// ---------------------------------------------------------------------------
// Send
// ---------------------------------------------------------------------------

export type SendResult =
	| {
			ok: true;
			links: { signerId: number; name: string; link: string; messaged: boolean | null }[];
	  }
	| { ok: false; errors: string[] };

/**
 * Freeze the text, give every signer a secret link, and tell the ones who may sign now. A
 * sequential contract tells only the first signer; the next is told as each one signs.
 * The links are returned once: only their hashes are stored.
 */
export async function sendContract(ctx: Ctx, c: Contract, actorId: string): Promise<SendResult> {
	if (c.status !== 'draft') return { ok: false, errors: ['That contract was already sent.'] };
	const signers = await listSigners(ctx.db, c.id);
	const fields = await listFields(ctx.db, c.id);
	const missing = readyToSend({ title: c.title, body: c.body, signers: signers as any, fields });
	if (missing.length) return { ok: false, errors: missing };

	const at = Math.floor(Date.now() / 1000);
	const expiresAt = c.expiryDays ? at + c.expiryDays * 86400 : null;
	if (!(await markSent(ctx.db, c.id, await hashText(c.body), at, expiresAt)))
		return { ok: false, errors: ['That contract was already sent.'] };
	const sent: Contract = { ...c, status: 'sent', sentAt: at, expiresAt };

	const tokens = new Map<number, string>();
	for (const sg of signers) {
		const token = newToken();
		await setSignerToken(ctx.db, sg.id, await hashToken(token));
		tokens.set(sg.id, token);
	}
	await addEvent(ctx.db, {
		guildId: c.guildId,
		contractId: c.id,
		actorId,
		action: 'sent',
		detail: `${signers.length} signer(s), ${c.order}`,
		at,
	});

	const states = signers.map((x) => ({ id: x.id, position: x.position, status: x.status }));
	const first = new Set(mayNowSign(c.order, states));
	const server = await serverName(ctx, c.guildId);
	const links = [];
	for (const sg of signers) {
		const link = signUrl(ctx.origin, tokens.get(sg.id)!);
		let messaged: boolean | null = null;
		if (first.has(sg.id)) {
			if (sg.discordUserId)
				messaged = await dm(ctx, sg.discordUserId, invitation(sent, sg, server, link));
			// A person with no Discord id is reached by the link the owner passes on: that counts as notified.
			if (messaged || !sg.discordUserId) await markNotified(ctx.db, sg.id, at);
			if (messaged)
				await addEvent(ctx.db, {
					guildId: c.guildId,
					contractId: c.id,
					signerId: sg.id,
					action: 'notified',
					at,
				});
		}
		links.push({ signerId: sg.id, name: sg.name, link, messaged });
	}
	return { ok: true, links };
}

/** A new link for one signer. Without `keepPrevious` every older link stops working at once. */
export async function newLink(
	ctx: Ctx,
	c: Contract,
	signerId: number,
	actorId: string,
	keepPrevious = false
) {
	const signer = (await listSigners(ctx.db, c.id)).find((x) => x.id === signerId);
	if (
		!signer ||
		c.status !== 'sent' ||
		signer.status === 'signed' ||
		signer.status === 'declined'
	)
		return null;
	const token = newToken();
	await setSignerToken(ctx.db, signer.id, await hashToken(token), keepPrevious);
	await addEvent(ctx.db, {
		guildId: c.guildId,
		contractId: c.id,
		signerId: signer.id,
		actorId,
		action: keepPrevious ? 'link_added' : 'link_replaced',
	});
	return signUrl(ctx.origin, token);
}

/** Message a Discord signer their link again, with a fresh one. Returns false if it could not be sent. */
export async function resend(
	ctx: Ctx,
	c: Contract,
	signerId: number,
	actorId: string
): Promise<boolean> {
	const signers = await listSigners(ctx.db, c.id);
	const signer = signers.find((x) => x.id === signerId);
	if (!signer?.discordUserId) return false;
	const may = new Set(mayNowSign(c.order, signers));
	if (!may.has(signer.id)) return false;
	// At most one message an hour, and no more than the reminder cap in all.
	const nowS = Math.floor(Date.now() / 1000);
	if (signer.lastRemindedAt && nowS - signer.lastRemindedAt < 3600) return false;
	if (signer.reminders >= LIMITS.maxReminders + 3) return false;
	const link = await newLink(ctx, c, signerId, actorId, true);
	if (!link) return false;
	const ok = await dm(
		ctx,
		signer.discordUserId,
		invitation(c, signer, await serverName(ctx, c.guildId), link, true)
	);
	if (ok) {
		await markNotified(ctx.db, signer.id, Math.floor(Date.now() / 1000));
		await markReminded(ctx.db, signer.id, Math.floor(Date.now() / 1000));
		await addEvent(ctx.db, {
			guildId: c.guildId,
			contractId: c.id,
			signerId: signer.id,
			actorId,
			action: 'resent',
		});
	}
	return ok;
}

// ---------------------------------------------------------------------------
// The signer's side
// ---------------------------------------------------------------------------

export type Opened =
	| {
			ok: false;
			problem: 'notFound' | 'closed' | 'notYet' | 'login' | 'wrongAccount';
			contract?: Contract;
			signer?: Signer;
	  }
	| {
			ok: true;
			contract: Contract;
			signer: Signer;
			fields: Field[];
			signers: Signer[];
			text: string;
	  };

/**
 * Open a signer's link. `userId` is the logged-in Discord account, if any. The first open is
 * recorded. A contract past its expiry is closed here too, so nobody signs a stale one.
 */
export async function openLink(
	ctx: Ctx,
	token: string,
	userId: string | null,
	serverNameFor: (guildId: string) => Promise<string>
): Promise<Opened> {
	const signer = await getSignerByTokenHash(ctx.db, await hashToken(token));
	if (!signer) return { ok: false, problem: 'notFound' };
	let contract = await getContractById(ctx.db, signer.contractId);
	if (!contract) return { ok: false, problem: 'notFound' };
	const signers = await listSigners(ctx.db, contract.id);
	const at = Math.floor(Date.now() / 1000);

	if (contract.status === 'sent') {
		const next = nextStatus(
			{ status: contract.status, expiresAt: contract.expiresAt },
			signers,
			at
		);
		if (
			next === 'expired' &&
			(await closeContract(ctx.db, contract.id, 'expired', at, 'expired'))
		) {
			await addEvent(ctx.db, {
				guildId: contract.guildId,
				contractId: contract.id,
				action: 'expired',
				at,
			});
			contract = { ...contract, status: 'expired', closedAt: at };
		}
	}

	if (signer.requireLogin && signer.discordUserId) {
		if (!userId) return { ok: false, problem: 'login', contract, signer };
		if (userId !== signer.discordUserId)
			return { ok: false, problem: 'wrongAccount', contract, signer };
	}

	// A signer who already signed or declined may still read their copy.
	const done = signer.status === 'signed' || signer.status === 'declined';
	if (!done && contract.status !== 'sent')
		return { ok: false, problem: 'closed', contract, signer };

	if (!done && !mayNowSign(contract.order, signers).includes(signer.id)) {
		return { ok: false, problem: 'notYet', contract, signer };
	}
	if (signer.status === 'pending' && contract.status === 'sent') {
		if (await markViewed(ctx.db, signer.id, at)) {
			await addEvent(ctx.db, {
				guildId: contract.guildId,
				contractId: contract.id,
				signerId: signer.id,
				action: 'viewed',
				at,
			});
		}
	}
	const fields = fieldsFor(await listFields(ctx.db, contract.id), signer.position);
	const text = renderBody(contract.body, {
		signerName: signer.name,
		signerRole: signer.roleLabel,
		serverName: await serverNameFor(contract.guildId),
		date: stamp(contract.sentAt ?? at),
		title: contract.title,
		counterparty: contract.counterparty,
	});
	return {
		ok: true,
		contract,
		signer,
		fields,
		signers,
		text: signer.status === 'signed' && signer.renderedText ? signer.renderedText : text,
	};
}

export interface SignInput {
	signedName: string;
	consent: boolean;
	values: Record<string, string>;
	ip: string | null;
	userAgent: string | null;
	userId: string | null;
	serverNameFor: (guildId: string) => Promise<string>;
}

export type SignResult = { ok: true; completed: boolean } | { ok: false; errors: string[] };

export async function signContract(ctx: Ctx, token: string, input: SignInput): Promise<SignResult> {
	const opened = await openLink(ctx, token, input.userId, input.serverNameFor);
	if (!opened.ok) return { ok: false, errors: ['This link can’t be used to sign right now.'] };
	const { contract, signer, fields } = opened;
	if (signer.status === 'signed' || signer.status === 'declined')
		return { ok: false, errors: ['You have already responded to this contract.'] };
	const checked = checkSubmission(fields, {
		signedName: input.signedName,
		consent: input.consent,
		values: input.values,
	});
	if (!checked.ok) return { ok: false, errors: (checked as { errors: string[] }).errors };
	const at = Math.floor(Date.now() / 1000);
	const rendered = renderBody(contract.body, {
		signerName: signer.name,
		signerRole: signer.roleLabel,
		serverName: await input.serverNameFor(contract.guildId),
		date: stamp(contract.sentAt ?? at),
		title: contract.title,
		counterparty: contract.counterparty,
	});
	// What the hash covers: the text and every answer, so changing an answer changes it.
	const covered = `${rendered}\n\n---\n${JSON.stringify({ name: checked.value.signedName, values: checked.value.values })}`;
	const wrote = await recordSigned(ctx.db, signer.id, at, {
		signedName: checked.value.signedName,
		values: checked.value.values,
		renderedText: rendered,
		renderedHash: await hashText(covered),
		econsent: 'checkbox',
		ip: contract.captureNetwork ? input.ip : null,
		userAgent: contract.captureNetwork ? input.userAgent : null,
		loginUserId: input.userId,
	});
	if (!wrote) return { ok: false, errors: ['You have already responded to this contract.'] };
	await addEvent(ctx.db, {
		guildId: contract.guildId,
		contractId: contract.id,
		signerId: signer.id,
		action: 'signed',
		ip: contract.captureNetwork ? input.ip : null,
		at,
	});

	const after = await listSigners(ctx.db, contract.id);
	const status = nextStatus({ status: 'sent', expiresAt: null }, after, at);
	if (status === 'completed' && (await closeContract(ctx.db, contract.id, 'completed', at))) {
		await addEvent(ctx.db, {
			guildId: contract.guildId,
			contractId: contract.id,
			action: 'completed',
			at,
		});
		await tell(
			ctx,
			contract,
			`✅ **${contract.title}** is fully signed by all ${after.length} signer(s). Download the certificate from the contract page.`
		);
		return { ok: true, completed: true };
	}
	await tell(
		ctx,
		contract,
		`✍️ ${signer.name} signed **${contract.title}** (${after.filter((x) => x.status === 'signed').length} of ${after.length}).`
	);
	// In order, the next signer is told as soon as the one before has signed.
	if (contract.order === 'sequential') {
		const next = after.find((x) => x.id === mayNowSign('sequential', after)[0]);
		if (next && !next.notifiedAt) await notifyNext(ctx, contract, next, input.serverNameFor);
	}
	return { ok: true, completed: false };
}

async function notifyNext(
	ctx: Ctx,
	c: Contract,
	signer: Signer,
	serverNameFor: (g: string) => Promise<string>
) {
	const at = Math.floor(Date.now() / 1000);
	if (!signer.discordUserId) {
		await markNotified(ctx.db, signer.id, at);
		await addEvent(ctx.db, {
			guildId: c.guildId,
			contractId: c.id,
			signerId: signer.id,
			action: 'turn',
			detail: 'passed on by link',
			at,
		});
		return;
	}
	// A new link, because the first was shown only to the owner when the contract was sent.
	const token = newToken();
	await setSignerToken(ctx.db, signer.id, await hashToken(token), true);
	const ok = await dm(
		ctx,
		signer.discordUserId,
		invitation(c, signer, await serverNameFor(c.guildId), signUrl(ctx.origin, token))
	);
	if (ok) await markNotified(ctx.db, signer.id, at);
	await addEvent(ctx.db, {
		guildId: c.guildId,
		contractId: c.id,
		signerId: signer.id,
		action: 'turn',
		detail: ok ? 'messaged' : 'message failed: use a new link',
		at,
	});
}

export async function declineContract(
	ctx: Ctx,
	token: string,
	reason: string,
	meta: {
		ip: string | null;
		userId: string | null;
		serverNameFor: (g: string) => Promise<string>;
	}
): Promise<{ ok: boolean }> {
	const opened = await openLink(ctx, token, meta.userId, meta.serverNameFor);
	if (!opened.ok) return { ok: false };
	const { contract, signer } = opened;
	const at = Math.floor(Date.now() / 1000);
	const clean =
		reason
			.replace(/[\u0000-\u001f]/g, ' ')
			.trim()
			.slice(0, 500) || null;
	if (!(await recordDeclined(ctx.db, signer.id, at, clean))) return { ok: false };
	await addEvent(ctx.db, {
		guildId: contract.guildId,
		contractId: contract.id,
		signerId: signer.id,
		action: 'declined',
		detail: clean,
		ip: contract.captureNetwork ? meta.ip : null,
		at,
	});
	if (await closeContract(ctx.db, contract.id, 'declined', at, clean)) {
		await tell(
			ctx,
			contract,
			`🚫 ${signer.name} declined **${contract.title}**${clean ? `: ${clean}` : '.'}`
		);
	}
	return { ok: true };
}

// ---------------------------------------------------------------------------
// The owner's side
// ---------------------------------------------------------------------------

export async function voidContract(
	ctx: Ctx,
	c: Contract,
	reason: string,
	actorId: string
): Promise<boolean> {
	const at = Math.floor(Date.now() / 1000);
	const clean =
		reason
			.replace(/[\u0000-\u001f]/g, ' ')
			.trim()
			.slice(0, 500) || null;
	if (!(await closeContract(ctx.db, c.id, 'voided', at, clean))) return false;
	await addEvent(ctx.db, {
		guildId: c.guildId,
		contractId: c.id,
		actorId,
		action: 'voided',
		detail: clean,
		at,
	});
	const signers = await listSigners(ctx.db, c.id);
	for (const sg of signers)
		if (
			sg.discordUserId &&
			sg.notifiedAt &&
			(sg.status === 'pending' || sg.status === 'viewed')
		)
			await dm(
				ctx,
				sg.discordUserId,
				`**${c.title}** was withdrawn and no longer needs your signature.${clean ? `\nReason: ${clean}` : ''}`
			);
	return true;
}

/** A copy of a contract as a new draft, with the same text, signers and fields. */
export async function duplicate(ctx: Ctx, c: Contract, actorId: string) {
	const input = contractToInput(
		c,
		await listSigners(ctx.db, c.id),
		await listFields(ctx.db, c.id)
	);
	return create(
		ctx,
		c.guildId,
		{ ...input, title: `${c.title} (copy)`.slice(0, LIMITS.titleChars) },
		actorId
	);
}

// ---------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------

/** Expire what ran out and remind who is due. Runs every minute with the other sweeps. */
export async function sweepContracts(ctx: Ctx, at = Math.floor(Date.now() / 1000)) {
	const summary = { expired: 0, reminded: 0, failed: 0 };
	for (const c of await sweepCandidates(ctx.db, at)) {
		try {
			const signers = await listSigners(ctx.db, c.id);
			const next = nextStatus({ status: c.status, expiresAt: c.expiresAt }, signers, at);
			if (
				next === 'expired' &&
				(await closeContract(ctx.db, c.id, 'expired', at, 'expired'))
			) {
				summary.expired++;
				await addEvent(ctx.db, {
					guildId: c.guildId,
					contractId: c.id,
					action: 'expired',
					at,
				});
				await tell(ctx, c, `⌛ **${c.title}** expired before everyone signed.`);
				continue;
			}
			const due = remindersDue(
				c.order,
				c.reminderDays,
				signers.map((x) => ({
					id: x.id,
					position: x.position,
					status: x.status,
					notifiedAt: x.notifiedAt,
					lastRemindedAt: x.lastRemindedAt,
					reminders: x.reminders,
					canNotify: !!x.discordUserId,
				})),
				at
			);
			for (const id of due) {
				const sg = signers.find((x) => x.id === id)!;
				// Only a link's hash is kept, so a reminder carries a new one; the one already sent still works.
				const token = newToken();
				await setSignerToken(ctx.db, sg.id, await hashToken(token), true);
				const ok = await dm(
					ctx,
					sg.discordUserId,
					invitation(
						c,
						sg,
						await serverName(ctx, c.guildId),
						signUrl(ctx.origin, token),
						true
					)
				);
				await markReminded(ctx.db, sg.id, at);
				if (ok) {
					summary.reminded++;
					await addEvent(ctx.db, {
						guildId: c.guildId,
						contractId: c.id,
						signerId: sg.id,
						action: 'reminded',
						at,
					});
				} else summary.failed++;
			}
		} catch (err: any) {
			summary.failed++;
			log.error(`[Contracts] Sweep failed on #${c.id}:`, err?.message || err);
		}
	}
	return summary;
}

export const ECONSENT_TEXT = ECONSENT_CHECKBOX;
