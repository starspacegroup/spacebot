import { error, fail, redirect } from '@sveltejs/kit';
import { LIMITS, readyToSend } from '$lib/contracts/engine.js';
import {
	contractToInput,
	countTemplates,
	deleteDraft,
	getContract,
	listEvents,
	listFields,
	listSigners,
	saveTemplate,
	updateDraft,
} from '$lib/db/contracts.js';
import {
	contractAdminGuard,
	checkTargets,
	contractCtx,
	memberOptions,
	readContractForm,
	redactSigner,
	requireContractRecords,
	requireContracts,
	textChannels,
} from '$lib/server/contract-admin.js';
import {
	duplicate,
	newLink,
	resend,
	sendContract,
	voidContract,
} from '$lib/server/contract-service.js';

async function load_(event: any) {
	const { db, guild } = await contractAdminGuard(event);
	const contract = await getContract(db, event.params.serverId, Number(event.params.contractId));
	if (!contract) throw error(404, 'Not found');
	return { db, guild, contract };
}

export async function load(event: any) {
	const { db, guild, contract } = await load_(event);
	const serverId = event.params.serverId;
	// Signer IPs, typed names and answers are the signed records: they need the records role.
	const canRecords = (await requireContractRecords(event)) === null;
	const [signers, fields, events, members, channels] = await Promise.all([
		listSigners(db, contract.id),
		listFields(db, contract.id),
		listEvents(db, contract.id),
		contract.status === 'draft' ? memberOptions(db, serverId) : Promise.resolve([]),
		contract.status === 'draft' ? textChannels(db, serverId) : Promise.resolve([]),
	]);
	return {
		serverId,
		guild,
		contract,
		// A link's hash is not shown, and never leaves the server.
		canRecords,
		signers: signers.map(({ tokenHash: _t, ...s }) => (canRecords ? s : redactSigner(s))),
		fields,
		events,
		members,
		channels,
		missing: readyToSend({
			title: contract.title,
			body: contract.body,
			signers: signers as any,
			fields,
		}),
		limits: {
			signers: LIMITS.signersPerContract,
			fields: LIMITS.fieldsPerContract,
			body: LIMITS.bodyChars,
		},
	};
}

async function guard(event: any) {
	const denied = await requireContracts(event);
	if (denied) return { fail: fail(denied.status, { success: false, message: denied.message }) };
	const { contract } = await load_(event);
	return {
		contract,
		ctx: contractCtx(event),
		userId: String(event.cookies.get('discord_user_id')),
	};
}

export const actions = {
	save: async (event: any) => {
		const g: any = await guard(event);
		if (g.fail) return g.fail;
		if (g.contract.status !== 'draft')
			return fail(400, {
				success: false,
				message: 'A sent contract can’t be edited. Withdraw it and send a copy.',
			});
		const checked: any = readContractForm(await event.request.formData());
		if (!checked.ok) return fail(400, { success: false, message: checked.errors.join(' ') });
		const bad = await checkTargets(g.ctx, event.params.serverId, checked.value);
		if (bad.length) return fail(400, { success: false, message: bad.join(' ') });
		if (!(await updateDraft(g.ctx.db, event.params.serverId, g.contract.id, checked.value)))
			return fail(400, { success: false, message: 'That contract was already sent.' });
		return { success: true, message: 'Saved.' };
	},

	send: async (event: any) => {
		const g: any = await guard(event);
		if (g.fail) return g.fail;
		// Send what is on the form, not what was last saved: one press saves and sends.
		const checked: any = readContractForm(await event.request.formData());
		if (!checked.ok) return fail(400, { success: false, message: checked.errors.join(' ') });
		const bad = await checkTargets(g.ctx, event.params.serverId, checked.value);
		if (bad.length) return fail(400, { success: false, message: bad.join(' ') });
		const missing = readyToSend(checked.value);
		if (missing.length) return fail(400, { success: false, message: missing.join(' ') });
		if (!(await updateDraft(g.ctx.db, event.params.serverId, g.contract.id, checked.value)))
			return fail(400, { success: false, message: 'That contract was already sent.' });
		const fresh = await getContract(g.ctx.db, event.params.serverId, g.contract.id);
		const result: any = await sendContract(g.ctx, fresh!, g.userId);
		if (!result.ok) return fail(400, { success: false, message: result.errors.join(' ') });
		// The links are shown once, here: only their hashes are stored.
		return { success: true, message: 'Sent.', links: result.links };
	},

	delete: async (event: any) => {
		const g: any = await guard(event);
		if (g.fail) return g.fail;
		if (!(await deleteDraft(g.ctx.db, event.params.serverId, g.contract.id)))
			return fail(400, {
				success: false,
				message: 'Only a draft can be deleted. Withdraw a sent contract instead.',
			});
		throw redirect(303, `/admin/${event.params.serverId}/contracts`);
	},

	void: async (event: any) => {
		const g: any = await guard(event);
		if (g.fail) return g.fail;
		const fd = await event.request.formData();
		if (!(await voidContract(g.ctx, g.contract, String(fd.get('reason') ?? ''), g.userId)))
			return fail(400, {
				success: false,
				message: 'Only a contract that is out for signature can be withdrawn.',
			});
		return { success: true, message: 'Withdrawn.' };
	},

	duplicate: async (event: any) => {
		const g: any = await guard(event);
		if (g.fail) return g.fail;
		const made = await duplicate(g.ctx, g.contract, g.userId);
		if (!made.ok) return fail(400, { success: false, message: made.error });
		throw redirect(303, `/admin/${event.params.serverId}/contracts/${made.id}`);
	},

	remind: async (event: any) => {
		const g: any = await guard(event);
		if (g.fail) return g.fail;
		const fd = await event.request.formData();
		const ok = await resend(g.ctx, g.contract, Number(fd.get('signerId')), g.userId);
		return ok
			? { success: true, message: 'Message sent.' }
			: fail(400, {
					success: false,
					message:
						'Could not message them: they have no Discord account, it is not their turn, or their DMs are closed. Copy a new link instead.',
				});
	},

	newLink: async (event: any) => {
		const g: any = await guard(event);
		if (g.fail) return g.fail;
		const fd = await event.request.formData();
		const link = await newLink(g.ctx, g.contract, Number(fd.get('signerId')), g.userId);
		return link
			? {
					success: true,
					message: 'New link made. The old one no longer works.',
					links: [
						{ signerId: Number(fd.get('signerId')), name: '', link, messaged: null },
					],
				}
			: fail(400, {
					success: false,
					message: 'That signer has already responded, or the contract is closed.',
				});
	},

	saveTemplate: async (event: any) => {
		const g: any = await guard(event);
		if (g.fail) return g.fail;
		const fd = await event.request.formData();
		const name = String(fd.get('name') ?? '')
			.trim()
			.slice(0, 80);
		if (!name) return fail(400, { success: false, message: 'Name the template.' });
		if ((await countTemplates(g.ctx.db, event.params.serverId)) >= LIMITS.templatesPerServer)
			return fail(400, {
				success: false,
				message: `A server can keep ${LIMITS.templatesPerServer} templates.`,
			});
		await saveTemplate(
			g.ctx.db,
			event.params.serverId,
			name,
			contractToInput(
				g.contract,
				await listSigners(g.ctx.db, g.contract.id),
				await listFields(g.ctx.db, g.contract.id)
			),
			g.userId
		);
		return { success: true, message: 'Saved as a template.' };
	},
};
