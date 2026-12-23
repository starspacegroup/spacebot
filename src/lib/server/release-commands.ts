/**
 * /release and its buttons and form, the Discord side of Release Rooms. The command is OFF until
 * a server turns it on from Commands, and does nothing until the Release Rooms switch is on too.
 *
 *   /release sign [release]                       read it, then sign
 *   /release status [release]                     where you stand
 *   /release revoke [release] [user] [reason]     take your own signature back; a host can for anyone
 *   /release invite user [release]                (hosts) let someone sign an invite-only release
 *   /release approve|admit|decline user [release] (hosts) move a waiting guest on
 *   /release admit-all [release]                  (hosts)
 *   /release session-start [release] [title]      (hosts) open the show
 *   /release session-end [release]                (hosts) close it
 *
 * Every answer is private to the person who asked, except the line a host's action posts.
 */

import { log } from '../log.js';
import { getCommandByName } from '../db/commands.js';
import { createDiscordRestClient } from '../discord/rest-client.js';
import {
	activeSignature,
	getRelease,
	getSettings,
	latestVersion,
	listReleases,
	liveSession,
	pickRelease,
} from '../db/releases.js';
import { FIELD_DEFS, excerpt, fillVariables, type Release } from '../releases/engine.js';
import { ECONSENT_NOTICE } from '../releases/record.js';
import {
	admitAll,
	admitGuest,
	approveGuest,
	beginSession,
	declineGuest,
	finishSession,
	inviteGuest,
	isHost,
	revokeFor,
	signLink,
	signRelease,
	mayMemberSign,
	type Ctx,
} from './release-service.js';
import { signatureCounts } from './release-gate.js';

const NO_MENTIONS = { parse: [] as string[] };
const EPHEMERAL = 64;

export const isReleaseCommand = (name: unknown) => name === 'release';
export const isReleaseComponent = (id: unknown) => String(id ?? '').startsWith('release:');

const say = (content: string, extra: Record<string, unknown> = {}) => ({
	type: 4,
	data: {
		content: content.slice(0, 1990),
		flags: EPHEMERAL,
		allowed_mentions: NO_MENTIONS,
		...extra,
	},
});
const update = (content: string, extra: Record<string, unknown> = {}) => ({
	type: 7,
	data: {
		content: content.slice(0, 1990),
		embeds: [],
		components: [],
		allowed_mentions: NO_MENTIONS,
		...extra,
	},
});

type Env = { botToken?: string; db?: any; origin: string };

function makeCtx(env: Env): Ctx | null {
	if (!env.db || !env.botToken) return null;
	return { db: env.db, rest: createDiscordRestClient(env.botToken), origin: env.origin };
}

const who = (body: any) => body.member?.user ?? body.user ?? {};
const rolesOf = (body: any): string[] => (body.member?.roles ?? []).map(String);

async function pickFor(ctx: Ctx, guildId: string, name: unknown) {
	const all = await listReleases(ctx.db, guildId);
	const open = all.filter((r) => r.enabled);
	const picked = pickRelease(open, name === undefined ? undefined : String(name));
	if (picked === 'none') return { error: 'This server has no release turned on.' };
	if (picked === 'many')
		return {
			error: `This server has more than one release. Say which: ${open.map((r) => r.name).join(', ')}.`,
		};
	if (!picked) return { error: `I do not know a release called "${String(name).slice(0, 40)}".` };
	return { release: picked as Release };
}

/** The text shown before signing: the release, with the server name filled in. */
async function readingView(ctx: Ctx, release: Release, userName: string, guildName: string) {
	const latest = await latestVersion(ctx.db, release.id);
	if (!latest) return null;
	const text = fillVariables(latest.text, {
		'server.name': guildName,
		'user.name': userName,
		date: new Date().toISOString().slice(0, 10),
		'release.name': release.name,
	});
	const view = excerpt(text, 1500);
	return { latest, text: view.shown, cut: view.cut };
}

