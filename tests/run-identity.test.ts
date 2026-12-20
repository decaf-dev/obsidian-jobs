import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	isRunnerOf,
	parseLockPid,
	parseProcessList,
	parseStatus,
	readLockPid,
	sameRun,
} from "../src/obsidian/run-identity";

describe("parseLockPid", () => {
	it("reads the pid the runner writes", () => {
		expect(parseLockPid("4242\n")).toBe(4242);
	});

	it("refuses anything that is not a usable pid", () => {
		for (const raw of ["", "\n", "abc", "12 34", "-5", "0", "1"]) expect(parseLockPid(raw)).toBeNull();
	});
});

describe("readLockPid", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "obsidian-jobs-lock-"));
	});
	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("reads a lock file", async () => {
		const lock = path.join(dir, "a.lock");
		await fs.writeFile(lock, "4242\n");
		expect(await readLockPid(lock)).toBe(4242);
	});

	it("reads the pid inside a lock directory, the form a filesystem without hard links gets", async () => {
		const lock = path.join(dir, "b.lock");
		await fs.mkdir(lock);
		expect(await readLockPid(lock)).toBeNull();
		await fs.writeFile(path.join(lock, "pid"), "4343\n");
		expect(await readLockPid(lock)).toBe(4343);
	});

	it("is null when there is no lock", async () => {
		expect(await readLockPid(path.join(dir, "none.lock"))).toBeNull();
	});
});

describe("parseProcessList", () => {
	it("reads each process's start and command, padded days and spaces in paths included", () => {
		const processes = parseProcessList(
			[
				"  501 Sun Dec 20 13:58:58 2026     /bin/sh /Users/me/My Vault/.obsidian/jobs/_runner.sh job-1 /x y/s.sh",
				"88123 Sat Dec  5 09:01:02 2026     /bin/zsh",
				"ps: process id too large: 999999",
			].join("\n")
		);
		expect(processes.get(501)).toEqual({
			startedAt: "Sun Dec 20 13:58:58 2026",
			command: "/bin/sh /Users/me/My Vault/.obsidian/jobs/_runner.sh job-1 /x y/s.sh",
		});
		expect(processes.get(88123)?.startedAt).toBe("Sat Dec  5 09:01:02 2026");
		expect(processes.size).toBe(2);
	});
});

describe("isRunnerOf", () => {
	const runner = "/Users/me/My Vault/.obsidian/jobs/_runner.sh";

	it("accepts the vault's runner running this job", () => {
		expect(isRunnerOf(`/bin/sh ${runner} job-1 /x/s.sh`, runner, "job-1")).toBe(true);
	});

	it("refuses the same runner running another job of the vault", () => {
		expect(isRunnerOf(`/bin/sh ${runner} job-2 /x/s.sh`, runner, "job-1")).toBe(false);
		// One id a prefix of another.
		expect(isRunnerOf(`/bin/sh ${runner} job-10 /x/s.sh`, runner, "job-1")).toBe(false);
	});

	it("refuses another vault's runner and anything else", () => {
		expect(isRunnerOf(`/bin/sh /other/.obsidian/jobs/_runner.sh job-1 /x/s.sh`, runner, "job-1")).toBe(false);
		expect(isRunnerOf("/Applications/Safari.app/Contents/MacOS/Safari", runner, "job-1")).toBe(false);
	});
});

describe("sameRun", () => {
	it("tells a pid given to a later process apart from the run that had it", () => {
		const run = { pid: 500, startedAt: "Sun Dec 20 13:58:58 2026" };
		expect(sameRun(run, { ...run })).toBe(true);
		expect(sameRun(run, { pid: 500, startedAt: "Sun Dec 20 14:02:10 2026" })).toBe(false);
		expect(sameRun(run, { pid: 501, startedAt: run.startedAt })).toBe(false);
	});
});

describe("parseStatus", () => {
	it("reads a finished run, and one that was stopped", () => {
		expect(parseStatus("1766239138 0\n")).toEqual({ ranAt: 1766239138, exitCode: 0, stopped: false });
		expect(parseStatus("1766239138 0 stopped\n")).toEqual({ ranAt: 1766239138, exitCode: 0, stopped: true });
		expect(parseStatus("1766239138 143 stopped")).toEqual({ ranAt: 1766239138, exitCode: 143, stopped: true });
	});

	it("refuses a file caught half written", () => {
		for (const raw of ["", "1766239138", "1766239138 ", "abc 0", "1766239138 0 sto"]) {
			expect(parseStatus(raw)).toBeNull();
		}
	});
});
