<script lang="ts">
	import { enhance } from '$app/forms';
	import { onMount } from 'svelte';
	import { toast } from '$lib/toast.svelte.js';
	import Switch from '$lib/components/Switch.svelte';
	import {
		Badge,
		Button,
		Checkbox,
		EmptyState,
		Field,
		Fieldset,
		Select,
	} from '$lib/components/ui';

	const { data, form } = $props();

	let editing = $state(null);
	let channels = $state([]);
	let roles = $state([]);

	const categories = $derived(channels.filter((c) => c.type === 'category'));
	const voiceChannels = $derived(channels.filter((c) => c.type === 'voice'));

	/** A blank preset with the same defaults the schema uses. */
	function blankPreset() {
		return {
			id: null,
			name: '',
			enabled: true,
			channel_type: data.channelTypes.voice,
			category_mode: 'own',
			category_name: '',
			parent_id: '',
			default_visibility: 'private',
			allow_visibility_choice: true,
			default_voice_mode: 'open',
			allow_voice_mode_choice: true,
			name_pattern: "{user.name}'s room",
			default_user_limit: '',
			lobby_channel_id: '',
			allow_role_ids: [],
			deny_role_ids: [],
			lifetime_mode: 'idle',
			ttl_minutes: 120,
			idle_minutes: 15,
			grace_minutes: 5,
			extend_minutes: 30,
			max_extensions: 2,
			max_per_user: 1,
			max_per_guild: 25,
			max_renames: 2,
			owner_can: [
				'rename',
				'invite',
				'kick',
				'disconnect',
				'mute',
				'unmute',
				'lock',
				'limit',
				'extend',
				'delete',
			],
			owner_allow: ['VIEW_CHANNEL', 'CONNECT'],
			everyone_deny: ['VIEW_CHANNEL', 'CONNECT'],
		};
	}

	function startCreate() {
		editing = blankPreset();
	}

	function startEdit(preset) {
		editing = {
			...blankPreset(),
			...preset,
			category_mode: preset.category_mode || 'existing',
			category_name: preset.category_name || '',
			parent_id: preset.parent_id || '',
			lobby_channel_id: preset.lobby_channel_id || '',
			default_user_limit: preset.default_user_limit ?? '',
		};
	}

	/** What each owner verb means, shown beside its checkbox. */
	const VERB_LABELS = {
		rename: 'Rename the room',
		invite: 'Invite people',
		kick: 'Remove a member (blocks them from rejoining)',
		disconnect: 'Disconnect a member from voice (they can rejoin)',
		lock: 'Lock and unlock',
		limit: 'Set the user limit',
		transfer: 'Hand the room to someone else',
		extend: 'Extend its lifetime',
		delete: 'Delete the room',
		mute: 'Take a microphone away',
		unmute: 'Hand out a microphone',
	};

	/** READ_MESSAGE_HISTORY → Read message history. */
	function humanize(name) {
		const words = String(name).toLowerCase().replace(/_/g, ' ');
		return words.charAt(0).toUpperCase() + words.slice(1);
	}

	function toggle(list, value) {
		return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
	}

	function roomsFor(presetId) {
		return data.rooms.filter((room) => room.preset_id === presetId).length;
	}

	function channelName(channelId) {
		return channels.find((c) => c.id === channelId)?.name || channelId;
	}

	onMount(async () => {
		try {
			const [channelRes, roleRes] = await Promise.all([
				fetch(`/api/discord/guilds/${data.serverId}/channels`),
				fetch(`/api/discord/guilds/${data.serverId}/roles`),
			]);
			if (channelRes.ok) channels = (await channelRes.json()).channels || [];
			if (roleRes.ok) roles = (await roleRes.json()).roles || [];
		} catch {
			// Pickers fall back to plain id entry; the page still works.
		}
	});

	$effect(() => {
		if (form?.message) {
			toast[form.success ? 'success' : 'error'](form.message);
			if (form.success) editing = null;
		}
	});
