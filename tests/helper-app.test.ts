import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { run } from "../src/obsidian/exec";
import {
	ENV_ACCESS_FILE,
	ENV_JOB_ID,
	ENV_JOB_SCRIPT,
	ENV_RUNNER,
	HELPER_BUNDLE_ID,
	accessFilePath,
	buildAppleScript,
	buildLaunchScript,
	ensureHelperApp,
	ensureLauncher,
	getHelperPaths,
	getLauncherPaths,
	isGuardedLocation,
	launcherName,
	parseAccessState,
	pruneLauncherNames,
	pruneLaunchers,
	readAccessState,
	removeVaultLaunchers,
	removeVaultLaunchersSync,
} from "../src/obsidian/helper-app";

let dir: string;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "obsidian-jobs-helper-"));
});

afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

describe("getHelperPaths", () => {
	it("keeps everything under Application Support, outside any vault", () => {
		const paths = getHelperPaths("/Users/me");
		expect(paths.root).toBe("/Users/me/Library/Application Support/Obsidian Jobs");
		expect(paths.executable).toBe(`${paths.app}/Contents/MacOS/applet`);
		expect(paths.launchScript.startsWith(`${paths.app}/`)).toBe(true);
		expect(accessFilePath(paths, "0a1b2c3d")).toBe(`${paths.root}/access/0a1b2c3d`);
	});
});

describe("launcherName", () => {
	it("names a job so macOS can list it by what it is", () => {
		expect(launcherName("Slow")).toBe("Obsidian Job (Slow)");
		expect(launcherName("  Nightly   backup ")).toBe("Obsidian Job (Nightly backup)");
	});

	it("replaces what a folder name cannot carry", () => {
		expect(launcherName("Backup / Nightly sync")).toBe("Obsidian Job (Backup - Nightly sync)");
		expect(launcherName("Sync: photos")).toBe("Obsidian Job (Sync- photos)");
		expect(launcherName("tab\there\u0007")).toBe("Obsidian Job (tab here)");
	});

	it("falls back when nothing usable is left", () => {
		expect(launcherName("")).toBe("Obsidian Job (Untitled)");
		expect(launcherName(" \n ")).toBe("Obsidian Job (Untitled)");
	});

	it("keeps a long name inside what a file name may hold, without cutting a character in half", () => {
		const name = launcherName("備".repeat(200));
		expect(Buffer.byteLength(`${name}.app`)).toBeLessThanOrEqual(255);
		expect(name.endsWith("備)")).toBe(true);
	});
});

