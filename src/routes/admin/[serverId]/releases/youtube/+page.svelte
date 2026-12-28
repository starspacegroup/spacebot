<script lang="ts">
	import Switch from '$lib/components/Switch.svelte';
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { getTranslator } from '$lib/i18n.js';
	import { toast } from '$lib/toast.svelte.js';
	import YoutubeFields from './YoutubeFields.svelte';
	import YoutubeEdit from './YoutubeEdit.svelte';

	const { data } = $props();
	const tr = getTranslator();

	/** Which row has its delete confirmation open. */
	let confirmDelete = $state<number | null>(null);
	let confirmDisconnect = $state<number | null>(null);

	const done =
		(after?: (d: any) => void) =>
		() =>
		async ({ result }: any) => {
			if (result.type === 'redirect') return (window.location.href = result.location);
			const d = result.data ?? {};
			if (result.type === 'success') {
				toast.success(String(d.message ?? ''));
				confirmDelete = null;
				confirmDisconnect = null;
				after?.(d);
			} else toast.error(String(d.message ?? tr('releases.saveFailed')));
			await invalidateAll();
		};

	const channelLink = (c: { channelId: string; channelUrl: string | null }) =>
		c.channelUrl
			? `https://www.youtube.com/${c.channelUrl.startsWith('@') ? c.channelUrl : c.channelUrl.replace(/^\/+/, '')}`
			: `https://www.youtube.com/channel/${c.channelId}`;
	const videoLink = (id: string) => `https://www.youtube.com/watch?v=${id}`;
	const shortScope = (s: string) => s.replace('https://www.googleapis.com/auth/', '');
	const when = (t: number) => new Date(t * 1000).toLocaleString();
	const pct = (u: { bytesSent: number; bytesTotal: number }) =>
		u.bytesTotal > 0 ? Math.min(100, Math.floor((u.bytesSent / u.bytesTotal) * 100)) : 0;
	const clock = (s: { startedAt: number; endedAt: number | null }) =>
		s.endedAt ? s.endedAt - s.startedAt : 0;

	const hasActive = $derived(data.connections.some((c: any) => c.status === 'active'));
	const ctxFor = (s: any) => ({
		title: s.title || s.releaseName,
		startedAt: s.startedAt,
		server: data.sample.server,
		speakers: s.speakers.map((p: any) => p.name),
		durationSeconds: clock(s),
		releaseUrl: `${data.origin}/sign/${data.serverId}/${s.releaseId}`,
	});
	const sampleCtx = $derived({
		title: tr('youtube.sample.title'),
		startedAt: Math.floor(Date.now() / 1000),
		server: data.sample.server,
		speakers: ['Ana', 'Ben'],
		durationSeconds: 1865,
		releaseUrl: `${data.origin}/sign/${data.serverId}/1`,
	});
	/** The outputs this session can send that the defaults ask for; the first one when none match. */
	const outputsFor = (s: any) => {
		const wanted = s.outputs.filter((o: string) =>
			(data.settings.outputs as string[]).includes(o)
		);
		return wanted.length ? wanted : s.outputs.slice(0, 1);
	};
	const publishable = $derived(data.sessions.filter((s: any) => s.outputs.length > 0));
	const connectError = $derived(data.flash.error ? tr(`youtube.err.${data.flash.error}`) : '');
</script>

<svelte:head>
	<title>{tr('youtube.title')} · {data.guild?.name || 'Server'}</title>
</svelte:head>

