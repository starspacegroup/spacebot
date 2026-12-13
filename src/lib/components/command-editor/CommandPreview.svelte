<script lang="ts">
	import {
		fillSampleVariables,
		previewOptions,
		tokenizeMarkdown,
		type OptionDraft,
	} from '$lib/command-editor.js';

	const {
		name,
		description,
		options,
		contextUser,
		contextMessage,
		responseType,
		content,
		embed,
		ephemeral,
		ephemeralPerUse,
		defer,
		tr,
	}: {
		name: string;
		description: string;
		options: OptionDraft[];
		contextUser: boolean;
		contextMessage: boolean;
		responseType: string;
		content: string;
		embed: { title: string; description: string; color: string };
		ephemeral: boolean;
		/** The reply's privacy depends on the options chosen. */
		ephemeralPerUse: boolean;
		defer: boolean;
		tr: (key: string, params?: Record<string, string | number>) => string;
	} = $props();

	const shown = $derived(name.trim().toLowerCase() || tr('cmded.preview.namePlaceholder'));
	const opts = $derived(previewOptions(options));
	const text = $derived(fillSampleVariables(content, options));
	const embedTitle = $derived(fillSampleVariables(embed.title, options));
	const embedBody = $derived(fillSampleVariables(embed.description, options));
	const hasReply = $derived(
		responseType === 'message'
			? !!text.trim()
			: responseType === 'embed'
				? !!(embedTitle || embedBody)
				: false
	);
</script>

