<script lang="ts">
	import {
		HOUR_STEPS,
		MINUTE_STEPS,
		describeSchedule,
		formatTime,
		parseTime,
		withKind,
	} from "../obsidian/schedule";
	import type { Schedule, ScheduleKind } from "../obsidian/schedule";

	interface Props {
		/** Ties the first dropdown to the caller's visible label. */
		id: string;
		value: Schedule;
		runAtLogin: boolean;
		disabled?: boolean;
		onCommit: (schedule: Schedule) => void;
		onRunAtLogin: (runAtLogin: boolean) => void;
	}

	let { id, value, runAtLogin, disabled = false, onCommit, onRunAtLogin }: Props = $props();

	interface Choice {
		/** The option's value: a kind, with its interval where it has one. */
		key: string;
		label: string;
		kind: ScheduleKind;
		every?: number;
	}

	// One list answers "how often?" in one step. Asking for the unit first and
	// the number second reads as the same question twice. The choices are in
	// runs, which the menu separates: minutes, hours, the calendar, and last
	// the one that is no schedule at all.
	const MINUTE_CHOICES: readonly Choice[] = MINUTE_STEPS.map((every) => ({
		key: `minutes:${every}`,
		label: `Every ${every} minutes`,
		kind: "minutes",
		every,
	}));

	const HOUR_CHOICES: readonly Choice[] = HOUR_STEPS.map((every) => ({
		key: `hours:${every}`,
		label: every === 1 ? "Every hour" : `Every ${every} hours`,
		kind: "hours",
		every,
	}));

	const CALENDAR_CHOICES: readonly Choice[] = [
		{ key: "daily", label: "Every day", kind: "daily" },
		{ key: "weekly", label: "Every week", kind: "weekly" },
		{ key: "monthly", label: "Every month", kind: "monthly" },
		{ key: "login", label: "Only at login", kind: "login" },
	];

	const MANUAL_CHOICE: Choice = { key: "manual", label: "Manual", kind: "manual" };

	const CHOICES = [...MINUTE_CHOICES, ...HOUR_CHOICES, ...CALENDAR_CHOICES, MANUAL_CHOICE];

	const choiceKey = $derived(
		value.kind === "minutes" || value.kind === "hours" ? `${value.kind}:${value.every}` : value.kind
	);

	// Sunday is 0 for launchd, and the row is laid out in that order.
	const DAYS: readonly { short: string; name: string }[] = [
		{ short: "Su", name: "Sunday" },
		{ short: "Mo", name: "Monday" },
		{ short: "Tu", name: "Tuesday" },
		{ short: "We", name: "Wednesday" },
		{ short: "Th", name: "Thursday" },
		{ short: "Fr", name: "Friday" },
		{ short: "Sa", name: "Saturday" },
	];

	const MONTH_DAYS = Array.from({ length: 31 }, (_, index) => index + 1);

	// Every control commits a whole, valid schedule the moment it changes, so
	// there is no draft to keep and nothing half-finished can reach launchd.
	// The last line under the controls: everything chosen above, in words.
	const note = $derived.by(() => {
		const login =
			runAtLogin && value.kind !== "login" && value.kind !== "manual" ? ", and each time you log in" : "";
		const when = `${describeSchedule(value)}${login}`;
		return value.kind === "monthly" && value.day > 28
			? `${when}. Months that are too short are skipped.`
			: when;
	});

	function selected(event: Event): string {
		return (event.currentTarget as HTMLSelectElement).value;
	}

	function onChoice(event: Event) {
		const choice = CHOICES.find((entry) => entry.key === selected(event));
		if (choice === undefined) return;
		if (choice.kind === "minutes" || choice.kind === "hours") {
			onCommit({ kind: choice.kind, every: choice.every ?? 1 });
			return;
		}
		// Moving between day, week and month keeps the time already chosen.
		if (choice.kind !== value.kind) onCommit(withKind(value, choice.kind));
	}

	function onTime(event: Event) {
		if (value.kind !== "daily" && value.kind !== "weekly" && value.kind !== "monthly") return;
		// An emptied field is not a time. The saved one stays, and is put back
		// in the field: left blank, it would disagree with the line below and
		// with what launchd runs.
		const input = event.currentTarget as HTMLInputElement;
		const time = parseTime(input.value);
		if (time === null) input.value = formatTime(value.hour, value.minute);
		else onCommit({ ...value, ...time });
	}

	function onDay(event: Event) {
		if (value.kind !== "monthly") return;
		onCommit({ ...value, day: Number(selected(event)) });
	}

	function toggleWeekday(day: number) {
		if (value.kind !== "weekly") return;
		const weekdays = value.weekdays.includes(day)
			? value.weekdays.filter((entry) => entry !== day)
			: [...value.weekdays, day].sort((a, b) => a - b);
		// A week with no days in it never runs, which is what the enable
		// toggle is for, so the last day cannot be switched off.
		if (weekdays.length === 0) return;
		onCommit({ ...value, weekdays });
	}
</script>