function signButtons(ctx: Ctx, release: Release, versionId: number, cut: boolean) {
	const buttons: any[] = [];
	const askMore = release.signMethod !== 'click' || release.fields.length > 0;
	const web = release.signWhere !== 'discord' || release.signMethod === 'clauses';
	if (release.signMethod === 'clauses') {
		// Ticking each clause takes a page, not a form.
	} else if (askMore) {
		buttons.push({
			type: 2,
			style: 3,
			label: 'Fill in and sign',
			custom_id: `release:form:${release.id}:${versionId}`,
		});
	} else {
		buttons.push({
			type: 2,
			style: 3,
			label: 'I agree and sign',
			custom_id: `release:agree:${release.id}:${versionId}`,
		});
	}
	if (web || cut)
		buttons.push({
			type: 2,
			style: 5,
			label: cut ? 'Read all of it on the web' : 'Sign on the web',
			url: signLink(ctx, release),
		});
	return buttons;
}

async function openSigning(ctx: Ctx, body: any, release: Release) {
	const guildId = String(body.guild_id);
	const user = who(body);
	const settings = await getSettings(ctx.db, guildId);
	if (!settings.enabled) return say('Release Rooms is not turned on in this server.');
	const may = await mayMemberSign(ctx, release, String(user.id), rolesOf(body));
	if (!may.ok) return say((may as { error: string }).error);
	const sig = await activeSignature(ctx.db, release.id, String(user.id));
	const latest = await latestVersion(ctx.db, release.id);
	if (!latest) return say('This release has no text yet. Ask a host.');
	if (
		sig &&
		signatureCounts(
			sig,
			release,
			latest.version,
			(await liveSession(ctx.db, release.id))?.startedAt ?? null,
			Math.floor(Date.now() / 1000)
		)
	)
		return say(`You already signed **${release.name}**. Nothing more to do.`);
	if (release.signWhere === 'web' || release.signMethod === 'clauses') {
		return say(`**${release.name}** is signed on the web:\n${signLink(ctx, release)}`);
	}
	const view = await readingView(
		ctx,
		release,
		user.global_name ?? user.username ?? 'you',
		String(body.guild?.name ?? 'this server')
	);
	if (!view) return say('This release has no text yet. Ask a host.');
	const buttons = signButtons(ctx, release, view.latest.id, view.cut);
	return say(
		`**${release.name}** (version ${view.latest.version})\n\n${view.text}\n\n*${ECONSENT_NOTICE}*`,
		{
			components: buttons.length ? [{ type: 1, components: buttons }] : [],
		}
	);
}

function modalFor(release: Release, versionId: number) {
	const rows: any[] = [];
	if (release.signMethod === 'typed_name')
		rows.push({
			type: 1,
			components: [
				{
					type: 4,
					custom_id: 'name',
					label: 'Type your full name to sign',
					style: 1,
					min_length: 2,
					max_length: 100,
					required: true,
				},
			],
		});
	for (const f of release.fields.slice(0, 5 - rows.length)) {
		const def = FIELD_DEFS[f.key];
		rows.push({
			type: 1,
			components: [
				{
					type: 4,
					custom_id: `f_${f.key}`,
					label: def.label.slice(0, 45),
					style: def.style,
					max_length: def.max,
					required: f.required,
				},
			],
		});
	}
	return {
		type: 9,
		data: {
			custom_id: `release:modal:${release.id}:${versionId}`,
			title: `Sign: ${release.name}`.slice(0, 45),
			components: rows,
		},
	};
}

function modalAnswers(body: any) {
	const values: Record<string, string> = {};
	for (const row of body.data?.components ?? [])
		for (const c of row.components ?? []) values[String(c.custom_id)] = String(c.value ?? '');
	const fields: Record<string, string> = {};
	for (const [k, v] of Object.entries(values)) if (k.startsWith('f_')) fields[k.slice(2)] = v;
	return { name: values.name, fields };
}

