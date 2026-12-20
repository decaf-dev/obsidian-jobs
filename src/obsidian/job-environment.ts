import os from "node:os";
import path from "node:path";

/** The PATH launchd gives a job before any shell profile has been read. */
export const LAUNCHD_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * The few variables launchd sets for a job in the user's session. Everything
 * else in Obsidian's environment is something a scheduled run would not have.
 */
const INHERITED = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "SSH_AUTH_SOCK", "__CF_USER_TEXT_ENCODING"];

/**
 * The environment a scheduled run starts from, for anything started from
 * Obsidian that has to behave like one.
 *
 * Obsidian's own environment is not a stand-in. Started from a terminal it
 * carries that terminal's PATH and exported variables, so a script could pass
 * under "Run now" and fail on its schedule for want of something only
 * Obsidian had.
 */
export function scheduledEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const environment: NodeJS.ProcessEnv = { PATH: LAUNCHD_PATH };
	for (const name of INHERITED) {
		const value = source[name];
		if (value !== undefined && value !== "") environment[name] = value;
	}
	if (environment.HOME === undefined) environment.HOME = os.homedir();
	return environment;
}

/**
 * The Extra PATH setting as directories: blanks dropped, and a leading ~
 * replaced by the home folder.
 *
 * The tilde is expanded here because nothing later will do it. The runner
 * holds these in a quoted string, where a shell leaves ~ alone. Expanding on
 * each Mac, rather than when the setting is saved, lets one synced setting
 * work for accounts with different names.
 */
export function expandExtraPath(entries: readonly string[], home: string = os.homedir()): string[] {
	const expanded: string[] = [];
	for (const raw of entries) {
		const entry = raw.trim();
		if (entry === "") continue;
		if (entry === "~") expanded.push(home);
		else if (entry.startsWith("~/")) expanded.push(path.join(home, entry.slice(2)));
		else expanded.push(entry);
	}
	return expanded;
}

/**
 * The PATH a job ends up with: the extra entries, then whatever the login
 * shell produced. Mirrors what the runner does, in the same order.
 */
export function effectivePath(extra: readonly string[], shellPath: string): string[] {
	const fromShell = shellPath.split(":").filter((entry) => entry !== "");
	return [...extra, ...fromShell];
}
