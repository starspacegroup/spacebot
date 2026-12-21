import { fail, redirect } from '@sveltejs/kit';
import { getEnv } from '$lib/env.js';
import { audit, getRelease, getSession } from '$lib/db/releases.js';
import { listArtifacts, listAgents } from '$lib/db/recorder.js';
import {
	cancelUpload,
	defaultConnection,
	deleteConnection,
	getConnection,
	getUpload,
	getYoutubeSettings,
	listConnections,
	listRecentSessions,
	listUploads,
	markVideoDeleted,
	removeUpload,
	retryUpload,
	saveThumb,
	saveYoutubeSettings,
	setDefaultConnection,
	sniffImage,
	updateUploadTexts,
} from '$lib/db/youtube.js';
import { requireFullAdmin, tokenAdminGuard as releaseAdminGuard } from '$lib/server/token-admin.js';
import {
	NeedsReconnect,
	accessTokenFor,
	approveUpload,
	guildName,
	revokeConnection,
	sessionSpeakers,
	youtubeEnv,
	type YtCtx,
} from '$lib/server/youtube-service.js';
import {
	GoogleError,
	YOUTUBE_SCOPE,
	addToPlaylist,
	buildAuthUrl,
	createPlaylist,
	deleteVideo,
	listPlaylists,
	updateVideo,
	type Playlist,
} from '$lib/youtube/google.js';
import { PKCE_COOKIE, newPkce, signState } from '$lib/youtube/oauth-state.js';
import { getSessionSecret } from '$lib/server/auth-session.js';
import {
	CATEGORIES,
	DEFAULT_YOUTUBE,
	PRIVACY,
	YT_LANGUAGES,
	YT_LIMITS,
	YT_OUTPUTS,
	TOKENS,
	cleanDescription,
	cleanTitle,
	normalizePublishAt,
	normalizeTags,
	readYoutubeForm,
	type YoutubeSettings,
} from '$lib/youtube/settings.js';

const SERVER_ERRORS: Record<string, string> = {
	madeForKidsRequired:
		'Say whether this is made for kids (yes or no). It is your legal responsibility.',
	publishAtBad: 'That scheduled time is not a valid date.',
	publishAtNeedsPrivate: 'A scheduled publish time only works when the video is private.',
	publishAtPast: 'The scheduled publish time must be in the future.',
	noOutput: 'Pick at least one video to publish.',
	noTitle: 'Give the title template some text.',
	noAgent: 'This release has no recording agent, so nothing can upload the video.',
	noVideo: 'That video has not been made yet (the agent has not reported it).',
	noChannel: 'Connect a YouTube channel first.',
	needsReconnect: 'That channel must be connected again.',
	rateLimited: 'Too many uploads were approved in the last hour. Try again later.',
	queueFull: 'Too many uploads are waiting. Let some finish or cancel some.',
	duplicate: 'That video is already queued, uploading or published to that channel.',
};

/** A message for a failure from Google or from our own checks, with no token in it. */
function describe(error: unknown): string {
	if (error instanceof NeedsReconnect) return 'This channel must be connected again.';
	if (error instanceof GoogleError) {
		if (error.reason === 'quotaExceeded' || error.reason === 'rateLimitExceeded')
			return "YouTube's daily quota for this SpaceBot is used up. It resets at midnight Pacific Time.";
		if (error.reason === 'forbidden' || error.status === 403)
			return `YouTube refused: ${error.message}`;
		return `YouTube said: ${error.message}`;
	}
	return 'Something went wrong talking to YouTube.';
}

async function gate(event: any) {
	const denied = await requireFullAdmin(event);
	if (denied) return { error: fail(denied.status, { success: false, message: denied.message }) };
	const db = event.platform?.env?.DB;
	return {
		db,
		userId: event.cookies.get('discord_user_id') as string,
		guildId: event.params.serverId as string,
	};
}

