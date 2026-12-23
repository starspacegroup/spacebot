/** What the agent is told about one upload: the rendered texts and every setting, never a credential. */
import type { YoutubeUpload } from '$lib/db/youtube.js';

export function uploadPayload(u: YoutubeUpload) {
	const s = u.settings;
	return {
		id: u.id,
		session_id: u.sessionId,
		output: u.output,
		status: u.status,
		title: u.title,
		description: u.description,
		tags: s.tags,
		category_id: s.categoryId,
		privacy: s.privacy,
		publish_at: s.privacy === 'private' ? s.publishAt : null,
		made_for_kids: s.madeForKids,
		embeddable: s.embeddable,
		public_stats_viewable: s.publicStats,
		license: s.license,
		notify_subscribers: s.notifySubscribers,
		default_language: s.defaultLanguage || null,
		default_audio_language: s.defaultAudioLanguage || null,
		playlist_id: s.playlistId,
		thumbnail: {
			mode: s.thumbnailMode,
			second: s.thumbnailSecond,
			custom: s.thumbnailMode === 'upload' && !!u.thumbMime,
		},
		captions: { enabled: s.captions, language: s.captionLanguage, name: s.captionName },
		bytes_sent: u.bytesSent,
	};
}
