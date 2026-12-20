import { describe, expect, it } from "bun:test";
import { parseJobRunning, parseLaunchctlList } from "../src/obsidian/launchctl";

describe("parseLaunchctlList", () => {
	const output = [
		"PID\tStatus\tLabel",
		"-\t0\tcom.apple.something",
		"812\t0\tcom.github.decaf-dev.obsidian-jobs.0a1b2c3d.backup-sh-k3f9d2",
		"-\t78\tcom.github.decaf-dev.obsidian-jobs.0a1b2c3d.slow-sh-aaa111",
		"-\t0\tcom.github.decaf-dev.obsidian-jobs.ffffffff.other-sh-bbb222",
		"",
	].join("\n");

	it("lists the loaded jobs under a prefix, running or not", () => {
		expect(parseLaunchctlList(output, "com.github.decaf-dev.obsidian-jobs.0a1b2c3d.")).toEqual([
			"com.github.decaf-dev.obsidian-jobs.0a1b2c3d.backup-sh-k3f9d2",
			"com.github.decaf-dev.obsidian-jobs.0a1b2c3d.slow-sh-aaa111",
		]);
	});

	it("does not take the header for a job", () => {
		expect(parseLaunchctlList(output, "Label")).toEqual([]);
	});
});

describe("parseJobRunning", () => {
	it("reads the state line launchctl print shows", () => {
		expect(parseJobRunning("gui/501/x = {\n\tactive count = 1\n\tstate = running\n\tpid = 812\n}\n")).toBe(true);
		expect(parseJobRunning("gui/501/x = {\n\tactive count = 0\n\tstate = not running\n}\n")).toBe(false);
	});

	it("is not fooled by a nested service's state", () => {
		expect(parseJobRunning("gui/501/x = {\n\tstate = waiting\n\tendpoints = {\n\t\tstate = running-ish\n\t}\n}\n")).toBe(false);
	});
});
