import { describe, expect, it } from "bun:test";
import {
	DEFAULT_SCHEDULE,
	HOUR_STEPS,
	MINUTE_STEPS,
	describeSchedule,
	formatTime,
	parseTime,
	toCalendarIntervals,
	validateSchedule,
	withKind,
} from "../src/obsidian/schedule";
import type { Schedule } from "../src/obsidian/schedule";

function valid(input: unknown): Schedule {
	const result = validateSchedule(input);
	if (!result.ok) throw new Error(`expected a valid schedule, got: ${result.error}`);
	return result.schedule;
}

describe("validateSchedule", () => {
	it("accepts every shape the picker produces", () => {
		const schedules: Schedule[] = [
			{ kind: "minutes", every: 15 },
			{ kind: "hours", every: 6 },
			{ kind: "daily", hour: 3, minute: 0 },
			{ kind: "weekly", weekdays: [1, 3, 5], hour: 9, minute: 30 },
			{ kind: "monthly", day: 31, hour: 23, minute: 59 },
			{ kind: "login" },
			{ kind: "manual" },
		];
		for (const schedule of schedules) expect(valid(schedule)).toEqual(schedule);
		expect(valid(DEFAULT_SCHEDULE)).toEqual(DEFAULT_SCHEDULE);
	});

	it("rejects what a hand-edited data.json might hold instead", () => {
		for (const input of [
			null,
			undefined,
			"0 3 * * *",
			42,
			{},
			{ kind: "yearly" },
			{ kind: "minutes", every: 7 },
			{ kind: "minutes", every: "15" },
			{ kind: "hours", every: 5 },
			{ kind: "daily", hour: 24, minute: 0 },
			{ kind: "daily", hour: 3, minute: 60 },
			{ kind: "daily", hour: 3.5, minute: 0 },
			{ kind: "daily", hour: 3 },
			{ kind: "weekly", weekdays: [], hour: 9, minute: 0 },
			{ kind: "weekly", weekdays: [7], hour: 9, minute: 0 },
			{ kind: "weekly", weekdays: "1", hour: 9, minute: 0 },
			{ kind: "monthly", day: 0, hour: 9, minute: 0 },
			{ kind: "monthly", day: 32, hour: 9, minute: 0 },
		]) {
			expect(validateSchedule(input).ok).toBe(false);
		}
	});

	it("sorts and de-duplicates weekdays, and drops fields the kind does not have", () => {
		expect(valid({ kind: "weekly", weekdays: [5, 1, 5, 0], hour: 9, minute: 0 })).toEqual({
			kind: "weekly",
			weekdays: [0, 1, 5],
			hour: 9,
			minute: 0,
		});
		expect(valid({ kind: "login", hour: 9, command: "rm -rf" })).toEqual({ kind: "login" });
	});
});

describe("toCalendarIntervals", () => {
	it("pins a minute interval to the clock", () => {
		expect(toCalendarIntervals({ kind: "minutes", every: 15 })).toEqual([
			{ Minute: 0 },
			{ Minute: 15 },
			{ Minute: 30 },
			{ Minute: 45 },
		]);
		for (const every of MINUTE_STEPS) {
			expect(toCalendarIntervals({ kind: "minutes", every })).toHaveLength(60 / every);
		}
	});

	it("runs an hour interval on the hour", () => {
		expect(toCalendarIntervals({ kind: "hours", every: 1 })).toEqual([{ Minute: 0 }]);
		expect(toCalendarIntervals({ kind: "hours", every: 12 })).toEqual([
			{ Hour: 0, Minute: 0 },
			{ Hour: 12, Minute: 0 },
		]);
		for (const every of HOUR_STEPS.filter((step) => step > 1)) {
			expect(toCalendarIntervals({ kind: "hours", every })).toHaveLength(24 / every);
		}
	});

	it("writes one entry per weekday, and one entry for all seven", () => {
		expect(toCalendarIntervals({ kind: "weekly", weekdays: [1, 5], hour: 9, minute: 30 })).toEqual([
			{ Weekday: 1, Hour: 9, Minute: 30 },
			{ Weekday: 5, Hour: 9, Minute: 30 },
		]);
		expect(
			toCalendarIntervals({ kind: "weekly", weekdays: [0, 1, 2, 3, 4, 5, 6], hour: 9, minute: 30 })
		).toEqual([{ Hour: 9, Minute: 30 }]);
	});

	it("covers the remaining kinds", () => {
		expect(toCalendarIntervals({ kind: "daily", hour: 3, minute: 5 })).toEqual([{ Hour: 3, Minute: 5 }]);
		expect(toCalendarIntervals({ kind: "monthly", day: 15, hour: 0, minute: 0 })).toEqual([
			{ Day: 15, Hour: 0, Minute: 0 },
		]);
		expect(toCalendarIntervals({ kind: "login" })).toEqual([]);
		expect(toCalendarIntervals({ kind: "manual" })).toEqual([]);
	});

	it("never produces an empty entry, which launchd would read as every minute", () => {
		const schedules: Schedule[] = [
			...MINUTE_STEPS.map((every): Schedule => ({ kind: "minutes", every })),
			...HOUR_STEPS.map((every): Schedule => ({ kind: "hours", every })),
			{ kind: "daily", hour: 0, minute: 0 },
			{ kind: "weekly", weekdays: [0], hour: 0, minute: 0 },
			{ kind: "monthly", day: 1, hour: 0, minute: 0 },
		];
		for (const schedule of schedules) {
			for (const interval of toCalendarIntervals(schedule)) {
				expect(interval.Minute).toBeDefined();
			}
		}
	});
});

