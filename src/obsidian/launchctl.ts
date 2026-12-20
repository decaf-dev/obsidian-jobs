import fs from "node:fs/promises";
import nodeFs from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { run, runSync } from "./exec";
import { agentFileName } from "./launch-agent";

/** An absolute path: Obsidian launched from Finder has a minimal PATH. */
const LAUNCHCTL = "/bin/launchctl";
const PLUTIL = "/usr/bin/plutil";

/** `launchctl` ran but refused. Carries what it printed, which is the useful part. */
export class LaunchctlError extends Error {
	constructor(message: string, readonly output: string, readonly code: number) {
		super(message);
		this.name = "LaunchctlError";
	}
}

/**
 * Where this user's agents live in launchd: the session that owns the screen.
 * An agent has to be there, rather than in the plain per-user domain, for
 * macOS to be able to ask the user anything on its behalf.
 */
export function guiDomain(uid: number = os.userInfo().uid): string {
	return `gui/${uid}`;
}

/** The one folder launchd reads a user's agents from at login. */
export function launchAgentsDir(home: string = os.homedir()): string {
	return path.join(home, "Library", "LaunchAgents");
}

export async function isLoaded(domain: string, label: string): Promise<boolean> {
	return (await jobState(domain, label)) !== "unloaded";
}

/** Whether launchd holds a job, and if so whether it is running right now. */
export async function jobState(domain: string, label: string): Promise<"unloaded" | "idle" | "running"> {
	const result = await run(LAUNCHCTL, ["print", `${domain}/${label}`], { timeoutMs: 10_000 });
	if (result.code !== 0) return "unloaded";
	return parseJobRunning(result.stdout) ? "running" : "idle";
}

/** Reads `launchctl print`'s "state = running" line, which only a job with a live process has. */
export function parseJobRunning(output: string): boolean {
	return /^\s*state = running\s*$/m.test(output);
}

