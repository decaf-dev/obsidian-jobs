/**
 * When a job runs.
 *
 * launchd has no cron syntax: a calendar entry is a set of exact integers, with
 * no ranges, lists or steps. So the schedule is modelled as the handful of
 * shapes the picker offers, each of which expands to a short, fixed list of
 * calendar entries, rather than as an expression that would have to be
 * translated and could expand into hundreds of them.
 */
export type Schedule =
	| { kind: "minutes"; every: number }
	| { kind: "hours"; every: number }
	| { kind: "daily"; hour: number; minute: number }
	| { kind: "weekly"; weekdays: number[]; hour: number; minute: number }
	| { kind: "monthly"; day: number; hour: number; minute: number }
	| { kind: "login" }
	/** Never handed to launchd: runs only when the user runs it. */
	| { kind: "manual" };

export type ScheduleKind = Schedule["kind"];

/**
 * The intervals on offer. Each divides the hour, or the day, evenly, which is
 * what lets an interval be written as calendar entries pinned to the clock:
 * "every 15 minutes" means :00, :15, :30 and :45, whenever the job was loaded.
 *
 * launchd's own `StartInterval` is deliberately not used. It counts from the
 * moment the job is loaded, so the times drift with every edit, and it drops
 * a run that falls due while the Mac is asleep, where a calendar entry runs
 * it on wake.
 */
export const MINUTE_STEPS: readonly number[] = [5, 10, 15, 20, 30];
export const HOUR_STEPS: readonly number[] = [1, 2, 3, 4, 6, 8, 12];

/** Schedule a newly discovered script is given. It stays disabled until the user turns it on. */
export const DEFAULT_SCHEDULE: Schedule = { kind: "hours", every: 1 };

export type ScheduleValidation =
	| { ok: true; schedule: Schedule }
	| { ok: false; error: string };

function isInteger(value: unknown, min: number, max: number): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function validateTime(input: Record<string, unknown>): string | null {
	if (!isInteger(input.hour, 0, 23)) return "The hour has to be between 0 and 23.";
	if (!isInteger(input.minute, 0, 59)) return "The minute has to be between 0 and 59.";
	return null;
}

/**
 * Checks a schedule read from `data.json`, which the user can edit by hand and
 * a synced vault can deliver, and returns it in a canonical form: only the
 * fields its kind has, with the weekdays sorted and de-duplicated.
 */
export function validateSchedule(input: unknown): ScheduleValidation {
	if (typeof input !== "object" || input === null) {
		return { ok: false, error: "Pick a schedule." };
	}
	const value = input as Record<string, unknown>;

	switch (value.kind) {
		case "minutes":
			if (typeof value.every !== "number" || !MINUTE_STEPS.includes(value.every)) {
				return { ok: false, error: `Minutes can repeat every ${MINUTE_STEPS.join(", ")}.` };
			}
			return { ok: true, schedule: { kind: "minutes", every: value.every } };

		case "hours":
			if (typeof value.every !== "number" || !HOUR_STEPS.includes(value.every)) {
				return { ok: false, error: `Hours can repeat every ${HOUR_STEPS.join(", ")}.` };
			}
			return { ok: true, schedule: { kind: "hours", every: value.every } };

		case "daily": {
			const error = validateTime(value);
			if (error !== null) return { ok: false, error };
			return {
				ok: true,
				schedule: { kind: "daily", hour: value.hour as number, minute: value.minute as number },
			};
		}

		case "weekly": {
			const error = validateTime(value);
			if (error !== null) return { ok: false, error };
			if (!Array.isArray(value.weekdays) || !value.weekdays.every((day) => isInteger(day, 0, 6))) {
				return { ok: false, error: "Weekdays run from 0 (Sunday) to 6 (Saturday)." };
			}
			const weekdays = [...new Set(value.weekdays)].sort((a, b) => a - b);
			if (weekdays.length === 0) return { ok: false, error: "Pick at least one day." };
			return {
				ok: true,
				schedule: {
					kind: "weekly",
					weekdays,
					hour: value.hour as number,
					minute: value.minute as number,
				},
			};
		}

		case "monthly": {
			const error = validateTime(value);
			if (error !== null) return { ok: false, error };
			if (!isInteger(value.day, 1, 31)) {
				return { ok: false, error: "The day of the month has to be between 1 and 31." };
			}
			return {
				ok: true,
				schedule: {
					kind: "monthly",
					day: value.day,
					hour: value.hour as number,
					minute: value.minute as number,
				},
			};
		}

		case "login":
			return { ok: true, schedule: { kind: "login" } };

		case "manual":
			return { ok: true, schedule: { kind: "manual" } };

		default:
			return { ok: false, error: "Pick a schedule." };
	}
}

/**
 * One entry of launchd's `StartCalendarInterval`. A key that is absent is a
 * wildcard, exactly as `*` is in a crontab.
 */
export interface CalendarInterval {
	Minute?: number;
	Hour?: number;
	Day?: number;
	Weekday?: number;
}

/**
 * The calendar entries a schedule expands to. Empty for a job that only runs
 * at login, which has no calendar entry at all, and for a manual job, which
 * has no agent at all.
 */
