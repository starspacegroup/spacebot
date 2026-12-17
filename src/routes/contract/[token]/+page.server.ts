/**
 * Where a signer reads and signs a contract. The secret link is the credential: 256 random bits,
 * stored only as a hash. A signer marked "must log in" also has to be that Discord account.
 */
import { fail } from '@sveltejs/kit';
import { TOKEN_SHAPE } from '$lib/contracts/engine.js';
import { ECONSENT_CHECKBOX } from '$lib/releases/record.js';
import { contractCtx, serverNamer } from '$lib/server/contract-admin.js';
import { declineContract, openLink, signContract } from '$lib/server/contract-service.js';

const clientIp = (event: any): string | null =>
	event.request.headers.get('cf-connecting-ip') ??
	(() => {
		try {
			return event.getClientAddress();
		} catch {
			return null;
		}
	})();

const userOf = (event: any): string | null => {
	const id = event.cookies.get('discord_user_id');
	return id && /^\d{17,20}$/.test(id) ? id : null;
};

export async function load(event: any) {
	const token = String(event.params.token);
	if (!TOKEN_SHAPE.test(token)) return { problem: 'notFound' as const };
	const ctx = contractCtx(event);
	if (!ctx.db) return { problem: 'unavailable' as const };
	const opened: any = await openLink(ctx, token, userOf(event), serverNamer(event));
	if (!opened.ok) {
		return {
			problem: opened.problem as string,
			// Enough to say what it was, never its text.
			title: opened.contract?.title ?? null,
			loginUrl: `/login?return_to=${encodeURIComponent(event.url.pathname)}`,
		};
	}
	const { contract, signer, fields, signers, text } = opened;
	return {
		problem: null,
		title: contract.title,
		text,
		message: contract.message,
		counterparty: contract.counterparty,
		governingLaw: contract.governingLaw,
		status: contract.status,
		expiresAt: contract.expiresAt,
		captureNetwork: contract.captureNetwork,
		signer: {
			name: signer.name,
			role: signer.roleLabel,
			status: signer.status,
			signedAt: signer.signedAt,
			signedName: signer.signedName,
			values: signer.values,
		},
		others: signers
			.filter((s: any) => s.id !== signer.id)
			.map((s: any) => ({ name: s.name, role: s.roleLabel, signed: s.status === 'signed' })),
		fields: fields.map((f: any) => ({
			key: f.key,
			label: f.label,
			kind: f.kind,
			required: f.required,
			options: f.options,
		})),
		econsentText: ECONSENT_CHECKBOX,
		copyUrl: `/contract/${token}/copy.pdf`,
	};
}

export const actions = {
	sign: async (event: any) => {
		const token = String(event.params.token);
		if (!TOKEN_SHAPE.test(token)) return fail(404, { success: false, message: 'Not found.' });
		const fd = await event.request.formData();
		const values: Record<string, string> = {};
		for (const [k, v] of fd.entries()) if (k.startsWith('f_')) values[k.slice(2)] = String(v);
		const res: any = await signContract(contractCtx(event), token, {
			signedName: String(fd.get('name') ?? ''),
			consent: fd.get('econsent') === 'on',
			values,
			ip: clientIp(event),
			userAgent: event.request.headers.get('user-agent'),
			userId: userOf(event),
			serverNameFor: serverNamer(event),
		});
		if (!res.ok) return fail(400, { success: false, message: res.errors.join(' ') });
		return {
			success: true,
			completed: res.completed,
			message: 'Signed. You can close this page.',
		};
	},

	decline: async (event: any) => {
		const token = String(event.params.token);
		if (!TOKEN_SHAPE.test(token)) return fail(404, { success: false, message: 'Not found.' });
		const fd = await event.request.formData();
		const res = await declineContract(
			contractCtx(event),
			token,
			String(fd.get('reason') ?? ''),
			{
				ip: clientIp(event),
				userId: userOf(event),
				serverNameFor: serverNamer(event),
			}
		);
		return res.ok
			? { success: true, declined: true, message: 'You declined. The sender has been told.' }
			: fail(400, { success: false, message: 'This link can’t be used right now.' });
	},
};