function describe(result: { stdout: string; stderr: string; code: number }): string {
	const output = (result.stderr.trim() || result.stdout.trim()).split("\n")[0];
	return output || `exit code ${result.code}`;
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export async function bootstrap(domain: string, plistPath: string): Promise<void> {
	const result = await run(LAUNCHCTL, ["bootstrap", domain, plistPath], { timeoutMs: 20_000 });
	if (result.code !== 0) {
		throw new LaunchctlError(
			`launchd did not load the job: ${describe(result)}`,
			result.stderr || result.stdout,
			result.code
		);
	}
}

/**
 * Unloads a job. Unloading one that is not loaded is not an error.
 *
 * launchd answers before the job has finished going away, and loading it again
 * in that window fails, so this waits until it is really gone.
 */
export async function bootout(domain: string, label: string): Promise<void> {
	const result = await run(LAUNCHCTL, ["bootout", `${domain}/${label}`], { timeoutMs: 20_000 });
	for (let attempt = 0; attempt < 15; attempt++) {
		if (!(await isLoaded(domain, label))) return;
		await pause(200);
	}
	throw new LaunchctlError(
		`launchd did not unload the job: ${describe(result)}`,
		result.stderr || result.stdout,
		result.code
	);
}

/** Labels of the agents in `dir` whose label starts with `prefix`. */
export async function listAgentLabels(dir: string, prefix: string): Promise<string[]> {
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	return labelsFrom(names, prefix);
}

function labelsFrom(names: readonly string[], prefix: string): string[] {
	return names
		.filter((name) => name.startsWith(prefix) && name.endsWith(".plist"))
		.map((name) => name.slice(0, -".plist".length))
		.sort();
}

async function readIfExists(file: string): Promise<string | null> {
	try {
		return await fs.readFile(file, "utf8");
	} catch {
		return null;
	}
}

export interface InstallOptions {
	/**
	 * Called once the file is written and just before launchd loads it. A job
	 * that runs at login uses it: launchd runs such a job the moment it is
	 * loaded, and the plugin loads jobs whenever their schedule is edited.
	 */
	beforeLoad?: () => Promise<void>;
}

/**
 * `deferred`: the job needs reloading but is running, and reloading would stop
 * it. Nothing was changed; the caller tries again once it has finished.
 */
export type InstallResult = "unchanged" | "installed" | "deferred";

/**
 * Brings one agent in line with what is wanted: the file on disk, and the copy
 * launchd holds. Does nothing when both are already right, and never reloads
 * a job while it is running.
 *
 * The file on disk is always the complete one. It is what the next login
 * reads, so no moment of this may leave it without its login trigger, even if
 * Obsidian stops halfway through.
 */
export async function installAgent(
	dir: string,
	domain: string,
	label: string,
	plist: string,
	options: InstallOptions = {}
): Promise<InstallResult> {
	const file = path.join(dir, agentFileName(label));
	const state = await jobState(domain, label);
	if (state !== "unloaded" && (await readIfExists(file)) === plist) return "unchanged";
	// Unloading a job stops its run. An edit made mid-run waits for the run
	// to finish instead, and the file keeps describing what launchd holds
	// until then, so the next sync still sees the difference.
	if (state === "running") return "deferred";

	if (state === "idle") await bootout(domain, label);
	await fs.writeFile(file, plist, { mode: 0o644 });
	await options.beforeLoad?.();
	await bootstrap(domain, file);
	return "installed";
}

/** Unloads an agent and deletes its file. Fine to call for one that is already gone. */
export async function removeAgent(dir: string, domain: string, label: string): Promise<void> {
	try {
		await bootout(domain, label);
	} finally {
		// A job launchd will not let go of still must not come back at login.
		// It stays findable through `listLoadedLabels`, so the next sync tries
		// to unload it again.
		await fs.rm(path.join(dir, agentFileName(label)), { force: true });
	}
}

/**
 * Labels from `launchctl list` that start with `prefix`.
 *
 * Its output is one job per line, the label last, under a header line.
 */
export function parseLaunchctlList(output: string, prefix: string): string[] {
	const labels = new Set<string>();
	for (const line of output.split("\n")) {
		const fields = line.trim().split(/\s+/);
		if (fields.length !== 3 || fields[0] === "PID") continue;
		if (fields[2].startsWith(prefix)) labels.add(fields[2]);
	}
	return [...labels].sort();
}

/**
 * Labels launchd holds right now that start with `prefix`.
 *
 * The files alone are not enough: a job launchd would not unload has already
 * lost its file, so only launchd still knows it is there.
 */
export async function listLoadedLabels(prefix: string): Promise<string[]> {
	const result = await run(LAUNCHCTL, ["list"], { timeoutMs: 10_000 });
	if (result.code !== 0) {
		throw new LaunchctlError(`launchctl could not list jobs: ${describe(result)}`, result.stderr, result.code);
	}
	return parseLaunchctlList(result.stdout, prefix);
}

/**
 * Every label under `prefix` that has a file, or that launchd has loaded.
 *
 * Listing what launchd holds is a refinement: if it fails, the files still
 * say what this plugin wrote.
 */
export async function listOwnedLabels(dir: string, prefix: string): Promise<string[]> {
	const labels = new Set(await listAgentLabels(dir, prefix));
	try {
		for (const label of await listLoadedLabels(prefix)) labels.add(label);
	} catch {
		// The files are enough to go on.
	}
	return [...labels].sort();
}

/**
 * Unloads every agent under a prefix, plus any `extraLabels`, for `onunload`,
 * which cannot await.
 *
 * The files are deleted here and now, which is quick and is what keeps a job
 * from coming back at login. Unloading takes one launchctl call per job, and
 * each can be slow, so that part runs in a background shell that outlives the
 * unload and enumerates launchd's own list, which also catches a job whose file
 * is already gone. The returned promise settles when that shell finishes, so
 * a plugin enabled again straight away can wait for it rather than have its
 * fresh jobs unloaded from under it.
 */
export function removeAgentsSync(
	dir: string,
	domain: string,
	prefix: string,
	extraLabels: readonly string[] = []
): Promise<void> {
	let names: string[] = [];
	try {
		names = nodeFs.readdirSync(dir);
	} catch {
		// No folder, so no files to delete. launchd may still hold some.
	}
	const labels = [...labelsFrom(names, prefix), ...extraLabels];
	for (const label of labelsFrom(names, prefix)) {
		try {
			nodeFs.rmSync(path.join(dir, agentFileName(label)), { force: true });
		} catch {
			// Nothing useful to do about it here.
		}
	}

	try {
		return unloadInBackground(domain, prefix, labels);
	} catch {
		unloadWithin(domain, labels, UNLOAD_SYNC_BUDGET_MS);
		return Promise.resolve();
	}
}

/** The most a synchronous unload may hold up Obsidian, all jobs together. */
const UNLOAD_SYNC_BUDGET_MS = 3_000;
/** How long anything waiting on a background unload waits at most. */
const UNLOAD_BACKGROUND_WAIT_MS = 30_000;

const UNLOAD_SCRIPT = `domain=$1
prefix=$2
shift 2
for label in "$@"; do
	${LAUNCHCTL} bootout "$domain/$label" >/dev/null 2>&1
done
${LAUNCHCTL} list 2>/dev/null | /usr/bin/awk -v p="$prefix" 'index($3, p) == 1 { print $3 }' |
	while IFS= read -r label; do
		${LAUNCHCTL} bootout "$domain/$label" >/dev/null 2>&1
	done
exit 0
`;

function unloadInBackground(domain: string, prefix: string, labels: readonly string[]): Promise<void> {
	// Labels travel as arguments, never inside the script text.
	const child = spawn("/bin/sh", ["-c", UNLOAD_SCRIPT, "sh", domain, prefix, ...labels], {
		detached: true,
		stdio: "ignore",
	});
	child.unref();
	return new Promise((resolve) => {
		const timer = window.setTimeout(resolve, UNLOAD_BACKGROUND_WAIT_MS);
		const done = () => {
			window.clearTimeout(timer);
			resolve();
		};
		child.once("exit", done);
		child.once("error", done);
	});
}

/** The fallback when no background shell could be started: unload in turn until the budget runs out. */
function unloadWithin(domain: string, labels: readonly string[], budgetMs: number): void {
	const deadline = Date.now() + budgetMs;
	for (const label of labels) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) return;
		try {
			runSync(LAUNCHCTL, ["bootout", `${domain}/${label}`], undefined, remaining);
		} catch {
			// Not loaded, or launchctl could not run.
		}
	}
}

/** One environment variable out of an agent's file, or null when it cannot be read. */
export async function readAgentEnvironment(
	dir: string,
	label: string,
	name: string
): Promise<string | null> {
	try {
		const result = await run(
			PLUTIL,
			["-extract", `EnvironmentVariables.${name}`, "raw", "-o", "-", path.join(dir, agentFileName(label))],
			{ timeoutMs: 10_000 }
		);
		if (result.code !== 0) return null;
		// plutil ends its output with a newline that is not part of the value.
		return result.stdout.replace(/\n$/, "");
	} catch {
		return null;
	}
}
