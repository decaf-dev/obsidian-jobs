import { describe, expect, it } from "bun:test";
import { moveJob, moveShownJob } from "../src/obsidian/reorder";
import type { Job } from "../src/obsidian/settings";

function job(fileName: string): Job {
	return {
		id: `${fileName.replace(/[^a-z0-9]+/gi, "-")}-fixed`,
		fileName,
		name: fileName,
		schedule: { kind: "daily", hour: 3, minute: 0 },
		runAtLogin: false,
		enabled: false,
		missing: false,
	};
}

const names = (jobs: readonly Job[]) => jobs.map((entry) => entry.fileName);

/** a.sh, b.sh, c.sh, d.sh */
function list(): Job[] {
	return ["a.sh", "b.sh", "c.sh", "d.sh"].map(job);
}

function idOf(fileName: string): string {
	return job(fileName).id;
}

describe("moveJob", () => {
	it("moves a job down the list", () => {
		const result = moveJob(list(), idOf("a.sh"), 2);
		expect(names(result ?? [])).toEqual(["b.sh", "c.sh", "a.sh", "d.sh"]);
	});

	it("moves a job up the list", () => {
		const result = moveJob(list(), idOf("d.sh"), 1);
		expect(names(result ?? [])).toEqual(["a.sh", "d.sh", "b.sh", "c.sh"]);
	});

	it("moves a job to the front", () => {
		const result = moveJob(list(), idOf("c.sh"), 0);
		expect(names(result ?? [])).toEqual(["c.sh", "a.sh", "b.sh", "d.sh"]);
	});

	it("moves a job to the end", () => {
		const result = moveJob(list(), idOf("a.sh"), 3);
		expect(names(result ?? [])).toEqual(["b.sh", "c.sh", "d.sh", "a.sh"]);
	});

	it("clamps a drop past the end rather than refusing it", () => {
		const result = moveJob(list(), idOf("b.sh"), 99);
		expect(names(result ?? [])).toEqual(["a.sh", "c.sh", "d.sh", "b.sh"]);
	});

	it("clamps a drop above the first row", () => {
		const result = moveJob(list(), idOf("c.sh"), -5);
		expect(names(result ?? [])).toEqual(["c.sh", "a.sh", "b.sh", "d.sh"]);
	});

	it("reports no change when the job is already there", () => {
		expect(moveJob(list(), idOf("b.sh"), 1)).toBeNull();
	});

	it("reports no change when a clamped target is where the job already is", () => {
		expect(moveJob(list(), idOf("d.sh"), 12)).toBeNull();
	});

	it("reports no change for an unknown id", () => {
		expect(moveJob(list(), "not-a-job", 0)).toBeNull();
	});

	it("reports no change for a target that is not a number", () => {
		expect(moveJob(list(), idOf("a.sh"), Number.NaN)).toBeNull();
	});

	it("keeps every job, exactly once", () => {
		const result = moveJob(list(), idOf("b.sh"), 3) ?? [];
		expect(names(result).slice().sort()).toEqual(["a.sh", "b.sh", "c.sh", "d.sh"]);
	});

	it("leaves the jobs it did not move in their relative order", () => {
		const result = moveJob(list(), idOf("a.sh"), 3) ?? [];
		expect(names(result).filter((name) => name !== "a.sh")).toEqual([
			"b.sh",
			"c.sh",
			"d.sh",
		]);
	});

	it("does not modify the array it was given", () => {
		const jobs = list();
		moveJob(jobs, idOf("a.sh"), 3);
		expect(names(jobs)).toEqual(["a.sh", "b.sh", "c.sh", "d.sh"]);
	});

	it("reports no change for a single-job list", () => {
		expect(moveJob([job("a.sh")], idOf("a.sh"), 5)).toBeNull();
	});

	it("reports no change for an empty list", () => {
		expect(moveJob([], "anything", 0)).toBeNull();
	});
});

describe("moveShownJob", () => {
	/** a.sh, x.sh, b.sh, y.sh, c.sh, with x.sh and y.sh not shown. */
	const mixed = () => ["a.sh", "x.sh", "b.sh", "y.sh", "c.sh"].map(job);
	const isShown = (entry: Job) => !/^[xy]\.sh$/.test(entry.fileName);
	const shown = (jobs: readonly Job[] | null) => names((jobs ?? []).filter(isShown));

	it("moves a job down to the position it was dropped at on screen", () => {
		const result = moveShownJob(mixed(), isShown, idOf("a.sh"), 2);
		expect(shown(result)).toEqual(["b.sh", "c.sh", "a.sh"]);
	});

	it("moves a job up to the position it was dropped at on screen", () => {
		const result = moveShownJob(mixed(), isShown, idOf("c.sh"), 0);
		expect(shown(result)).toEqual(["c.sh", "a.sh", "b.sh"]);
	});

	it("moves a job by one place past a job that is not shown", () => {
		expect(shown(moveShownJob(mixed(), isShown, idOf("a.sh"), 1))).toEqual(["b.sh", "a.sh", "c.sh"]);
		expect(shown(moveShownJob(mixed(), isShown, idOf("c.sh"), 1))).toEqual(["a.sh", "c.sh", "b.sh"]);
	});

	it("leaves every job that is not shown at the index it had", () => {
		// a.sh dropped on b.sh's place, past x.sh, which is not shown.
		const short = ["a.sh", "x.sh", "b.sh"].map(job);
		expect(names(moveShownJob(short, isShown, idOf("a.sh"), 1) ?? [])).toEqual(["b.sh", "x.sh", "a.sh"]);

		expect(names(moveShownJob(mixed(), isShown, idOf("a.sh"), 2) ?? [])).toEqual([
			"b.sh",
			"x.sh",
			"c.sh",
			"y.sh",
			"a.sh",
		]);
		expect(names(moveShownJob(mixed(), isShown, idOf("c.sh"), 0) ?? [])).toEqual([
			"c.sh",
			"x.sh",
			"a.sh",
			"y.sh",
			"b.sh",
		]);
	});

	it("does not move a job that is not shown", () => {
		expect(moveShownJob(mixed(), isShown, idOf("x.sh"), 0)).toBeNull();
	});

	it("keeps every job, shown or not", () => {
		const result = moveShownJob(mixed(), isShown, idOf("a.sh"), 2);
		expect(names(result ?? []).sort()).toEqual(["a.sh", "b.sh", "c.sh", "x.sh", "y.sh"]);
	});

	it("clamps a drop past either end of the list on screen", () => {
		expect(shown(moveShownJob(mixed(), isShown, idOf("a.sh"), 99))).toEqual(["b.sh", "c.sh", "a.sh"]);
		expect(shown(moveShownJob(mixed(), isShown, idOf("c.sh"), -1))).toEqual(["c.sh", "a.sh", "b.sh"]);
	});

	it("reports no change for a drop on the job's own position", () => {
		expect(moveShownJob(mixed(), isShown, idOf("b.sh"), 1)).toBeNull();
		expect(moveShownJob(mixed(), isShown, idOf("a.sh"), Number.NaN)).toBeNull();
	});

	it("is the plain move when every job is shown", () => {
		const result = moveShownJob(list(), () => true, idOf("a.sh"), 2);
		expect(names(result ?? [])).toEqual(names(moveJob(list(), idOf("a.sh"), 2) ?? []));
	});
});