describe("launchers", () => {
	// A stand-in for the built helper: launchers only ever link to it.
	async function fakeHelper() {
		const helper = getHelperPaths(dir);
		await fs.mkdir(path.dirname(helper.executable), { recursive: true });
		await fs.writeFile(helper.executable, "#!/bin/sh\n", { mode: 0o755 });
		await fs.writeFile(path.join(helper.app, "Contents", "Info.plist"), "<plist/>\n");
		await fs.mkdir(path.dirname(helper.launchScript), { recursive: true });
		await fs.writeFile(helper.launchScript, "#!/bin/sh\n");
		return helper;
	}

	it("puts each job's launcher in its own folder under the vault's", () => {
		const helper = getHelperPaths("/Users/me");
		const launcher = getLauncherPaths(helper, "0a1b2c3d", "slow-sh-abc123", "Slow");
		expect(launcher.dir).toBe(`${helper.root}/launchers/0a1b2c3d/slow-sh-abc123`);
		expect(launcher.app).toBe(`${launcher.dir}/Obsidian Job (Slow).app`);
		// macOS titles the job's row with this file's name.
		expect(launcher.executable).toBe(`${launcher.app}/Contents/MacOS/Obsidian Job (Slow)`);
	});

	it("reaches the helper's program through a file named after the job", async () => {
		const helper = await fakeHelper();
		const launcher = getLauncherPaths(helper, "0a1b2c3d", "slow-1", "Slow");
		await ensureLauncher(launcher, helper);

		const contents = path.join(launcher.app, "Contents");
		expect(await fs.realpath(launcher.executable)).toBe(await fs.realpath(helper.executable));
		// The only program in it is the one named after the job.
		expect(await fs.readdir(path.join(contents, "MacOS"))).toEqual(["Obsidian Job (Slow)"]);
		// The rest of the helper is reached through it too, as links.
		expect((await fs.readdir(contents)).sort()).toEqual(["Info.plist", "MacOS", "Resources"]);
		expect(await fs.readlink(path.join(contents, "Info.plist"))).toBe(
			path.join(helper.app, "Contents", "Info.plist")
		);
		expect(await fs.realpath(path.join(contents, "Resources", "launch.sh"))).toBe(
			await fs.realpath(helper.launchScript)
		);
		// Asking again changes nothing.
		await ensureLauncher(launcher, helper);
		expect(await fs.readdir(launcher.dir)).toEqual(["Obsidian Job (Slow).app"]);
		expect(await fs.readdir(path.join(contents, "MacOS"))).toEqual(["Obsidian Job (Slow)"]);
	});

	it("keeps a job loaded by an earlier version running until it has been loaded again", async () => {
		const helper = await fakeHelper();
		const launcher = getLauncherPaths(helper, "0a1b2c3d", "slow-1", "Slow");
		// What 0.8.0 made: the whole of Contents as one link to the helper's.
		await fs.mkdir(launcher.app, { recursive: true });
		await fs.symlink(path.join(helper.app, "Contents"), path.join(launcher.app, "Contents"));
		const earlier = path.join(launcher.app, "Contents", "MacOS", "applet");

		await ensureLauncher(launcher, helper);
		const programs = path.join(launcher.app, "Contents", "MacOS");
		// launchd still starts the old path, so it has to go on working.
		expect((await fs.readdir(programs)).sort()).toEqual(["Obsidian Job (Slow)", "applet"]);
		expect(await fs.realpath(earlier)).toBe(await fs.realpath(helper.executable));
		// A second pass, while the reload is still waiting, leaves it there.
		await ensureLauncher(launcher, helper);
		expect((await fs.readdir(programs)).sort()).toEqual(["Obsidian Job (Slow)", "applet"]);

		await pruneLauncherNames(launcher);
		expect(await fs.readdir(programs)).toEqual(["Obsidian Job (Slow)"]);
		// Only the launcher's link went. The helper's program is untouched.
		expect((await fs.stat(helper.executable)).isFile()).toBe(true);
	});

	it("never prunes the helper's own program through a launcher that is still one link", async () => {
		const helper = await fakeHelper();
		const launcher = getLauncherPaths(helper, "0a1b2c3d", "slow-1", "Slow");
		await fs.mkdir(launcher.app, { recursive: true });
		await fs.symlink(path.join(helper.app, "Contents"), path.join(launcher.app, "Contents"));

		await pruneLauncherNames(launcher);
		expect((await fs.stat(helper.executable)).isFile()).toBe(true);
	});

	it("keeps the old name through a rename until it is pruned, and leaves the helper alone", async () => {
		const helper = await fakeHelper();
		await ensureLauncher(getLauncherPaths(helper, "0a1b2c3d", "slow-1", "Slow"), helper);
		const renamed = getLauncherPaths(helper, "0a1b2c3d", "slow-1", "Slower");
		await ensureLauncher(renamed, helper);

		// launchd may still be running the job through the old one.
		const dir = path.join(helper.launchersDir, "0a1b2c3d", "slow-1");
		expect((await fs.readdir(dir)).sort()).toEqual(["Obsidian Job (Slow).app", "Obsidian Job (Slower).app"]);

		await pruneLauncherNames(renamed);
		expect(await fs.readdir(dir)).toEqual(["Obsidian Job (Slower).app"]);
		expect((await fs.stat(helper.executable)).isFile()).toBe(true);
	});

	it("repairs a launcher whose link points somewhere else", async () => {
		const helper = await fakeHelper();
		const launcher = getLauncherPaths(helper, "0a1b2c3d", "slow-1", "Slow");
		await fs.mkdir(launcher.app, { recursive: true });
		await fs.symlink("/nowhere", path.join(launcher.app, "Contents"));

		await ensureLauncher(launcher, helper);
		expect(await fs.realpath(launcher.executable)).toBe(await fs.realpath(helper.executable));

		// One of the links inside it, too.
		await fs.rm(launcher.executable);
		await fs.symlink("/nowhere", launcher.executable);
		await ensureLauncher(launcher, helper);
		expect(await fs.realpath(launcher.executable)).toBe(await fs.realpath(helper.executable));
	});

	it("removes the launchers of jobs that are no longer loaded, for one vault only", async () => {
		const helper = await fakeHelper();
		await ensureLauncher(getLauncherPaths(helper, "aaaaaaaa", "keep-1", "Keep"), helper);
		await ensureLauncher(getLauncherPaths(helper, "aaaaaaaa", "drop-1", "Drop"), helper);
		await ensureLauncher(getLauncherPaths(helper, "bbbbbbbb", "drop-1", "Other vault"), helper);

		await pruneLaunchers(helper, "aaaaaaaa", new Set(["keep-1"]));
		expect(await fs.readdir(path.join(helper.launchersDir, "aaaaaaaa"))).toEqual(["keep-1"]);
		expect(await fs.readdir(path.join(helper.launchersDir, "bbbbbbbb"))).toEqual(["drop-1"]);
		// A vault with no launchers yet is not an error.
		await pruneLaunchers(helper, "cccccccc", new Set());

		await removeVaultLaunchers(helper, "aaaaaaaa");
		removeVaultLaunchersSync(helper, "bbbbbbbb");
		expect(await fs.readdir(helper.launchersDir)).toEqual([]);
		expect((await fs.stat(helper.executable)).isFile()).toBe(true);
	});
});