async function doSign(ctx: Ctx, body: any, release: Release, answers: any, versionId?: number) {
	const user = who(body);
	const displayName = body.member?.nick ?? user.global_name ?? user.username ?? 'you';
	const latest = await latestVersion(ctx.db, release.id);
	const shown = latest
		? {
				renderedText: fillVariables(latest.text, {
					'server.name': String(body.guild?.name ?? 'this server'),
					'user.name': displayName,
					date: new Date().toISOString().slice(0, 10),
					'release.name': release.name,
				}),
				username: user.username ?? null,
				displayName,
				econsent: 'notice' as const,
				ip: null,
				userAgent: null,
			}
		: undefined;
	const result = await signRelease(
		ctx,
		release,
		String(user.id),
		rolesOf(body),
		answers,
		'discord',
		versionId,
		shown
	);
	if (!result.ok) return say((result as { error: string }).error);
	const warn = (result as any).warning ? `\n${(result as any).warning}` : '';
	return say(`Signed. Thank you.${warn}`);
}

async function hostOnly(ctx: Ctx, body: any, guildId: string) {
	const settings = await getSettings(ctx.db, guildId);
	const user = who(body);
	const ok = await isHost(
		ctx,
		settings,
		guildId,
		String(user.id),
		rolesOf(body),
		body.member?.permissions
	);
	return ok;
}

export async function handleReleaseCommand(body: any, env: Env) {
	const data = body.data ?? {};
	const guildId = String(body.guild_id ?? '');
	if (!env.db || !/^\d{17,20}$/.test(guildId)) return say('Use this in a server.');
	const ctx = makeCtx(env);
	if (!ctx) return say('Release Rooms is not set up on this bot.');
	try {
		const cmd = await getCommandByName(env.db, 'release', guildId);
		if (cmd && cmd.guild_id !== '__built_in__' && !cmd.is_built_in) return null;
		if (!cmd) return say('/release is not turned on in this server.');
		const settings = await getSettings(ctx.db, guildId);
		if (!settings.enabled) return say('Release Rooms is not turned on in this server.');
		const sub = data.options?.[0];
		const opts = Object.fromEntries((sub?.options ?? []).map((o: any) => [o.name, o.value]));
		const picked = await pickFor(ctx, guildId, opts.release);
		if (!picked.release) return say(picked.error!);
		const release = picked.release;
		const me = String(who(body).id);

		switch (sub?.name) {
			case 'sign':
				return await openSigning(ctx, body, release);

			case 'status': {
				const sig = await activeSignature(ctx.db, release.id, me);
				const latest = await latestVersion(ctx.db, release.id);
				const live = await liveSession(ctx.db, release.id);
				if (!sig) return say(`You have not signed **${release.name}**. Run /release sign.`);
				const ok =
					!!latest &&
					signatureCounts(
						sig,
						release,
						latest.version,
						live?.startedAt ?? null,
						Math.floor(Date.now() / 1000)
					);
				return say(
					ok
						? `You signed **${release.name}** on <t:${sig.signedAt}:D>${sig.expiresAt ? `. It runs until <t:${sig.expiresAt}:D>` : ''}.`
						: `Your signature for **${release.name}** no longer counts (the text changed or it ran out). Run /release sign.`
				);
			}

			case 'revoke': {
				const target = opts.user ? String(opts.user) : me;
				if (target !== me) {
					if (!(await hostOnly(ctx, body, guildId)))
						return say('Only hosts can revoke someone else.');
				} else if (!release.allowRevoke && !(await hostOnly(ctx, body, guildId))) {
					return say(
						'This release does not let you take your signature back. Ask a host.'
					);
				}
				const done = await revokeFor(
					ctx,
					release,
					target,
					me,
					opts.reason ? String(opts.reason).slice(0, 200) : null
				);
				return say(done ? 'Revoked.' : 'There was no active signature to revoke.');
			}

			case 'invite':
			case 'approve':
			case 'admit':
			case 'decline': {
				if (!(await hostOnly(ctx, body, guildId))) return say('Only hosts can do this.');
				const target = String(opts.user ?? '');
				if (!/^\d{17,20}$/.test(target)) return say('Pick a member.');
				if (sub.name === 'invite') {
					const res = await inviteGuest(ctx, release, target, me);
					return say(
						res.ok ? `<@${target}> is invited.` : (res as { error: string }).error
					);
				}
				if (sub.name === 'approve') await approveGuest(ctx, release, target, me);
				else if (sub.name === 'admit') await admitGuest(ctx, release, target, me);
				else
					await declineGuest(
						ctx,
						release,
						target,
						me,
						opts.reason ? String(opts.reason).slice(0, 200) : null
					);
				return say('Done.');
			}

			case 'admit-all': {
				if (!(await hostOnly(ctx, body, guildId))) return say('Only hosts can do this.');
				const n = await admitAll(ctx, release, me);
				return say(n ? `Let ${n} guest${n === 1 ? '' : 's'} on.` : 'Nobody is waiting.');
			}

			case 'session-start': {
				if (!(await hostOnly(ctx, body, guildId))) return say('Only hosts can do this.');
				const res = await beginSession(
					ctx,
					release,
					me,
					String(opts.title ?? '').slice(0, 80)
				);
				if (!res.ok) return say((res as { error: string }).error);
				return say(
					`Session started for **${release.name}**.${res.recording ? ' Recording has been requested.' : ''}${res.note ? `\n${res.note}` : ''}`
				);
			}

			case 'session-end': {
				if (!(await hostOnly(ctx, body, guildId))) return say('Only hosts can do this.');
				const res = await finishSession(ctx, release, me);
				return say(res.ok ? 'Session ended.' : (res as { error: string }).error);
			}

			default:
				return say(
					'Pick a subcommand: sign, status or revoke. Hosts also have invite, approve, admit, decline, admit-all, session-start and session-end.'
				);
		}
	} catch (error) {
		log.error('[Release] command failed:', error);
		return say('Something went wrong. Try again in a moment.');
	}
}

