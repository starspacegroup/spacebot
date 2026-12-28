<script lang="ts">
	/**
	 * Every publishing control, used twice: for the server's defaults and for one upload.
	 * Posts plain form fields; the server reads them with readYoutubeForm (src/lib/youtube/settings.ts).
	 * The preview is the same code the server uses to fill the title and description.
	 */
	import Switch from '$lib/components/Switch.svelte';
	import { getTranslator } from '$lib/i18n.js';
	import {
		renderTexts,
		type TemplateContext,
		type YoutubeSettings,
	} from '$lib/youtube/settings.js';

	type Opt = { id: string; name: string };
	const {
		s,
		idPrefix,
		context,
		categories,
		languages,
		playlists,
		connections,
		outputs = null,
		limits,
		playlistError = '',
	}: {
		s: YoutubeSettings;
		idPrefix: string;
		context: TemplateContext;
		categories: ReadonlyArray<Opt>;
		languages: ReadonlyArray<{ code: string; name: string }>;
		playlists: ReadonlyArray<{ id: string; title: string }>;
		connections: ReadonlyArray<{ id: number; channelTitle: string; status: string }>;
		/** The videos this session has; null on the defaults form, which lists both. */
		outputs?: ReadonlyArray<string> | null;
		limits: { title: number; description: number; thumbBytes: number };
		playlistError?: string;
	} = $props();

	const tr = getTranslator();
	// svelte-ignore state_referenced_locally
	let titleT = $state(s.titleTemplate);
	// svelte-ignore state_referenced_locally
	let descT = $state(s.descriptionTemplate);
	// svelte-ignore state_referenced_locally
	let privacy = $state<string>(s.privacy);
	// svelte-ignore state_referenced_locally
	let thumbMode = $state<string>(s.thumbnailMode);
	// svelte-ignore state_referenced_locally
	let captionsOn = $state(s.captions);

	/** The scheduled time, in the browser's own time zone (<input type="datetime-local">). */
	function toLocal(iso: string | null): string {
		if (!iso) return '';
		const d = new Date(iso);
		if (Number.isNaN(d.getTime())) return '';
		const pad = (n: number) => String(n).padStart(2, '0');
		return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
	}
	// svelte-ignore state_referenced_locally
	let local = $state(toLocal(s.publishAt));
	const iso = $derived.by(() => {
		if (privacy !== 'private' || !local) return '';
		const d = new Date(local);
		return Number.isNaN(d.getTime()) ? '' : d.toISOString();
	});
	const zone =
		typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : '';

	const preview = $derived(
		renderTexts({ ...s, titleTemplate: titleT, descriptionTemplate: descT }, context)
	);
	const id = (name: string) => `${idPrefix}-${name}`;
	const tokens = '{title} {date} {server} {speakers} {duration} {release_url}';
	const has = (o: string) => outputs === null || outputs.includes(o);
</script>

