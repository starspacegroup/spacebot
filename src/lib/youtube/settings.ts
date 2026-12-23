/**
 * What a server publishes to YouTube: the settings, their limits, and the title/description
 * templates. Pure and shared by the admin page (live preview), the form actions and the routes.
 * `normalizeYoutubeSettings` never throws: it clamps, drops what it does not know and falls back
 * to a safe value. Limits are YouTube's (https://developers.google.com/youtube/v3/docs/videos).
 */

export const YT_LIMITS = {
	title: 100,
	/** YouTube counts 5,000 characters; bytes is the stricter reading, so both hold. */
	descriptionBytes: 5000,
	tagsTotal: 500,
	tagLength: 100,
	captionName: 100,
	playlistTitle: 150,
	thumbBytes: 2_000_000,
	thumbSecondMax: 36_000,
	templateLength: 5000,
} as const;

export const PRIVACY = ['private', 'unlisted', 'public'] as const;
export type Privacy = (typeof PRIVACY)[number];
export const LICENSES = ['youtube', 'creativeCommon'] as const;
export const THUMB_MODES = ['none', 'frame', 'upload'] as const;
export type ThumbMode = (typeof THUMB_MODES)[number];
export const YT_OUTPUTS = ['video16x9', 'video9x16'] as const;
export type YtOutput = (typeof YT_OUTPUTS)[number];

/** The categories a video can be put in (YouTube's assignable category ids, as of videoCategories.list for the US). */
export const CATEGORIES: ReadonlyArray<{ id: string; name: string }> = [
	{ id: '1', name: 'Film & Animation' },
	{ id: '2', name: 'Autos & Vehicles' },
	{ id: '10', name: 'Music' },
	{ id: '15', name: 'Pets & Animals' },
	{ id: '17', name: 'Sports' },
	{ id: '19', name: 'Travel & Events' },
	{ id: '20', name: 'Gaming' },
	{ id: '22', name: 'People & Blogs' },
	{ id: '23', name: 'Comedy' },
	{ id: '24', name: 'Entertainment' },
	{ id: '25', name: 'News & Politics' },
	{ id: '26', name: 'Howto & Style' },
	{ id: '27', name: 'Education' },
	{ id: '28', name: 'Science & Technology' },
	{ id: '29', name: 'Nonprofits & Activism' },
];

/** Languages offered in the pickers; any other BCP-47 code that is well formed is kept as typed. */
export const YT_LANGUAGES: ReadonlyArray<{ code: string; name: string }> = [
	{ code: 'en', name: 'English' },
	{ code: 'es', name: 'Español' },
	{ code: 'fr', name: 'Français' },
	{ code: 'de', name: 'Deutsch' },
	{ code: 'pt', name: 'Português' },
	{ code: 'it', name: 'Italiano' },
	{ code: 'nl', name: 'Nederlands' },
	{ code: 'ru', name: 'Русский' },
	{ code: 'ja', name: '日本語' },
	{ code: 'ko', name: '한국어' },
	{ code: 'zh-Hans', name: '中文 (简体)' },
	{ code: 'zh-Hant', name: '中文 (繁體)' },
	{ code: 'ar', name: 'العربية' },
	{ code: 'hi', name: 'हिन्दी' },
	{ code: 'pl', name: 'Polski' },
	{ code: 'tr', name: 'Türkçe' },
	{ code: 'sv', name: 'Svenska' },
	{ code: 'uk', name: 'Українська' },
];

export const TOKENS = ['title', 'date', 'server', 'speakers', 'duration', 'release_url'] as const;

export type YoutubeSettings = {
	titleTemplate: string;
	descriptionTemplate: string;
	tags: string[];
	categoryId: string;
	privacy: Privacy;
	/** ISO 8601 UTC. Only with privacy "private" and only in the future. */
	publishAt: string | null;
	/** The owner's answer to "made for kids"; their legal responsibility. */
	madeForKids: boolean;
	embeddable: boolean;
	publicStats: boolean;
	license: (typeof LICENSES)[number];
	notifySubscribers: boolean;
	defaultLanguage: string;
	defaultAudioLanguage: string;
	playlistId: string | null;
	thumbnailMode: ThumbMode;
	/** Which second of the video the agent takes the thumbnail frame from. */
	thumbnailSecond: number;
	captions: boolean;
	captionLanguage: string;
	captionName: string;
	outputs: YtOutput[];
	/** Which connected channel; null means the server's default channel. */
	connectionId: number | null;
};