<div class="preview" aria-label={tr('cmded.preview.title')}>
	<p class="cap">{tr('cmded.preview.typing')}</p>
	<div class="picker">
		<div class="row">
			<span class="slash">/{shown}</span>
			{#each opts as o (o.name)}
				<span class="opt" class:req={o.required}
					>{o.name}{#if o.required}<b>*</b>{/if}</span
				>
			{/each}
			<span class="desc">{description.trim() || tr('cmded.preview.descPlaceholder')}</span>
		</div>
	</div>

	{#if contextUser || contextMessage}
		<p class="cap">{tr('cmded.preview.apps')}</p>
		<div class="menu">
			{#if contextMessage}
				<div class="menu-head">{tr('cmded.preview.onMessage')}</div>
				<div class="menu-item">{shown}</div>
			{/if}
			{#if contextUser}
				<div class="menu-head">{tr('cmded.preview.onPerson')}</div>
				<div class="menu-item">{shown}</div>
			{/if}
		</div>
	{/if}

	<p class="cap">{tr('cmded.preview.reply')}</p>
	<div class="msg">
		<div class="avatar" aria-hidden="true">S</div>
		<div class="body">
			<div class="who">SpaceBot <span class="app">{tr('cmded.preview.app')}</span></div>
			<div class="used">/{shown}</div>
			{#if defer}<p class="thinking">{tr('cmded.preview.thinking')}</p>{/if}
			{#if responseType === 'message' && hasReply}
				<div class="text">
					{#each tokenizeMarkdown(text) as seg, i (i)}<span
							class:b={seg.bold}
							class:i={seg.italic}
							class:u={seg.underline}
							class:c={seg.code}>{seg.text}</span
						>{/each}
				</div>
			{:else if responseType === 'embed' && hasReply}
				<div class="embed" style="border-left-color: {embed.color}">
					{#if embedTitle}<div class="e-title">{embedTitle}</div>{/if}
					{#if embedBody}<div class="e-desc">{embedBody}</div>{/if}
				</div>
			{:else}
				<p class="none">
					{responseType === 'action_only'
						? tr('cmded.preview.silent')
						: tr('cmded.preview.noReply')}
				</p>
			{/if}
			{#if ephemeral || ephemeralPerUse}
				<p class="eph">
					{ephemeralPerUse && !ephemeral
						? tr('cmded.preview.sometimesPrivate')
						: tr('cmded.preview.private')}
				</p>
			{/if}
		</div>
	</div>
	<p class="fine">{tr('cmded.preview.fine')}</p>
</div>

<style>
	/* Discord's own colours, deliberately fixed: this is a picture of Discord, not of our theme. */
	.preview {
		display: grid;
		gap: 0.5rem;
		padding: 1rem;
		border-radius: var(--radius-lg);
		background: var(--color-fixed-surface-discord-alt);
		color: var(--color-fixed-text-secondary);
		font-size: 0.875rem;
	}
	.cap {
		margin: 0.25rem 0 0;
		font-size: 0.68rem;
		font-weight: 700;
		letter-spacing: 0.06em;
		text-transform: uppercase;
		color: var(--color-fixed-text-subtle);
	}
	.cap:first-child {
		margin-top: 0;
	}
	.picker,
	.menu {
		background: var(--color-fixed-surface-discord);
		border-radius: var(--radius-md);
		padding: 0.5rem 0.75rem;
	}
	.row {
		display: flex;
		flex-wrap: wrap;
		gap: 0.25rem 0.5rem;
		align-items: center;
	}
	.slash {
		font-weight: 700;
		color: var(--color-fixed-text-bright);
		overflow-wrap: anywhere;
	}
	.opt {
		padding: 0.0625rem 0.5rem;
		border-radius: var(--radius-sm);
		background: var(--color-fixed-surface-discord-muted);
		font-size: 0.8rem;
	}
	.opt.req {
		outline: 1px solid var(--discord-blurple);
	}
	.opt b {
		color: var(--discord-red);
		margin-left: 0.125rem;
	}
	.desc {
		flex-basis: 100%;
		color: var(--color-fixed-text-muted);
		font-size: 0.8rem;
	}
	.menu-head {
		font-size: 0.68rem;
		color: var(--color-fixed-text-faint);
		text-transform: uppercase;
		letter-spacing: 0.05em;
		padding-top: 0.25rem;
	}
	.menu-item {
		padding: 0.25rem 0.5rem;
		border-radius: var(--radius-sm);
		color: var(--color-fixed-text-bright);
	}
	.msg {
		display: flex;
		gap: 0.75rem;
	}
	.avatar {
		flex: none;
		width: 2.25rem;
		height: 2.25rem;
		border-radius: 50%;
		display: grid;
		place-items: center;
		background: var(--discord-blurple);
		color: var(--color-fixed-text-bright);
		font-weight: 700;
	}
	.body {
		min-width: 0;
		display: grid;
		gap: 0.25rem;
	}
	.who {
		font-weight: 600;
		color: var(--color-fixed-text-bright);
	}
	.app {
		margin-left: 0.25rem;
		padding: 0 0.25rem;
		border-radius: var(--radius-sm);
		background: var(--discord-blurple);
		font-size: 0.62rem;
		vertical-align: middle;
	}
	.used {
		font-size: 0.75rem;
		color: var(--color-fixed-text-subtle);
	}
	.text {
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.b {
		font-weight: 700;
	}
	.i {
		font-style: italic;
	}
	.u {
		text-decoration: underline;
	}
	.c {
		font-family: ui-monospace, monospace;
		background: var(--color-fixed-surface-discord-strong);
		border-radius: var(--radius-sm);
		padding: 0 0.25rem;
	}
	.embed {
		border-left: 4px solid var(--discord-blurple);
		border-radius: var(--radius-sm);
		background: var(--color-fixed-surface-discord);
		padding: 0.5rem 0.75rem;
		max-width: 28rem;
	}
	.e-title {
		font-weight: 700;
		color: var(--color-fixed-text-bright);
	}
	.e-desc {
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.none,
	.thinking,
	.fine {
		margin: 0;
		font-style: italic;
		color: var(--color-fixed-text-subtle);
	}
	.fine {
		font-size: 0.72rem;
		font-style: normal;
	}
	.eph {
		margin: 0;
		font-size: 0.75rem;
		color: var(--color-fixed-text-subtle);
	}
</style>
