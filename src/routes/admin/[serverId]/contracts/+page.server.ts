import { fail, redirect } from '@sveltejs/kit';
import { CONTRACT_STATUSES, LIMITS } from '$lib/contracts/engine.js';
import {
	countContracts,
	deleteTemplate,
	getTemplate,
	listContracts,
	listTemplates,
	statusCounts,
} from '$lib/db/contracts.js';
import { contractAdminGuard, contractCtx, requireContracts } from '$lib/server/contract-admin.js';
import { createDraft } from '$lib/server/contract-service.js';

const PAGE = 25;

export async function load(event: any) {
	const { db, guild } = await contractAdminGuard(event);
	const serverId = event.params.serverId;
	const status = event.url.searchParams.get('status') ?? '';
	const q = (event.url.searchParams.get('q') ?? '').trim().slice(0, 80);
	const page = Math.max(1, Math.floor(Number(event.url.searchParams.get('page')) || 1));
	const [contracts, counts, templates, total] = await Promise.all([
		listContracts(db, serverId, {
			status: (CONTRACT_STATUSES as readonly string[]).includes(status) ? status : undefined,
			q: q || undefined,
			limit: PAGE + 1,
			offset: (page - 1) * PAGE,
		}),
		statusCounts(db, serverId),
		listTemplates(db, serverId),
		countContracts(db, serverId),
	]);
	return {
		serverId,
		guild,
		status,
		q,
		page,
		hasMore: contracts.length > PAGE,
		contracts: contracts.slice(0, PAGE).map((c) => ({
			id: c.id,
			title: c.title,
			status: c.status,
			signerCount: c.signerCount,
			signedCount: c.signedCount,
			createdAt: c.createdAt,
			sentAt: c.sentAt,
			expiresAt: c.expiresAt,
		})),
		counts,
		total,
		templates: templates.map((t) => ({
			id: t.id,
			name: t.name,
			signers: t.input.signers.length,
			fields: t.input.fields.length,
		})),
		limits: { contracts: LIMITS.contractsPerServer },
	};
}

export const actions = {
	create: async (event: any) => {
		const denied = await requireContracts(event);
		if (denied) return fail(denied.status, { success: false, message: denied.message });
		const ctx = contractCtx(event);
		const fd = await event.request.formData();
		const userId = String(event.cookies.get('discord_user_id'));
		const templateId = Number(fd.get('templateId'));
		let input: any;
		if (templateId) {
			const t = await getTemplate(ctx.db, event.params.serverId, templateId);
			if (!t) return fail(404, { success: false, message: 'That template is gone.' });
			input = { ...t.input, title: t.input.title };
		} else {
			input = {
				title: 'Untitled contract',
				body: '',
				message: '',
				counterparty: '',
				governingLaw: '',
				order: 'parallel',
				expiryDays: 30,
				reminderDays: 3,
				captureNetwork: true,
				notifyChannelId: null,
				signers: [],
				fields: [],
			};
		}
		const made = await createDraft(ctx, event.params.serverId, input, userId);
		if (!made.ok) return fail(400, { success: false, message: made.error });
		throw redirect(303, `/admin/${event.params.serverId}/contracts/${made.id}`);
	},

	deleteTemplate: async (event: any) => {
		const denied = await requireContracts(event);
		if (denied) return fail(denied.status, { success: false, message: denied.message });
		const db = event.platform?.env?.DB;
		const fd = await event.request.formData();
		await deleteTemplate(db, event.params.serverId, Number(fd.get('templateId')));
		return { success: true, message: 'Template deleted.' };
	},
};