export const DEFAULT_YOUTUBE: YoutubeSettings = {
	titleTemplate: '{title} - {server} ({date})',
	descriptionTemplate:
		'{title}, recorded {date} on {server}.\n\nIn this video: {speakers}\nLength: {duration}\n\nEveryone in this video agreed to be recorded: {release_url}',
	tags: [],
	categoryId: '22',
	privacy: 'private',
	publishAt: null,
	madeForKids: false,
	embeddable: true,
	publicStats: true,
	license: 'youtube',
	notifySubscribers: false,
	defaultLanguage: 'en',
	defaultAudioLanguage: 'en',
	playlistId: null,
	thumbnailMode: 'frame',
	thumbnailSecond: 5,
	captions: true,
	captionLanguage: 'en',
	captionName: 'English',
	outputs: ['video16x9'],
	connectionId: null,
};

const utf8 = new TextEncoder();
export const byteLength = (s: string) => utf8.encode(s).length;

/** Cut to at most `max` UTF-8 bytes without splitting a character. */
export function cutBytes(text: string, max: number): string {
	let out = '';
	let used = 0;
	for (const ch of text) {
		const n = byteLength(ch);
		if (used + n > max) break;
		out += ch;
		used += n;
	}
	return out;
}

const cutChars = (s: string, max: number) => Array.from(s).slice(0, max).join('');

/** YouTube refuses `<` and `>` in titles, descriptions and tags, and control characters. */
const CONTROL = new RegExp(
	'[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f\\u2028\\u2029]',
	'g'
);
const stripUnsafe = (s: string) => s.replace(/[<>]/g, '').replace(CONTROL, '');

export const cleanTitle = (s: unknown) =>
	cutChars(
		stripUnsafe(String(s ?? ''))
			.replace(/\s+/g, ' ')
			.trim(),
		YT_LIMITS.title
	);

export const cleanDescription = (s: unknown) =>
	cutBytes(
		stripUnsafe(String(s ?? '').replace(/\r\n?/g, '\n')).trim(),
		YT_LIMITS.descriptionBytes
	).trim();

/** YouTube's reading of the 500-character tag budget: spaces count, a tag with a space costs 2 more. */
export function tagCost(tag: string): number {
	return Array.from(tag).length + (/\s/.test(tag) ? 2 : 0);
}

/** Tags from a comma or line separated string or a list: cleaned, deduplicated, inside the budget. */
export function normalizeTags(raw: unknown): string[] {
	const parts: unknown[] = Array.isArray(raw) ? raw : String(raw ?? '').split(/[,\n]/);
	const seen = new Set<string>();
	const out: string[] = [];
	let total = 0;
	for (const p of parts) {
		const tag = stripUnsafe(String(p ?? ''))
			.replace(/\s+/g, ' ')
			.trim();
		const len = Array.from(tag).length;
		if (len < 2 || len > YT_LIMITS.tagLength) continue;
		const key = tag.toLowerCase();
		if (seen.has(key)) continue;
		const cost = tagCost(tag) + (out.length ? 1 : 0);
		if (total + cost > YT_LIMITS.tagsTotal) continue;
		seen.add(key);
		out.push(tag);
		total += cost;
	}
	return out;
}

const LANG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/;
const lang = (v: unknown, fallback: string) => {
	const s = String(v ?? '').trim();
	return s === '' ? fallback : LANG.test(s) ? s : fallback;
};
const oneOf = <T extends string>(list: readonly T[], v: unknown, fallback: T): T =>
	list.includes(v as T) ? (v as T) : fallback;
const bool = (v: unknown, fallback: boolean) =>
	v === true || v === 'true' || v === 'on' || v === 'yes' || v === 1
		? true
		: v === false || v === 'false' || v === 'off' || v === 'no' || v === 0
			? false
			: fallback;

/** A valid ISO 8601 UTC time or null. */
export function normalizePublishAt(v: unknown): string | null {
	if (typeof v !== 'string' || !v.trim()) return null;
	const t = Date.parse(v);
	if (!Number.isFinite(t)) return null;
	return new Date(t).toISOString();
}

