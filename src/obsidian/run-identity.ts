/**
 * Telling which run of a job is under way, so it can be shown and stopped.
 *
 * A run is found through its lock, which holds the runner's pid whether
 * launchd started it or Run now did. A pid alone is not an identity: a lock
 * left by a run that died can name a pid since given to something else. So a
 * run is a pid together with the moment that process started, and it only
 * counts once `ps` confirms the process is this vault's runner, running this
 * job. The plugin signals that runner and nothing else; stopping the script
 * and whatever it started is the runner's work, on its own process group.
 */
import fs from "node:fs/promises";
import path from "node:path";

export interface RunHandle {
	pid: number;
	/** When the process started, as `ps` prints it. Two processes with one pid never share it. */
	startedAt: string;
}

export function sameRun(a: RunHandle, b: RunHandle): boolean {
	return a.pid === b.pid && a.startedAt === b.startedAt;
}

/** Reads the pid out of a lock file's contents, or null when it holds none. */
export function parseLockPid(raw: string): number | null {
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) return null;
	const pid = Number(trimmed);
	return pid > 1 ? pid : null;
}

/**
 * The pid in a job's lock, in either of its forms: a file holding the pid, or,
 * on a filesystem without hard links, a directory with a `pid` file in it.
 * Null when there is no lock, or no pid in it yet.
 */
export async function readLockPid(lockPath: string): Promise<number | null> {
	try {
		return parseLockPid(await fs.readFile(lockPath, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EISDIR") return null;
	}
	try {
		return parseLockPid(await fs.readFile(path.join(lockPath, "pid"), "utf8"));
	} catch {
		return null;
	}
}

/**
 * The environment `ps` is run with. Start times in a fixed English format,
 * whatever the user's locale, and commands in UTF-8, which `ps` otherwise
 * escapes, so a vault path with an accent in it still matches.
 */
export const PS_ENV: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", LC_TIME: "C", LC_CTYPE: "UTF-8" };

/** The arguments that make `ps` print what `parseProcessList` reads, for these pids. */
export function psArgs(pids: readonly number[]): string[] {
	return ["-ww", "-o", "pid=,lstart=,command=", "-p", pids.join(",")];
}

export interface ProcessInfo {
	startedAt: string;
	command: string;
}

/** Parses `ps -o pid=,lstart=,command=` into pid -> when it started and its command line. */
export function parseProcessList(output: string): Map<number, ProcessInfo> {
	const processes = new Map<number, ProcessInfo>();
	for (const line of output.split("\n")) {
		// lstart is always "Day Mon dd hh:mm:ss yyyy", with the day padded.
		const match = /^\s*(\d+)\s+(\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4})\s+(.*)$/.exec(line);
		if (match === null) continue;
		processes.set(Number(match[1]), { startedAt: match[2], command: match[3] });
	}
	return processes;
}

/**
 * Whether a command line is the runner running this job. Every job in a vault
 * shares the runner, so the job's id, which the runner takes as its first
 * argument, is what tells them apart. Both a scheduled run and Run now start
 * it as `/bin/sh <runner> <job id> <script>`.
 */
export function isRunnerOf(command: string, runner: string, jobId: string): boolean {
	return command.startsWith(`/bin/sh ${runner} ${jobId} `);
}

export interface JobStatus {
	/** Unix seconds of the last completed run, from either launchd or Run now. */
	ranAt: number;
	/** What the script returned. A stopped run keeps whatever it returned as it stopped. */
	exitCode: number;
	/** The run was asked to stop, by Kill process or by launchd unloading it. */
	stopped: boolean;
}

/**
 * Parses a status file: `<unix seconds> <exit code>`, with ` stopped` after
 * them when the run was stopped. Null for anything else, such as a file read
 * while the runner was writing it.
 */
export function parseStatus(raw: string): JobStatus | null {
	const match = /^(\d+) (\d+)( stopped)?$/.exec(raw.trim());
	if (match === null) return null;
	return { ranAt: Number(match[1]), exitCode: Number(match[2]), stopped: match[3] !== undefined };
}
