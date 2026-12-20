import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { run } from "../src/obsidian/exec";
import {
	LABEL_PREFIX,
	UnrepresentableValueError,
	accessCheckLabel,
	agentFileName,
	agentLabel,
	buildAgentPlist,
	isPlistSafe,
	parseAgentLabel,
	vaultKey,
	vaultLabelPrefix,
} from "../src/obsidian/launch-agent";
import type { AgentOptions } from "../src/obsidian/launch-agent";

function options(overrides: Partial<AgentOptions> = {}): AgentOptions {
	return {
		label: agentLabel("0a1b2c3d", "backup-sh-k3f9d2"),
		program: "/Users/me/Library/Application Support/Obsidian Jobs/Obsidian Jobs.app/Contents/MacOS/applet",
		environment: {
			OBSIDIAN_JOB_ID: "backup-sh-k3f9d2",
			OBSIDIAN_JOB_SCRIPT: "/Users/me/Notes & <Ideas>/.obsidian/jobs/it's a backup.sh",
		},
		intervals: [{ Hour: 3, Minute: 0 }],
		runAtLoad: false,
		background: false,
		...overrides,
	};
}

describe("labels", () => {
	it("gives each vault path its own stable key", () => {
		expect(vaultKey("/Users/me/Notes")).toMatch(/^[0-9a-f]{8}$/);
		expect(vaultKey("/Users/me/Notes")).toBe(vaultKey("/Users/me/Notes"));
		expect(vaultKey("/Users/me/Notes")).not.toBe(vaultKey("/Users/me/Notes copy"));
	});

	it("builds a label that parses back into its parts", () => {
		const label = agentLabel("0a1b2c3d", "backup-sh-k3f9d2");
		expect(label).toBe(`${LABEL_PREFIX}.0a1b2c3d.backup-sh-k3f9d2`);
		expect(label.startsWith(vaultLabelPrefix("0a1b2c3d"))).toBe(true);
		expect(agentFileName(label)).toBe(`${label}.plist`);
		expect(parseAgentLabel(label)).toEqual({ vaultKey: "0a1b2c3d", jobId: "backup-sh-k3f9d2" });
	});

	it("keeps the access check out of the namespace jobs are named in", () => {
		const label = accessCheckLabel("0a1b2c3d");
		expect(label.startsWith(vaultLabelPrefix("0a1b2c3d"))).toBe(false);
		expect(label.startsWith(`${LABEL_PREFIX}.`)).toBe(false);
		expect(parseAgentLabel(label)).toBeNull();
		// Not even a job whose id spells it out shares it.
		expect(agentLabel("0a1b2c3d", "access-check")).not.toBe(label);
	});

	it("does not mistake anything else in LaunchAgents for one of its own", () => {
		for (const label of [
			"com.apple.something",
			`${LABEL_PREFIX}`,
			`${LABEL_PREFIX}.short.job-1`,
			`${LABEL_PREFIX}.0a1b2c3d`,
			`${LABEL_PREFIX}.0a1b2c3d.Has Space`,
			`${LABEL_PREFIX}.0a1b2c3d.a.b`,
			`${LABEL_PREFIX}-other.0a1b2c3d.job-1`,
		]) {
			expect(parseAgentLabel(label)).toBeNull();
		}
	});
});

describe("buildAgentPlist", () => {
	it("is byte-for-byte stable, so the file on disk can be compared against it", () => {
		expect(buildAgentPlist(options())).toBe(buildAgentPlist(options()));
		const reordered = options({
			environment: {
				OBSIDIAN_JOB_SCRIPT: options().environment.OBSIDIAN_JOB_SCRIPT,
				OBSIDIAN_JOB_ID: options().environment.OBSIDIAN_JOB_ID,
			},
		});
		expect(buildAgentPlist(reordered)).toBe(buildAgentPlist(options()));
	});

	it("escapes markup in paths rather than letting it into the document", () => {
		const plist = buildAgentPlist(options());
		expect(plist).toContain("Notes &amp; &lt;Ideas&gt;");
		expect(plist).not.toContain("<Ideas>");
	});

	it("leaves out the keys a job does not use", () => {
		const plain = buildAgentPlist(options({ intervals: [] }));
		expect(plain).not.toContain("StartCalendarInterval");
		expect(plain).not.toContain("RunAtLoad");
		expect(plain).not.toContain("ProcessType");

		const full = buildAgentPlist(options({ runAtLoad: true, background: true }));
		expect(full).toContain("<key>RunAtLoad</key>\n\t<true/>");
		expect(full).toContain("<key>ProcessType</key>\n\t<string>Background</string>");
	});

	it("adds RunAtLoad when asked, and changes nothing else", () => {
		const atLogin = buildAgentPlist(options({ runAtLoad: true }));
		const plain = buildAgentPlist(options({ runAtLoad: false }));
		expect(atLogin.replace("\t<key>RunAtLoad</key>\n\t<true/>\n", "")).toBe(plain);
	});

	it("refuses a value a property list cannot carry", () => {
		expect(isPlistSafe("plain path/with spaces & 'quotes' ✨")).toBe(true);
		expect(isPlistSafe("bad\u0001")).toBe(false);
		expect(isPlistSafe("carriage\rreturn")).toBe(false);
		expect(() =>
			buildAgentPlist(options({ environment: { OBSIDIAN_JOB_SCRIPT: "bad\u0001.sh" } }))
		).toThrow(UnrepresentableValueError);
	});
});

// plutil is the reader launchd's own tooling uses, so this checks the document
// against the real parser rather than against another copy of the builder.
describe.skipIf(process.platform !== "darwin")("buildAgentPlist read back by macOS", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "obsidian-jobs-plist-"));
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	async function readBack(plist: string): Promise<Record<string, unknown>> {
		const file = path.join(dir, "agent.plist");
		await fs.writeFile(file, plist);
		const lint = await run("/usr/bin/plutil", ["-lint", file]);
		expect(lint.code).toBe(0);
		const json = await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", file]);
		expect(json.code).toBe(0);
		return JSON.parse(json.stdout) as Record<string, unknown>;
	}

	it("round-trips every field, awkward characters included", async () => {
		const input = options({
			intervals: [
				{ Weekday: 1, Hour: 9, Minute: 30 },
				{ Day: 15, Hour: 0, Minute: 0 },
			],
			runAtLoad: true,
			background: true,
		});
		expect(await readBack(buildAgentPlist(input))).toEqual({
			Label: input.label,
			ProgramArguments: [input.program],
			EnvironmentVariables: input.environment,
			StartCalendarInterval: [
				{ Weekday: 1, Hour: 9, Minute: 30 },
				{ Day: 15, Hour: 0, Minute: 0 },
			],
			RunAtLoad: true,
			ProcessType: "Background",
		});
	});

	it("round-trips a job that only runs at login", async () => {
		const input = options({ intervals: [], runAtLoad: true });
		const parsed = await readBack(buildAgentPlist(input));
		expect(parsed.StartCalendarInterval).toBeUndefined();
		expect(parsed.RunAtLoad).toBe(true);
	});
});