export function normalizeYoutubeSettings(
	raw: unknown,
	base: YoutubeSettings = DEFAULT_YOUTUBE
): YoutubeSettings {
	const r: Record<string, any> =
		raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as any) : {};
	const has = (k: string) => Object.prototype.hasOwnProperty.call(r, k);
	const privacy = oneOf(PRIVACY, has('privacy') ? r.privacy : base.privacy, base.privacy);
	const publishAt =
		privacy === 'private'
			? normalizePublishAt(has('publishAt') ? r.publishAt : base.publishAt)
			: null;
	const second = Number(has('thumbnailSecond') ? r.thumbnailSecond : base.thumbnailSecond);
	const outputsRaw = has('outputs') ? r.outputs : base.outputs;
	const outputs = (Array.isArray(outputsRaw) ? outputsRaw : []).filter(
		(o, i, a): o is YtOutput =>
			(YT_OUTPUTS as readonly string[]).includes(o) && a.indexOf(o) === i
	);
	const cid = Number(has('connectionId') ? r.connectionId : base.connectionId);
	const playlist = String(
		has('playlistId') ? (r.playlistId ?? '') : (base.playlistId ?? '')
	).trim();
	const category = String(has('categoryId') ? r.categoryId : base.categoryId);
	return {
		titleTemplate: cutChars(
			stripUnsafe(String(has('titleTemplate') ? r.titleTemplate : base.titleTemplate))
				.replace(/\s+/g, ' ')
				.trim(),
			YT_LIMITS.templateLength
		),
		descriptionTemplate: cutBytes(
			stripUnsafe(
				String(
					(has('descriptionTemplate')
						? r.descriptionTemplate
						: base.descriptionTemplate) ?? ''
				).replace(/\r\n?/g, '\n')
			),
			YT_LIMITS.templateLength
		),
		tags: normalizeTags(has('tags') ? r.tags : base.tags),
		categoryId: CATEGORIES.some((c) => c.id === category) ? category : base.categoryId,
		privacy,
		publishAt,
		madeForKids: bool(has('madeForKids') ? r.madeForKids : base.madeForKids, false),
		embeddable: bool(has('embeddable') ? r.embeddable : base.embeddable, true),
		publicStats: bool(has('publicStats') ? r.publicStats : base.publicStats, true),
		license: oneOf(LICENSES, has('license') ? r.license : base.license, 'youtube'),
		notifySubscribers: bool(
			has('notifySubscribers') ? r.notifySubscribers : base.notifySubscribers,
			false
		),
		defaultLanguage: lang(
			has('defaultLanguage') ? r.defaultLanguage : base.defaultLanguage,
			''
		),
		defaultAudioLanguage: lang(
			has('defaultAudioLanguage') ? r.defaultAudioLanguage : base.defaultAudioLanguage,
			''
		),
		playlistId: /^[A-Za-z0-9_-]{2,64}$/.test(playlist) ? playlist : null,
		thumbnailMode: oneOf(
			THUMB_MODES,
			has('thumbnailMode') ? r.thumbnailMode : base.thumbnailMode,
			'none'
		),
		thumbnailSecond: Number.isFinite(second)
			? Math.min(YT_LIMITS.thumbSecondMax, Math.max(0, Math.trunc(second)))
			: base.thumbnailSecond,
		captions: bool(has('captions') ? r.captions : base.captions, false),
		captionLanguage: lang(
			has('captionLanguage') ? r.captionLanguage : base.captionLanguage,
			'en'
		),
		captionName:
			cutChars(
				stripUnsafe(String(has('captionName') ? r.captionName : base.captionName))
					.replace(/\s+/g, ' ')
					.trim(),
				YT_LIMITS.captionName
			) || 'Captions',
		outputs,
		connectionId: Number.isInteger(cid) && cid > 0 ? cid : null,
	};
}

export type TemplateContext = {
	title: string;
	/** Seconds since 1970. */
	startedAt: number;
	server: string;
	speakers: string[];
	durationSeconds: number;
	releaseUrl: string;
};

