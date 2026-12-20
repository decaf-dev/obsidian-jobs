import os from "node:os";
import path from "node:path";
import { run } from "./exec";

/** The PATH launchd gives a job before any shell profile has been read. */
export const LAUNCHD_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * The few variables launchd sets for a job in the user's session. Everything
 * else in Obsidian's environment is something a scheduled run would not have.
 */
const INHERITED = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "SSH_AUTH_SOCK", "__CF_USER_TEXT_ENCODING"];

/**
 * The values launchd itself gives a job in this user's session, as read from
 * launchd rather than from Obsidian. `null` for a variable launchd does not set.
 */
export interface LaunchdValues {
	HOME: string;
	USER: string;
	LOGNAME: string;
	SHELL: string | null;
	TMPDIR: string | null;
	SSH_AUTH_SOCK: string | null;
}

/**
 * The environment a scheduled run starts from, for anything started from
 * Obsidian that has to behave like one.
 *
 * Obsidian's own environment is not a stand-in. Started from a terminal it
 * carries that terminal's PATH and exported variables, so a script could pass
 * under "Run now" and fail on its schedule for want of something only
 * Obsidian had. With `launchd` given, the variables launchd decides are taken
 * from it and never from Obsidian: a terminal can point `SSH_AUTH_SOCK` at an
 * agent of its own, which a scheduled run would never see.
 */
export function scheduledEnvironment(
	source: NodeJS.ProcessEnv = process.env,
	launchd: LaunchdValues | null = null
): NodeJS.ProcessEnv {
	const environment: NodeJS.ProcessEnv = { PATH: LAUNCHD_PATH };
	for (const name of INHERITED) {
		const value = launchd !== null && name in launchd ? launchd[name as keyof LaunchdValues] : source[name];
		if (value !== undefined && value !== null && value !== "") environment[name] = value;
	}
	if (environment.HOME === undefined) environment.HOME = os.homedir();
	return environment;
}

/**
 * Reads what launchd gives a job in this session, for `scheduledEnvironment`.
 *
 * Each value comes from where launchd gets it: the account record for the
 * user, its shell and home folder, launchd's own session environment for the
 * SSH agent, and the per-user temporary folder for TMPDIR.
 */
export async function readLaunchdValues(): Promise<LaunchdValues> {
	const user = os.userInfo();
	const [socket, tmpdir] = await Promise.all([
		output("/bin/launchctl", ["getenv", "SSH_AUTH_SOCK"]),
		output("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"]),
	]);
	return {
		HOME: user.homedir,
		USER: user.username,
		LOGNAME: user.username,
		SHELL: user.shell ?? null,
		TMPDIR: tmpdir,
		SSH_AUTH_SOCK: socket,
	};
}

async function output(bin: string, args: readonly string[]): Promise<string | null> {
	try {
		const result = await run(bin, args, { timeoutMs: 10_000 });
		const value = result.stdout.trim();
		return result.code === 0 && value !== "" ? value : null;
	} catch {
		return null;
	}
}

/** Printed around PATH by the probe, so a profile that prints is told apart from the answer. */
export const PATH_PROBE_MARKER = "__OBSIDIAN_JOBS_PATH__";

/** The command the login shell runs to report its PATH. */
export const PATH_PROBE_COMMAND = `printf '\\n%s%s%s\\n' '${PATH_PROBE_MARKER}' "$PATH" '${PATH_PROBE_MARKER}'`;

/**
 * Picks the PATH out of what the probe printed, ignoring anything the shell's
 * profile printed around it. Null when the marker line is not there.
 */
export function parseProbedPath(stdout: string): string | null {
	const lines = stdout.split("\n");
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index];
		if (line.startsWith(PATH_PROBE_MARKER) && line.endsWith(PATH_PROBE_MARKER) && line.length >= PATH_PROBE_MARKER.length * 2) {
			return line.slice(PATH_PROBE_MARKER.length, line.length - PATH_PROBE_MARKER.length);
		}
	}
	return null;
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
