import nodeFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { run } from "./exec";

/**
 * The helper app every scheduled run goes through.
 *
 * macOS guards Desktop, Documents, Downloads, iCloud Drive and removable
 * volumes, and decides who is asking by the program launchd started. When that
 * program is a shell, the answer is fixed: `/bin/sh` ships with macOS, and
 * macOS never offers to grant a system binary access, so the job is refused
 * without a prompt and without an error anyone sees. A vault in one of those
 * folders would simply never run its jobs.
 *
 * So launchd starts this instead: a tiny app, built on the user's own Mac with
 * `osacompile`, whose only content is "run the launch script next to me". It
 * is not a system binary, so macOS treats it as an app in its own right — it
 * asks, once, whether "Obsidian Jobs" may use the folder, and remembers the
 * answer under that name in System Settings. Everything the job then starts
 * is covered by that answer.
 *
 * It lives outside every vault, in Application Support, for two reasons: it
 * is shared by all of them, so the question is asked once per folder rather
 * than once per vault, and a program inside a guarded folder would need
 * permission to read itself.
 */
export const HELPER_APP_NAME = "Obsidian Jobs";
export const HELPER_BUNDLE_ID = "com.github.decaf-dev.obsidian-jobs";

/**
 * Bumped whenever the app's contents change. macOS ties the access it granted
 * to the exact bytes of the app, so rebuilding it makes macOS ask again; this
 * is what keeps a rebuild from happening unless something really changed.
 */
export const HELPER_VERSION = "1";

export interface HelperPaths {
	/** `~/Library/Application Support/Obsidian Jobs`. */
	root: string;
	app: string;
	/** What launchd runs. */
	executable: string;
	launchScript: string;
	versionFile: string;
	/** One small file per vault, saying whether scheduled runs can reach it. */
	accessDir: string;
	/** One folder per vault, holding a named launcher for each loaded job. */
	launchersDir: string;
}

export function getHelperPaths(home: string = os.homedir()): HelperPaths {
	const root = path.join(home, "Library", "Application Support", HELPER_APP_NAME);
	const app = path.join(root, `${HELPER_APP_NAME}.app`);
	const resources = path.join(app, "Contents", "Resources");
	return {
		root,
		app,
		executable: path.join(app, "Contents", "MacOS", "applet"),
		launchScript: path.join(resources, "launch.sh"),
		versionFile: path.join(resources, "obsidian-jobs-version"),
		accessDir: path.join(root, "access"),
		launchersDir: path.join(root, "launchers"),
	};
}

// --- launchers ---------------------------------------------------------------
//
// macOS lists a background job under the name of the app its program sits in,
// so every job started straight from the helper is listed as "Obsidian Jobs"
// and a row in Login Items says nothing about which job it is.
//
// A launcher gives a job its own name without giving it its own program. It
// is a folder named after the job, "Obsidian Job (Backup).app", holding one
// link to the helper's contents. macOS reads the name from the folder and
// runs the helper's code, signature and all, so the folder access granted to
// the helper covers every launcher and nobody is asked again per job.

const LAUNCHER_PREFIX = "Obsidian Job";
/** Well under the 255 bytes a file name may have, with room for the prefix. */
const LAUNCHER_NAME_MAX_BYTES = 120;

/**
 * The name macOS shows for a job, as a folder name can carry it.
 *
 * A slash would split the path and macOS shows a colon as one, so both become
 * a dash. Control characters cannot go into the job's launchd file at all.
 */
export function launcherName(jobName: string): string {
	let cleaned = "";
	for (const character of jobName) {
		const code = character.codePointAt(0) ?? 0;
		if (character === "/" || character === ":") cleaned += "-";
		else if (code < 0x20 || code === 0x7f || code === 0xfffe || code === 0xffff) cleaned += " ";
		else cleaned += character;
	}
	cleaned = cleaned.replace(/\s+/g, " ").trim();

	let kept = "";
	for (const character of cleaned) {
		if (Buffer.byteLength(kept + character) > LAUNCHER_NAME_MAX_BYTES) break;
		kept += character;
	}
	kept = kept.trim();
	return `${LAUNCHER_PREFIX} (${kept === "" ? "Untitled" : kept})`;
}

export interface LauncherPaths {
	/** `launchers/<vault>/<job id>`: holds this job's launcher and nothing else. */
	dir: string;
	app: string;
	/** What launchd runs for this job. */
	executable: string;
}

export function getLauncherPaths(
	helper: HelperPaths,
	vault: string,
	jobId: string,
	jobName: string
): LauncherPaths {
	const dir = path.join(helper.launchersDir, vault, jobId);
	const app = path.join(dir, `${launcherName(jobName)}.app`);
	return { dir, app, executable: path.join(app, "Contents", "MacOS", "applet") };
}

