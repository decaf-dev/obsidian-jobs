import { describe, expect, it } from "bun:test";
import {
	LAUNCHD_PATH,
	effectivePath,
	expandExtraPath,
	scheduledEnvironment,
} from "../src/obsidian/job-environment";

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