/** Buttons: the panel's Sign button, the agree and form buttons, and the hosts' waiting-room buttons. */
export async function handleReleaseComponent(body: any, env: Env) {
	const ctx = makeCtx(env);
	const guildId = String(body.guild_id ?? '');
	if (!ctx || !/^\d{17,20}$/.test(guildId)) return say('Use this in a server.');
	try {
		const [, action, a, b] = String(body.data?.custom_id).split(':');
		const release = await getRelease(ctx.db, guildId, Number(a));
		if (!release || !release.enabled) return say('This release is not open.');
		const settings = await getSettings(ctx.db, guildId);
		if (!settings.enabled) return say('Release Rooms is not turned on in this server.');
		const me = String(who(body).id);

		if (action === 'open') return await openSigning(ctx, body, release);
		if (action === 'form') {
			const latest = await latestVersion(ctx.db, release.id);
			if (!latest || latest.id !== Number(b))
				return say('The release changed. Run /release sign again.');
			return modalFor(release, latest.id);
		}
		if (action === 'agree') return await doSign(ctx, body, release, {}, Number(b));

		if (action === 'approve' || action === 'admit' || action === 'decline') {
			if (!(await hostOnly(ctx, body, guildId))) return say('Only hosts can do this.');
			const target = String(b ?? '');
			if (!/^\d{17,20}$/.test(target)) return say('That guest is not valid any more.');
			if (action === 'approve') await approveGuest(ctx, release, target, me);
			else if (action === 'admit') await admitGuest(ctx, release, target, me);
			else await declineGuest(ctx, release, target, me, null);
			const verb =
				action === 'approve' ? 'approved' : action === 'admit' ? 'admitted' : 'declined';
			return update(`<@${target}> was ${verb} by <@${me}>.`);
		}
		return say('That button is not used any more.');
	} catch (error) {
		log.error('[Release] component failed:', error);
		return say('Something went wrong. Try again in a moment.');
	}
}

/** The signing form was submitted. */
export async function handleReleaseModal(body: any, env: Env) {
	const ctx = makeCtx(env);
	const guildId = String(body.guild_id ?? '');
	if (!ctx || !/^\d{17,20}$/.test(guildId)) return say('Use this in a server.');
	try {
		const [, action, a, b] = String(body.data?.custom_id).split(':');
		if (action !== 'modal') return say('That form is not used any more.');
		const release = await getRelease(ctx.db, guildId, Number(a));
		if (!release || !release.enabled) return say('This release is not open.');
		return await doSign(ctx, body, release, modalAnswers(body), Number(b));
	} catch (error) {
		log.error('[Release] form failed:', error);
		return say('Something went wrong. Try again in a moment.');
	}
}
