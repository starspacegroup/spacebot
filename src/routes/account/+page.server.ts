import { redirect } from '@sveltejs/kit';
import { getUser } from '$lib/db/users.js';
import { micros, monthSpend } from '$lib/db/usage.js';
import { listAIJobsForUser } from '$lib/db/ai-orchestration.js';

/** @type {import('./$types').PageServerLoad} */
export async function load({ cookies, platform, parent }) {
	const parentData = await parent();
	const userId = cookies.get('discord_user_id');

	if (!userId) {
		throw redirect(302, '/login');
	}

	const db = (platform as any)?.env?.DB;

	// Fetch user record from DB (has login stats, email, etc.)
	const dbUser = db ? await getUser(db, userId) : null;

	// Get all admin guilds the user has access to
	const adminGuilds = parentData.adminGuilds || [];

	// Fetch plans and billing for all servers the user manages
	const serverUsage: { guildId: string; guildName: string; spent: string }[] = [];
	const aiJobs = db ? await listAIJobsForUser(db, userId, { limit: 100 }) : [];

	const aiJobSummary = (() => {
		const summary = {
			total: aiJobs.length,
			pending: 0,
			running: 0,
			completed: 0,
			failed_terminal: 0,
			canceled: 0,
			latest: null,
		};

		for (const job of aiJobs) {
			if (Object.prototype.hasOwnProperty.call(summary, job.status)) {
				summary[job.status] += 1;
			}
		}

		if (aiJobs.length > 0) {
			const latest = aiJobs[0];
			summary.latest = {
				id: latest.id,
				correlationId: latest.correlation_id,
				status: latest.status,
				requestText: latest.request_text,
				attemptCount: latest.attempt_count,
				maxAttempts: latest.max_attempts,
				updatedAt: latest.updated_at,
			};
		}

		return summary;
	})();

	// This month's metered spend per server (cost plus 20%). Nothing is charged yet.
	if (db && adminGuilds.length > 0) {
		const results = await Promise.all(
			adminGuilds
				.filter((g) => g.botIsInServer !== false)
				.map(async (guild) => ({
					guildId: guild.id,
					guildName: guild.name,
					spent: micros(await monthSpend(db, guild.id).catch(() => 0)),
				}))
		);
		serverUsage.push(...results);
	}

	return {
		dbUser,
		serverUsage,
		aiJobSummary,
	};
}
