<script lang="ts">
	import type { JobService } from "../obsidian/job-service";
	import type { JobStore } from "./store.svelte";

	interface Props {
		service: JobService;
		store: JobStore;
	}

	let { service, store }: Props = $props();

	// Null until a scan has read the folder. Nothing is called missing before
	// then: every entry would be, for as long as the first scan takes.
	const found = $derived(store.scripts === null ? null : new Set(store.scripts));

	// Taking the last entry off empties the list, and an empty list includes
	// every script, this one too. The control says so rather than promise the
	// opposite.
	function removeLabel(fileName: string): string {
		if (store.includedFiles.length === 1) {
			return `Remove ${fileName}, the last entry. Every script in the jobs folder becomes a job again.`;
		}
		return `Remove ${fileName} from Include files`;
	}
</script>

{#if store.includedFiles.length > 0}
	<ul class="jobs-include">
		{#each store.includedFiles as fileName (fileName)}
			<li>
				<span class="jobs-include-path">{fileName}</span>
				{#if found !== null && !found.has(fileName)}
					<span class="jobs-include-missing">Not in the jobs folder</span>
				{/if}
				<button
					type="button"
					class="clickable-icon jobs-include-remove"
					aria-label={removeLabel(fileName)}
					title={removeLabel(fileName)}
					onclick={() => void service.excludeFile(fileName)}
				>
					<svg
						xmlns="http://www.w3.org/2000/svg"
						width="14"
						height="14"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="2"
						stroke-linecap="round"
						stroke-linejoin="round"
						aria-hidden="true"
					>
						<path d="M18 6 6 18" />
						<path d="m6 6 12 12" />
					</svg>
				</button>
			</li>
		{/each}
	</ul>
{/if}

<style>
	.jobs-include {
		margin: 8px 0 0;
		padding: 0;
		list-style: none;
		display: flex;
		flex-direction: column;
		gap: 2px;
	}

	.jobs-include li {
		display: flex;
		align-items: center;
		gap: 8px;
	}

	.jobs-include-path {
		font-family: var(--font-monospace);
		font-size: var(--font-ui-smaller);
		color: var(--text-normal);
		overflow-wrap: anywhere;
	}

	.jobs-include-missing {
		font-size: var(--font-ui-smaller);
		color: var(--text-error);
		white-space: nowrap;
	}

	/* Obsidian sizes a clickable icon for a toolbar; in a line of text it has
	   to come down to the line's height or every row grows to fit it. */
	.jobs-include-remove {
		flex-shrink: 0;
		padding: 2px;
	}
</style>