export function formatDuration(seconds: number): string {
	const s = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const sec = s % 60;
	const two = (n: number) => String(n).padStart(2, '0');
	return h > 0 ? `${h}:${two(m)}:${two(sec)}` : `${m}:${two(sec)}`;
}

/**
 * Fill {title} {date} {server} {speakers} {duration} {release_url}. One pass: a value that
 * itself looks like a token is not expanded again. Unknown {words} stay as typed.
 */
export function expandTemplate(template: string, ctx: TemplateContext): string {
	const date = new Date(ctx.startedAt * 1000).toISOString().slice(0, 10);
	const values: Record<(typeof TOKENS)[number], string> = {
		title: ctx.title,
		date,
		server: ctx.server,
		speakers: ctx.speakers.join(', '),
		duration: formatDuration(ctx.durationSeconds),
		release_url: ctx.releaseUrl,
	};
	return template.replace(
		/\{(title|date|server|speakers|duration|release_url)\}/g,
		(_m, k) => values[k as keyof typeof values]
	);
}

/** The title and description YouTube will get, cleaned to its rules. */
export function renderTexts(s: YoutubeSettings, ctx: TemplateContext) {
	const title =
		cleanTitle(expandTemplate(s.titleTemplate, ctx)) || cleanTitle(ctx.title) || 'Recording';
	const description = cleanDescription(expandTemplate(s.descriptionTemplate, ctx));
	return { title, description };
}

/** What stops this publish. An empty list means it can go. `now` is seconds since 1970. */
export function publishProblems(
	s: YoutubeSettings,
	raw: { publishAt?: unknown; privacy?: unknown } | null,
	now: number
): string[] {
	const problems: string[] = [];
	if (raw && typeof raw.publishAt === 'string' && raw.publishAt.trim()) {
		if (normalizePublishAt(raw.publishAt) === null) problems.push('publishAtBad');
		else if (raw.privacy !== undefined && raw.privacy !== 'private')
			problems.push('publishAtNeedsPrivate');
	}
	if (s.publishAt && Date.parse(s.publishAt) / 1000 <= now) problems.push('publishAtPast');
	if (s.outputs.length === 0) problems.push('noOutput');
	if (!s.titleTemplate) problems.push('noTitle');
	return problems;
}

/**
 * Read a settings form. `madeForKids` must be answered explicitly ("yes" or "no"); anything else
 * is an error and not a silent "no". Everything else goes through normalizeYoutubeSettings.
 */
export function readYoutubeForm(
	fd: FormData,
	base: YoutubeSettings = DEFAULT_YOUTUBE
): { value: YoutubeSettings; errors: string[] } {
	const errors: string[] = [];
	const kids = String(fd.get('madeForKids') ?? '');
	if (kids !== 'yes' && kids !== 'no') errors.push('madeForKidsRequired');
	const raw: Record<string, unknown> = {
		titleTemplate: fd.get('titleTemplate') ?? '',
		descriptionTemplate: fd.get('descriptionTemplate') ?? '',
		tags: String(fd.get('tags') ?? ''),
		categoryId: fd.get('categoryId'),
		privacy: fd.get('privacy'),
		publishAt: String(fd.get('publishAt') ?? ''),
		madeForKids: kids === 'yes',
		embeddable: fd.get('embeddable') === 'on',
		publicStats: fd.get('publicStats') === 'on',
		license: fd.get('license'),
		notifySubscribers: fd.get('notifySubscribers') === 'on',
		defaultLanguage: fd.get('defaultLanguage') ?? '',
		defaultAudioLanguage: fd.get('defaultAudioLanguage') ?? '',
		playlistId: fd.get('playlistId') ?? '',
		thumbnailMode: fd.get('thumbnailMode'),
		thumbnailSecond: fd.get('thumbnailSecond'),
		captions: fd.get('captions') === 'on',
		captionLanguage: fd.get('captionLanguage') ?? '',
		captionName: fd.get('captionName') ?? '',
		outputs: fd.getAll('outputs').map(String),
		connectionId: fd.get('connectionId') || null,
	};
	const value = normalizeYoutubeSettings(raw, base);
	errors.push(
		...publishProblems(value, raw as any, Math.floor(Date.now() / 1000)).filter(
			(p) => p !== 'noOutput'
		)
	);
	return { value, errors };
}