function ctxFor(event: any, db: any): YtCtx | null {
	const env = youtubeEnv(event.platform, event.url.origin);
	if (!env.ok) return null;
	return { db, key: env.key, google: env.google, fetch: event.fetch ?? fetch };
}

const noYoutube = () =>
	fail(503, {
		success: false,
		message: 'YouTube is not set up on this SpaceBot yet. See the steps on this page.',
	});

const settingsFromRow = (s: YoutubeSettings) => ({ ...s });

export async function load(event: any) {
	const { db, guild } = await releaseAdminGuard(event);
	const serverId = event.params.serverId as string;
	const env = youtubeEnv(event.platform, event.url.origin);
	const [connections, current, uploads, sessions, agents] = await Promise.all([
		listConnections(db, serverId),
		getYoutubeSettings(db, serverId),
		listUploads(db, serverId, 60),
		listRecentSessions(db, serverId, 8),
		listAgents(db, serverId),
	]);
	// Playlists of the channel the defaults point at (or the default channel): one unit of quota.
	let playlists: Playlist[] = [];
	let playlistError = '';
	const ctx = ctxFor(event, db);
	const target =
		(current.settings.connectionId &&
			connections.find((c) => c.id === current.settings.connectionId)) ||
		connections.find((c) => c.isDefault && c.status === 'active') ||
		connections.find((c) => c.status === 'active');
	if (ctx && target && target.status === 'active') {
		try {
			const t = await accessTokenFor(ctx, target);
			playlists = await listPlaylists(ctx.fetch, ctx.google, t.token);
		} catch (error) {
			playlistError = describe(error);
		}
	}
	const sessionRows = [];
	for (const s of sessions) {
		const files = await listArtifacts(db, s.id);
		const outputs = YT_OUTPUTS.filter((o) => files.some((f) => f.kind === o));
		sessionRows.push({
			...s,
			outputs,
			hasCaptions: files.some((f) => f.kind === 'captions'),
			speakers: outputs.length ? await sessionSpeakers(db, serverId, s.id) : [],
		});
	}
	return {
		serverId,
		guild,
		configured: env.ok,
		missing: env.ok ? [] : (env as { missing: string[] }).missing,
		origin: event.url.origin,
		redirectUri: `${event.url.origin}/api/youtube/callback`,
		scope: YOUTUBE_SCOPE,
		flash: {
			connected: event.url.searchParams.get('connected') === '1',
			error: event.url.searchParams.get('error') ?? '',
		},
		connections,
		settings: settingsFromRow(current.settings),
		autoUpload: current.autoUpload,
		uploads: uploads.map((u) => ({
			id: u.id,
			sessionId: u.sessionId,
			releaseId: u.releaseId,
			connectionId: u.connectionId,
			output: u.output,
			status: u.status,
			title: u.title,
			description: u.description,
			tags: u.settings.tags,
			categoryId: u.settings.categoryId,
			privacy: u.settings.privacy,
			publishAt: u.settings.publishAt,
			videoId: u.videoId,
			error: u.error,
			bytesSent: u.bytesSent,
			bytesTotal: u.bytesTotal,
			cancelRequested: u.cancelRequested,
			createdAt: u.createdAt,
			updatedAt: u.updatedAt,
			channel: connections.find((c) => c.id === u.connectionId)?.channelTitle ?? '',
		})),
		sessions: sessionRows.map((s) => ({
			...s,
			canPublish: agents.some((a) => a) && s.outputs.length > 0,
		})),
		playlists,
		playlistError,
		options: {
			categories: CATEGORIES,
			languages: YT_LANGUAGES,
			privacy: PRIVACY,
			outputs: YT_OUTPUTS,
			tokens: TOKENS,
		},
		limits: {
			title: YT_LIMITS.title,
			description: YT_LIMITS.descriptionBytes,
			thumbBytes: YT_LIMITS.thumbBytes,
		},
		defaults: DEFAULT_YOUTUBE,
		sample: { server: guild?.name || 'My server' },
	};
}