<div class="fields">
	<fieldset>
		<legend>{tr('youtube.f.texts')}</legend>
		<label class="field" for={id('title')}>
			<span>{tr('youtube.f.titleTemplate')}</span>
			<input
				id={id('title')}
				name="titleTemplate"
				bind:value={titleT}
				maxlength="300"
				required
			/>
		</label>
		<label class="field" for={id('desc')}>
			<span>{tr('youtube.f.descriptionTemplate')}</span>
			<textarea
				id={id('desc')}
				name="descriptionTemplate"
				bind:value={descT}
				rows="6"
				maxlength="5000"></textarea>
		</label>
		<small>{tr('youtube.f.tokens', { tokens })}</small>
		<div class="preview" aria-live="polite">
			<strong>{tr('youtube.f.preview')}</strong>
			<p class="ptitle">{preview.title}</p>
			<pre class="pdesc">{preview.description}</pre>
			<small>
				{tr('youtube.f.counts', {
					t: Array.from(preview.title).length,
					tmax: limits.title,
					d: new TextEncoder().encode(preview.description).length,
					dmax: limits.description,
				})}
			</small>
		</div>
		<label class="field" for={id('tags')}>
			<span>{tr('youtube.f.tags')}</span>
			<input
				id={id('tags')}
				name="tags"
				value={s.tags.join(', ')}
				placeholder={tr('youtube.f.tagsPh')}
			/>
			<small>{tr('youtube.f.tagsHelp')}</small>
		</label>
	</fieldset>

	<fieldset>
		<legend>{tr('youtube.f.visibility')}</legend>
		<div class="row">
			<label class="field" for={id('privacy')}>
				<span>{tr('youtube.f.privacy')}</span>
				<select id={id('privacy')} name="privacy" bind:value={privacy}>
					<option value="private">{tr('youtube.privacy.private')}</option>
					<option value="unlisted">{tr('youtube.privacy.unlisted')}</option>
					<option value="public">{tr('youtube.privacy.public')}</option>
				</select>
			</label>
			<label class="field" for={id('category')}>
				<span>{tr('youtube.f.category')}</span>
				<select id={id('category')} name="categoryId">
					{#each categories as c (c.id)}
						<option value={c.id} selected={c.id === s.categoryId}>{c.name}</option>
					{/each}
				</select>
			</label>
		</div>
		<div class="field">
			<label for={id('publishAt')}>{tr('youtube.f.publishAt')}</label>
			<input
				id={id('publishAt')}
				type="datetime-local"
				bind:value={local}
				disabled={privacy !== 'private'}
			/>
			<input type="hidden" name="publishAt" value={iso} />
			<small>
				{#if privacy !== 'private'}
					{tr('youtube.f.publishAtNeedsPrivate')}
				{:else if iso}
					{tr('youtube.f.publishAtShown', {
						local: new Date(iso).toLocaleString(),
						zone,
						utc: iso,
					})}
				{:else}
					{tr('youtube.f.publishAtHelp')}
				{/if}
			</small>
		</div>
		<div class="field">
			<span id={id('kids-label')}>{tr('youtube.f.kids')}</span>
			<div class="radios" role="radiogroup" aria-labelledby={id('kids-label')}>
				<label class="check">
					<input
						type="radio"
						name="madeForKids"
						value="no"
						checked={!s.madeForKids}
						required
					/>
					<span>{tr('youtube.f.kidsNo')}</span>
				</label>
				<label class="check">
					<input
						type="radio"
						name="madeForKids"
						value="yes"
						checked={s.madeForKids}
						required
					/>
					<span>{tr('youtube.f.kidsYes')}</span>
				</label>
			</div>
			<small>{tr('youtube.f.kidsHelp')}</small>
		</div>
		<Switch name="embeddable" checked={s.embeddable} label={tr('youtube.f.embeddable')} />
		<Switch name="publicStats" checked={s.publicStats} label={tr('youtube.f.publicStats')} />
		<Switch
			name="notifySubscribers"
			checked={s.notifySubscribers}
			label={tr('youtube.f.notify')}
			description={tr('youtube.f.notifyHelp')}
		/>
		<label class="field" for={id('license')}>
			<span>{tr('youtube.f.license')}</span>
			<select id={id('license')} name="license">
				<option value="youtube" selected={s.license === 'youtube'}
					>{tr('youtube.license.youtube')}</option
				>
				<option value="creativeCommon" selected={s.license === 'creativeCommon'}
					>{tr('youtube.license.cc')}</option
				>
			</select>
		</label>
	</fieldset>

	<fieldset>
		<legend>{tr('youtube.f.where')}</legend>
		<div class="row">
			<label class="field" for={id('channel')}>
				<span>{tr('youtube.f.channel')}</span>
				<select id={id('channel')} name="connectionId">
					<option value="" selected={!s.connectionId}
						>{tr('youtube.f.channelDefault')}</option
					>
					{#each connections as c (c.id)}
						<option
							value={c.id}
							selected={c.id === s.connectionId}
							disabled={c.status !== 'active'}
						>
							{c.channelTitle}{c.status !== 'active'
								? ` (${tr('youtube.needsReconnect')})`
								: ''}
						</option>
					{/each}
				</select>
			</label>
			<label class="field" for={id('playlist')}>
				<span>{tr('youtube.f.playlist')}</span>
				<select id={id('playlist')} name="playlistId">
					<option value="" selected={!s.playlistId}>{tr('youtube.f.noPlaylist')}</option>
					{#each playlists as p (p.id)}
						<option value={p.id} selected={p.id === s.playlistId}>{p.title}</option>
					{/each}
				</select>
				{#if playlistError}<small class="warn">{playlistError}</small>{/if}
			</label>
		</div>
		<div class="row">
			<label class="field" for={id('lang')}>
				<span>{tr('youtube.f.language')}</span>
				<select id={id('lang')} name="defaultLanguage">
					<option value="" selected={!s.defaultLanguage}>{tr('youtube.f.notSet')}</option>
					{#each languages as l (l.code)}
						<option value={l.code} selected={l.code === s.defaultLanguage}
							>{l.name}</option
						>
					{/each}
				</select>
			</label>
			<label class="field" for={id('audiolang')}>
				<span>{tr('youtube.f.audioLanguage')}</span>
				<select id={id('audiolang')} name="defaultAudioLanguage">
					<option value="" selected={!s.defaultAudioLanguage}
						>{tr('youtube.f.notSet')}</option
					>
					{#each languages as l (l.code)}
						<option value={l.code} selected={l.code === s.defaultAudioLanguage}
							>{l.name}</option
						>
					{/each}
				</select>
			</label>
		</div>
		<div class="field">
			<span>{tr('youtube.f.outputs')}</span>
			<div class="row switches">
				{#if has('video16x9')}
					<Switch
						name="outputs"
						value="video16x9"
						checked={s.outputs.includes('video16x9')}
						label={tr('youtube.output.video16x9')}
					/>
				{/if}
				{#if has('video9x16')}
					<Switch
						name="outputs"
						value="video9x16"
						checked={s.outputs.includes('video9x16')}
						label={tr('youtube.output.video9x16')}
					/>
				{/if}
			</div>
			<small>{tr('youtube.f.outputsHelp')}</small>
		</div>
	</fieldset>

	<fieldset>
		<legend>{tr('youtube.f.extras')}</legend>
		<label class="field" for={id('thumb')}>
			<span>{tr('youtube.f.thumbnail')}</span>
			<select id={id('thumb')} name="thumbnailMode" bind:value={thumbMode}>
				<option value="none">{tr('youtube.thumb.none')}</option>
				<option value="frame">{tr('youtube.thumb.frame')}</option>
				{#if idPrefix !== 'defaults'}
					<option value="upload">{tr('youtube.thumb.upload')}</option>
				{/if}
			</select>
		</label>
		{#if thumbMode === 'frame'}
			<label class="field narrow" for={id('second')}>
				<span>{tr('youtube.f.thumbSecond')}</span>
				<input
					id={id('second')}
					type="number"
					name="thumbnailSecond"
					min="0"
					max="36000"
					value={s.thumbnailSecond}
				/>
			</label>
		{:else}
			<input type="hidden" name="thumbnailSecond" value={s.thumbnailSecond} />
		{/if}
		{#if thumbMode === 'upload'}
			<label class="field" for={id('thumbfile')}>
				<span>{tr('youtube.f.thumbFile')}</span>
				<input
					id={id('thumbfile')}
					type="file"
					name="thumbnailFile"
					accept="image/png,image/jpeg"
				/>
			</label>
		{/if}
		{#if thumbMode !== 'none'}<small>{tr('youtube.f.thumbVerified')}</small>{/if}

		<Switch
			name="captions"
			bind:checked={captionsOn}
			label={tr('youtube.f.captions')}
			description={tr('youtube.f.captionsHelp')}
		/>
		{#if captionsOn}
			<div class="row">
				<label class="field" for={id('caplang')}>
					<span>{tr('youtube.f.captionLanguage')}</span>
					<select id={id('caplang')} name="captionLanguage">
						{#each languages as l (l.code)}
							<option value={l.code} selected={l.code === s.captionLanguage}
								>{l.name}</option
							>
						{/each}
					</select>
				</label>
				<label class="field" for={id('capname')}>
					<span>{tr('youtube.f.captionName')}</span>
					<input
						id={id('capname')}
						name="captionName"
						value={s.captionName}
						maxlength="100"
					/>
				</label>
			</div>
		{:else}
			<input type="hidden" name="captionLanguage" value={s.captionLanguage} />
			<input type="hidden" name="captionName" value={s.captionName} />
		{/if}
	</fieldset>
</div>

<style>
	.fields {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(22rem, 100%), 1fr));
		gap: var(--space-4);
		align-items: start;
	}
	fieldset {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		padding: 0.75rem 1rem 1rem;
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		min-width: 0;
		margin: 0;
	}
	legend {
		font-weight: 600;
		padding: 0 0.25rem;
	}
	.row {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr));
		gap: 0.75rem;
	}
	.switches {
		grid-template-columns: repeat(auto-fit, minmax(10rem, max-content));
	}
	.field {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		min-width: 0;
	}
	.field.narrow {
		max-width: 12rem;
	}
	input:not([type='radio']):not([type='checkbox']),
	select,
	textarea {
		width: 100%;
		box-sizing: border-box;
		min-width: 0;
	}
	textarea {
		resize: vertical;
		font: inherit;
	}
	small {
		color: var(--color-text-muted);
		font-size: 0.85rem;
	}
	.warn {
		color: var(--color-warning, #b80);
	}
	.radios {
		display: flex;
		gap: 1.5rem;
		flex-wrap: wrap;
	}
	.check {
		display: flex;
		gap: 0.5rem;
		align-items: center;
	}
	.preview {
		border: 1px dashed var(--color-border);
		border-radius: var(--radius-md);
		padding: 0.75rem;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		overflow-wrap: anywhere;
	}
	.ptitle {
		margin: 0;
		font-weight: 600;
	}
	.pdesc {
		margin: 0;
		white-space: pre-wrap;
		font: inherit;
		font-size: 0.9rem;
	}
</style>
