import { describe, expect, it } from "bun:test";
import { DEFAULT_SCHEDULE } from "../src/obsidian/schedule";
import {
	DEFAULT_SETTINGS,
	isFromBeforeIncludeFiles,
	isSafeJobId,
	sanitizeSettings,
} from "../src/obsidian/settings";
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
			includedFiles: ["backup.sh", "tools/sync.sh"],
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
			includedFiles: "backup.sh",
		});
		expect(settings).toEqual({ ...DEFAULT_SETTINGS, extraPath: ["/ok"] });
	});

	it("normalises the include list, and drops what could not name a script in the jobs folder", () => {
		const settings = sanitizeSettings({
			includedFiles: ["./backup.sh", "tools//sync.sh", "backup.sh", "../outside.sh", "", 7],
		});
		expect(settings.includedFiles).toEqual(["backup.sh", "tools/sync.sh"]);
	});

	it("turns every job off in settings from a version with the ignore lists, and drops the lists", () => {
		const settings = sanitizeSettings({
			jobs: [
				job,
				{ ...job, id: "sync-sh-a1b2c3", fileName: "tools/sync.sh", enabled: false },
				// Kept out by the ignore lists, and enabled before that.
				{ ...job, id: "shared-sh-d4e5f6", fileName: "lib/_shared.sh", missing: true },
			],
			ignoredFolders: ["lib"],
			ignoredFiles: [],
		});
		expect(settings.jobs.map((entry) => entry.enabled)).toEqual([false, false, false]);
		// Names and schedules are kept for when the user turns a job back on.
		expect(settings.jobs[0]).toEqual({ ...job, enabled: false });
		expect(settings.includedFiles).toEqual([]);
		expect(settings).not.toHaveProperty("ignoredFolders");
		expect(settings).not.toHaveProperty("ignoredFiles");
	});

	it("turns every job off even when the earlier version ignored nothing", () => {
		const settings = sanitizeSettings({ jobs: [job], ignoredFolders: [], ignoredFiles: [] });
		expect(settings.includedFiles).toEqual([]);
		expect(settings.jobs[0].enabled).toBe(false);
	});

	it("tells settings from before Include files apart from later ones", () => {
		expect(isFromBeforeIncludeFiles({ jobs: [], ignoredFolders: [], ignoredFiles: [] })).toBe(true);
		expect(isFromBeforeIncludeFiles({ ignoredFiles: ["a.sh"] })).toBe(true);
		expect(isFromBeforeIncludeFiles({ jobs: [], includedFiles: [] })).toBe(false);
		expect(isFromBeforeIncludeFiles({ includedFiles: [], ignoredFolders: ["lib"] })).toBe(false);
		expect(isFromBeforeIncludeFiles({})).toBe(false);
		expect(isFromBeforeIncludeFiles(null)).toBe(false);
	});

	it("leaves an include list alone once there is one", () => {
		const settings = sanitizeSettings({
			jobs: [job, { ...job, id: "sync-sh-a1b2c3", fileName: "tools/sync.sh" }],
			includedFiles: ["tools/sync.sh"],
			// Left behind by a hand edit or a sync from an older copy.
			ignoredFiles: ["tools/sync.sh"],
		});
		expect(settings.includedFiles).toEqual(["tools/sync.sh"]);
		expect(settings.jobs.every((entry) => entry.enabled)).toBe(true);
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
