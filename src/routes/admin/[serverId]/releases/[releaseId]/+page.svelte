<script lang="ts">
	import Switch from '$lib/components/Switch.svelte';
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { getTranslator } from '$lib/i18n.js';
	import { toast } from '$lib/toast.svelte.js';
	import { diffLines } from '$lib/releases/record.js';

	const { data } = $props();
	const tr = getTranslator();
	const r = $derived(data.release);
	const latest = $derived(data.versions[0]);
	const roomsOf = (kind: string) =>
		data.rooms.filter((x) => x.kind === kind).map((x) => x.channelId);
	// The version shown against the one before it (newest first in data.versions).
	let diffIndex = $state(0);
	const diff = $derived.by(() => {
		const now = data.versions[diffIndex];
		const before = data.versions[diffIndex + 1];
		if (!now || !before) return null;
		const asText = (v: { text: string; clauses: string[] }) =>
			v.clauses.length
				? `${v.text}\n\n---\n${v.clauses.map((c, i) => `${i + 1}. ${c}`).join('\n')}`
				: v.text;
		return { now, before, lines: diffLines(asText(before), asText(now)) };
	});
	const field = (key: string) => r.fields.find((f) => f.key === key);

	const done =
		() =>
		() =>
		async ({ result }: any) => {
			if (result.type === 'redirect') return (window.location.href = result.location);
			const d = result.data ?? {};
			if (result.type === 'success') toast.success(String(d.message ?? ''));
			else toast.error(String(d.message ?? tr('releases.saveFailed')));
			await invalidateAll();
		};
	const when = (n: number | null) => (n ? new Date(n * 1000).toLocaleString() : '');
</script>

<svelte:head>
	<title>{r.name} · {tr('releases.title')}</title>
</svelte:head>

