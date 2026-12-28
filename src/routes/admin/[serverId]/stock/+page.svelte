<script lang="ts">
	import { enhance } from '$app/forms';
	import { toast } from '$lib/toast.svelte.js';
	import Switch from '$lib/components/Switch.svelte';

	const { data, form } = $props();

	// The form starts from what is saved; later edits are the owner's.
	// svelte-ignore state_referenced_locally
	const s = data.settings;
	let useBranding = $state(s.use_branding);
	let showBadge = $state(s.show_badge);
	let hint = $state(s.style_hint ?? '');
	let volume = $state(s.default_volume);
	let busy = $state(false);

	const colorFields = [
		{ key: 'accent_color', label: 'Accent color', help: 'Tints the chart and the symbol.' },
		{
			key: 'bg_color',
			label: 'Background color',
			help: 'Replaces the dark or light background.',
		},
		{ key: 'up_color', label: 'Rising color', help: 'Default is green.' },
		{ key: 'down_color', label: 'Falling color', help: 'Default is red.' },
	] as const;
	const on = $state<Record<string, boolean>>(
		Object.fromEntries(colorFields.map((f) => [f.key, Boolean(s[f.key])]))
	);
	const val = $state<Record<string, string>>(
		Object.fromEntries(colorFields.map((f) => [f.key, s[f.key] ?? '#5865f2']))
	);

	const sourceText: Record<string, string> = {
		owner: 'Using the accent color you chose.',
		hint: 'Using a color from your style hint.',
		icon: 'Using the main color of your server icon.',
		description: 'Using a theme from your server description.',
		none: 'No color found, so charts use the plain look.',
	};

	$effect(() => {
		if (form?.message) {
			if (form.success) toast.success(form.message);
			else toast.error(form.message);
		}
	});
</script>

<svelte:head>
	<title>Stock charts · {data.guild?.name || 'Server'}</title>
</svelte:head>

<div class="page app-page">
	<a href="/admin/{data.serverId}/settings" class="back">← Settings</a>
	<h1>📈 Stock charts</h1>
	<p class="desc">
		How <code>/chart</code> charts look on this server. Turn the command on from
		<a href="/admin/{data.serverId}/commands">Commands</a>. By default each chart picks up your
		server's look on its own; everything here is optional.
	</p>

	<form
		method="POST"
		action="?/save"
		class="card look"
		use:enhance={() => {
			busy = true;
			return async ({ update }) => {
				await update({ reset: false });
				busy = false;
			};
		}}
	>
		<div>
			<h2>Server look</h2>
			<div class="switch-line">
				<Switch
					name="use_branding"
					bind:checked={useBranding}
					label="Use my server's look automatically"
					description={`Reads the main color of the server icon${
						data.hasDescription
							? ', and a theme from the description when it clearly suggests one'
							: ''
					}. If neither says anything clear, charts stay plain.`}
				/>
			</div>
			<p class="status">
				{#if data.detectedAccent}
					<span class="swatch" style="background:{data.detectedAccent}"></span>
				{/if}
				{useBranding || data.source === 'owner' || data.source === 'hint'
					? sourceText[data.source]
					: 'Automatic look is off.'}
			</p>
			<div class="switch-line">
				<Switch
					name="show_badge"
					bind:checked={showBadge}
					disabled={!useBranding}
					label="Show the server icon and name at the bottom of each chart"
				/>
			</div>
		</div>

		<div>
			<h2>Your own styling</h2>
			<label>
				Style hint
				<input
					name="style_hint"
					bind:value={hint}
					maxlength={data.maxHint}
					placeholder="ocean, neon, forest, sunset…"
				/>
				<small>
					A few words for the mood. It picks an accent color when it clearly names a
					theme. Your accent color below wins over it.
				</small>
			</label>

			{#each colorFields as f (f.key)}
				<div class="color-row">
					<Switch name="{f.key}_on" bind:checked={on[f.key]} label={f.label} />
					<input
						type="color"
						name={f.key}
						bind:value={val[f.key]}
						disabled={!on[f.key]}
					/>
					<small>{f.help}</small>
				</div>
			{/each}
		</div>

		<div>
			<h2>Defaults</h2>
			<p class="desc">Used when someone runs <code>/chart</code> without choosing.</p>
			<div class="grid">
				<label>
					Period
					<select name="default_period" value={s.default_period}>
						{#each data.periods as p (p.value)}
							<option value={p.value}>{p.label}</option>
						{/each}
					</select>
				</label>
				<label>
					Style
					<select name="default_style" value={s.default_style}>
						{#each data.styles as st (st)}
							<option value={st}>{st}</option>
						{/each}
					</select>
				</label>
				<label>
					Theme
					<select name="default_theme" value={s.default_theme}>
						<option value="dark">Dark</option>
						<option value="light">Light</option>
					</select>
				</label>
			</div>
			<div class="switch-line">
				<Switch
					name="default_volume"
					bind:checked={volume}
					label="Show volume by default"
				/>
			</div>
		</div>

		<div class="span-all">
			<p class="note">
				Rising and falling stay green and red unless you change them, so a chart still reads
				at a glance. Colors that are hard to read on the background are lightened or
				darkened for you.
			</p>
			<button class="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
		</div>
	</form>
</div>

<style>
	.back,
	a {
		color: var(--color-primary);
		text-decoration: none;
	}
	h1,
	h2 {
		color: var(--color-text);
		margin: 0.5rem 0;
	}
	h2 {
		font-size: 1.05rem;
		margin-top: 1.25rem;
	}
	.desc,
	small,
	.note,
	.status {
		color: var(--color-text-muted);
	}
	small {
		display: block;
		margin-top: 0.25rem;
	}
	.card {
		background: var(--color-surface-elevated);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1rem;
		margin: 0.75rem 0;
	}
	.switch-line {
		margin: 0.5rem 0;
	}
	label {
		display: block;
		color: var(--color-text);
		margin: 0.5rem 0;
	}
	.status {
		display: flex;
		gap: 0.5rem;
		align-items: center;
	}
	.swatch {
		width: 1.1rem;
		height: 1.1rem;
		border-radius: 4px;
		border: 1px solid var(--color-border);
		display: inline-block;
	}
	input[name='style_hint'],
	select {
		width: 100%;
		padding: 0.5rem;
		margin-top: 0.25rem;
	}
	.color-row {
		display: grid;
		grid-template-columns: 1fr auto;
		gap: 0.25rem 0.75rem;
		align-items: center;
		margin: 0.5rem 0;
	}
	.color-row small {
		grid-column: 1 / -1;
		margin: 0;
	}
	.grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
		gap: 0.75rem;
	}
	.btn {
		padding: 0.5rem 1rem;
		border-radius: var(--radius-md);
		border: 1px solid var(--color-border);
		background: var(--color-surface);
		color: var(--color-text);
		cursor: pointer;
	}
	.btn.primary {
		background: var(--color-primary);
		color: var(--color-fixed-text-bright);
		border-color: transparent;
	}
	.btn:disabled {
		opacity: 0.5;
		cursor: wait;
	}

	.desc,
	.note {
		max-width: 80ch;
	}
	.look {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(22rem, 100%), 1fr));
		gap: 0 var(--space-8);
		align-items: start;
	}
	.look input[name='style_hint'],
	.look select {
		max-width: 32rem;
	}
	.color-row {
		max-width: 32rem;
	}

	@media (min-width: 70rem) {
		.look {
			grid-template-columns: repeat(3, minmax(0, 1fr));
		}
	}
</style>