describe("describeSchedule", () => {
	it("names each kind", () => {
		expect(describeSchedule({ kind: "minutes", every: 30 })).toBe("Each hour at :00 and :30");
		expect(describeSchedule({ kind: "minutes", every: 15 })).toBe("Each hour at :00, :15, :30 and :45");
		expect(describeSchedule({ kind: "minutes", every: 5 })).toBe("Each hour at :00, :05, :10 and so on");
		expect(describeSchedule({ kind: "hours", every: 1 })).toBe("On the hour");
		expect(describeSchedule({ kind: "hours", every: 12 })).toBe("At 00:00 and 12:00");
		expect(describeSchedule({ kind: "hours", every: 6 })).toBe("At 00:00, 06:00, 12:00 and 18:00");
		expect(describeSchedule({ kind: "hours", every: 2 })).toBe("At 00:00, 02:00, 04:00 and so on");
		expect(describeSchedule({ kind: "daily", hour: 3, minute: 0 })).toBe("Every day at 03:00");
		expect(describeSchedule({ kind: "monthly", day: 1, hour: 9, minute: 5 })).toBe(
			"On the 1st of every month at 09:05"
		);
		expect(describeSchedule({ kind: "monthly", day: 22, hour: 9, minute: 5 })).toBe(
			"On the 22nd of every month at 09:05"
		);
		expect(describeSchedule({ kind: "monthly", day: 13, hour: 9, minute: 5 })).toBe(
			"On the 13th of every month at 09:05"
		);
		expect(describeSchedule({ kind: "login" })).toBe("Each time you log in");
		expect(describeSchedule({ kind: "manual" })).toMatch(/^Only when you run it/);
	});

	it("groups weekdays the way people say them", () => {
		const at = { hour: 9, minute: 0 };
		expect(describeSchedule({ kind: "weekly", weekdays: [1], ...at })).toBe("Every Monday at 09:00");
		expect(describeSchedule({ kind: "weekly", weekdays: [1, 2, 3, 4, 5], ...at })).toBe(
			"Every weekday at 09:00"
		);
		expect(describeSchedule({ kind: "weekly", weekdays: [0, 6], ...at })).toBe(
			"Every Saturday and Sunday at 09:00"
		);
		expect(describeSchedule({ kind: "weekly", weekdays: [1, 3, 5], ...at })).toBe(
			"Every Monday, Wednesday and Friday at 09:00"
		);
		expect(describeSchedule({ kind: "weekly", weekdays: [0, 1, 2, 3, 4, 5, 6], ...at })).toBe(
			"Every day at 09:00"
		);
	});
});

describe("withKind", () => {
	it("carries the time of day between the kinds that have one", () => {
		const daily: Schedule = { kind: "daily", hour: 7, minute: 30 };
		expect(withKind(daily, "weekly")).toEqual({ kind: "weekly", weekdays: [1], hour: 7, minute: 30 });
		expect(withKind(daily, "monthly")).toEqual({ kind: "monthly", day: 1, hour: 7, minute: 30 });
	});

	it("falls back to a default time coming from a kind without one", () => {
		expect(withKind({ kind: "minutes", every: 5 }, "daily")).toEqual({ kind: "daily", hour: 9, minute: 0 });
		expect(withKind({ kind: "login" }, "hours")).toEqual({ kind: "hours", every: 1 });
	});

	it("returns the same schedule for the same kind", () => {
		const weekly: Schedule = { kind: "weekly", weekdays: [2, 4], hour: 7, minute: 30 };
		expect(withKind(weekly, "weekly")).toBe(weekly);
	});

	it("always produces a schedule that validates", () => {
		const kinds = ["minutes", "hours", "daily", "weekly", "monthly", "login", "manual"] as const;
		for (const from of kinds) {
			for (const to of kinds) {
				expect(validateSchedule(withKind(withKind(DEFAULT_SCHEDULE, from), to)).ok).toBe(true);
			}
		}
	});
});

describe("formatTime and parseTime", () => {
	it("round-trip the value of a time input", () => {
		expect(formatTime(3, 5)).toBe("03:05");
		expect(parseTime("03:05")).toEqual({ hour: 3, minute: 5 });
		expect(parseTime("23:59")).toEqual({ hour: 23, minute: 59 });
	});

	it("refuse anything that is not a time", () => {
		for (const raw of ["", "24:00", "12:60", "noon", "12", "12:5"]) {
			expect(parseTime(raw)).toBeNull();
		}
	});
});
