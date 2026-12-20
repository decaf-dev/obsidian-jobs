<script lang="ts">
	import { Menu } from "obsidian";
	import type { MenuItem } from "obsidian";
	import type { JobService, JobView, RunHandle } from "../obsidian/job-service";
	import SchedulePicker from "./SchedulePicker.svelte";
	import { formatLastRun } from "./store.svelte";

	interface Props {
		view: JobView;
		service: JobService;
		blocked: boolean;
		index: number;
		count: number;
		dragging: boolean;
		onGrab: () => void;
		onRelease: () => void;
		onMove: (toIndex: number) => void;
	}

	let {
		view,
		service,
		blocked,
		index,
		count,
		dragging,
		onGrab,
		onRelease,
		onMove,
	}: Props = $props();

	let card: HTMLDivElement;
	// Cleared by Svelte when the row goes away.
	let menuButton: HTMLButtonElement | undefined;
	/** Set while the menu is being put together, so a double click opens one. */
	let openingMenu = false;

	const job = $derived(view.job);
	// Job ids are slug-safe, so they make usable element ids.
	const nameId = $derived(`jobs-name-${job.id}`);
	const scheduleId = $derived(`jobs-schedule-${job.id}`);
	const errors = $derived(view.diagnostics.filter((d) => d.level === "error"));
	const warnings = $derived(view.diagnostics.filter((d) => d.level === "warning"));
	// A manual job is never handed to launchd, so there is nothing to switch
	// on or off, and nothing that can fail to be scheduled.
	const manual = $derived(job.schedule.kind === "manual");
	// Only at login and Manual already say when they run, so neither has a
	// separate at-login switch.
	const offersRunAtLogin = $derived(job.schedule.kind !== "login" && !manual);
	const canEnable = $derived(!blocked && errors.length === 0);
	// A job that develops a problem after it was turned on must still be
	// switchable off, so the guard covers turning one on and nothing else.
	const toggleDisabled = $derived(!job.enabled && !canEnable);
	const toggleTitle = $derived(
		toggleDisabled
			? "Fix the problems below first"
			: job.enabled
				? "Stop scheduling this job"
				: "Schedule this job"
	);

	/**
	 * Gives a checked menu item the state a screen reader announces. In
	 * Obsidian's own menus `setChecked` only draws a check mark; native menus
	 * get a real checkbox and never show this element. `dom` is not in
	 * Obsidian's types, so it is left alone if it is ever missing.
	 */
	function markCheckable(item: MenuItem, checked: boolean) {
		const dom: unknown = (item as unknown as { dom?: unknown }).dom;
		if (!(dom instanceof HTMLElement)) return;
		dom.setAttribute("role", "menuitemcheckbox");
		dom.setAttribute("aria-checked", String(checked));
	}

	/**
	 * Built on each open rather than kept, because whether Kill process is
	 * offered depends on a run launchd may have started since the row was
	 * last drawn, which only the job's lock can say.
	 */
	async function openMenu() {
		if (openingMenu || menuButton === undefined) return;
		const opener = menuButton;
		openingMenu = true;
		let run: RunHandle | null = null;
		try {
			run = await service.findRun(job.id);
		} finally {
			openingMenu = false;
		}
		// The lookup can take a moment. The settings may have closed, or the
		// job gone from the list, in the meantime.
		if (!opener.isConnected) return;
		const running = view.running || run !== null;
		// The run shown is the run stopped: a menu left open while it finishes
		// and another starts must not stop the newer one.
		const shown = run;

		const menu = new Menu();
		menu.addItem((item) =>
			item
				.setTitle(running ? "Running..." : "Run now")
				.setIcon("play")
				.setDisabled(running || job.missing)
				.onClick(() => void service.runNow(job.id))
		);
		if (running) {
			// Offered disabled for a run that cannot be confirmed yet, such as
			// one Run now has only just started, rather than offered and then
			// refused.
			menu.addItem((item) =>
				item
					.setTitle("Kill process")
					.setIcon("square")
					.setWarning(true)
					.setDisabled(shown === null)
					.onClick(() => {
						if (shown !== null) void service.killJob(job.id, shown);
					})
			);
		}
		if (offersRunAtLogin) {
			menu.addSeparator();
			menu.addItem((item) => {
				item
					.setTitle("Also run at login")
					.setIcon("log-in")
					.setChecked(job.runAtLogin)
					.setDisabled(job.missing)
					.onClick(() => void service.updateJob(job.id, { runAtLogin: !job.runAtLogin }));
				markCheckable(item, job.runAtLogin);
			});
		}
		menu.addSeparator();
		menu.addItem((item) =>
			item
				.setTitle("View logs")
				.setIcon("file-text")
				.onClick(() => void service.openLog(job.id))
		);
		menu.addItem((item) =>
			item
				.setTitle("View script")
				.setIcon("folder-open")
				.setDisabled(job.missing)
				.onClick(() => void service.revealScript(job.id))
		);

		// Placed under the button rather than at the pointer, so it opens in
		// the same place from the keyboard as from a click.
		const rect = opener.getBoundingClientRect();
		menu.showAtPosition({ x: rect.right, y: rect.bottom + 4, left: true }, opener.ownerDocument);
	}

	function onRename(event: Event) {
		const name = (event.currentTarget as HTMLInputElement).value.trim();
		if (name !== "" && name !== job.name) void service.updateJob(job.id, { name });
	}

	function onDragStart(event: DragEvent) {
		// Without a payload Firefox refuses to start the drag at all. The id is
		// not read back: the list already knows which row was grabbed.
		event.dataTransfer?.setData("text/plain", job.id);
		if (event.dataTransfer !== null) event.dataTransfer.effectAllowed = "move";
		// Dragging the handle would otherwise show the handle alone. The card
		// is what the user is moving, so the card is what should follow.
		event.dataTransfer?.setDragImage(card, 24, 24);
		onGrab();
	}

	// Arrow keys on the focused handle do the same job as a drag. The each block
	// is keyed, so the button moves with its card and keeps focus.
	function onGripKeydown(event: KeyboardEvent) {
		const delta = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
		if (delta === 0) return;
		event.preventDefault();
		onMove(index + delta);
	}