<div class="page app-page">
	<header class="head">
		<a class="back" href="/admin/{data.serverId}/releases">← {tr('releases.title')}</a>
		<h1>▶️ {tr('youtube.title')}</h1>
		<p class="sub">{tr('youtube.intro')}</p>
		<p class="consent">{tr('youtube.consent')}</p>
	</header>

	{#if data.flash.connected}<p class="notice ok" role="status">
			{tr('youtube.connectedOk')}
		</p>{/if}
	{#if connectError}<p class="notice bad" role="alert">{connectError}</p>{/if}

	<div class="card-grid top">
		{#if !data.configured}
			<section class="card">
				<h2>{tr('youtube.notConfigured')}</h2>
				<p>{tr('youtube.notConfiguredHelp')}</p>
				<p>{tr('youtube.missing')}: <code>{data.missing.join(', ')}</code></p>
				<ol class="steps">
					<li>{tr('youtube.setup.1')}</li>
					<li>{tr('youtube.setup.2')}</li>
					<li>{tr('youtube.setup.3', { scope: data.scope })}</li>
					<li>{tr('youtube.setup.4')} <code class="block">{data.redirectUri}</code></li>
					<li>{tr('youtube.setup.5')}</li>
					<li>
						{tr('youtube.setup.6')}
						<code class="block"
							>wrangler pages secret put GOOGLE_CLIENT_ID<br />wrangler pages secret
							put GOOGLE_CLIENT_SECRET<br />wrangler pages secret put
							YOUTUBE_TOKEN_KEY</code
						>
						<small>{tr('youtube.setup.key')} <code>openssl rand -base64 32</code></small
						>
					</li>
				</ol>
				<p class="hint">{tr('youtube.setup.docs')}</p>
			</section>
		{/if}

		<section class="card">
			<h2>{tr('youtube.channels')}</h2>
			<p class="sub">{tr('youtube.channelsHelp')}</p>
			{#each data.connections as c (c.id)}
				<div class="channel">
					{#if c.channelThumb}
						<img
							src={c.channelThumb}
							alt=""
							width="48"
							height="48"
							loading="lazy"
							referrerpolicy="no-referrer"
						/>
					{:else}
						<span class="avatar" aria-hidden="true">▶</span>
					{/if}
					<div class="grow">
						<strong
							><a href={channelLink(c)} target="_blank" rel="noopener noreferrer"
								>{c.channelTitle || c.channelId}</a
							></strong
						>
						<span class="badges">
							{#if c.isDefault}<span class="badge info">{tr('youtube.default')}</span
								>{/if}
							{#if c.status !== 'active'}<span class="badge bad"
									>{tr('youtube.needsReconnect')}</span
								>{/if}
						</span>
						<span class="meta"
							>{tr('youtube.scopes')}: {c.scopes.map(shortScope).join(', ') || '-'} · {tr(
								'youtube.connectedOn',
								{ when: when(c.createdAt) }
							)}</span
						>
					</div>
					<div class="actions">
						{#if !c.isDefault && c.status === 'active'}
							<form method="POST" action="?/makeDefault" use:enhance={done()}>
								<input type="hidden" name="id" value={c.id} />
								<button class="ghost" type="submit"
									>{tr('youtube.makeDefault')}</button
								>
							</form>
						{/if}
						<form method="POST" action="?/connect">
							<button class="ghost" type="submit" disabled={!data.configured}
								>{tr('youtube.reconnect')}</button
							>
						</form>
						{#if confirmDisconnect === c.id}
							<form method="POST" action="?/disconnect" use:enhance={done()}>
								<input type="hidden" name="id" value={c.id} />
								<button class="danger" type="submit"
									>{tr('youtube.disconnectSure')}</button
								>
							</form>
							<button
								class="ghost"
								type="button"
								onclick={() => (confirmDisconnect = null)}
								>{tr('youtube.no')}</button
							>
						{:else}
							<button
								class="danger"
								type="button"
								onclick={() => (confirmDisconnect = c.id)}
								>{tr('youtube.disconnect')}</button
							>
						{/if}
					</div>
				</div>
			{:else}
				<p class="muted">{tr('youtube.noChannels')}</p>
			{/each}
			<form method="POST" action="?/connect">
				<button class="primary" type="submit" disabled={!data.configured}
					>+ {tr('youtube.connect')}</button
				>
			</form>
			<small>{tr('youtube.connectHelp')}</small>
		</section>
	</div>

	<form class="card" method="POST" action="?/saveDefaults" use:enhance={done()}>
		<h2>{tr('youtube.defaults')}</h2>
		<p class="sub">{tr('youtube.defaultsHelp')}</p>
		<YoutubeFields
			s={data.settings}
			idPrefix="defaults"
			context={sampleCtx}
			categories={data.options.categories}
			languages={data.options.languages}
			playlists={data.playlists}
			connections={data.connections}
			limits={data.limits}
			playlistError={data.playlistError}
		/>
		<div class="warnbox">
			<Switch
				name="autoUpload"
				checked={data.autoUpload}
				label={tr('youtube.auto')}
				description={tr('youtube.autoHelp')}
			/>
			<strong>{tr('youtube.autoWarn')}</strong>
		</div>
		<button class="primary" type="submit">{tr('releases.save')}</button>
	</form>

	{#if data.configured && hasActive}
		<form class="card inline" method="POST" action="?/createPlaylist" use:enhance={done()}>
			<h2>{tr('youtube.newPlaylist')}</h2>
			<div class="inline-row">
				<input
					name="title"
					placeholder={tr('youtube.newPlaylistName')}
					maxlength="150"
					required
					aria-label={tr('youtube.newPlaylistName')}
				/>
				<select name="privacy" aria-label={tr('youtube.f.privacy')}>
					<option value="private">{tr('youtube.privacy.private')}</option>
					<option value="unlisted">{tr('youtube.privacy.unlisted')}</option>
					<option value="public">{tr('youtube.privacy.public')}</option>
				</select>
				<button class="primary" type="submit">{tr('youtube.create')}</button>
			</div>
			<small>{tr('youtube.newPlaylistHelp')}</small>
		</form>
	{/if}

	<section class="card">
		<h2>{tr('youtube.publish')}</h2>
		<p class="sub">{tr('youtube.publishHelp')}</p>
		{#each publishable as s (s.id)}
			<details class="session">
				<summary>
					<strong>{s.title || s.releaseName}</strong>
					<span class="meta"
						>{when(s.startedAt)} · {s.outputs
							.map((o: string) => tr(`youtube.output.${o}`))
							.join(', ')}</span
					>
				</summary>
				<div class="who">
					<strong>{tr('youtube.inVideo')}</strong>
					{#if s.speakers.length}
						<ul>
							{#each s.speakers as p (p.id)}<li>{p.name}</li>{/each}
						</ul>
					{:else}
						<span class="muted">{tr('youtube.noSpeakers')}</span>
					{/if}
					<small>
						{tr('youtube.consentRoster')}
						<a href="/admin/{data.serverId}/releases/{s.releaseId}"
							>{tr('youtube.seeSignatures')} →</a
						>
					</small>
				</div>
				{#if !hasActive}
					<p class="notice">{tr('youtube.needChannel')}</p>
				{:else}
					<form
						method="POST"
						action="?/publish"
						enctype="multipart/form-data"
						use:enhance={done()}
					>
						<input type="hidden" name="sessionId" value={s.id} />
						<YoutubeFields
							s={{ ...data.settings, outputs: outputsFor(s) }}
							idPrefix="s{s.id}"
							context={ctxFor(s)}
							categories={data.options.categories}
							languages={data.options.languages}
							playlists={data.playlists}
							connections={data.connections}
							outputs={s.outputs}
							limits={data.limits}
						/>
						<p class="consent">{tr('youtube.approveHelp')}</p>
						<button class="primary" type="submit">{tr('youtube.approve')}</button>
					</form>
				{/if}
			</details>
		{:else}
			<p class="muted">{tr('youtube.noVideos')}</p>
		{/each}
	</section>

	<section class="card">
		<h2>{tr('youtube.history')}</h2>
		<div class="card-grid">
			{#each data.uploads as u (u.id)}
				<article class="up">
					<div class="up-head">
						<div class="grow">
							<strong>{u.title}</strong>
							<span class="meta">
								{tr(`youtube.output.${u.output}`)} · {u.channel || '-'} · {tr(
									`youtube.privacy.${u.privacy}`
								)}
								{#if u.publishAt}· {tr('youtube.scheduled', {
										when: new Date(u.publishAt).toLocaleString(),
									})}{/if}
								· {when(u.createdAt)}
							</span>
						</div>
						<span class="badge s-{u.status}">{tr(`youtube.status.${u.status}`)}</span>
					</div>
					{#if u.status === 'uploading' || u.status === 'processing'}
						<progress max="100" value={pct(u)} aria-label={tr('youtube.progress')}
						></progress>
						<span class="meta"
							>{pct(u)}% · {tr('youtube.sentOf', {
								sent: (u.bytesSent / 1048576).toFixed(1),
								total: (u.bytesTotal / 1048576).toFixed(1),
							})}{#if u.cancelRequested}
								· {tr('youtube.cancelAsked')}{/if}</span
						>
					{/if}
					{#if u.error}<p class={u.status === 'failed' ? 'err' : 'note'}>
							{u.error}
						</p>{/if}
					{#if u.videoId && u.status !== 'deleted'}
						<a
							class="link"
							href={videoLink(u.videoId)}
							target="_blank"
							rel="noopener noreferrer">{tr('youtube.open')} ↗</a
						>
					{/if}

					<div class="actions wrap">
						{#if u.status === 'approved' || u.status === 'uploading' || u.status === 'processing'}
							<form method="POST" action="?/cancel" use:enhance={done()}>
								<input type="hidden" name="id" value={u.id} />
								<button class="ghost" type="submit">{tr('youtube.cancel')}</button>
							</form>
						{/if}
						{#if u.status === 'failed'}
							<form method="POST" action="?/retry" use:enhance={done()}>
								<input type="hidden" name="id" value={u.id} />
								<button class="ghost" type="submit">{tr('youtube.retry')}</button>
							</form>
						{/if}
						{#if u.status !== 'approved' && u.status !== 'uploading' && u.status !== 'processing'}
							<form method="POST" action="?/remove" use:enhance={done()}>
								<input type="hidden" name="id" value={u.id} />
								<button class="ghost" type="submit">{tr('youtube.remove')}</button>
							</form>
						{/if}
					</div>

					{#if u.status === 'done' && u.videoId}
						<details class="manage">
							<summary>{tr('youtube.manage')}</summary>
							<YoutubeEdit
								row={u}
								categories={data.options.categories}
								submit={done()}
							/>
							<div class="manage-row">
								<form
									class="inline-row"
									method="POST"
									action="?/setPrivacy"
									use:enhance={done()}
								>
									<input type="hidden" name="id" value={u.id} />
									<select name="privacy" aria-label={tr('youtube.f.privacy')}>
										{#each data.options.privacy as p (p)}
											<option value={p} selected={p === u.privacy}
												>{tr(`youtube.privacy.${p}`)}</option
											>
										{/each}
									</select>
									<button class="ghost" type="submit"
										>{tr('youtube.changePrivacy')}</button
									>
								</form>
								<form
									class="inline-row"
									method="POST"
									action="?/addToPlaylist"
									use:enhance={done()}
								>
									<input type="hidden" name="id" value={u.id} />
									<select
										name="playlistId"
										aria-label={tr('youtube.f.playlist')}
										required
									>
										<option value="">{tr('youtube.f.noPlaylist')}</option>
										{#each data.playlists as p (p.id)}<option value={p.id}
												>{p.title}</option
											>{/each}
									</select>
									<button class="ghost" type="submit"
										>{tr('youtube.addPlaylist')}</button
									>
								</form>
							</div>
							{#if confirmDelete === u.id}
								<form
									class="warnbox"
									method="POST"
									action="?/deleteVideo"
									use:enhance={done()}
								>
									<input type="hidden" name="id" value={u.id} />
									<input type="hidden" name="confirm" value="delete" />
									<strong>{tr('youtube.deleteAsk')}</strong>
									<div class="actions wrap">
										<button class="danger" type="submit"
											>{tr('youtube.deleteYes')}</button
										>
										<button
											class="ghost"
											type="button"
											onclick={() => (confirmDelete = null)}
											>{tr('youtube.no')}</button
										>
									</div>
								</form>
							{:else}
								<button
									class="danger"
									type="button"
									onclick={() => (confirmDelete = u.id)}
									>{tr('youtube.deleteVideo')}</button
								>
							{/if}
						</details>
					{/if}
				</article>
			{:else}
				<p class="muted span-all">{tr('youtube.noHistory')}</p>
			{/each}
		</div>
	</section>

	<section class="card">
		<h2>{tr('youtube.limits')}</h2>
		<ul class="plain">
			<li>{tr('youtube.limits.uploads')}</li>
			<li>{tr('youtube.limits.other')}</li>
			<li>{tr('youtube.limits.verified')}</li>
			<li>{tr('youtube.limits.testing')}</li>
			<li>{tr('youtube.limits.kids')}</li>
		</ul>
	</section>
</div>

<style>
	.page {
		display: flex;
		flex-direction: column;
		gap: 1.25rem;
	}
	h1,
	h2 {
		margin: 0;
	}
	h2 {
		font-size: 1.05rem;
	}
	.back {
		color: var(--color-text-muted);
		text-decoration: none;
		font-size: 0.9rem;
	}
	.head {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}
	.sub,
	.hint,
	.muted,
	small,
	.meta {
		color: var(--color-text-muted);
		font-size: 0.9rem;
	}
	.sub,
	.consent {
		margin: 0;
	}
	.consent {
		padding: 0.5rem 0.75rem;
		border-left: 4px solid var(--color-primary);
		background: var(--color-surface);
		border-radius: var(--radius-sm, 4px);
		font-size: 0.9rem;
	}
	.meta {
		display: block;
		overflow-wrap: anywhere;
	}
	.card {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1rem;
		display: flex;
		flex-direction: column;
		gap: 1rem;
		min-width: 0;
	}
	.notice {
		margin: 0;
		padding: 0.75rem 1rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}
	.notice.ok {
		border-color: var(--color-success, #2a7);
	}
	.notice.bad {
		border-color: var(--color-error, #d33);
	}
	.steps {
		min-width: 0;
		overflow-wrap: anywhere;
		margin: 0;
		padding-left: 1.5rem;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}
	code {
		overflow-wrap: anywhere;
	}
	code.block {
		display: block;
		padding: 0.5rem;
		margin-top: 0.25rem;
		background: var(--color-bg, rgba(0, 0, 0, 0.15));
		border-radius: var(--radius-sm, 4px);
		user-select: all;
	}
	.channel,
	.up-head {
		display: flex;
		gap: 0.75rem;
		align-items: flex-start;
		flex-wrap: wrap;
	}
	.channel {
		padding: 0.75rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}
	.channel img,
	.avatar {
		width: 3rem;
		height: 3rem;
		border-radius: 50%;
		object-fit: cover;
		flex: none;
	}
	.avatar {
		display: grid;
		place-items: center;
		background: var(--color-border);
	}
	.grow {
		flex: 1 1 12rem;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}
	.badges {
		display: flex;
		gap: 0.25rem;
		flex-wrap: wrap;
	}
	.badge {
		display: inline-block;
		padding: 0.25rem 0.5rem;
		border-radius: 999px;
		font-size: 0.8rem;
		font-weight: 600;
		border: 1px solid var(--color-border);
		white-space: nowrap;
		align-self: flex-start;
	}
	.badge.info {
		border-color: var(--color-primary);
		color: var(--color-primary);
	}
	.badge.bad,
	.badge.s-failed {
		border-color: var(--color-error, #d33);
		color: var(--color-error, #d33);
	}
	.badge.s-done {
		border-color: var(--color-success, #2a7);
		color: var(--color-success, #2a7);
	}
	.badge.s-uploading,
	.badge.s-processing {
		border-color: var(--color-primary);
		color: var(--color-primary);
	}
	.actions {
		display: flex;
		gap: 0.5rem;
		align-items: center;
		flex-wrap: wrap;
	}
	.inline-row {
		display: flex;
		gap: 0.5rem;
		flex-wrap: wrap;
		align-items: center;
	}
	.inline-row input,
	.inline-row select {
		flex: 1 1 10rem;
		min-width: 0;
	}
	.up {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		padding: 0.75rem;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		min-width: 0;
	}
	progress {
		width: 100%;
	}
	.err {
		margin: 0;
		color: var(--color-error, #d33);
		font-size: 0.9rem;
		overflow-wrap: anywhere;
	}
	.note {
		margin: 0;
		color: var(--color-warning, #b80);
		font-size: 0.9rem;
		overflow-wrap: anywhere;
	}
	.link {
		font-size: 0.9rem;
	}
	.session,
	.manage {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		padding: 0.75rem;
	}
	.session > form,
	.session > .who,
	.manage > * + * {
		margin-top: 0.75rem;
	}
	summary {
		cursor: pointer;
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}
	.who {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}
	.who ul {
		margin: 0;
		padding-left: 1.5rem;
	}
	.manage-row {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}
	.warnbox {
		border: 1px solid var(--color-warning, #d90);
		border-radius: var(--radius-md);
		padding: 0.75rem;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}
	.plain {
		margin: 0;
		padding-left: 1.5rem;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		font-size: 0.9rem;
	}
	.primary {
		background: var(--color-primary);
		color: white;
		padding: 0.5rem 1rem;
		border: 0;
		border-radius: var(--radius-md);
		font-weight: 600;
		cursor: pointer;
		align-self: flex-start;
		min-height: 2.5rem;
	}
	.primary:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}
	.ghost,
	.danger {
		background: transparent;
		border: 1px solid var(--color-border);
		color: inherit;
		padding: 0.25rem 0.75rem;
		border-radius: var(--radius-md);
		cursor: pointer;
		min-height: 2.5rem;
	}
	.danger {
		color: var(--color-error, #d33);
		border-color: currentColor;
	}
	input,
	select {
		max-width: 100%;
	}

	.top {
		--card-min: 30rem;
		grid-template-columns: repeat(auto-fit, minmax(min(var(--card-min), 100%), 1fr));
	}
	.sub,
	.consent,
	.who small {
		max-width: 80ch;
	}
	.inline-row input,
	.inline-row select {
		max-width: 32rem;
	}

	.plain {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(28rem, 100%), 1fr));
		gap: var(--space-2) var(--space-8);
	}
</style>
