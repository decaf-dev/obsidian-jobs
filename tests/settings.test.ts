import { describe, expect, it } from "bun:test";
import { DEFAULT_SCHEDULE } from "../src/obsidian/schedule";
import { DEFAULT_SETTINGS, isSafeJobId, sanitizeSettings } from "../src/obsidian/settings";
import type { Job, JobsSettings } from "../src/obsidian/settings";

const job: Job = {
	id: "backup-sh-k3f9d2",
	fileName: "backup.sh",
	name: "Backup",
	schedule: { kind: "daily", hour: 3, minute: 0 },
	runAtLogin: true,
	enabled: true,
	missing: false,
};

describe("sanitizeSettings", () => {
	it("returns the defaults when nothing is stored", () => {
		for (const stored of [null, undefined, "nonsense", 7]) {
			expect(sanitizeSettings(stored)).toEqual(DEFAULT_SETTINGS);
		}
	});

	it("keeps well-formed settings as they are", () => {
		const stored: JobsSettings = {
			version: 2,
			jobs: [job],
			extraPath: ["/opt/homebrew/bin"],
			logMaxBytes: 2048,
			backgroundPriority: false,
			ignoredFolders: ["lib"],
			ignoredFiles: ["_shared.sh"],
		};
		expect(sanitizeSettings(stored)).toEqual(stored);
	});

	it("turns a job off when its schedule cannot be read, rather than guessing one", () => {
		// What a data.json written by the cron-based versions holds.
		const settings = sanitizeSettings({ jobs: [{ ...job, schedule: "*/10 * * * *" }] });
		expect(settings.jobs).toHaveLength(1);
		expect(settings.jobs[0]).toMatchObject({
			name: "Backup",
			schedule: DEFAULT_SCHEDULE,
			enabled: false,
		});
	});

	it("drops a job whose id could name a path", () => {
		for (const id of ["../../evil", "a/b", "", "UPPER", "trailing-", 12]) {
			expect(sanitizeSettings({ jobs: [{ ...job, id }] }).jobs).toEqual([]);
		}
	});

	it("drops entries that are not jobs, and a second job with the same id", () => {
		const settings = sanitizeSettings({
			jobs: [null, "job", { id: "only-an-id" }, job, { ...job, fileName: "other.sh" }],
		});
		expect(settings.jobs).toEqual([job]);
	});

	it("falls back field by field", () => {
		const settings = sanitizeSettings({
			jobs: "none",
			// A setting from an earlier version: ignored, not carried along.
			loginShellOverride: "/opt/homebrew/bin/fish",
			extraPath: ["/ok", 3, null],
			logMaxBytes: -5,
			backgroundPriority: "yes",
			ignoredFolders: "lib",
		});
		expect(settings).toEqual({ ...DEFAULT_SETTINGS, extraPath: ["/ok"] });
	});

	it("runs jobs at background priority unless that was switched off", () => {
		expect(DEFAULT_SETTINGS.backgroundPriority).toBe(true);
		expect(sanitizeSettings({}).backgroundPriority).toBe(true);
		expect(sanitizeSettings({ backgroundPriority: "no" }).backgroundPriority).toBe(true);
		expect(sanitizeSettings({ backgroundPriority: false }).backgroundPriority).toBe(false);
	});
});

describe("isSafeJobId", () => {
	it("accepts the slugs the plugin generates", () => {
		for (const id of ["backup-sh-k3f9d2", "job-000000", "a"]) expect(isSafeJobId(id)).toBe(true);
	});

	it("rejects anything else", () => {
		for (const id of ["", "-a", "a-", "a--b", "a.b", "a/b", "A", "a b", "x".repeat(65), null, 1]) {
			expect(isSafeJobId(id)).toBe(false);
		}
	});
});