describe("isGuardedLocation", () => {
	it("knows the folders macOS asks about", () => {
		expect(isGuardedLocation("/Users/me/Desktop/Notes", "/Users/me")).toBe(true);
		expect(isGuardedLocation("/Users/me/Documents", "/Users/me")).toBe(true);
		expect(isGuardedLocation("/Users/me/Library/Mobile Documents/iCloud~md~obsidian/Documents/Notes", "/Users/me")).toBe(true);
		expect(isGuardedLocation("/Volumes/USB/Notes", "/Users/me")).toBe(true);
	});

	it("does not mistake a lookalike for one", () => {
		expect(isGuardedLocation("/Users/me/Vaults/Notes", "/Users/me")).toBe(false);
		expect(isGuardedLocation("/Users/me/Desktop-old/Notes", "/Users/me")).toBe(false);
	});
});

describe("buildAppleScript", () => {
	it("hands no path to AppleScript, only the script beside it", () => {
		const source = buildAppleScript();
		expect(source).toContain('path to resource "launch.sh"');
		expect(source).not.toContain("OBSIDIAN");
	});
});

describe("parseAccessState", () => {
	it("reads what the launch script writes", () => {
		expect(parseAccessState("ok 1797777417\n")).toEqual({ state: "ok", at: 1797777417 });
		expect(parseAccessState("blocked 1797777419")).toEqual({ state: "blocked", at: 1797777419 });
	});

	it("treats anything else as no answer", () => {
		for (const raw of ["", "ok", "maybe 12", "ok soon", "\n"]) expect(parseAccessState(raw)).toBeNull();
	});
});

