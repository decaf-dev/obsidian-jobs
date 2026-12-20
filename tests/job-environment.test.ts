import { describe, expect, it } from "bun:test";
import { run } from "../src/obsidian/exec";
import {
	LAUNCHD_PATH,
	PATH_PROBE_COMMAND,
	effectivePath,
	expandExtraPath,
	parseProbedPath,
	scheduledEnvironment,
} from "../src/obsidian/job-environment";
import type { LaunchdValues } from "../src/obsidian/job-environment";

describe("scheduledEnvironment", () => {
	it("starts from launchd's PATH, not the caller's", () => {
		const environment = scheduledEnvironment({ PATH: "/opt/homebrew/bin:/usr/bin", HOME: "/Users/t" });
		expect(environment.PATH).toBe(LAUNCHD_PATH);
	});

	it("keeps what launchd sets and drops everything else", () => {
		const environment = scheduledEnvironment({
			HOME: "/Users/t",
			USER: "t",
			LOGNAME: "t",
			SHELL: "/bin/zsh",
			TMPDIR: "/var/folders/x/T/",
			SSH_AUTH_SOCK: "/private/tmp/agent.sock",
			API_TOKEN: "secret",
			NODE_OPTIONS: "--inspect",
			ELECTRON_RUN_AS_NODE: "1",
		});
		expect(environment).toEqual({
			PATH: LAUNCHD_PATH,
			HOME: "/Users/t",
			USER: "t",
			LOGNAME: "t",
			SHELL: "/bin/zsh",
			TMPDIR: "/var/folders/x/T/",
			SSH_AUTH_SOCK: "/private/tmp/agent.sock",
		});
	});

	it("takes what launchd decides from launchd, never from Obsidian", () => {
		const launchd: LaunchdValues = {
			HOME: "/Users/t",
			USER: "t",
			LOGNAME: "t",
			SHELL: "/bin/zsh",
			TMPDIR: "/var/folders/x/T/",
			SSH_AUTH_SOCK: "/private/tmp/com.apple.launchd.abc/Listeners",
		};
		// Obsidian started from a terminal with an SSH agent of its own.
		const fromTerminal = {
			HOME: "/Users/t",
			SSH_AUTH_SOCK: "/Users/t/.custom-agent.sock",
			TMPDIR: "/tmp/elsewhere/",
			__CF_USER_TEXT_ENCODING: "0x1F5:0x0:0x0",
		};
		expect(scheduledEnvironment(fromTerminal, launchd)).toEqual({
			PATH: LAUNCHD_PATH,
			HOME: "/Users/t",
			USER: "t",
			LOGNAME: "t",
			SHELL: "/bin/zsh",
			TMPDIR: "/var/folders/x/T/",
			SSH_AUTH_SOCK: "/private/tmp/com.apple.launchd.abc/Listeners",
			__CF_USER_TEXT_ENCODING: "0x1F5:0x0:0x0",
		});
	});

	it("leaves out a variable launchd does not set, even when Obsidian has it", () => {
		const launchd: LaunchdValues = {
			HOME: "/Users/t",
			USER: "t",
			LOGNAME: "t",
			SHELL: "/bin/zsh",
			TMPDIR: null,
			SSH_AUTH_SOCK: null,
		};
		const environment = scheduledEnvironment({ SSH_AUTH_SOCK: "/Users/t/.custom-agent.sock" }, launchd);
		expect(environment.SSH_AUTH_SOCK).toBeUndefined();
		expect(environment.TMPDIR).toBeUndefined();
	});

	it("always has a home folder, which a login shell needs to find its profile", () => {
		const environment = scheduledEnvironment({});
		expect(typeof environment.HOME).toBe("string");
		expect(environment.HOME).not.toBe("");
	});
});

describe("expandExtraPath", () => {
	it("expands a leading tilde to the home folder", () => {
		expect(expandExtraPath(["~/.local/bin", "~", "/opt/homebrew/bin"], "/Users/t")).toEqual([
			"/Users/t/.local/bin",
			"/Users/t",
			"/opt/homebrew/bin",
		]);
	});

	it("leaves a tilde alone anywhere else", () => {
		expect(expandExtraPath(["/a/~/b", "~other/bin"], "/Users/t")).toEqual(["/a/~/b", "~other/bin"]);
	});

	it("trims entries and drops blank ones", () => {
		expect(expandExtraPath(["  /a  ", "", "   "], "/Users/t")).toEqual(["/a"]);
	});
});

describe("effectivePath", () => {
	it("lists the extra entries first, then the shell's", () => {
		expect(effectivePath(["/extra"], "/opt/homebrew/bin:/usr/bin::/bin")).toEqual([
			"/extra",
			"/opt/homebrew/bin",
			"/usr/bin",
			"/bin",
		]);
	});
});

describe("the PATH probe", () => {
	it("picks PATH out from whatever the profile printed around it", () => {
		const stdout = `Welcome back!\n\n__OBSIDIAN_JOBS_PATH__/opt/homebrew/bin:/usr/bin__OBSIDIAN_JOBS_PATH__\nbye\n`;
		expect(parseProbedPath(stdout)).toBe("/opt/homebrew/bin:/usr/bin");
	});

	it("gives nothing when the marker is missing, rather than a guess", () => {
		expect(parseProbedPath("/usr/bin:/bin")).toBeNull();
		expect(parseProbedPath("__OBSIDIAN_JOBS_PATH__")).toBeNull();
	});

	it("reads the PATH a real shell reports, past a profile that prints", async () => {
		const result = await run("/bin/sh", ["-c", `echo "hello from a profile"; ${PATH_PROBE_COMMAND}`], {
			env: { PATH: "/usr/bin:/bin:/custom/dir" },
		});
		expect(parseProbedPath(result.stdout)).toBe("/usr/bin:/bin:/custom/dir");
	});
});
