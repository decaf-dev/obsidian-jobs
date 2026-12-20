<script lang="ts">
	import { flip } from "svelte/animate";
	import type { JobService } from "../obsidian/job-service";
	import DiagnosticsPanel from "./DiagnosticsPanel.svelte";
	import ExecutableBanner from "./ExecutableBanner.svelte";
	import JobRow from "./JobRow.svelte";
	import type { JobStore } from "./store.svelte";

	interface Props {
		service: JobService;
		store: JobStore;
	}

	let { service, store }: Props = $props();
	const folder = $derived(service.getPaths()?.folder ?? null);

	// Drag state is local, and the service is called once on drop, so a
	// half-finished gesture never reaches settings.
	let draggingId = $state<string | null>(null);
	let overIndex = $state<number | null>(null);
	const fromIndex = $derived(store.views.findIndex((view) => view.job.id === draggingId));

	/**
	 * Which side of the hovered card the drop line goes on.
	 *
	 * `moveJob` inserts at the target index *after* lifting the job out, so a
	 * card dragged downwards lands below the one it is over and a card dragged
	 * upwards lands above it. Drawing the line on one fixed side would promise
	 * the wrong position for half the drags.
	 */
	function lineSide(index: number): "above" | "below" | null {
		if (draggingId === null || overIndex !== index || fromIndex === -1) return null;
		if (fromIndex > index) return "above";
		if (fromIndex < index) return "below";
		return null;
	}

	function move(id: string, toIndex: number) {
		void service.moveJob(id, toIndex);
	}

	function drop() {
		if (draggingId !== null && overIndex !== null) move(draggingId, overIndex);
		release();
	}

	function release() {
		draggingId = null;
		overIndex = null;
	}
</script>

<div class="jobs-job-list">
	<DiagnosticsPanel diagnostics={store.diagnostics} />
	<ExecutableBanner {service} views={store.views} />

	{#if store.views.length === 0}
		<div class="jobs-empty">
			{#if store.includedFiles.length > 0}
				<!-- The list is only empty with scripts picked when none of the
				     picked ones is on disk, and putting another script in the
				     folder would not change that. -->
				<p>None of the included scripts were found.</p>
				<p class="jobs-empty-hint">
					Include files, under Jobs folder below, lists scripts that are no longer in
					the jobs folder. Pick others there, or take them all off the list to include
					every script.
				</p>
			{:else}
				<p>No scripts yet.</p>
				<p class="jobs-empty-hint">
					Put a shell script in the jobs folder, or any folder inside it, and it will
					show up here, disabled until you give it a schedule and turn it on.
				</p>
			{/if}
			{#if folder}
				<code>{folder}</code>
			{/if}
		</div>
	{:else}
		<div class="jobs-jobs" role="list">
			{#each store.views as view, index (view.job.id)}
				<!-- The slot is the drop target, not the card: it also covers the
				     gap above the card, so there is no dead strip between rows. -->
				<div
					class="jobs-job-slot"
					role="listitem"
					animate:flip={{ duration: 180 }}
					ondragover={(event) => {
						// The drop never fires without this.
						event.preventDefault();
						overIndex = index;
					}}
					ondrop={(event) => {
						event.preventDefault();
						drop();
					}}
				>
					{#if lineSide(index) === "above"}
						<div class="jobs-drop-line jobs-drop-line-above"></div>
					{/if}
					<JobRow
						{view}
						{service}
						{index}
						blocked={store.blocked}
						count={store.views.length}
						dragging={draggingId === view.job.id}
						onGrab={() => (draggingId = view.job.id)}
						onRelease={release}
						onMove={(toIndex) => move(view.job.id, toIndex)}
					/>
					{#if lineSide(index) === "below"}
						<div class="jobs-drop-line jobs-drop-line-below"></div>
					{/if}
				</div>
			{/each}
		</div>
	{/if}
</div>

<style>
	/* The job cards are outlined panels in their own right, so stacking them
	   inside the settings group's panel reads as a box inside a box. The group
	   is given a class of its own in the settings tab purely so its panel and
	   the padding can be taken back off here, leaving the cards sitting on the
	   pane and starting at the same edge as every other section. */
	:global(.jobs-scripts-group .setting-items),
	:global(.setting-items.jobs-scripts-group) {
		background-color: transparent;
		border: none;
		border-radius: 0;
		padding: 0;
	}

	/* The row inside the panel carries padding of its own on top of the
	   panel's, which would otherwise inset the cards from the sections below
	   them. */
	:global(.jobs-scripts-group .setting-item) {
		padding: 0;
		background-color: transparent;
		border: none;
	}

	.jobs-job-list {
		display: flex;
		flex-direction: column;
		gap: 10px;
		width: 100%;
	}

	.jobs-jobs {
		display: flex;
		flex-direction: column;
		gap: 10px;
	}

	/* The slot exists so the drop line can sit above its card without the
	   flex gap opening up around it. */
	.jobs-job-slot {
		position: relative;
	}

	/* Centred in the 10px gap between cards, so it reads as belonging to
	   neither and pointing at the space the card will drop into. */
	.jobs-drop-line {
		position: absolute;
		left: 0;
		right: 0;
		height: 2px;
		border-radius: 1px;
		background: var(--text-accent);
		pointer-events: none;
	}

	.jobs-drop-line-above {
		top: -6px;
	}

	.jobs-drop-line-below {
		bottom: -6px;
	}

	.jobs-empty {
		border: 1px dashed var(--background-modifier-border);
		border-radius: var(--radius-m);
		padding: 16px;
		text-align: center;
		color: var(--text-muted);
	}

	.jobs-empty p {
		margin: 0 0 4px;
	}

	.jobs-empty-hint {
		font-size: var(--font-ui-smaller);
	}

	.jobs-empty code {
		font-size: var(--font-ui-smaller);
		overflow-wrap: anywhere;
	}
</style>