</script>

<div bind:this={card} class="jobs-job" class:jobs-job-dragging={dragging}>
	<button
		type="button"
		class="jobs-grip"
		draggable="true"
		aria-label="Reorder {job.name}, {index + 1} of {count}"
		title="Drag to reorder, or use the arrow keys"
		ondragstart={onDragStart}
		ondragend={onRelease}
		onkeydown={onGripKeydown}
	>
		<svg
			xmlns="http://www.w3.org/2000/svg"
			width="14"
			height="14"
			viewBox="0 0 24 24"
			fill="currentColor"
			stroke="none"
			aria-hidden="true"
		>
			<circle cx="9" cy="5" r="1.6" />
			<circle cx="9" cy="12" r="1.6" />
			<circle cx="9" cy="19" r="1.6" />
			<circle cx="15" cy="5" r="1.6" />
			<circle cx="15" cy="12" r="1.6" />
			<circle cx="15" cy="19" r="1.6" />
		</svg>
	</button>

	<div class="jobs-job-body">
		<div class="jobs-job-fields">
			<div class="jobs-field">
				<label class="jobs-field-label" for={nameId}>Name</label>
				<input
					id={nameId}
					type="text"
					class="jobs-job-name"
					value={job.name}
					onblur={onRename}
					onkeydown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
				/>
				<span class="jobs-field-note">{job.fileName}</span>
			</div>

			<div class="jobs-field">
				<label class="jobs-field-label" for={scheduleId}>Schedule</label>
				<SchedulePicker
					id={scheduleId}
					value={job.schedule}
					disabled={job.missing}
					onCommit={(schedule) => void service.updateJob(job.id, { schedule })}
				/>
			</div>
		</div>

		<div class="jobs-job-footer">
			<div class="jobs-job-status">
				{#if view.running}
					<span>Running...</span>
				{:else if view.status}
					<span class:jobs-error={view.status.stopped || view.status.exitCode !== 0}>
						Last run {formatLastRun(view.status.ranAt)}
						{view.status.stopped
							? "was stopped"
							: view.status.exitCode === 0
								? "succeeded"
								: `failed with exit code ${view.status.exitCode}`}
					</span>
				{:else}
					<span>Has not run yet.</span>
				{/if}
				{#if job.enabled && !manual && !view.scheduled}
					<span class="jobs-error">Not scheduled.</span>
				{/if}
			</div>

			<div class="jobs-job-controls">
				{#if !manual}
					<!-- Obsidian's own toggle, hand-rolled rather than mounted through
					     ToggleComponent: the classes are all its stylesheet needs, and
					     a real checkbox keeps the keyboard and label behaviour the API
					     would otherwise have to re-implement. The label has to wrap the
					     switch, because the input inside it is transparent and covers
					     only the left edge. -->
					<label class="jobs-toggle" title={toggleTitle}>
						<span
							class="checkbox-container"
							class:is-enabled={job.enabled}
							class:is-disabled={toggleDisabled}
						>
							<input
								type="checkbox"
								aria-label="Enabled"
								checked={job.enabled}
								disabled={toggleDisabled}
								onchange={(e) =>
									void service.updateJob(job.id, {
										enabled: (e.currentTarget as HTMLInputElement).checked,
									})}
							/>
						</span>
					</label>
				{/if}

				<div class="jobs-job-buttons">
					{#if job.missing}
						<!-- Only offered for a script the scan cannot see. A script that
						     is gone is removed by the next scan on its own, so this is
						     for a job read from data.json while the folder cannot be
						     scanned, where only the user can say whether it should go. -->
						<button
							type="button"
							class="jobs-remove"
							title="Forget this job. Its script is not in the jobs folder's scan."
							onclick={() => void service.removeJob(job.id)}>Remove</button
						>
					{/if}

					<button
						bind:this={menuButton}
						type="button"
						class="jobs-menu"
						aria-label="Actions for {job.name}"
						aria-haspopup="menu"
						title="Run, stop, logs and more"
						onclick={() => void openMenu()}
					>
						<svg
							xmlns="http://www.w3.org/2000/svg"
							width="20"
							height="20"
							viewBox="0 0 24 24"
							fill="currentColor"
							stroke="none"
							aria-hidden="true"
						>
							<circle cx="12" cy="5" r="1.8" />
							<circle cx="12" cy="12" r="1.8" />
							<circle cx="12" cy="19" r="1.8" />
						</svg>
					</button>
				</div>
			</div>
		</div>

		{#each errors as diagnostic (diagnostic.message)}
			<div class="jobs-diagnostic jobs-error">
				<span>{diagnostic.message}</span>
				{#if diagnostic.detail}<div class="jobs-detail">{diagnostic.detail}</div>{/if}
			</div>
		{/each}

		{#each warnings as diagnostic (diagnostic.message)}
			<div class="jobs-diagnostic jobs-warning">
				<span>{diagnostic.message}</span>
				{#if diagnostic.detail}<div class="jobs-detail">{diagnostic.detail}</div>{/if}
			</div>
		{/each}
	</div>
</div>

<style>
	/* The grip owns a column of its own rather than sitting inside the card
	   body, so it stays put however tall the diagnostics below make the row. */
	.jobs-job {
		border: 1px solid var(--background-modifier-border);
		border-radius: var(--radius-m);
		background: var(--background-secondary);
		padding: 16px;
		display: grid;
		grid-template-columns: auto minmax(0, 1fr);
		gap: 12px;
	}

	.jobs-job-body {
		display: flex;
		flex-direction: column;
		gap: 10px;
		min-width: 0;
	}

	/* The card being dragged is dimmed rather than hidden: taking it out of
	   the flow would make the list jump under the pointer. */
	.jobs-job-dragging {
		opacity: 0.4;
	}

	/* Obsidian styles bare buttons, so the chrome has to come back off. */
	.jobs-grip {
		align-self: stretch;
		display: flex;
		align-items: center;
		justify-content: center;
		width: 22px;
		padding: 0;
		border: none;
		box-shadow: none;
		background: transparent;
		border-radius: var(--radius-s);
		color: var(--text-faint);
		cursor: grab;
	}

	.jobs-grip:hover {
		color: var(--text-muted);
		background: var(--background-modifier-hover);
	}

	.jobs-grip:active {
		cursor: grabbing;
	}

	.jobs-job-fields {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
		gap: 22px;
	}

	@media (max-width: 720px) {
		.jobs-job-fields {
			grid-template-columns: 1fr;
		}
	}

	.jobs-field {
		display: flex;
		flex-direction: column;
		gap: 4px;
		min-width: 0;
	}

	.jobs-field-label {
		font-size: var(--font-ui-smaller);
		font-weight: var(--font-medium);
		color: var(--text-muted);
	}

	/* Deliberately not a <code> element: Obsidian's code styling would make
	   this larger and darker than the schedule's note sitting beside it. */
	.jobs-field-note {
		font-family: var(--font-monospace);
		font-size: var(--font-ui-smaller);
		color: var(--text-muted);
		overflow-wrap: anywhere;
	}

	.jobs-job-name {
		width: 100%;
		font-weight: var(--font-semibold);
	}

	/* The fields and the action bar are separate concerns, so a rule divides
	   them rather than relying on whitespace alone. The body's own gap is all
	   the space the rule gets above it, and the padding below matches it, so
	   the rule sits evenly between the two halves. */
	.jobs-job-footer {
		display: flex;
		flex-direction: column;
		gap: 12px;
		padding-top: 10px;
		border-top: 1px solid var(--background-modifier-border);
	}

	.jobs-job-controls {
		display: flex;
		align-items: center;
		gap: 12px;
		flex-wrap: wrap;
	}

	/* Pinned right whether or not the row wraps onto its own line. */
	.jobs-job-buttons {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: 8px;
		flex-wrap: wrap;
		margin-left: auto;
	}

	.jobs-job-status {
		display: flex;
		gap: 8px;
		flex-wrap: wrap;
		font-size: var(--font-ui-smaller);
		color: var(--text-muted);
	}

	.jobs-toggle {
		display: flex;
		align-items: center;
	}

	/* Focus lands on the transparent checkbox, so the ring it would draw is
	   invisible. Obsidian puts the same outline on the switch itself, which is
	   the part that can actually be seen. */
	.jobs-toggle .checkbox-container:has(input:focus-visible) {
		outline: var(--toggle-s-border-width) solid var(--background-modifier-border-focus);
	}

	/* Keeps Obsidian's own button chrome, so it reads as a button like any
	   other in the settings. Only the icon's colour is pinned, since a bare
	   SVG would otherwise take whatever the button's text colour happens to be. */
	.jobs-menu {
		color: var(--text-normal);
	}

	.jobs-remove {
		color: var(--text-error);
	}

	.jobs-diagnostic {
		font-size: var(--font-ui-smaller);
		display: flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
	}

	.jobs-detail {
		flex-basis: 100%;
		color: var(--text-muted);
	}

	.jobs-error {
		color: var(--text-error);
	}

	.jobs-warning {
		color: var(--text-warning);
	}
</style>
