<script lang="ts">
	import AutomationEditor from '$lib/components/automations/AutomationEditor.svelte';
	import { getTranslator } from '$lib/i18n.js';

	let { data, form = $bindable() } = $props();
	const tr = getTranslator();
</script>

<svelte:head>
	<title>{tr('automations.newTitle')} | SpaceBot Admin</title>
</svelte:head>

<AutomationEditor {data} bind:form mode="new" />