async function entriesOf(dir: string): Promise<string[]> {
	try {
		return await fs.readdir(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

/**
 * Makes a job's launcher, and clears out the one it had under an earlier name.
 *
 * Removing a launcher never reaches the helper: the link is deleted, not what
 * it points at.
 */
export async function ensureLauncher(launcher: LauncherPaths, helper: HelperPaths): Promise<void> {
	const current = path.basename(launcher.app);
	for (const entry of await entriesOf(launcher.dir)) {
		if (entry !== current) await fs.rm(path.join(launcher.dir, entry), { recursive: true, force: true });
	}

	const target = path.join(helper.app, "Contents");
	const link = path.join(launcher.app, "Contents");
	await fs.mkdir(launcher.app, { recursive: true });
	try {
		if ((await fs.readlink(link)) === target) return;
	} catch {
		// Missing, or something other than a link: replaced below either way.
	}
	await fs.rm(link, { recursive: true, force: true });
	await fs.symlink(target, link);
}

/** Removes the launchers of a vault's jobs that are no longer loaded. */
export async function pruneLaunchers(
	helper: HelperPaths,
	vault: string,
	keep: ReadonlySet<string>
): Promise<void> {
	const dir = path.join(helper.launchersDir, vault);
	for (const jobId of await entriesOf(dir)) {
		if (!keep.has(jobId)) await fs.rm(path.join(dir, jobId), { recursive: true, force: true });
	}
}

export async function removeVaultLaunchers(helper: HelperPaths, vault: string): Promise<void> {
	await fs.rm(path.join(helper.launchersDir, vault), { recursive: true, force: true });
}

/** For `onunload`, which cannot wait on a promise. */
export function removeVaultLaunchersSync(helper: HelperPaths, vault: string): void {
	try {
		nodeFs.rmSync(path.join(helper.launchersDir, vault), { recursive: true, force: true });
	} catch {
		// Left behind at worst: an empty folder that the next load clears.
	}
}

/** Names of the variables a job's property list hands to the helper. */
export const ENV_RUNNER = "OBSIDIAN_JOBS_RUNNER";
export const ENV_ACCESS_FILE = "OBSIDIAN_JOBS_ACCESS_FILE";
export const ENV_JOB_ID = "OBSIDIAN_JOB_ID";
export const ENV_JOB_SCRIPT = "OBSIDIAN_JOB_SCRIPT";
export const ENV_VAULT_PATH = "OBSIDIAN_VAULT_PATH";

/**
 * The AppleScript the app is compiled from.
 *
 * Deliberately a single line of work. Paths never pass through AppleScript's
 * string handling: they stay in the environment, where the shell reads them,
 * so a vault path with an accent or an emoji in it arrives intact.
 */
export function buildAppleScript(): string {
	return [
		"on run",
		"\ttry",
		'\t\tdo shell script "/bin/sh " & quoted form of POSIX path of (path to resource "launch.sh")',
		"\tend try",
		"end run",
		"",
	].join("\n");
}

/**
 * The script inside the app that starts a job.
 *
 * Before anything else it tries to read the vault's runner, and records how
 * that went in a file outside the vault. That file is the only way the plugin
 * can learn that macOS is refusing scheduled runs: a refused run cannot write
 * into the vault, by definition, and nothing else reports it.
 *
 * With no job id it stops there, which is how the plugin asks the question on
 * its own schedule rather than waiting for a job to come due.
 */
export function buildLaunchScript(): string {
	return `#!/bin/sh
# Part of the ${HELPER_APP_NAME} helper app, generated by the Obsidian Jobs plugin.
# Do not edit: macOS ties the folder access it granted to this app's exact
# contents, and would ask for it again.

RUNNER="\${${ENV_RUNNER}:-}"
ACCESS_FILE="\${${ENV_ACCESS_FILE}:-}"
JOB_ID="\${${ENV_JOB_ID}:-}"
JOB_SCRIPT="\${${ENV_JOB_SCRIPT}:-}"
unset ${ENV_RUNNER} ${ENV_ACCESS_FILE} ${ENV_JOB_ID} ${ENV_JOB_SCRIPT}

# Opened by hand, or by anything that is not one of this plugin's jobs.
[ -n "$RUNNER" ] || exit 0

report() {
	[ -n "$ACCESS_FILE" ] || return 0
	printf '%s %s\\n' "$1" "$(date +%s)" > "$ACCESS_FILE.$$" 2>/dev/null &&
		mv -f "$ACCESS_FILE.$$" "$ACCESS_FILE" 2>/dev/null
}

if head -c 1 "$RUNNER" > /dev/null 2>&1; then
	report ok
else
	report blocked
	exit 0
fi

[ -n "$JOB_ID" ] || exit 0
exec /bin/sh "$RUNNER" "$JOB_ID" "$JOB_SCRIPT" > /dev/null 2>&1
`;
}

async function readText(file: string): Promise<string | null> {
	try {
		return await fs.readFile(file, "utf8");
	} catch {
		return null;
	}
}

/** Whether the app on disk is the one this version of the plugin builds, and still intact. */
async function isHelperCurrent(paths: HelperPaths): Promise<boolean> {
	if ((await readText(paths.versionFile))?.trim() !== HELPER_VERSION) return false;
	if ((await readText(paths.launchScript)) !== buildLaunchScript()) return false;
	try {
		// A bundle that was edited, or only half copied by a backup tool, no
		// longer matches its signature, and macOS would not honour its access.
		const verified = await run("/usr/bin/codesign", ["--verify", paths.app], { timeoutMs: 20_000 });
		return verified.code === 0;
	} catch {
		return false;
	}
}

async function mustSucceed(bin: string, args: readonly string[]): Promise<void> {
	const result = await run(bin, args, { timeoutMs: 60_000 });
	if (result.code !== 0) {
		const reason = (result.stderr.trim() || result.stdout.trim()).split("\n")[0] || `exit code ${result.code}`;
		throw new Error(`${path.basename(bin)} failed: ${reason}`);
	}
}

/**
 * Makes sure the helper app exists, building it when it is missing, damaged or
 * from another version. An app that is already right is left untouched, since
 * a rebuild would make macOS ask for folder access again.
 *
 * Everything used here ships with macOS: no developer tools are needed.
 */
export async function ensureHelperApp(paths: HelperPaths): Promise<void> {
	await fs.mkdir(paths.accessDir, { recursive: true });
	if (await isHelperCurrent(paths)) return;

	// Built to one side and moved into place, so a scheduled run never finds
	// a half-written app, and two builds at once cannot write into each other.
	const staging = await fs.mkdtemp(path.join(paths.root, ".build-"));
	try {
		const app = path.join(staging, path.basename(paths.app));
		const relative = (target: string) => path.join(app, path.relative(paths.app, target));

		const source = path.join(staging, "helper.applescript");
		await fs.writeFile(source, buildAppleScript());
		await mustSucceed("/usr/bin/osacompile", ["-o", app, source]);

		await fs.writeFile(relative(paths.launchScript), buildLaunchScript(), { mode: 0o755 });
		await fs.writeFile(relative(paths.versionFile), `${HELPER_VERSION}\n`);

		const info = path.join(app, "Contents", "Info.plist");
		// The identifier is the name macOS files the access under. LSUIElement
		// keeps the app out of the Dock and from taking focus each time a job
		// runs.
		await mustSucceed("/usr/bin/plutil", ["-replace", "CFBundleIdentifier", "-string", HELPER_BUNDLE_ID, info]);
		await mustSucceed("/usr/bin/plutil", ["-replace", "CFBundleName", "-string", HELPER_APP_NAME, info]);
		await mustSucceed("/usr/bin/plutil", ["-replace", "LSUIElement", "-bool", "true", info]);

		// Signed last: the signature covers the files added above.
		await mustSucceed("/usr/bin/codesign", ["--force", "--sign", "-", app]);

		try {
			await fs.rm(paths.app, { recursive: true, force: true });
			await fs.rename(app, paths.app);
		} catch (error) {
			// Another build got there first: a second vault opening at the same
			// moment, or this plugin being reloaded mid-start. Its app is as
			// good as this one, and keeping it means macOS sees one app rather
			// than two in quick succession.
			if (!(await isHelperCurrent(paths))) throw error;
		}
	} finally {
		await fs.rm(staging, { recursive: true, force: true });
	}
}

/** What the helper last found when it tried to read a vault's runner. */
export interface AccessState {
	state: "ok" | "blocked";
	/** Unix seconds. */
	at: number;
}

export function accessFilePath(paths: HelperPaths, vaultKey: string): string {
	return path.join(paths.accessDir, vaultKey);
}

export function parseAccessState(raw: string): AccessState | null {
	const [state, at] = raw.trim().split(/\s+/);
	if (state !== "ok" && state !== "blocked") return null;
	const seconds = Number(at);
	if (!Number.isFinite(seconds)) return null;
	return { state, at: seconds };
}

export async function readAccessState(file: string): Promise<AccessState | null> {
	const raw = await readText(file);
	return raw === null ? null : parseAccessState(raw);
}
