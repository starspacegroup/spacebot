<script lang="ts">
	import { enhance } from '$app/forms';
	import { toast } from '$lib/toast.svelte.js';

	const { data, form } = $props();
	let busy = $state(false);

	$effect(() => {
		if (form?.message) {
			if (form.success) toast.success(form.message);
			else toast.error(form.message);
		}
	});
</script>

<svelte:head>
	<title>Voice chat cleanup · {data.guild?.name || 'Server'}</title>
</svelte:head>

<div class="page app-page">
	<a href="/admin/{data.serverId}/settings" class="back">← Settings</a>
	<h1>🧹 Voice chat cleanup</h1>
	<p class="desc">
		Pick the voice channels whose chat should clear itself per person. When someone leaves one
		of them, the bot deletes the messages that person posted in that channel's chat. Other
		people's messages and pinned messages stay. Off for every channel until you pick it. When
		you pick one, messages from people who are not in it right now are deleted within a few
		minutes. Deleted messages cannot be brought back.
	</p>

	<form
		method="POST"
		action="?/save"
		class="card"
		use:enhance={() => {
			busy = true;
			return async ({ update }) => {
				await update({ reset: false });
				busy = false;
			};
		}}
	>
		{#if data.voiceChannels.length === 0}
			<p class="desc">
				No voice channels found yet. Only channels everyone can see are listed here.
			</p>
		{/if}
		<div class="channels">
			{#each data.voiceChannels as c (c.id)}
				<label class="toggle">
					<input
						type="checkbox"
						name="channel"
						value={c.id}
						checked={data.enabled.includes(c.id)}
					/>
					<span>🔊 {c.name}{c.parent ? ` · ${c.parent}` : ''}</span>
				</label>
			{/each}
		</div>
		<small>
			The bot needs Manage Messages and Read Message History on the channel. Messages from
			before the bot saw the person leave are removed too, up to the latest 500 in the chat.
		</small>
		<button class="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
	</form>
</div>

<style>
	.back {
		display: inline-block;
		margin-bottom: 0.75rem;
	}
	.card {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		padding: 1rem;
		border: 1px solid var(--border-color, #2a323d);
		border-radius: 8px;
	}
	.toggle {
		display: flex;
		gap: 0.5rem;
		align-items: center;
	}
	.desc {
		opacity: 0.8;
	}
	small {
		opacity: 0.7;
	}

	.desc,
	small {
		max-width: 80ch;
	}
	.channels {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(16rem, 100%), 1fr));
		gap: var(--space-3) var(--space-4);
	}
	.card .btn {
		align-self: flex-start;
	}
</style>
