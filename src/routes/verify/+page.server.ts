import { fail, redirect } from '@sveltejs/kit';

/** The verify form: paste the hash from a certificate, go to its page. */
export const actions = {
	default: async ({ request }: any) => {
		const hash = String((await request.formData()).get('hash') ?? '')
			.trim()
			.toLowerCase();
		if (!/^[0-9a-f]{64}$/.test(hash)) return fail(400, { error: true, hash });
		throw redirect(303, `/verify/${hash}`);
	},
};
