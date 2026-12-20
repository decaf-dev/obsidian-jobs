<script lang="ts">
	import type { JobService } from "../obsidian/job-service";
	import type { JobStore } from "./store.svelte";

	interface Props {
		service: JobService;
		store: JobStore;
	}

	let { service, store }: Props = $props();

	// What the last scan could read, even when it could not read every folder:
	// picking scripts outside an unreadable folder is how the scan gets past it.
	const scripts = $derived(store.pickable ?? []);
	// A script already on the list has nothing left to choose.
	const choices = $derived(scripts.filter((fileName) => !store.includedFiles.includes(fileName)));
	const prompt = $derived(
		scripts.length === 0
			? "No scripts found"
			: choices.length === 0
				? "No more scripts"
				: "Add a script…"
	);

	function onPick(event: Event) {
		const select = event.currentTarget as HTMLSelectElement;
		const fileName = select.value;
		// Back to the prompt straight away. The control adds to a list rather
		// than holding a value, and the script picked is about to leave its
		// options.
		select.value = "";
		if (fileName !== "") void service.includeFile(fileName);
	}
</script>

<select
	class="dropdown jobs-include-picker"
	aria-label="Add a script to Include files"
	disabled={choices.length === 0}
	onchange={onPick}
>
	<option value="">{prompt}</option>
	{#each choices as fileName (fileName)}
		<option value={fileName}>{fileName}</option>
	{/each}
</select>

<style>
	/* A script several folders down would otherwise stretch the control column
	   across the row and squeeze the description beside it. */
	.jobs-include-picker {
		max-width: 240px;
	}
</style>
