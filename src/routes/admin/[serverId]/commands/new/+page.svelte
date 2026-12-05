<script lang="ts">
	import CommandEditor from '$lib/components/command-editor/CommandEditor.svelte';

	// `form` carries the failure payload from the create action ({ error, values }).
	const { data, form }: { data: any; form: any } = $props();
</script>

<CommandEditor {data} mode="create" serverError={form?.error ?? ''} />
