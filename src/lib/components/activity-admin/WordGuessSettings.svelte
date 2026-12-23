<script lang="ts">
	/**
	 * Word Guess settings, inside its card on the Activity admin page. Posts to
	 * `?/saveWordGuess`. The on/off switch is the card's.
	 */
	import { enhance } from '$app/forms';
	import type { GameSettingsProps } from './game-settings.js';
	import Switch from '$lib/components/Switch.svelte';

	const { data, keepValues }: GameSettingsProps = $props();
</script>

<p class="sb-note">
	By default the whole channel sees every guess and its hints, so people can guess as a team. Turn
	on private guesses and each player sees only their own guesses and hints. A game keeps the
	choice it started with.
</p>
<form method="POST" action="?/saveWordGuess" use:enhance={keepValues} class="sb-settings-form">
	<div class="switch-row">
		<Switch
			name="defaultPrivate"
			checked={data.wordGuess.defaultPrivate}
			label="Private guesses by default"
			description="Only the guesser sees a guess and its hints. The winner and the word are still announced."
		/>
	</div>
	<div class="switch-row">
		<Switch
			name="setterCanChoose"
			checked={data.wordGuess.setterCanChoose}
			label="Let whoever sets the word choose"
			description="The form for a new word asks: private guesses, yes or no. Blank uses the default above."
		/>
	</div>
	<div class="actions">
		<button type="submit" class="sb-btn-primary">Save Word Guess settings</button>
	</div>
</form>
