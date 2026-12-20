import fs from "node:fs/promises";
import nodeFs from "node:fs";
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
	const result = await run(LAUNCHCTL, ["print", `${domain}/${label}`], { timeoutMs: 10_000 });
	return result.code === 0;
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

export interface AgentFiles {
	/** What the file holds from now on, and what launchd reads at the next login. */
	plist: string;
	/**
	 * What launchd is given when the plugin loads the job itself. It differs
	 * from `plist` only for a job that runs at login: launchd runs such a job
	 * the moment it is loaded, and loading happens every time a schedule is
	 * edited, so the copy loaded here leaves that out. The file is then put
	 * back, and the next login reads the real one.
	 */
	loadPlist: string;
}

/**
 * Brings one agent in line with what is wanted: the file on disk, and the copy
 * launchd holds. Does nothing when both are already right, so a running job is
 * only ever interrupted by a change that actually concerns it.
 */
export async function installAgent(
	dir: string,
	domain: string,
	label: string,
	files: AgentFiles
): Promise<void> {
	const file = path.join(dir, agentFileName(label));
	const loaded = await isLoaded(domain, label);
	if (loaded && (await readIfExists(file)) === files.plist) return;

	if (loaded) await bootout(domain, label);
	await fs.writeFile(file, files.loadPlist, { mode: 0o644 });
	try {
		await bootstrap(domain, file);
	} finally {
		// Also on failure: the file is what the next login loads, and what the
		// next sync compares against.
		if (files.loadPlist !== files.plist) await fs.writeFile(file, files.plist, { mode: 0o644 });
	}
}

/** Unloads an agent and deletes its file. Fine to call for one that is already gone. */
export async function removeAgent(dir: string, domain: string, label: string): Promise<void> {
	try {
		await bootout(domain, label);
	} finally {
		// A job launchd will not let go of still must not come back at login.
		await fs.rm(path.join(dir, agentFileName(label)), { force: true });
	}
}

/**
 * Synchronous removal of every agent under a prefix, for `onunload`, which
 * cannot await. Best-effort by design: there is nobody left to report to.
 */
export function removeAgentsSync(dir: string, domain: string, prefix: string): void {
	let names: string[];
	try {
		names = nodeFs.readdirSync(dir);
	} catch {
		return;
	}
	for (const label of labelsFrom(names, prefix)) {
		try {
			runSync(LAUNCHCTL, ["bootout", `${domain}/${label}`]);
		} catch {
			// Not loaded, or launchctl could not run. The file still goes.
		}
		try {
			nodeFs.rmSync(path.join(dir, agentFileName(label)), { force: true });
		} catch {
			// Nothing useful to do about it here.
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
