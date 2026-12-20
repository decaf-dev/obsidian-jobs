import nodeFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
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
// The helper has no known developer, and macOS titles the row for such a job
// with the file name of the program launchd starts. The helper's program is
// called `applet`, the name `osacompile` gives everything it builds, so a job
// started straight from the helper is a row called "applet" in App Background
// Activity, and so is every other job.
//
// A launcher gives a job its own name without giving it its own program. It
// is an app folder named after the job, "Obsidian Job (Backup).app", and all
// it holds is links: one to each part of the helper's contents, and one to
// the helper's program under the job's name. macOS shows the link's name and
// runs the helper's code, signature and all, so the folder access granted to
// the helper covers every launcher and nobody is asked again per job.
//
// The folder is not optional. Started through a bare link with no app folder
// around it, the helper cannot find its own contents and never finishes.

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
	const name = launcherName(jobName);
	const app = path.join(dir, `${name}.app`);
	// The file name is what macOS shows, so it carries the job's name too.
	return { dir, app, executable: path.join(app, "Contents", "MacOS", name) };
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
 * Makes a job's launcher. A launcher it had under an earlier name is left in
 * place: launchd may still be running the job through it, so it goes only once
 * the job has been loaded under the new one. See `pruneLauncherNames`.
 */
export async function ensureLauncher(launcher: LauncherPaths, helper: HelperPaths): Promise<void> {
	const source = path.join(helper.app, "Contents");
	const contents = path.join(launcher.app, "Contents");
	const programs = path.dirname(launcher.executable);

	// Up to 0.8.0 `Contents` was itself a link to the helper's, and launchd ran
	// the job as `Contents/MacOS/applet`. It goes on starting that path until
	// the job is loaded again, which waits for a run in progress, so the old
	// name is kept alongside the new one. `pruneLauncherNames` takes it away.
	const earlier = await isLink(contents);
	if (earlier) await fs.rm(contents, { force: true });

	await fs.mkdir(programs, { recursive: true });
	if (earlier) await linkTo(path.join(programs, path.basename(helper.executable)), helper.executable);
	await linkTo(launcher.executable, helper.executable);

	// Everything else the helper is made of: its settings, its script and its
	// signature. Linked rather than copied, so the launcher is the helper as
	// far as macOS is concerned, and stays so when the helper is rebuilt.
	for (const entry of await fs.readdir(source)) {
		if (entry === path.basename(programs)) continue;
		await linkTo(path.join(contents, entry), path.join(source, entry));
	}
}

async function isLink(file: string): Promise<boolean> {
	try {
		return (await fs.lstat(file)).isSymbolicLink();
	} catch {
		return false;
	}
}

async function linkTo(link: string, target: string): Promise<void> {
	try {
		if ((await fs.readlink(link)) === target) return;
	} catch {
		// Missing, or something other than a link: replaced below either way.
	}
	await fs.rm(link, { recursive: true, force: true });
	await fs.symlink(target, link);
}

/**
 * Clears out the launchers a job had under earlier names, once launchd has
 * been pointed at the current one. That includes the program name an earlier
 * version ran the job by, inside the current launcher.
 *
 * Removing a launcher never reaches the helper: the link is deleted, not what
 * it points at.
 */
export async function pruneLauncherNames(launcher: LauncherPaths): Promise<void> {
	const current = path.basename(launcher.app);
	for (const entry of await entriesOf(launcher.dir)) {
		if (entry !== current) await fs.rm(path.join(launcher.dir, entry), { recursive: true, force: true });
	}

	const programs = path.dirname(launcher.executable);
	for (const entry of await entriesOf(programs)) {
		if (entry === path.basename(launcher.executable)) continue;
		// Links only. A launcher holds nothing else, and should this folder
		// ever be reached through a link to the helper's own, the helper's
		// program is a real file and is left where it is.
		const file = path.join(programs, entry);
		if (await isLink(file)) await fs.rm(file, { force: true });
	}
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

	// One build at a time, across every vault and every window: the helper is
	// shared, and two builds replacing it in turn would have macOS see two new
	// apps in quick succession.
	const release = await acquireBuildLock(paths);
	try {
		// Whoever held the lock may have built it already.
		if (await isHelperCurrent(paths)) return;
		await buildAndPublish(paths);
	} finally {
		await release();
	}
}

/** How long a build may hold the lock before another build treats it as abandoned. */
const BUILD_LOCK_STALE_MS = 5 * 60_000;
/** How long a build waits for another one to finish. */
const BUILD_LOCK_WAIT_MS = 3 * 60_000;

async function acquireBuildLock(paths: HelperPaths): Promise<() => Promise<void>> {
	const lock = path.join(paths.root, ".build.lock");
	const deadline = Date.now() + BUILD_LOCK_WAIT_MS;
	for (;;) {
		try {
			// mkdir either creates the folder or fails: exactly one caller wins.
			await fs.mkdir(lock);
			return () => fs.rm(lock, { recursive: true, force: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		try {
			const { mtimeMs } = await fs.stat(lock);
			if (Date.now() - mtimeMs > BUILD_LOCK_STALE_MS) {
				// Left by a build that never finished, such as Obsidian quitting
				// mid-build. Renamed aside first, so of two builds that both saw
				// it, only one clears it.
				const stale = `${lock}.stale.${process.pid}.${Date.now()}`;
				await fs.rename(lock, stale);
				await fs.rm(stale, { recursive: true, force: true });
				continue;
			}
		} catch {
			// Gone between the two calls, or renamed by someone else: try again.
			continue;
		}
		if (Date.now() > deadline) throw new Error("Another build of the helper app did not finish");
		await sleep(250);
	}
}

async function buildAndPublish(paths: HelperPaths): Promise<void> {
	// Built to one side and moved into place, so a scheduled run never finds a
	// half-written app.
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

		await publish(app, paths.app, staging);
	} finally {
		await fs.rm(staging, { recursive: true, force: true });
	}
}

/**
 * Moves a finished app into place.
 *
 * Two renames, each atomic, rather than deleting the live app and then moving
 * the new one in: a job that starts during a recursive delete would find half
 * an app, where between the renames there is no app for only a moment. The old
 * app is deleted after, once nothing can be reaching for it by that path.
 */
async function publish(built: string, live: string, staging: string): Promise<void> {
	const retired = path.join(staging, "retired.app");
	let hadLive = true;
	try {
		await fs.rename(live, retired);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		hadLive = false;
	}
	try {
		await fs.rename(built, live);
	} catch (error) {
		// Put the old one back rather than leave no app at all.
		if (hadLive) await fs.rename(retired, live).catch(() => undefined);
		throw error;
	}
}

/**
 * Whether macOS guards the folder a vault is in, and so will ask before the
 * helper can reach it: Desktop, Documents, Downloads, iCloud Drive, and any
 * other volume.
 */
export function isGuardedLocation(vault: string, home: string = os.homedir()): boolean {
	const target = path.resolve(vault);
	const inside = (dir: string) => target === dir || target.startsWith(`${dir}${path.sep}`);
	const guarded = ["Desktop", "Documents", "Downloads", path.join("Library", "Mobile Documents")];
	return guarded.some((dir) => inside(path.join(home, dir))) || inside(path.join(path.sep, "Volumes"));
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
