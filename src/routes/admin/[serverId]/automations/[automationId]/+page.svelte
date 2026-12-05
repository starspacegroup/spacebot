<script lang="ts">
	import { page } from '$app/state';
	import AutomationEditor from '$lib/components/automations/AutomationEditor.svelte';
	import { getTranslator } from '$lib/i18n.js';

	let { data, form = $bindable() } = $props();
	const tr = getTranslator();
</script>

<svelte:head>
	<title>{tr('automations.editTitle')}: {data.automation.name} | SpaceBot Admin</title>
</svelte:head>

<AutomationEditor
	{data}
	bind:form
	mode="edit"
	fromTemplate={page.url.searchParams.has('from_template')}
/>