export function toCalendarIntervals(schedule: Schedule): CalendarInterval[] {
	switch (schedule.kind) {
		case "minutes": {
			const intervals: CalendarInterval[] = [];
			for (let minute = 0; minute < 60; minute += schedule.every) intervals.push({ Minute: minute });
			return intervals;
		}
		case "hours": {
			// Every hour needs no Hour key at all: a missing key is the wildcard.
			if (schedule.every === 1) return [{ Minute: 0 }];
			const intervals: CalendarInterval[] = [];
			for (let hour = 0; hour < 24; hour += schedule.every) intervals.push({ Hour: hour, Minute: 0 });
			return intervals;
		}
		case "daily":
			return [{ Hour: schedule.hour, Minute: schedule.minute }];
		case "weekly":
			// All seven days is every day, which is one entry rather than seven.
			if (schedule.weekdays.length === 7) return [{ Hour: schedule.hour, Minute: schedule.minute }];
			return schedule.weekdays.map((weekday) => ({
				Weekday: weekday,
				Hour: schedule.hour,
				Minute: schedule.minute,
			}));
		case "monthly":
			return [{ Day: schedule.day, Hour: schedule.hour, Minute: schedule.minute }];
		case "login":
		case "manual":
			return [];
	}
}

const DAY_LABELS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function formatTime(hour: number, minute: number): string {
	return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/** Reads the `HH:MM` a time input produces. Null for anything else, including an emptied field. */
export function parseTime(raw: string): { hour: number; minute: number } | null {
	const match = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
	if (match === null) return null;
	const hour = Number(match[1]);
	const minute = Number(match[2]);
	if (hour > 23 || minute > 59) return null;
	return { hour, minute };
}

function ordinal(day: number): string {
	const tens = day % 100;
	if (tens >= 11 && tens <= 13) return `${day}th`;
	switch (day % 10) {
		case 1:
			return `${day}st`;
		case 2:
			return `${day}nd`;
		case 3:
			return `${day}rd`;
		default:
			return `${day}th`;
	}
}

function describeWeekdays(weekdays: readonly number[]): string {
	const key = weekdays.join(",");
	if (weekdays.length === 7) return "Every day";
	if (key === "1,2,3,4,5") return "Every weekday";
	if (key === "0,6") return "Every Saturday and Sunday";
	const labels = weekdays.map((day) => DAY_LABELS[day]);
	if (labels.length === 1) return `Every ${labels[0]}`;
	return `Every ${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

/** A sentence for the settings UI, and for anywhere else a schedule is named. */
/**
 * "a, b and c". Past four the list is cut short: every 5 minutes is twelve
 * times an hour, and three are enough to show the pattern.
 */
function listTimes(times: readonly string[]): string {
	if (times.length > 4) return `${times.slice(0, 3).join(", ")} and so on`;
	if (times.length === 1) return times[0];
	return `${times.slice(0, -1).join(", ")} and ${times[times.length - 1]}`;
}

/**
 * Says when a schedule runs, for the line under the picker.
 *
 * An interval is described by the clock times it lands on rather than by
 * repeating "every 15 minutes", which the picker already shows. The times are
 * the part that is not obvious: intervals are pinned to the clock, not counted
 * from when the job was switched on.
 */
export function describeSchedule(schedule: Schedule): string {
	switch (schedule.kind) {
		case "minutes": {
			const times: string[] = [];
			for (let minute = 0; minute < 60; minute += schedule.every) {
				times.push(`:${String(minute).padStart(2, "0")}`);
			}
			return `Each hour at ${listTimes(times)}`;
		}
		case "hours": {
			if (schedule.every === 1) return "On the hour";
			const times: string[] = [];
			for (let hour = 0; hour < 24; hour += schedule.every) times.push(formatTime(hour, 0));
			return `At ${listTimes(times)}`;
		}
		case "daily":
			return `Every day at ${formatTime(schedule.hour, schedule.minute)}`;
		case "weekly":
			return `${describeWeekdays(schedule.weekdays)} at ${formatTime(schedule.hour, schedule.minute)}`;
		case "monthly":
			return `On the ${ordinal(schedule.day)} of every month at ${formatTime(schedule.hour, schedule.minute)}`;
		case "login":
			return "Each time you log in";
		case "manual":
			return "Only when you run it, from its menu or the command palette";
	}
}

/**
 * The schedule to show when the picker switches to another kind.
 *
 * A time of day carries over between the kinds that have one, so changing
 * "every day at 07:30" to "every week" does not reset the clock to a default
 * the user then has to set again.
 */
export function withKind(schedule: Schedule, kind: ScheduleKind): Schedule {
	if (schedule.kind === kind) return schedule;
	const time =
		"hour" in schedule ? { hour: schedule.hour, minute: schedule.minute } : { hour: 9, minute: 0 };

	switch (kind) {
		case "minutes":
			return { kind, every: 15 };
		case "hours":
			return { kind, every: 1 };
		case "daily":
			return { kind, ...time };
		case "weekly":
			return { kind, weekdays: [1], ...time };
		case "monthly":
			return { kind, day: 1, ...time };
		case "login":
		case "manual":
			return { kind };
	}
}
