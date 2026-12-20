import { describe, expect, it } from "bun:test";
import { getEnvironmentDiagnostics, getJobDiagnostics, isSchedulable } from "../src/obsidian/diagnostics";
import type { EnvironmentStatus } from "../src/obsidian/diagnostics";
import type { Job } from "../src/obsidian/settings";
import type { ScriptInfo } from "../src/obsidian/script-scanner";

function job(overrides: Partial<Job> = {}): Job {
	return {
		id: "backup-sh-k3f9d2",
		fileName: "backup/nightly.sh",
		name: "Backup / Nightly",
		schedule: { kind: "daily", hour: 3, minute: 0 },
		runAtLogin: false,
		enabled: true,
		missing: false,
		...overrides,
	};
}

function script(overrides: Partial<ScriptInfo> = {}): ScriptInfo {
	return {
		fileName: "backup/nightly.sh",
		executable: true,
		hasShebang: true,
		readError: null,
		...overrides,
	};
}

describe("getJobDiagnostics", () => {
	it("passes a healthy nested script", () => {
		expect(getJobDiagnostics(job(), script())).toEqual([]);
		expect(isSchedulable(job(), script())).toBe(true);
	});

	it("never schedules a manual job, even an enabled and healthy one", () => {
		const manual = job({ schedule: { kind: "manual" } });
		expect(getJobDiagnostics(manual, script())).toEqual([]);
		expect(isSchedulable(manual, script())).toBe(false);
	});

	it("says a script is missing when the scan did not find it", () => {
		const diagnostics = getJobDiagnostics(job({ missing: true }), undefined);
		expect(diagnostics[0].message).toMatch(/not found/);
	});

	it("refuses a path that reaches outside the jobs folder", () => {
		for (const fileName of ["../secrets.sh", "/etc/evil.sh", "a/../../x.sh", "a\\b.sh", ""]) {
			const diagnostics = getJobDiagnostics(job({ fileName }), script({ fileName }));
			expect(diagnostics[0]?.message).toMatch(/not inside the jobs folder/);
			expect(isSchedulable(job({ fileName }), script({ fileName }))).toBe(false);
		}
	});

	it("accepts an ordinary nested path", () => {
		for (const fileName of ["a.sh", "a/b.sh", "a/b/c.sh", "with space/c.sh"]) {
			expect(getJobDiagnostics(job({ fileName }), script({ fileName }))).toEqual([]);
		}
	});

	it("still reports the executable bit and the shebang", () => {
		expect(getJobDiagnostics(job(), script({ executable: false }))[0]).toMatchObject({
			level: "error",
			fix: "make-executable",
		});
		expect(getJobDiagnostics(job(), script({ hasShebang: false }))[0]).toMatchObject({
			level: "warning",
		});
	});

	it("refuses a schedule the picker could not have produced", () => {
		const broken = job({ schedule: "0 3 * * *" as unknown as Job["schedule"] });
		expect(getJobDiagnostics(broken, script())[0]).toMatchObject({ level: "error" });
		expect(isSchedulable(broken, script())).toBe(false);
	});

	it("refuses a filename that cannot be written to a property list", () => {
		const fileName = "bad\u0001name.sh";
		const diagnostics = getJobDiagnostics(job({ fileName }), script({ fileName }));
		expect(diagnostics[0]?.message).toMatch(/control character/);
		expect(isSchedulable(job({ fileName }), script({ fileName }))).toBe(false);
	});

	it("does not hold such a filename against a manual job, which never needs a property list", () => {
		const fileName = "bad\u0001name.sh";
		const manual = job({ fileName, schedule: { kind: "manual" } });
		expect(getJobDiagnostics(manual, script({ fileName }))).toEqual([]);
	});

	it("warns about a script it could not read, and keeps it schedulable", () => {
		const unreadable = script({ readError: "EACCES: permission denied" });
		const diagnostics = getJobDiagnostics(job(), unreadable);

		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0]).toMatchObject({
			level: "warning",
			message: "This script could not be read, so it was not checked.",
		});
		expect(isSchedulable(job(), unreadable)).toBe(true);
	});
});

describe("getEnvironmentDiagnostics", () => {
	function status(overrides: Partial<EnvironmentStatus> = {}): EnvironmentStatus {
		return {
			platform: "darwin",
			vaultPath: "/Users/me/Desktop/Notes",
			helperError: null,
			launchdError: null,
			access: null,
			...overrides,
		};
	}
	const messages = (s: EnvironmentStatus) => getEnvironmentDiagnostics(s).map((d) => d.message);

	it("blames macOS when the helper is blocked and the runner is there", () => {
		expect(messages(status({ access: { state: "blocked", at: 1 } }))).toEqual([
			"macOS is blocking scheduled jobs from reaching this vault.",
		]);
	});

	it("blames the runner, not macOS, when Obsidian cannot read it either", () => {
		const result = messages(
			status({ access: { state: "blocked", at: 1 }, runnerError: "ENOENT: no such file or directory" })
		);
		expect(result).toEqual(["The runner script is missing or unreadable, so scheduled jobs cannot start."]);
	});

	it("tells a check that could not run apart from one still waiting", () => {
		expect(messages(status({ accessCheck: { state: "failed", error: "Bootstrap failed: 5" } }))).toEqual([
			"Folder access could not be checked.",
		]);
		expect(messages(status({ accessCheck: { state: "pending", startedAt: 1 } }))).toEqual([
			"Waiting for your answer to macOS.",
		]);
	});

	it("does not say it is waiting once macOS has refused", () => {
		expect(
			messages(status({ access: { state: "blocked", at: 1 }, accessCheck: { state: "pending", startedAt: 1 } }))
		).toEqual(["macOS is blocking scheduled jobs from reaching this vault."]);
	});
});