</script>

<svelte:head>
	<title>Rooms · {data.guild?.name || 'Server'}</title>
</svelte:head>

<div class="rooms-page app-page">
	<header class="page-header">
		<a href="/admin/{data.serverId}" class="back-link">← Back to dashboard</a>
		<h1>🚪 Member Rooms</h1>
		<p class="page-desc">
			Let members make their own channels with <code>/room create</code>, or by joining a
			lobby. A preset decides who may make one, whether it is public or private, how talking
			works in it, what they can do to it, and when it closes.
		</p>
	</header>

	<section class="presets-section">
		<div class="section-header">
			<h2>Presets</h2>
			<Button onclick={startCreate}>+ New preset</Button>
		</div>

		{#if data.presets.length === 0}
			<EmptyState
				title="No room presets yet"
				body="Add one, then enable the /room command for this server."
			/>
		{:else}
			<div class="preset-list card-grid">
				{#each data.presets as preset (preset.id)}
					<div class="preset-card" class:disabled={!preset.enabled}>
						<div class="preset-head">
							<h3>{preset.name}</h3>
							<Badge>
								{preset.channel_type === data.channelTypes.voice ? 'Voice' : 'Text'}
							</Badge>
							<Badge>{preset.lifetime_mode}</Badge>
							<Badge>{preset.default_visibility || 'private'}</Badge>
							{#if preset.channel_type === data.channelTypes.voice && preset.default_voice_mode && preset.default_voice_mode !== 'open'}
								<Badge>
									{preset.default_voice_mode === 'ptt'
										? 'push to talk'
										: 'listen only'}
								</Badge>
							{/if}
							{#if !preset.enabled}<Badge tone="warning">Disabled</Badge>{/if}
						</div>

						<p class="preset-meta">
							{preset.name_pattern}
							· {roomsFor(preset.id)} open · max {preset.max_per_user} per member
							{#if preset.lobby_channel_id}
								· lobby: {channelName(preset.lobby_channel_id)}
							{/if}
							{#if preset.category_mode === 'own'}
								· own category
							{:else if preset.category_mode === 'per_user'}
								· a category per member
							{:else if preset.parent_id}
								· under {channelName(preset.parent_id)}
							{/if}
						</p>

						<p class="preset-meta">
							{#if preset.allow_role_ids.length === 0}
								Anyone who can use <code>/room</code> may create one.
							{:else}
								Restricted to {preset.allow_role_ids.length} role(s).
							{/if}
						</p>

						<div class="preset-actions">
							<Button variant="secondary" size="sm" onclick={() => startEdit(preset)}>
								Edit
							</Button>
							<form method="POST" action="?/deletePreset" use:enhance>
								<input type="hidden" name="presetId" value={preset.id} />
								<Button variant="danger" size="sm" type="submit">Delete</Button>
							</form>
						</div>
					</div>
				{/each}
			</div>
		{/if}
	</section>

	{#if editing}
		<section class="editor">
			<form
				method="POST"
				action={editing.id ? '?/updatePreset' : '?/createPreset'}
				use:enhance
			>
				<div class="editor-head">
					<h2>{editing.id ? `Edit “${editing.name}”` : 'New preset'}</h2>
					<Switch
						name="enabled"
						bind:checked={editing.enabled}
						label="Enabled"
						description="When off, members cannot make new rooms from this preset."
					/>
				</div>
				{#if editing.id}
					<input type="hidden" name="presetId" value={editing.id} />
				{/if}

				<div class="card-grid fieldsets">
					<Fieldset title="Basics">
						<div class="grid">
							<Field label="Name" name="name" bind:value={editing.name} required />
							<Select
								label="Channel type"
								name="channel_type"
								bind:value={editing.channel_type}
							>
								<option value={data.channelTypes.voice}>Voice</option>
								<option value={data.channelTypes.text}>Text</option>
							</Select>
							<Field
								label="Name pattern"
								name="name_pattern"
								bind:value={editing.name_pattern}
								hint="Variables like {'{user.name}'} are expanded."
							/>
							<Field
								label="Default user limit"
								name="default_user_limit"
								type="number"
								min={0}
								max={99}
								bind:value={editing.default_user_limit}
								hint="0 or blank means no limit."
							/>
						</div>
					</Fieldset>

					<Fieldset title="Where rooms go">
						<div class="grid">
							<Select
								label="Placement"
								name="category_mode"
								bind:value={editing.category_mode}
								hint={editing.category_mode === 'own'
									? 'SpaceBot makes the category on first use and adds another once Discord’s 50-channel cap is hit.'
									: editing.category_mode === 'per_user'
										? 'Each member’s rooms go in a category of their own, removed when their last room closes.'
										: 'Rooms are created under the category you pick.'}
							>
								<option value="own">Its own category, made by SpaceBot</option>
								<option value="per_user">A category for each member</option>
								<option value="existing">A category you already have</option>
							</Select>

							{#if editing.category_mode === 'own'}
								<Field
									label="Category name"
									name="category_name"
									bind:value={editing.category_name}
									placeholder={editing.name || 'Rooms'}
									hint="Blank uses the preset’s own name."
								/>
							{:else if editing.category_mode === 'per_user'}
								<Field
									label="Category name"
									name="category_name"
									bind:value={editing.category_name}
									placeholder={"{user}'s rooms"}
									hint="{'{user}'} becomes the member’s name."
								/>
							{:else}
								<Select
									label="Category"
									name="parent_id"
									bind:value={editing.parent_id}
								>
									<option value="">(none)</option>
									{#each categories as category (category.id)}
										<option value={category.id}>{category.name}</option>
									{/each}
								</Select>
							{/if}

							<Select
								label="Join-to-create lobby"
								name="lobby_channel_id"
								bind:value={editing.lobby_channel_id}
								hint="Joining this channel makes a room and moves the member into it."
							>
								<option value="">(no lobby)</option>
								{#each voiceChannels as channel (channel.id)}
									<option value={channel.id}>{channel.name}</option>
								{/each}
							</Select>
						</div>
					</Fieldset>

					<Fieldset
						title="What a new room is like"
						hint="The default applies to every room. Switch on “Let the member choose” to let whoever creates one pick something else with /room create. A join-to-create lobby has nobody to ask, so it always takes the default."
					>
						<div class="grid">
							<div class="stack">
								<Select
									label="Visibility"
									name="default_visibility"
									bind:value={editing.default_visibility}
								>
									<option value="private"
										>Private — only people the owner invites</option
									>
									<option value="public">Public — anyone can see and join</option>
								</Select>
								<Switch
									name="allow_visibility_choice"
									label="Let the member choose"
									bind:checked={editing.allow_visibility_choice}
								/>
							</div>

							{#if editing.channel_type === data.channelTypes.voice}
								<div class="stack">
									<Select
										label="Voice mode"
										name="default_voice_mode"
										bind:value={editing.default_voice_mode}
										hint={editing.default_voice_mode === 'ptt'
											? 'Denies Use Voice Activity, so Discord requires push-to-talk.'
											: editing.default_voice_mode === 'listen'
												? 'Everyone arrives unable to speak. The owner grants the mic per person with /room unmute.'
												: 'Discord’s normal behaviour.'}
									>
										<option value="open">Open mic</option>
										<option value="ptt"
											>Push to talk — everyone, owner included</option
										>
										<option value="listen"
											>Listen only — the owner hands out the mic</option
										>
									</Select>
									<Switch
										name="allow_voice_mode_choice"
										label="Let the member choose"
										bind:checked={editing.allow_voice_mode_choice}
									/>
								</div>
							{/if}
						</div>
					</Fieldset>

					<Fieldset title="Lifetime">
						<div class="grid">
							<Select
								label="Closes"
								name="lifetime_mode"
								bind:value={editing.lifetime_mode}
								hint={editing.channel_type === data.channelTypes.text
									? 'Text rooms have no occupancy, so idle uses the fixed lifetime.'
									: ''}
							>
								<option value="idle">Idle — closes once empty</option>
								<option value="fixed">Fixed — closes after a set time</option>
								<option value="manual">Manual — never closes on its own</option>
							</Select>
							<Field
								label="Fixed lifetime (minutes)"
								name="ttl_minutes"
								type="number"
								min={1}
								bind:value={editing.ttl_minutes}
							/>
							<Field
								label="Idle window (minutes)"
								name="idle_minutes"
								type="number"
								min={1}
								bind:value={editing.idle_minutes}
							/>
							<Field
								label="Grace window (minutes)"
								name="grace_minutes"
								type="number"
								min={0}
								bind:value={editing.grace_minutes}
								hint="A new room is never closed inside this window."
							/>
							<Field
								label="Extension length (minutes)"
								name="extend_minutes"
								type="number"
								min={1}
								bind:value={editing.extend_minutes}
							/>
							<Field
								label="Max extensions"
								name="max_extensions"
								type="number"
								min={0}
								bind:value={editing.max_extensions}
							/>
						</div>
					</Fieldset>

					<Fieldset title="Limits">
						<div class="grid">
							<Field
								label="Rooms per member"
								name="max_per_user"
								type="number"
								min={1}
								bind:value={editing.max_per_user}
							/>
							<Field
								label="Rooms per server"
								name="max_per_guild"
								type="number"
								min={1}
								bind:value={editing.max_per_guild}
								hint="Discord caps a server at 500 channels and a category at 50."
							/>
							<Field
								label="Renames allowed"
								name="max_renames"
								type="number"
								min={0}
								bind:value={editing.max_renames}
								hint="Discord throttles renames to 2 per 10 minutes per channel."
							/>
						</div>
					</Fieldset>

					<Fieldset
						title="Who may create a room"
						hint="Leave both lists empty to allow anyone who can use the command. A denied role always wins."
					>
						<div class="check-grid">
							{#each roles as item (item.id)}
								<Checkbox
									name="allow_role_ids"
									value={item.id}
									label={item.name}
									checked={editing.allow_role_ids.includes(item.id)}
									onchange={() =>
										(editing.allow_role_ids = toggle(
											editing.allow_role_ids,
											item.id
										))}
								/>
							{/each}
						</div>
					</Fieldset>

					<Fieldset title="Roles that may never create a room">
						<div class="check-grid">
							{#each roles as item (item.id)}
								<Checkbox
									name="deny_role_ids"
									value={item.id}
									label={item.name}
									checked={editing.deny_role_ids.includes(item.id)}
									onchange={() =>
										(editing.deny_role_ids = toggle(
											editing.deny_role_ids,
											item.id
										))}
								/>
							{/each}
						</div>
					</Fieldset>

					<Fieldset
						title="What the creator may do"
						hint="Remove blocks the member from the room for good. Disconnect only drops them from voice, and they can rejoin. Moderators with Manage Channels can always do both."
					>
						<div class="check-grid">
							{#each data.verbs as item (item)}
								<Checkbox
									name="owner_can"
									value={item}
									label={VERB_LABELS[item] ?? item}
									checked={editing.owner_can.includes(item)}
									onchange={() =>
										(editing.owner_can = toggle(editing.owner_can, item))}
								/>
							{/each}
						</div>
					</Fieldset>

					<Fieldset
						title="Permissions granted to the creator"
						hint="Manage Channels is never granted. Every action runs through SpaceBot with an ownership check, so the room can’t be edited or deleted out from under it."
					>
						<div class="check-grid">
							{#each data.permissions as item (item)}
								<Checkbox
									name="owner_allow"
									value={item}
									label={humanize(item)}
									checked={editing.owner_allow.includes(item)}
									onchange={() =>
										(editing.owner_allow = toggle(editing.owner_allow, item))}
								/>
							{/each}
						</div>
					</Fieldset>

					<Fieldset title="Denied to @everyone">
						<div class="check-grid">
							{#each data.permissions as item (item)}
								<Checkbox
									name="everyone_deny"
									value={item}
									label={humanize(item)}
									checked={editing.everyone_deny.includes(item)}
									onchange={() =>
										(editing.everyone_deny = toggle(
											editing.everyone_deny,
											item
										))}
								/>
							{/each}
						</div>
					</Fieldset>
				</div>

				<div class="editor-actions">
					<Button type="submit">Save preset</Button>
					<Button variant="secondary" onclick={() => (editing = null)}>Cancel</Button>
				</div>
			</form>
		</section>
	{/if}

	{#if data.rooms.length > 0}
		<section class="rooms-section">
			<h2>Open rooms ({data.rooms.length})</h2>
			<div class="room-list">
				{#each data.rooms as room (room.channel_id)}
					<div class="room-row">
						<span class="room-name">{room.channel_name || room.channel_id}</span>
						<span class="room-meta">
							owner <code>{room.owner_user_id}</code>
							{#if room.expires_at}· closes {room.expires_at}{/if}
							{#if room.locked}· locked{/if}
						</span>
					</div>
				{/each}
			</div>
		</section>
	{/if}
</div>

<style>
	.page-header {
		margin-bottom: 2rem;
	}

	.back-link {
		display: inline-block;
		color: var(--color-text-muted);
		text-decoration: none;
		margin-bottom: 0.5rem;
		font-size: 0.875rem;
	}

	.back-link:hover {
		color: var(--color-primary);
	}

	.page-header h1 {
		margin: 0 0 0.5rem 0;
		font-size: 1.5rem;
		color: var(--color-text);
	}

	.page-desc {
		max-width: 70ch;
		color: var(--color-text-muted);
		margin: 0;
		font-size: 0.9rem;
	}

	.section-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		margin-bottom: 1rem;
	}

	.section-header h2,
	.editor h2,
	.rooms-section h2 {
		margin: 0;
		font-size: 1.1rem;
		color: var(--color-text);
	}

	.preset-card {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1rem;
	}

	.preset-card.disabled {
		opacity: 0.6;
	}

	.preset-head {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-wrap: wrap;
	}

	.preset-head h3 {
		margin: 0;
		font-size: 1rem;
		color: var(--color-text);
	}

	.preset-meta {
		margin: 0.5rem 0 0 0;
		font-size: 0.85rem;
		color: var(--color-text-muted);
	}

	.preset-actions {
		display: flex;
		gap: 0.5rem;
		margin-top: 0.75rem;
	}

	.editor {
		margin-top: 2rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: 1.25rem;
	}

	.editor-head {
		display: flex;
		align-items: flex-start;
		justify-content: space-between;
		gap: 1rem;
		flex-wrap: wrap;
	}

	/* Each fieldset is its own block; the form just spaces them. */
	.editor form {
		display: flex;
		flex-direction: column;
		gap: 1rem;
		margin-top: 1rem;
	}

	.grid {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
		gap: 1rem;
	}

	.stack {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		min-width: 0;
	}

	/* 220px fits READ_MESSAGE_HISTORY-length names; Checkbox wraps the rest. */
	.check-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
		gap: 0.25rem;
	}

	.editor-actions {
		display: flex;
		gap: 0.5rem;
	}

	.rooms-section {
		margin-top: 2rem;
	}

	.room-list {
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		margin-top: 0.75rem;
	}

	.room-row {
		display: flex;
		justify-content: space-between;
		gap: 1rem;
		flex-wrap: wrap;
		padding: 0.5rem 0.75rem;
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		font-size: 0.85rem;
	}

	.room-name {
		color: var(--color-text);
	}

	.room-meta {
		color: var(--color-text-muted);
	}

	.fieldsets {
		--card-min: 30rem;
	}
	.fieldsets > :global(*) {
		min-width: 0;
		margin: 0;
	}
</style>