// The launch script is plain sh, so it is run for real here rather than read.
describe("the launch script", () => {
	let launch: string;
	let vault: string;
	let runner: string;
	let accessFile: string;

	beforeEach(async () => {
		launch = path.join(dir, "launch.sh");
		vault = path.join(dir, "väult with 'quotes' ✨");
		runner = path.join(vault, "_runner.sh");
		accessFile = path.join(dir, "access");
		await fs.mkdir(vault);
		await fs.writeFile(launch, buildLaunchScript(), { mode: 0o755 });
		// Stands in for the real runner: records what it was given.
		await fs.writeFile(
			runner,
			[
				"#!/bin/sh",
				'printf "%s|%s|%s|%s\\n" "$1" "$2" "${OBSIDIAN_JOBS_RUNNER:-unset}" "${OBSIDIAN_JOB_ID:-unset}" > "$(dirname "$0")/ran.txt"',
				"exit 3",
				"",
			].join("\n")
		);
	});

	function launchWith(env: Record<string, string>) {
		return run("/bin/sh", [launch], { env: { PATH: "/usr/bin:/bin", ...env } });
	}

	it("starts the runner with the job's id and script, and records that it got through", async () => {
		const script = path.join(vault, "nightly backup.sh");
		const result = await launchWith({
			[ENV_RUNNER]: runner,
			[ENV_ACCESS_FILE]: accessFile,
			[ENV_JOB_ID]: "backup-sh-k3f9d2",
			[ENV_JOB_SCRIPT]: script,
		});

		// The runner's own exit code comes through untouched.
		expect(result.code).toBe(3);
		// Its own variables are not passed on, so a scheduled run and a manual
		// one see the same environment.
		expect(await fs.readFile(path.join(vault, "ran.txt"), "utf8")).toBe(
			`backup-sh-k3f9d2|${script}|unset|unset\n`
		);
		expect((await readAccessState(accessFile))?.state).toBe("ok");
	});

	it("records a runner it cannot read as blocked, and runs nothing", async () => {
		const result = await launchWith({
			[ENV_RUNNER]: path.join(dir, "nowhere", "_runner.sh"),
			[ENV_ACCESS_FILE]: accessFile,
			[ENV_JOB_ID]: "backup-sh-k3f9d2",
			[ENV_JOB_SCRIPT]: path.join(vault, "x.sh"),
		});
		expect(result.code).toBe(0);
		expect((await readAccessState(accessFile))?.state).toBe("blocked");
	});

	it("only checks access when there is no job id", async () => {
		const result = await launchWith({ [ENV_RUNNER]: runner, [ENV_ACCESS_FILE]: accessFile });
		expect(result.code).toBe(0);
		expect((await readAccessState(accessFile))?.state).toBe("ok");
		const ran = await fs.access(path.join(vault, "ran.txt")).then(
			() => true,
			() => false
		);
		expect(ran).toBe(false);
	});

	it("does nothing at all when opened by hand", async () => {
		const result = await launchWith({});
		expect(result.code).toBe(0);
		expect(await readAccessState(accessFile)).toBeNull();
	});

	it("replaces an earlier answer rather than appending to it", async () => {
		await fs.writeFile(accessFile, "blocked 1\n");
		await launchWith({ [ENV_RUNNER]: runner, [ENV_ACCESS_FILE]: accessFile });
		expect((await fs.readFile(accessFile, "utf8")).trim().split("\n")).toHaveLength(1);
		expect((await readAccessState(accessFile))?.state).toBe("ok");
	});
});