<div class="jobs-schedule">
	<select {id} class="dropdown jobs-schedule-select" {disabled} value={choiceKey} onchange={onChoice}>
		{#each MINUTE_CHOICES as choice (choice.key)}
			<option value={choice.key}>{choice.label}</option>
		{/each}
		<hr />
		{#each HOUR_CHOICES as choice (choice.key)}
			<option value={choice.key}>{choice.label}</option>
		{/each}
		<hr />
		{#each CALENDAR_CHOICES as choice (choice.key)}
			<option value={choice.key}>{choice.label}</option>
		{/each}
		<hr />
		<option value={MANUAL_CHOICE.key}>{MANUAL_CHOICE.label}</option>
	</select>

	{#if value.kind === "daily" || value.kind === "weekly" || value.kind === "monthly"}
		{#if value.kind === "weekly"}
			<div class="jobs-schedule-days" role="group" aria-label="Days of the week">
				{#each DAYS as day, index (day.name)}
					<button
						type="button"
						class="jobs-schedule-day"
						class:is-active={value.weekdays.includes(index)}
						aria-pressed={value.weekdays.includes(index)}
						aria-label={day.name}
						title={day.name}
						{disabled}
						onclick={() => toggleWeekday(index)}
					>
						{day.short}
					</button>
				{/each}
			</div>
		{/if}

		<div class="jobs-schedule-row">
			{#if value.kind === "monthly"}
				<span class="jobs-schedule-pair">
					<span>on day</span>
					<select
						class="dropdown"
						aria-label="Day of the month"
						{disabled}
						value={String(value.day)}
						onchange={onDay}
					>
						{#each MONTH_DAYS as day (day)}
							<option value={String(day)}>{day}</option>
						{/each}
					</select>
				</span>
			{/if}
			<span class="jobs-schedule-pair">
				<span>at</span>
				<input
					type="time"
					class="jobs-schedule-time"
					aria-label="Time of day"
					{disabled}
					value={formatTime(value.hour, value.minute)}
					onchange={onTime}
				/>
			</span>
		</div>
	{/if}

	<!-- With the other controls, above the line that sums them up. Below it,
	     the checkbox read as an afterthought to the description. A manual job
	     has no agent for launchd to start at login, so it has no checkbox. -->
	{#if value.kind !== "login" && value.kind !== "manual"}
		<label class="jobs-schedule-login">
			<input
				type="checkbox"
				checked={runAtLogin}
				{disabled}
				onchange={(event) => onRunAtLogin((event.currentTarget as HTMLInputElement).checked)}
			/>
			Also run at login
		</label>
	{/if}

	<div class="jobs-schedule-note">{note}</div>
</div>

<style>
	/* Matches the gap the surrounding field uses between control and note. */
	.jobs-schedule {
		display: flex;
		flex-direction: column;
		gap: 6px;
		min-width: 0;
	}

	/*
	 * On macOS, Obsidian right-aligns dropdown labels inside the settings
	 * modal (.mod-macos:not(.is-mobile) .mod-settings sets
	 * --dropdown-text-align: end), which suits the narrow control column of an
	 * ordinary setting row but leaves this full-width field's label stranded
	 * away from the controls stacked beneath it. .dropdown resolves its
	 * text-align through that variable, so redeclaring it here is the whole
	 * fix: a value set on the element beats the one inherited from the modal.
	 */
	.jobs-schedule-select {
		width: 100%;
		--dropdown-text-align: start;
	}

	.jobs-schedule-row {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
		font-size: var(--font-ui-small);
		color: var(--text-muted);
	}

	.jobs-schedule-row .dropdown {
		--dropdown-text-align: start;
	}

	/* A label and its control wrap together, so a narrow column never leaves
	   "at" on one line and the time on the next. */
	.jobs-schedule-pair {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		white-space: nowrap;
	}

	/* Obsidian styles text inputs but not time inputs, which are otherwise
	   left with the browser's own black outline. These are its input values. */
	.jobs-schedule-time {
		height: var(--input-height);
		padding: var(--size-4-1) var(--size-4-2);
		border: var(--input-border-width) solid var(--background-modifier-border);
		border-radius: var(--input-radius);
		background: var(--background-modifier-form-field);
		color: var(--text-normal);
		font-family: inherit;
		font-size: var(--font-ui-small);
		font-variant-numeric: tabular-nums;
	}

	.jobs-schedule-time:focus {
		border-color: var(--background-modifier-border-focus);
		outline: none;
	}

	/* Seven equal columns, so the week always sits on one row however narrow
	   the card gets. */
	.jobs-schedule-days {
		display: grid;
		grid-template-columns: repeat(7, minmax(0, 1fr));
		gap: 4px;
	}

	/* Obsidian styles bare buttons as full-size controls; these are chips. */
	.jobs-schedule-day {
		min-width: 0;
		height: 28px;
		padding: 0;
		font-size: var(--font-ui-smaller);
		box-shadow: none;
		border: 1px solid var(--background-modifier-border);
		background: var(--background-primary);
		color: var(--text-muted);
	}

	.jobs-schedule-day.is-active {
		border-color: var(--interactive-accent);
		background: var(--interactive-accent);
		color: var(--text-on-accent);
	}

	.jobs-schedule-note {
		font-size: var(--font-ui-smaller);
		color: var(--text-muted);
	}

	/* A control, so it is set in the same size and colour as the ones above
	   it rather than as small print. */
	.jobs-schedule-login {
		display: flex;
		align-items: center;
		gap: 6px;
		width: fit-content;
		font-size: var(--font-ui-small);
		color: var(--text-normal);
	}
</style>
