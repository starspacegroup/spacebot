<script lang="ts">
	import CommandEditor from '$lib/components/command-editor/CommandEditor.svelte';

	// `form` carries the failure payload from the update/delete actions ({ error }).
	const { data, form }: { data: any; form: any } = $props();
</script>

<CommandEditor {data} mode="edit" serverError={form?.error ?? ''} />