// Builds a real app, with the tools that ship with macOS, in a throwaway home
// folder. Nothing is launched and nothing outside the temp folder is touched.
describe.skipIf(process.platform !== "darwin")("ensureHelperApp", () => {
	async function identity(app: string): Promise<string> {
		const result = await run("/usr/bin/codesign", ["-d", "-vvv", app]);
		const hash = /^CDHash=(\w+)$/m.exec(result.stderr);
		if (hash === null) throw new Error(`no CDHash in: ${result.stderr}`);
		return hash[1];
	}

	it("builds a signed app that macOS will treat as its own program", async () => {
		const paths = getHelperPaths(dir);
		await ensureHelperApp(paths);

		expect((await run("/usr/bin/codesign", ["--verify", paths.app])).code).toBe(0);
		expect(await fs.readFile(paths.launchScript, "utf8")).toBe(buildLaunchScript());
		expect((await fs.stat(paths.executable)).mode & 0o111).not.toBe(0);

		const info = path.join(paths.app, "Contents", "Info.plist");
		const read = async (key: string) =>
			(await run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", info])).stdout.trim();
		expect(await read("CFBundleIdentifier")).toBe(HELPER_BUNDLE_ID);
		expect(await read("LSUIElement")).toBe("true");

		// No build leftovers beside the app.
		expect((await fs.readdir(paths.root)).sort()).toEqual(["Obsidian Jobs.app", "access"]);
	});

	it("runs as the same program through a job's launcher", async () => {
		const paths = getHelperPaths(dir);
		await ensureHelperApp(paths);
		const launcher = getLauncherPaths(paths, "0a1b2c3d", "slow-1", "Slow");
		await ensureLauncher(launcher, paths);

		// The same code, so macOS applies the access it gave the helper. The
		// program is asked rather than the folder around it: a link is
		// followed to the helper's own file, by codesign here and by macOS
		// when it starts the job, so what runs is the helper itself. The
		// folder only lends the name, and is not a signed app in its own right.
		expect(await identity(launcher.executable)).toBe(await identity(paths.app));
		expect((await run("/usr/bin/codesign", ["--verify", launcher.executable])).code).toBe(0);

		// And it still finds the launch script beside it.
		const runner = path.join(dir, "_runner.sh");
		await fs.writeFile(runner, "#!/bin/sh\n");
		const accessFile = accessFilePath(paths, "0a1b2c3d");
		const result = await run(launcher.executable, [], {
			env: { ...process.env, [ENV_RUNNER]: runner, [ENV_ACCESS_FILE]: accessFile },
		});
		expect(result.code).toBe(0);
		expect((await readAccessState(accessFile))?.state).toBe("ok");
	});

	it("leaves an app that is already right alone, so macOS keeps its access", async () => {
		const paths = getHelperPaths(dir);
		await ensureHelperApp(paths);
		const before = await identity(paths.app);
		await ensureHelperApp(paths);
		expect(await identity(paths.app)).toBe(before);
	});

	it("survives two builds racing for the same place", async () => {
		const paths = getHelperPaths(dir);
		await Promise.all([ensureHelperApp(paths), ensureHelperApp(paths), ensureHelperApp(paths)]);

		expect((await run("/usr/bin/codesign", ["--verify", paths.app])).code).toBe(0);
		expect((await fs.readdir(paths.root)).sort()).toEqual(["Obsidian Jobs.app", "access"]);
	});

	it("takes over a build lock left behind by a build that never finished", async () => {
		const paths = getHelperPaths(dir);
		await fs.mkdir(path.join(paths.root, ".build.lock"), { recursive: true });
		const longAgo = new Date(Date.now() - 60 * 60_000);
		await fs.utimes(path.join(paths.root, ".build.lock"), longAgo, longAgo);

		await ensureHelperApp(paths);
		expect((await run("/usr/bin/codesign", ["--verify", paths.app])).code).toBe(0);
		expect((await fs.readdir(paths.root)).sort()).toEqual(["Obsidian Jobs.app", "access"]);
	});

	it("rebuilds an app that has been tampered with", async () => {
		const paths = getHelperPaths(dir);
		await ensureHelperApp(paths);
		await fs.appendFile(paths.launchScript, "\necho injected\n");

		await ensureHelperApp(paths);
		expect(await fs.readFile(paths.launchScript, "utf8")).toBe(buildLaunchScript());
		expect((await run("/usr/bin/codesign", ["--verify", paths.app])).code).toBe(0);
	});
});