export const actions = {
	connect: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const env = youtubeEnv(event.platform, event.url.origin);
		if (!env.ok) return noYoutube();
		const secret = getSessionSecret(
			(n) => getEnv(n, event.platform),
			import.meta.env?.DEV === true
		);
		if (!secret)
			return fail(503, {
				success: false,
				message: 'Sign-in is not configured on this SpaceBot.',
			});
		const pkce = await newPkce();
		const state = await signState(
			{ uid: g.userId, gid: g.guildId, challenge: pkce.challenge },
			secret
		);
		event.cookies.set(PKCE_COOKIE, pkce.verifier, {
			path: '/api/youtube',
			httpOnly: true,
			secure: event.url.protocol === 'https:',
			sameSite: 'lax',
			maxAge: 600,
		});
		// Only Google's sign-in page may be the target.
		throw redirect(303, buildAuthUrl(env.google, { state, challenge: pkce.challenge }), {
			external: ['https://accounts.google.com'],
		});
	},

	disconnect: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const id = Number((await event.request.formData()).get('id'));
		const c = await getConnection(g.db, g.guildId, id);
		if (!c) return fail(404, { success: false, message: 'No such channel.' });
		const ctx = ctxFor(event, g.db);
		let revoked = false;
		if (ctx) revoked = await revokeConnection(ctx, c).catch(() => false);
		await deleteConnection(g.db, g.guildId, id);
		await audit(g.db, {
			guildId: g.guildId,
			actorId: g.userId,
			action: 'youtube_disconnected',
			detail: `${c.channelTitle} (${c.channelId}), revoked at Google: ${revoked ? 'yes' : 'no'}`,
		});
		return {
			success: true,
			message: revoked
				? 'Disconnected, and the access was revoked at Google.'
				: 'Disconnected. Google could not be reached to revoke it: remove SpaceBot at myaccount.google.com/permissions.',
		};
	},

	makeDefault: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const id = Number((await event.request.formData()).get('id'));
		if (!(await setDefaultConnection(g.db, g.guildId, id)))
			return fail(404, { success: false, message: 'No such channel.' });
		await audit(g.db, {
			guildId: g.guildId,
			actorId: g.userId,
			action: 'youtube_default_set',
			detail: `connection ${id}`,
		});
		return { success: true, message: 'Default channel set.' };
	},

	saveDefaults: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const fd = await event.request.formData();
		const { value, errors } = readYoutubeForm(fd);
		if (errors.length)
			return fail(400, {
				success: false,
				message: errors.map((e) => SERVER_ERRORS[e] ?? e).join(' '),
			});
		await saveYoutubeSettings(g.db, g.guildId, value, fd.get('autoUpload') === 'on');
		await audit(g.db, {
			guildId: g.guildId,
			actorId: g.userId,
			action: 'youtube_defaults_saved',
			detail: `${value.privacy}, kids ${value.madeForKids ? 'yes' : 'no'}, auto ${fd.get('autoUpload') === 'on' ? 'on' : 'off'}`,
		});
		return { success: true, message: 'Saved.' };
	},

	createPlaylist: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const ctx = ctxFor(event, g.db);
		if (!ctx) return noYoutube();
		const fd = await event.request.formData();
		const title = cleanTitle(fd.get('title')).slice(0, YT_LIMITS.playlistTitle);
		if (!title) return fail(400, { success: false, message: 'Give the playlist a name.' });
		const privacy = PRIVACY.includes(fd.get('privacy') as any)
			? (fd.get('privacy') as any)
			: 'private';
		const connection =
			(await getConnection(g.db, g.guildId, Number(fd.get('connectionId')))) ??
			(await defaultConnection(g.db, g.guildId));
		if (!connection) return fail(400, { success: false, message: SERVER_ERRORS.noChannel });
		try {
			const t = await accessTokenFor(ctx, connection);
			const made = await createPlaylist(ctx.fetch, ctx.google, t.token, title, privacy);
			await audit(g.db, {
				guildId: g.guildId,
				actorId: g.userId,
				action: 'youtube_playlist_created',
				detail: `${made.title} (${made.id})`,
			});
			return {
				success: true,
				message: `Playlist "${made.title}" made. Pick it in the form.`,
				playlistId: made.id,
			};
		} catch (error) {
			return fail(502, { success: false, message: describe(error) });
		}
	},

	publish: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const fd = await event.request.formData();
		const session = await getSession(g.db, Number(fd.get('sessionId')));
		const release = session ? await getRelease(g.db, g.guildId, session.releaseId) : null;
		if (!session || !release) return fail(404, { success: false, message: 'No such session.' });
		const { settings: defaults } = await getYoutubeSettings(g.db, g.guildId);
		const { value, errors } = readYoutubeForm(fd, defaults);
		if (errors.length)
			return fail(400, {
				success: false,
				message: errors.map((e) => SERVER_ERRORS[e] ?? e).join(' '),
			});
		if (value.outputs.length === 0)
			return fail(400, { success: false, message: SERVER_ERRORS.noOutput });
		// A chosen picture is read once and checked by its bytes.
		let thumb: Uint8Array | null = null;
		if (value.thumbnailMode === 'upload') {
			const file = fd.get('thumbnailFile');
			if (!(file instanceof File) || file.size === 0)
				return fail(400, {
					success: false,
					message:
						'Choose a PNG or JPEG for the thumbnail, or pick another thumbnail option.',
				});
			if (file.size > YT_LIMITS.thumbBytes)
				return fail(400, {
					success: false,
					message: 'The thumbnail must be 2 MB or smaller.',
				});
			thumb = new Uint8Array(await file.arrayBuffer());
			if (!sniffImage(thumb))
				return fail(400, {
					success: false,
					message: 'The thumbnail must be a PNG or JPEG picture.',
				});
		}
		const name = await guildName(g.db, g.guildId);
		const made: number[] = [];
		const problems: string[] = [];
		for (const output of value.outputs) {
			const res = await approveUpload({
				db: g.db,
				origin: event.url.origin,
				guildId: g.guildId,
				guildName: name,
				release,
				session,
				output,
				settings: value,
				actorId: g.userId,
			});
			if (!res.ok) {
				const why = (res as { error: string }).error;
				problems.push(
					`${output === 'video16x9' ? '16:9' : '9:16'}: ${SERVER_ERRORS[why] ?? why}`
				);
				continue;
			}
			if (thumb) {
				const saved = await saveThumb(g.db, res.id, thumb);
				if (saved === 'bad' || saved === 'big') {
					await cancelUpload(g.db, g.guildId, res.id);
					problems.push('The thumbnail must be a PNG or JPEG of 2 MB or less.');
					continue;
				}
			}
			made.push(res.id);
		}
		if (!made.length) return fail(400, { success: false, message: problems.join(' ') });
		return {
			success: true,
			message: `Approved ${made.length} upload${made.length === 1 ? '' : 's'}. The agent starts when it next checks in.${problems.length ? ' ' + problems.join(' ') : ''}`,
		};
	},

	editUpload: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const ctx = ctxFor(event, g.db);
		if (!ctx) return noYoutube();
		const fd = await event.request.formData();
		const row = await getUpload(g.db, g.guildId, Number(fd.get('id')));
		if (!row || !row.videoId || row.status !== 'done')
			return fail(404, { success: false, message: 'Only a finished upload can be edited.' });
		const connection = await getConnection(g.db, g.guildId, row.connectionId);
		if (!connection) return fail(409, { success: false, message: SERVER_ERRORS.noChannel });
		const privacy = PRIVACY.includes(fd.get('privacy') as any)
			? (fd.get('privacy') as any)
			: row.settings.privacy;
		const rawAt = String(fd.get('publishAt') ?? '').trim();
		const publishAt = privacy === 'private' ? normalizePublishAt(rawAt) : null;
		if (rawAt && !publishAt)
			return fail(400, { success: false, message: SERVER_ERRORS.publishAtBad });
		if (rawAt && privacy !== 'private')
			return fail(400, { success: false, message: SERVER_ERRORS.publishAtNeedsPrivate });
		if (publishAt && Date.parse(publishAt) <= Date.now())
			return fail(400, { success: false, message: SERVER_ERRORS.publishAtPast });
		const title = cleanTitle(fd.get('title'));
		if (!title) return fail(400, { success: false, message: 'The title cannot be empty.' });
		const description = cleanDescription(fd.get('description'));
		const tags = normalizeTags(String(fd.get('tags') ?? ''));
		const catId = String(fd.get('categoryId') ?? '');
		const categoryId = CATEGORIES.some((c) => c.id === catId) ? catId : row.settings.categoryId;
		try {
			const t = await accessTokenFor(ctx, connection);
			await updateVideo(ctx.fetch, ctx.google, t.token, row.videoId, {
				title,
				description,
				tags,
				categoryId,
				privacy,
				publishAt,
			});
		} catch (error) {
			return fail(502, { success: false, message: describe(error) });
		}
		await updateUploadTexts(g.db, g.guildId, row.id, {
			title,
			description,
			settings: { ...row.settings, tags, categoryId, privacy, publishAt },
		});
		await audit(g.db, {
			guildId: g.guildId,
			releaseId: row.releaseId,
			actorId: g.userId,
			action: 'youtube_video_updated',
			detail: `upload ${row.id} video ${row.videoId}, ${privacy}`,
		});
		return { success: true, message: 'Updated on YouTube.' };
	},

	setPrivacy: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const ctx = ctxFor(event, g.db);
		if (!ctx) return noYoutube();
		const fd = await event.request.formData();
		const row = await getUpload(g.db, g.guildId, Number(fd.get('id')));
		const privacy = fd.get('privacy');
		if (!row || !row.videoId || row.status !== 'done' || !PRIVACY.includes(privacy as any))
			return fail(404, {
				success: false,
				message: 'Only a finished upload can change privacy.',
			});
		const connection = await getConnection(g.db, g.guildId, row.connectionId);
		if (!connection) return fail(409, { success: false, message: SERVER_ERRORS.noChannel });
		try {
			const t = await accessTokenFor(ctx, connection);
			await updateVideo(ctx.fetch, ctx.google, t.token, row.videoId, {
				title: row.title,
				description: row.description,
				tags: row.settings.tags,
				categoryId: row.settings.categoryId,
				privacy: privacy as any,
				publishAt: null,
			});
		} catch (error) {
			return fail(502, { success: false, message: describe(error) });
		}
		await updateUploadTexts(g.db, g.guildId, row.id, {
			title: row.title,
			description: row.description,
			settings: { ...row.settings, privacy: privacy as any, publishAt: null },
		});
		await audit(g.db, {
			guildId: g.guildId,
			releaseId: row.releaseId,
			actorId: g.userId,
			action: 'youtube_privacy_changed',
			detail: `upload ${row.id} is now ${privacy}`,
		});
		return { success: true, message: `Now ${privacy}.` };
	},

	addToPlaylist: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const ctx = ctxFor(event, g.db);
		if (!ctx) return noYoutube();
		const fd = await event.request.formData();
		const row = await getUpload(g.db, g.guildId, Number(fd.get('id')));
		const playlistId = String(fd.get('playlistId') ?? '');
		if (
			!row ||
			!row.videoId ||
			row.status !== 'done' ||
			!/^[A-Za-z0-9_-]{2,64}$/.test(playlistId)
		)
			return fail(404, { success: false, message: 'Pick a playlist for a finished upload.' });
		const connection = await getConnection(g.db, g.guildId, row.connectionId);
		if (!connection) return fail(409, { success: false, message: SERVER_ERRORS.noChannel });
		try {
			const t = await accessTokenFor(ctx, connection);
			await addToPlaylist(ctx.fetch, ctx.google, t.token, playlistId, row.videoId);
		} catch (error) {
			return fail(502, { success: false, message: describe(error) });
		}
		await updateUploadTexts(g.db, g.guildId, row.id, {
			title: row.title,
			description: row.description,
			settings: { ...row.settings, playlistId },
		});
		await audit(g.db, {
			guildId: g.guildId,
			releaseId: row.releaseId,
			actorId: g.userId,
			action: 'youtube_playlist_added',
			detail: `upload ${row.id} to playlist ${playlistId}`,
		});
		return { success: true, message: 'Added to the playlist.' };
	},

	deleteVideo: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const ctx = ctxFor(event, g.db);
		if (!ctx) return noYoutube();
		const fd = await event.request.formData();
		const row = await getUpload(g.db, g.guildId, Number(fd.get('id')));
		if (!row || !row.videoId || row.status !== 'done')
			return fail(404, {
				success: false,
				message: 'Only a finished upload can be deleted from YouTube.',
			});
		// The second step: the form must say so itself, so a stray POST cannot delete a video.
		if (fd.get('confirm') !== 'delete')
			return fail(400, { success: false, message: 'Confirm the delete first.' });
		const connection = await getConnection(g.db, g.guildId, row.connectionId);
		if (!connection) return fail(409, { success: false, message: SERVER_ERRORS.noChannel });
		try {
			const t = await accessTokenFor(ctx, connection);
			await deleteVideo(ctx.fetch, ctx.google, t.token, row.videoId);
		} catch (error) {
			// Already gone on YouTube counts as deleted.
			if (!(error instanceof GoogleError && error.status === 404))
				return fail(502, { success: false, message: describe(error) });
		}
		await markVideoDeleted(g.db, g.guildId, row.id);
		await audit(g.db, {
			guildId: g.guildId,
			releaseId: row.releaseId,
			actorId: g.userId,
			action: 'youtube_video_deleted',
			detail: `upload ${row.id} video ${row.videoId}`,
		});
		return { success: true, message: 'Deleted from YouTube.' };
	},

	retry: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const id = Number((await event.request.formData()).get('id'));
		const row = await getUpload(g.db, g.guildId, id);
		if (!row || !(await retryUpload(g.db, g.guildId, id)))
			return fail(409, {
				success: false,
				message:
					'Only a failed upload can be retried, and not while the same video is already queued.',
			});
		await audit(g.db, {
			guildId: g.guildId,
			releaseId: row.releaseId,
			actorId: g.userId,
			action: 'youtube_upload_retried',
			detail: `upload ${id}`,
		});
		return { success: true, message: 'Queued again.' };
	},

	cancel: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const id = Number((await event.request.formData()).get('id'));
		const row = await getUpload(g.db, g.guildId, id);
		const out = row ? await cancelUpload(g.db, g.guildId, id) : 'no';
		if (!row || out === 'no')
			return fail(409, { success: false, message: 'That upload is not queued or running.' });
		await audit(g.db, {
			guildId: g.guildId,
			releaseId: row.releaseId,
			actorId: g.userId,
			action: 'youtube_upload_cancelled',
			detail: `upload ${id} (${out})`,
		});
		return {
			success: true,
			message: out === 'cancelled' ? 'Cancelled.' : 'Asked the agent to stop.',
		};
	},

	remove: async (event: any) => {
		const g = await gate(event);
		if (g.error) return g.error;
		const id = Number((await event.request.formData()).get('id'));
		const row = await getUpload(g.db, g.guildId, id);
		if (!row || !(await removeUpload(g.db, g.guildId, id)))
			return fail(409, {
				success: false,
				message: 'Cancel a queued or running upload first.',
			});
		await audit(g.db, {
			guildId: g.guildId,
			releaseId: row.releaseId,
			actorId: g.userId,
			action: 'youtube_row_removed',
			detail: `upload ${id} (${row.status})`,
		});
		return {
			success: true,
			message: 'Removed from the history. The video on YouTube is not touched.',
		};
	},
};