<div class="page app-page">
	<header>
		<a class="back" href="/admin/{data.serverId}/releases">← {tr('releases.title')}</a>
		<h1>{r.name}</h1>
		{#if !data.featureOn}<p class="notice">{tr('releases.featureOffNotice')}</p>{/if}
	</header>

	<nav class="jump" aria-label={tr('releases.jump')}>
		<a href="#rules">{tr('releases.rules')}</a>
		<a href="#text">{tr('releases.jumpText')}</a>
		<a href="#rooms">{tr('releases.rooms')}</a>
		<a href="#panel">{tr('releases.panel')}</a>
		<a href="#signatures">{tr('releases.signatures')}</a>
		<a href="#sessions">{tr('releases.sessions')}</a>
		<a href="#audit">{tr('releases.audit')}</a>
	</nav>

	<form id="rules" class="card" method="POST" action="?/save" use:enhance={done()}>
		<h2>{tr('releases.rules')}</h2>
		<div class="row">
			<label class="field"
				><span>{tr('releases.name')}</span><input
					name="name"
					value={r.name}
					maxlength="60"
					required
				/></label
			>
			<Switch name="enabled" checked={r.enabled} label={tr('releases.releaseOn')} />
		</div>

		<div class="groups">
			<div class="group">
				<h3>{tr('releases.signing')}</h3>
				<div class="row">
					<label class="field">
						<span>{tr('releases.signMethod')}</span>
						<select name="signMethod">
							{#each ['click', 'typed_name', 'clauses'] as m}<option
									value={m}
									selected={r.signMethod === m}
									>{tr(`releases.method.${m}`)}</option
								>{/each}
						</select>
					</label>
					<label class="field">
						<span>{tr('releases.signWhere')}</span>
						<select name="signWhere">
							{#each ['discord', 'web', 'both'] as m}<option
									value={m}
									selected={r.signWhere === m}>{tr(`releases.where.${m}`)}</option
								>{/each}
						</select>
					</label>
				</div>
				<fieldset>
					<legend>{tr('releases.questions')}</legend>
					{#each data.options.fields as f (f.key)}
						<div class="qrow">
							<label class="check"
								><input
									type="checkbox"
									name="field_{f.key}"
									checked={!!field(f.key)}
								/><span>{f.label}</span></label
							>
							<label class="check"
								><input
									type="checkbox"
									name="required_{f.key}"
									checked={field(f.key)?.required ?? true}
								/><span>{tr('releases.required')}</span></label
							>
						</div>
					{/each}
					<label class="field narrow">
						<span>{tr('releases.minAge')}</span>
						<input
							type="number"
							name="minAge"
							min="1"
							max="99"
							value={r.minAge ?? ''}
						/>
						<small>{tr('releases.minAgeHelp')}</small>
					</label>
				</fieldset>
			</div>
			<div class="group">
				<h3>{tr('releases.who')}</h3>
				<div class="row">
					<label class="field">
						<span>{tr('releases.mustMode')}</span>
						<select name="mustMode">
							{#each ['everyone', 'only_roles', 'except_roles'] as m}<option
									value={m}
									selected={r.mustMode === m}>{tr(`releases.must.${m}`)}</option
								>{/each}
						</select>
					</label>
					<label class="field">
						<span>{tr('releases.mustRoles')}</span>
						<select name="mustRoleIds" multiple size="4">
							{#each data.pickers.roles as role (role.id)}<option
									value={role.id}
									selected={r.mustRoleIds.includes(role.id)}>{role.name}</option
								>{/each}
						</select>
					</label>
					<label class="field">
						<span>{tr('releases.mayMode')}</span>
						<select name="mayMode">
							{#each ['everyone', 'only_roles', 'invited'] as m}<option
									value={m}
									selected={r.mayMode === m}>{tr(`releases.may.${m}`)}</option
								>{/each}
						</select>
					</label>
					<label class="field">
						<span>{tr('releases.mayRoles')}</span>
						<select name="mayRoleIds" multiple size="4">
							{#each data.pickers.roles as role (role.id)}<option
									value={role.id}
									selected={r.mayRoleIds.includes(role.id)}>{role.name}</option
								>{/each}
						</select>
					</label>
				</div>
			</div>
			<div class="group">
				<h3>{tr('releases.lasts')}</h3>
				<div class="row">
					<label class="field">
						<span>{tr('releases.expiryMode')}</span>
						<select name="expiryMode">
							{#each ['never', 'days', 'date', 'on_new_version'] as m}<option
									value={m}
									selected={r.expiryMode === m}
									>{tr(`releases.expiry.${m}`)}</option
								>{/each}
						</select>
					</label>
					<label class="field narrow"
						><span>{tr('releases.expiryDays')}</span><input
							type="number"
							name="expiryDays"
							min="1"
							max="3650"
							value={r.expiryDays ?? ''}
						/></label
					>
					<label class="field narrow"
						><span>{tr('releases.expiryDate')}</span><input
							type="date"
							name="expiryDate"
							value={r.expiryDate ?? ''}
						/></label
					>
					<label class="field">
						<span>{tr('releases.resignMode')}</span>
						<select name="resignMode">
							{#each ['version', 'period', 'session'] as m}<option
									value={m}
									selected={r.resignMode === m}
									>{tr(`releases.resign.${m}`)}</option
								>{/each}
						</select>
					</label>
					<label class="field narrow"
						><span>{tr('releases.resignDays')}</span><input
							type="number"
							name="resignPeriodDays"
							min="1"
							max="3650"
							value={r.resignPeriodDays ?? ''}
						/></label
					>
				</div>
				<Switch
					name="allowRevoke"
					checked={r.allowRevoke}
					label={tr('releases.allowRevoke')}
				/>
			</div>
			<div class="group">
				<h3>{tr('releases.contract')}</h3>
				<p class="sub">{tr('releases.contractHelp')}</p>
				<div class="row">
					<label class="field"
						><span>{tr('releases.counterparty')}</span><input
							name="counterparty"
							maxlength="200"
							value={r.counterparty}
						/></label
					>
					<label class="field"
						><span>{tr('releases.governingLaw')}</span><input
							name="governingLaw"
							maxlength="200"
							value={r.governingLaw}
						/></label
					>
				</div>
				<Switch
					name="captureNetwork"
					checked={r.captureNetwork}
					label={tr('releases.captureNetwork')}
				/>
			</div>
			<div class="group">
				<h3>{tr('releases.entry')}</h3>
				<div class="row">
					<label class="field">
						<span>{tr('releases.admissionMode')}</span>
						<select name="admissionMode">
							{#each ['manual', 'auto'] as m}<option
									value={m}
									selected={r.admissionMode === m}
									>{tr(`releases.admission.${m}`)}</option
								>{/each}
						</select>
					</label>
					<label class="field narrow"
						><span>{tr('releases.waitTimeout')}</span><input
							type="number"
							name="waitingTimeoutMinutes"
							min="1"
							max="1440"
							value={r.waitingTimeoutMinutes ?? ''}
						/></label
					>
					<label class="field narrow"
						><span>{tr('releases.guestCap')}</span><input
							type="number"
							name="guestCap"
							min="1"
							max="99"
							value={r.guestCap ?? ''}
						/></label
					>
				</div>
				<Switch
					name="hideUntilSigned"
					checked={r.hideUntilSigned}
					label={tr('releases.hideUntilSigned')}
				/>
				<Switch
					name="sessionRequired"
					checked={r.sessionRequired}
					label={tr('releases.sessionRequired')}
				/>
			</div>
			<div class="group">
				<h3>{tr('releases.recording')}</h3>
				<Switch
					name="coversRecording"
					checked={r.coversRecording}
					label={tr('releases.coversRecording')}
				/>
				<div class="row">
					<label class="field">
						<span>{tr('releases.recordMode')}</span>
						<select name="recordMode">
							{#each ['off', 'per_session', 'always'] as m}<option
									value={m}
									selected={r.recordMode === m}
									>{tr(`releases.record.${m}`)}</option
								>{/each}
						</select>
					</label>
					<label class="field">
						<span>{tr('releases.recordAgent')}</span>
						<select name="recordAgentId">
							<option value="">{tr('releases.none')}</option>
							{#each data.agents as a (a.id)}<option
									value={a.id}
									selected={r.recordAgentId === a.id}>{a.name}</option
								>{/each}
						</select>
					</label>
					<label class="field">
						<span>{tr('releases.transcribe')}</span>
						<select name="transcribeProvider">
							{#each ['none', 'local', 'spacebot'] as m}<option
									value={m}
									selected={r.transcribeProvider === m}
									>{tr(`releases.transcribe.${m}`)}</option
								>{/each}
						</select>
					</label>
					<label class="field narrow">
						<span>{tr('releases.language')}</span>
						<select name="language"
							>{#each data.options.languages as l}<option
									value={l}
									selected={r.language === l}>{l}</option
								>{/each}</select
						>
					</label>
				</div>
				<fieldset>
					<legend>{tr('releases.outputs')}</legend>
					{#each data.options.outputs as o}
						<label class="check"
							><input
								type="checkbox"
								name="recordOutputs"
								value={o}
								checked={r.recordOutputs.includes(o)}
							/><span>{tr(`releases.output.${o}`)}</span></label
						>
					{/each}
				</fieldset>
				<div class="row">
					<label class="field"
						><span>{tr('releases.template')}</span><input
							name="template"
							value={r.template}
							maxlength="40"
						/></label
					>
					<label class="field narrow"
						><span>{tr('releases.recordRetention')}</span><input
							type="number"
							name="recordRetentionDays"
							min="1"
							max="3650"
							value={r.recordRetentionDays ?? ''}
						/></label
					>
				</div>
				<label class="field"
					><span>{tr('releases.recordingNotice')}</span><input
						name="recordingNotice"
						value={r.recordingNotice}
						maxlength="300"
					/></label
				>
			</div>
		</div>
		<div class="savebar">
			<button class="primary" type="submit">{tr('releases.save')}</button>
		</div>
	</form>

	<div class="card-columns">
		<form id="text" class="card" method="POST" action="?/text" use:enhance={done()}>
			<h2>
				{tr('releases.text')}
				{#if latest}<small>v{latest.version}</small>{/if}
			</h2>
			<p class="sub">{tr('releases.textHelp')}</p>
			<textarea name="text" rows="14" maxlength="20000" required
				>{latest?.text ?? ''}</textarea
			>
			<label class="field"
				><span>{tr('releases.clauses')}</span><textarea name="clauses" rows="4"
					>{(latest?.clauses ?? []).join('\n')}</textarea
				><small>{tr('releases.clausesHelp')}</small></label
			>
			<button class="primary" type="submit">{tr('releases.saveText')}</button>
			{#if data.versions.length > 1}
				<small>{tr('releases.versions', { n: data.versions.length })}</small>
			{/if}
		</form>

		{#if data.versions.length > 1}
			<section class="card">
				<h2>{tr('releases.changes')}</h2>
				<label class="field narrow"
					><span>{tr('releases.compareVersion')}</span>
					<select bind:value={diffIndex}>
						{#each data.versions.slice(0, -1) as v, i}
							<option value={i}>v{v.version} ← v{data.versions[i + 1].version}</option
							>
						{/each}
					</select></label
				>
				{#if diff}
					<pre
						class="diff"
						aria-label={tr('releases.changes')}>{#each diff.lines as l}<span
								class={l.kind}
								>{l.kind === 'add' ? '+ ' : l.kind === 'del' ? '- ' : '  '}{l.text}
</span>{/each}</pre>
				{/if}
			</section>
		{/if}

		<form id="rooms" class="card" method="POST" action="?/rooms" use:enhance={done()}>
			<h2>{tr('releases.rooms')}</h2>
			<p class="sub">{tr('releases.roomsHelp')}</p>
			<div class="row">
				{#each ['screening', 'green', 'main'] as kind}
					<label class="field">
						<span>{tr(`releases.room.${kind}`)}</span>
						<select
							name="room_{kind}"
							multiple={kind === 'main'}
							size={kind === 'main' ? 5 : 1}
						>
							{#if kind !== 'main'}<option value="">{tr('releases.none')}</option
								>{/if}
							{#each data.pickers.voiceChannels as c (c.id)}<option
									value={c.id}
									selected={roomsOf(kind).includes(c.id)}>🔊 {c.name}</option
								>{/each}
						</select>
					</label>
				{/each}
			</div>
			<button class="primary" type="submit">{tr('releases.saveRooms')}</button>
		</form>

		<section id="panel" class="card">
			<h2>{tr('releases.panel')}</h2>
			<form class="inline" method="POST" action="?/panel" use:enhance={done()}>
				<select name="channelId" required>
					<option value="">{tr('releases.pickChannel')}</option>
					{#each data.pickers.textChannels as c (c.id)}<option
							value={c.id}
							selected={r.panelChannelId === c.id}>#{c.name}</option
						>{/each}
				</select>
				<button class="primary" type="submit">{tr('releases.postPanel')}</button>
			</form>
		</section>

		<section id="signatures" class="card span-all">
			<div class="split">
				<h2>{tr('releases.signatures')} ({data.totalSignatures})</h2>
				<span class="links">
					<a href="/admin/{data.serverId}/releases/{r.id}/signatures.csv"
						>{tr('releases.exportCsv')}</a
					>
					<a href="/admin/{data.serverId}/releases/{r.id}/records.zip"
						>{tr('releases.exportZip')}</a
					>
				</span>
			</div>
			{#each data.signatures as s (s.id)}
				<div class="item">
					<span>
						<strong>{s.signedName || s.name}</strong>
						<span class="meta"
							>v{s.version} · {s.status} · {s.source} · {when(s.signedAt)}</span
						>
					</span>
					<a href="/admin/{data.serverId}/releases/{r.id}/signatures/{s.id}/record"
						>{tr('releases.record')}</a
					>
					<a
						href="/admin/{data.serverId}/releases/{r.id}/signatures/{s.id}/record?format=pdf"
						>{tr('releases.recordPdf')}</a
					>
					{#if s.status === 'active'}
						<form method="POST" action="?/revoke" use:enhance={done()}>
							<input type="hidden" name="userId" value={s.userId} />
							<button class="danger" type="submit">{tr('releases.revoke')}</button>
						</form>
					{/if}
				</div>
			{:else}<p class="muted">{tr('releases.noSignatures')}</p>{/each}
		</section>

		{#if r.mayMode === 'invited'}
			<section class="card">
				<h2>{tr('releases.invites')}</h2>
				{#each data.invites as i (i.userId)}
					<div class="item">
						<span
							>{i.name}
							<span class="meta"
								>{i.usedAt
									? tr('releases.signedYes')
									: tr('releases.waitingYes')}</span
							></span
						>
						<form method="POST" action="?/uninvite" use:enhance={done()}>
							<input type="hidden" name="userId" value={i.userId} />
							<button class="danger" type="submit">{tr('releases.remove')}</button>
						</form>
					</div>
				{/each}
				<form class="inline" method="POST" action="?/invite" use:enhance={done()}>
					<input name="userId" placeholder={tr('releases.userId')} required />
					<button class="primary" type="submit">{tr('releases.invite')}</button>
				</form>
			</section>
		{/if}

		<section id="sessions" class="card">
			<h2>{tr('releases.sessions')}</h2>
			<p class="sub">{tr('releases.sessionsHelp')}</p>
			{#each data.sessions as s (s.id)}
				<div class="item plain">
					<span
						><strong>{s.title || tr('releases.untitled')}</strong>
						<span class="meta"
							>{when(s.startedAt)}{s.endedAt
								? ` → ${when(s.endedAt)}`
								: ` · 🔴 ${tr('releases.live')}`}{s.record
								? ` · ${tr('releases.recorded')}`
								: ''}</span
						></span
					>
				</div>
			{:else}<p class="muted">{tr('releases.noSessions')}</p>{/each}
			{#if data.sessions.some((s) => s.record)}
				<a href="/admin/{data.serverId}/releases/youtube">▶️ {tr('youtube.link')} →</a>
			{/if}
			{#if data.sessionDetail && (data.sessionDetail.events.length || data.sessionDetail.artifacts.length)}
				<details>
					<summary>{tr('releases.latestRecording')}</summary>
					<ul>
						{#each data.sessionDetail.events as e}<li>
								{when(e.at)} · {e.type}{e.detail ? ` · ${e.detail}` : ''}
							</li>{/each}
						{#each data.sessionDetail.artifacts as a}<li>
								📁 {a.name} ({Math.round(a.bytes / 1024)} KB)
							</li>{/each}
					</ul>
				</details>
			{/if}
		</section>

		<section id="audit" class="card">
			<h2>{tr('releases.audit')}</h2>
			<ul class="log">
				{#each data.audit as a (a.id)}<li>
						{when(a.createdAt)} · {a.action}{a.name ? ` · ${a.name}` : ''}{a.detail
							? ` · ${a.detail}`
							: ''}
					</li>{:else}<li class="muted">{tr('releases.noAudit')}</li>{/each}
			</ul>
		</section>

		<form class="card" method="POST" action="?/delete" use:enhance={done()}>
			<h2>{tr('releases.delete')}</h2>
			<p class="sub">{tr('releases.deleteHelp')}</p>
			<button class="danger" type="submit">{tr('releases.deleteButton')}</button>
		</form>
	</div>
</div>

<style>
	.diff {
		white-space: pre-wrap;
		word-break: break-word;
		font-size: 0.85rem;
		max-height: 24rem;
		overflow: auto;
		margin: 0;
	}
	.diff .add {
		background: color-mix(in srgb, #2e9e5b 22%, transparent);
	}
	.diff .del {
		background: color-mix(in srgb, #d14343 22%, transparent);
	}
	.page {
		display: flex;
		flex-direction: column;
		gap: 1.25rem;
	}
	h1,
	h2,
	h3 {
		margin: 0;
	}
	h2 {
		font-size: 1.05rem;
	}
	h3 {
		font-size: 0.95rem;
		color: var(--color-text-muted);
	}
	.back {
		color: var(--color-text-muted);
		text-decoration: none;
	}
	.sub,
	.muted,
	small,
	.meta {
		color: var(--color-text-muted);
		font-size: 0.9rem;
		margin: 0;
	}
	.meta {
		display: block;
	}
	.notice {
		margin: 0.5rem 0 0;
		padding: 0.75rem 1rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}
	.card {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1rem;
		display: flex;
		flex-direction: column;
		gap: 1rem;
	}
	.row {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
		gap: 1rem;
		align-items: start;
	}
	.field {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
	}
	.field.narrow {
		max-width: 14rem;
	}
	.check {
		display: flex;
		gap: 0.5rem;
		align-items: center;
	}
	.qrow {
		display: flex;
		gap: 1.5rem;
		flex-wrap: wrap;
		justify-content: space-between;
	}
	fieldset {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		padding: 0.5rem 1rem;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}
	textarea {
		width: 100%;
		font: inherit;
		resize: vertical;
	}
	.links {
		display: flex;
		gap: 1rem;
		flex-wrap: wrap;
	}

	.split,
	.item {
		display: flex;
		justify-content: space-between;
		gap: 1rem;
		align-items: center;
	}
	.item {
		padding: 0.5rem 0.75rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}
	.inline {
		display: flex;
		gap: 0.5rem;
		flex-wrap: wrap;
	}
	.inline input,
	.inline select {
		flex: 1;
		min-width: 12rem;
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
	}
	.danger {
		background: transparent;
		color: var(--color-error, #d33);
		border: 1px solid currentColor;
		padding: 0.25rem 0.75rem;
		border-radius: var(--radius-md);
		cursor: pointer;
		align-self: flex-start;
	}
	.log {
		margin: 0;
		padding-left: 1rem;
		font-size: 0.9rem;
	}
	.jump {
		position: sticky;
		top: 0;
		z-index: 2;
		display: flex;
		gap: var(--space-2);
		flex-wrap: wrap;
		padding: var(--space-2) 0;
		background: var(--color-background);
		border-bottom: 1px solid var(--color-border);
	}
	.jump a {
		padding: var(--space-1) var(--space-3);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-full);
		text-decoration: none;
		color: inherit;
		font-size: 0.9rem;
	}
	.jump a:hover {
		border-color: var(--color-primary);
	}
	.card {
		scroll-margin-top: 4rem;
	}
	.savebar {
		position: sticky;
		bottom: 0;
		padding: var(--space-3) 0;
		background: var(--color-surface);
		border-top: 1px solid var(--color-border);
	}

	.groups {
		columns: 26rem;
		column-gap: var(--space-8);
	}
	.group {
		break-inside: avoid;
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
		margin-bottom: var(--space-6);
	}
	#rules > .row {
		max-width: 56rem;
	}
	.sub {
		max-width: 80ch;
	}
	.card-columns {
		--card-min: 36rem;
	}
	.inline input,
	.inline select {
		max-width: 32rem;
	}
	@media (max-width: 40rem) {
		.item {
			flex-wrap: wrap;
		}
	}

	#signatures {
		margin-top: var(--space-4);
	}
	.item > span:first-child {
		flex: 1 1 12rem;
		min-width: 0;
	}
</style>
