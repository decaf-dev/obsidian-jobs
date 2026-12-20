/**
 * The service's lifecycle against a stand-in for launchd.
 *
 * Everything the service touches lives in a temporary folder: the vault, the
 * LaunchAgents folder and the helper's folder. `launchctl` is replaced by a
 * small model of launchd that holds loaded jobs in memory and answers `print`,
 * `bootstrap`, `bootout` and `list` the way the real one does, so the real
 * `installAgent`, `removeAgent` and `listOwnedLabels` run unchanged on top.
 */
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import type { Mock } from "bun:test";
import nodeFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// The service uses window timers, and keeps its queue on the window. There is
// no window outside Obsidian, so the global object stands in for it.
(globalThis as unknown as { window: unknown }).window = globalThis;

// --- a stand-in for launchd --------------------------------------------------

interface LoadedJob {
	running: boolean;
}

const launchd = new Map<string, LoadedJob>();
const notices: string[] = [];
let failBootstrap = false;
let failBootout = false;
let duringBootstrap: (() => void) | null = null;
/** What `ps` prints, or null for a `ps` that fails. */
let psOutput: string | null = null;
/** Every time the runner was started, by Run now. */
let runnerCalls = 0;
let runnerCode = 0;
let runnerPath = "";
let scanFails = false;
let helperFails = false;

function labelOf(target: string): string {
	return target.slice(target.lastIndexOf("/") + 1);
}

async function fakeRun(bin: string, args: readonly string[]) {
	const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
	if (bin === "/bin/ps") return psOutput === null ? { code: 1, stdout: "", stderr: "ps failed" } : ok(psOutput);
	if (bin === runnerPath) {
		runnerCalls++;
		// Long enough for a second start to arrive while this one is going.
		await new Promise((resolve) => setTimeout(resolve, 20));
		return { code: runnerCode, stdout: "", stderr: "" };
	}
	if (bin !== "/bin/launchctl") return { code: 1, stdout: "", stderr: "not available in tests" };
	const [command, ...rest] = args;
	switch (command) {
		case "print": {
			const job = launchd.get(labelOf(rest[0]));
			if (job === undefined) return { code: 113, stdout: "", stderr: "Could not find service" };
			return ok(`${rest[0]} = {\n\tstate = ${job.running ? "running" : "not running"}\n}\n`);
		}
		case "bootstrap": {
			duringBootstrap?.();
			if (failBootstrap) return { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
			launchd.set(path.basename(rest[1], ".plist"), { running: false });
			return ok();
		}
		case "bootout": {
			if (failBootout) return { code: 5, stdout: "", stderr: "Boot-out failed: 5: Input/output error" };
			const existed = launchd.delete(labelOf(rest[0]));
			return existed ? ok() : { code: 3, stdout: "", stderr: "No such process" };
		}
		case "list":
			return ok(["PID\tStatus\tLabel", ...[...launchd.keys()].map((label) => `-\t0\t${label}`)].join("\n"));
		default:
			return { code: 1, stdout: "", stderr: `unexpected ${command}` };
	}
}

void mock.module("obsidian", () => ({
	Notice: class {
		constructor(text: string) {
			notices.push(text);
		}
	},
	// Immediate, so a requested sync is queued at once and `settle` sees it.
	debounce: (fn: () => void) => Object.assign(() => fn(), { cancel: () => undefined }),
	FileSystemAdapter: class {
		constructor(readonly basePath: string) {}
		getBasePath() {
			return this.basePath;
		}
	},
}));

void mock.module("../src/obsidian/exec", () => ({
	run: fakeRun,
	runSync: () => ({ code: 1, stdout: "", stderr: "" }),
	CommandNotFoundError: class extends Error {},
}));

let root: string;
// mock.module replaces a module's exports in place, so the originals are
// copied out first.
const realLaunchctl = { ...(await import("../src/obsidian/launchctl")) };
void mock.module("../src/obsidian/launchctl", () => ({
	...realLaunchctl,
	launchAgentsDir: () => path.join(root, "LaunchAgents"),
	// The real one unloads through a background shell and the real launchctl.
	removeAgentsSync: (dir: string, _domain: string, prefix: string, extra: readonly string[] = []) => {
		for (const name of nodeFs.existsSync(dir) ? nodeFs.readdirSync(dir) : []) {
			if (name.startsWith(prefix)) nodeFs.rmSync(path.join(dir, name));
		}
		for (const label of [...launchd.keys()]) {
			if (label.startsWith(prefix) || extra.includes(label)) launchd.delete(label);
		}
		return Promise.resolve();
	},
}));
const realHelper = { ...(await import("../src/obsidian/helper-app")) };
void mock.module("../src/obsidian/helper-app", () => ({
	...realHelper,
	getHelperPaths: () => realHelper.getHelperPaths(root),
	ensureHelperApp: async (paths: { accessDir: string; executable: string }) => {
		await fs.mkdir(paths.accessDir, { recursive: true });
		if (helperFails) throw new Error("osacompile failed: timed out");
		// A launcher is made of links to the helper's contents, so the
		// stand-in needs some: its program is enough.
		await fs.mkdir(path.dirname(paths.executable), { recursive: true });
		await fs.writeFile(paths.executable, "#!/bin/sh\n", { mode: 0o755 });
	},
}));
const realScanner = { ...(await import("../src/obsidian/script-scanner")) };
void mock.module("../src/obsidian/script-scanner", () => ({
	...realScanner,
	scanScripts: (...args: Parameters<typeof realScanner.scanScripts>) => {
		if (scanFails) return Promise.reject(new Error("EACCES: permission denied, scandir"));
		return realScanner.scanScripts(...args);
	},
}));
const { FileSystemAdapter } = await import("obsidian");
// The stand-in above takes the vault's path; the real one is made by Obsidian.
const StandInAdapter = FileSystemAdapter as unknown as new (basePath: string) => object;
const { JobService } = await import("../src/obsidian/job-service");
const { enqueueAgentWork } = await import("../src/obsidian/agent-queue");
const { accessFilePath, getHelperPaths } = realHelper;
const { agentLabel, vaultKey } = await import("../src/obsidian/launch-agent");
const { RUNNER_FILE_NAME, sanitizeSettings } = await import("../src/obsidian/settings");
const { getLockPath, getStatusPath } = await import("../src/obsidian/vault-paths");
const { STOPPED_EXIT_CODE } = await import("../src/obsidian/runner-script");
type Job = import("../src/obsidian/settings").Job;
type Service = InstanceType<typeof JobService>;

// --- a vault ----------------------------------------------------------------

const JOB_ID = "hello-sh-abc123";
const OTHER_ID = "other-sh-abc123";
let vault: string;
let agentsDir: string;
let key: string;
let service: Service;

function job(overrides: Partial<Job> = {}): Job {
	return {
		id: JOB_ID,
		fileName: "hello.sh",
		name: "Hello",
		schedule: { kind: "hours", every: 1 },
		runAtLogin: false,
		enabled: true,
		missing: false,
		...overrides,
	};
}

interface Command {
	id: string;
	name: string;
	callback: () => void;
}

function makePlugin(jobs: Job[], includedFiles: string[] = []) {
	// The real command registration runs against this, so the palette's
	// contents can be checked rather than assumed.
	const commands = new Map<string, Command>();
	return {
		settings: { ...sanitizeSettings({}), jobs, includedFiles },
		upgradedFromIgnoreLists: false,
		saveSettings: async () => undefined,
		manifest: { version: "0.0.0-test", id: "jobs" },
		app: { vault: { adapter: new StandInAdapter(vault), configDir: ".obsidian" } },
		commands,
		addCommand: (command: Command) => void commands.set(command.id, command),
		removeCommand: (id: string) => void commands.delete(id),
	};
}

function makeService(jobs: Job[], includedFiles: string[] = []): Service {
	return new JobService(makePlugin(jobs, includedFiles) as never);
}

async function writeScript(fileName: string): Promise<void> {
	const full = path.join(vault, ".obsidian", "jobs", fileName);
	await fs.writeFile(full, "#!/bin/sh\necho hello\n", { mode: 0o755 });
}

/** Waits for everything queued against this vault's agents. */
async function settle(): Promise<void> {
	for (let round = 0; round < 3; round++) {
		await enqueueAgentWork(key, async () => undefined);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

async function agentFiles(): Promise<string[]> {
	return (await fs.readdir(agentsDir).catch(() => [])).filter((name) => name.endsWith(".plist"));
}

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "obsidian-jobs-service-"));
	vault = path.join(root, "vault");
	agentsDir = path.join(root, "LaunchAgents");
	key = vaultKey(vault);
	const folder = path.join(vault, ".obsidian", "jobs");
	await fs.mkdir(folder, { recursive: true });
	await fs.writeFile(path.join(folder, "hello.sh"), "#!/bin/sh\necho hello\n", { mode: 0o755 });

	// Access already granted, so no check starts and waits on a prompt.
	const helper = getHelperPaths(root);
	await fs.mkdir(helper.accessDir, { recursive: true });
	await fs.writeFile(accessFilePath(helper, key), `ok ${Math.floor(Date.now() / 1000)}\n`);

	launchd.clear();
	notices.length = 0;
	failBootstrap = false;
	failBootout = false;
	duringBootstrap = null;
	psOutput = null;
	runnerCalls = 0;
	runnerCode = 0;
	runnerPath = path.join(vault, ".obsidian", "jobs", RUNNER_FILE_NAME);
	scanFails = false;
	helperFails = false;
});

afterEach(async () => {
	service?.dispose();
	await settle();
	await fs.rm(root, { recursive: true, force: true });
});

// --- the tests ----------------------------------------------------------------
describe("JobService against launchd", () => {
	it("schedules an enabled job on start", async () => {
		service = makeService([job()]);
		await service.initialize();
		await settle();

		expect([...launchd.keys()]).toEqual([agentLabel(key, JOB_ID)]);
		expect(await agentFiles()).toEqual([`${agentLabel(key, JOB_ID)}.plist`]);
		expect(service.getViews()[0].scheduled).toBe(true);
	});

	it("keeps the agents it already has when the first scan fails", async () => {
		const label = agentLabel(key, JOB_ID);
		await fs.mkdir(agentsDir, { recursive: true });
		await fs.writeFile(path.join(agentsDir, `${label}.plist`), "<plist/>");
		launchd.set(label, { running: false });

		scanFails = true;
		service = makeService([job()]);
		await service.initialize();
		await settle();

		expect(launchd.has(label)).toBe(true);
		expect(await agentFiles()).toEqual([`${label}.plist`]);

		// The first scan that works brings it in line instead.
		scanFails = false;
		await service.rescan();
		await settle();
		expect(launchd.has(label)).toBe(true);
		expect(await fs.readFile(path.join(agentsDir, `${label}.plist`), "utf8")).toContain(JOB_ID);
	});

	it("leaves nothing behind when the plugin is disabled in the middle of a sync", async () => {
		service = makeService([job()]);
		// Disabled while launchd is loading the job: the sync carries on afterwards.
		duringBootstrap = () => {
			duringBootstrap = null;
			service.teardownAgentsSync();
			service.dispose();
		};
		await service.initialize();
		await settle();

		expect([...launchd.keys()]).toEqual([]);
		expect(await agentFiles()).toEqual([]);
		const launchers = path.join(getHelperPaths(root).launchersDir, key);
		expect(await fs.readdir(launchers).catch(() => [])).toEqual([]);
	});

	it("tries a job launchd refused again on a later poll", async () => {
		failBootstrap = true;
		service = makeService([job()]);
		await service.initialize();
		await settle();
		expect(service.getViews()[0].scheduled).toBe(false);

		failBootstrap = false;
		// The wait before a retry has passed.
		(service as unknown as { retryAt: number }).retryAt = 0;
		await (service as unknown as { poll(): Promise<void> }).poll();
		await settle();

		expect(launchd.has(agentLabel(key, JOB_ID))).toBe(true);
		expect(service.getViews()[0].scheduled).toBe(true);
	});

	it("does not retry before the wait is up", async () => {
		failBootstrap = true;
		service = makeService([job()]);
		await service.initialize();
		await settle();

		failBootstrap = false;
		await (service as unknown as { poll(): Promise<void> }).poll();
		await settle();
		expect(launchd.size).toBe(0);
	});

	it("recovers on a rescan from a helper app that failed to build", async () => {
		helperFails = true;
		service = makeService([job()]);
		await service.initialize();
		await settle();
		expect(launchd.size).toBe(0);
		expect(service.getDiagnostics().map((d) => d.message)).toContain(
			"The helper app that runs scheduled jobs could not be built."
		);

		helperFails = false;
		await service.rescan();
		await settle();
		expect(launchd.has(agentLabel(key, JOB_ID))).toBe(true);
		expect(service.getDiagnostics()).toEqual([]);
	});

	it("waits for a running job to finish before reloading it", async () => {
		const label = agentLabel(key, JOB_ID);
		service = makeService([job()]);
		await service.initialize();
		await settle();
		const before = await fs.readFile(path.join(agentsDir, `${label}.plist`), "utf8");

		launchd.set(label, { running: true });
		await service.updateJob(JOB_ID, { schedule: { kind: "minutes", every: 15 } });
		await settle();
		// Left as it was, still loaded, still running.
		expect(launchd.get(label)).toEqual({ running: true });
		expect(await fs.readFile(path.join(agentsDir, `${label}.plist`), "utf8")).toBe(before);

		launchd.set(label, { running: false });
		await (service as unknown as { poll(): Promise<void> }).poll();
		await settle();
		expect(await fs.readFile(path.join(agentsDir, `${label}.plist`), "utf8")).not.toBe(before);
		expect(launchd.get(label)).toEqual({ running: false });
	});

	it("finds a job launchd still holds after its file was deleted, and unloads it", async () => {
		// What a failed unload leaves: loaded, but no file.
		const stray = agentLabel(key, "gone-sh-zzz999");
		launchd.set(stray, { running: false });

		service = makeService([job()]);
		await service.initialize();
		await settle();
		expect(launchd.has(stray)).toBe(false);
		expect(launchd.has(agentLabel(key, JOB_ID))).toBe(true);
	});

	it("unloads every job on Remove all, even when one of them will not go", async () => {
		const other = agentLabel(key, "other-sh-aaa111");
		const folder = path.join(vault, ".obsidian", "jobs");
		await fs.writeFile(path.join(folder, "other.sh"), "#!/bin/sh\n", { mode: 0o755 });
		service = makeService([job(), job({ id: "other-sh-aaa111", fileName: "other.sh", name: "Other" })]);
		await service.initialize();
		await settle();
		expect(launchd.has(other)).toBe(true);

		// launchd keeps refusing the first one.
		const realDelete = launchd.delete.bind(launchd);
		launchd.delete = (label: string) => (label === agentLabel(key, JOB_ID) ? false : realDelete(label));
		try {
			await service.removeAllManagedJobs();
		} finally {
			launchd.delete = realDelete;
		}
		expect(launchd.has(other)).toBe(false);
		expect(notices.at(-1)).toContain("did not unload one of them");
	});

	it("lists and schedules only the scripts on the include list", async () => {
		await writeScript("other.sh");
		service = makeService([job(), job({ id: OTHER_ID, fileName: "other.sh", name: "Other" })], ["other.sh"]);
		await service.initialize();
		await settle();

		expect(service.getViews().map((view) => view.job.fileName)).toEqual(["other.sh"]);
		expect(await agentFiles()).toEqual([`${agentLabel(key, OTHER_ID)}.plist`]);
		// The script left out is still offered, and its job is still kept.
		expect(service.getScriptNames()).toEqual(["hello.sh", "other.sh"]);
	});

	it("takes every other job off launchd when a first script is included, and keeps what they were", async () => {
		await writeScript("other.sh");
		service = makeService([job(), job({ id: OTHER_ID, fileName: "other.sh", name: "Other" })]);
		await service.initialize();
		await settle();
		expect(await agentFiles()).toHaveLength(2);

		await service.includeFile("other.sh");
		await settle();

		expect(service.getViews().map((view) => view.job.name)).toEqual(["Other"]);
		expect([...launchd.keys()]).toEqual([agentLabel(key, OTHER_ID)]);
		expect(notices).toContain("Obsidian Job (Hello) is no longer in Include files, so it is coming off its schedule.");

		// Off the list again, so every script is a job, as it was before.
		await service.excludeFile("other.sh");
		await settle();

		expect(service.getViews().map((view) => view.job)).toEqual([
			job(),
			job({ id: OTHER_ID, fileName: "other.sh", name: "Other" }),
		]);
		expect(await agentFiles()).toHaveLength(2);
		expect(notices).toContain("Obsidian Job (Hello) is in Include files again, so it is going back on its schedule.");
	});

	it("does not give a script a row when it turns up while others are included", async () => {
		service = makeService([job()], ["hello.sh"]);
		await service.initialize();
		await writeScript("new.sh");
		await service.refreshFromDisk();
		await settle();

		expect(service.getViews().map((view) => view.job.fileName)).toEqual(["hello.sh"]);
		expect(service.getScriptNames()).toEqual(["hello.sh", "new.sh"]);
	});

	it("keeps an included job on its schedule when its script moves to another folder", async () => {
		await writeScript("other.sh");
		const plugin = makePlugin([job(), job({ id: OTHER_ID, fileName: "other.sh", name: "Other" })], ["hello.sh"]);
		service = new JobService(plugin as never);
		await service.initialize();
		await settle();

		const folder = path.join(vault, ".obsidian", "jobs");
		await fs.mkdir(path.join(folder, "tools"));
		await fs.rename(path.join(folder, "hello.sh"), path.join(folder, "tools", "hello.sh"));
		await service.refreshFromDisk();
		await settle();

		expect(plugin.settings.includedFiles).toEqual(["tools/hello.sh"]);
		expect(service.getViews().map((view) => view.job)).toEqual([job({ fileName: "tools/hello.sh" })]);
		expect([...launchd.keys()]).toEqual([agentLabel(key, JOB_ID)]);
	});

	it("says nothing when a script that was left out is deleted", async () => {
		await writeScript("other.sh");
		service = makeService([job(), job({ id: OTHER_ID, fileName: "other.sh", name: "Other" })], ["hello.sh"]);
		await service.initialize();
		await settle();
		notices.length = 0;

		await fs.rm(path.join(vault, ".obsidian", "jobs", "other.sh"));
		await service.refreshFromDisk();
		await settle();

		expect(notices).toEqual([]);
		expect(service.getViews().map((view) => view.job.fileName)).toEqual(["hello.sh"]);
	});

	it("reorders by the positions on screen when some jobs are left out", async () => {
		await writeScript("b.sh");
		await writeScript("c.sh");
		const plugin = makePlugin(
			[
				job({ enabled: false }),
				job({ id: "b-sh-abc123", fileName: "b.sh", name: "B", enabled: false }),
				job({ id: "c-sh-abc123", fileName: "c.sh", name: "C", enabled: false }),
			],
			["hello.sh", "c.sh"]
		);
		service = new JobService(plugin as never);
		await service.initialize();
		await settle();

		// Dropped on the second of the two rows shown.
		await service.moveJob(JOB_ID, 1);

		expect(service.getViews().map((view) => view.job.fileName)).toEqual(["c.sh", "hello.sh"]);
		expect(plugin.settings.jobs).toHaveLength(3);
	});

	it("keeps a left-out job as it was while its folder cannot be read", async () => {
		if (process.getuid?.() === 0) return;
		const folder = path.join(vault, ".obsidian", "jobs");
		await fs.mkdir(path.join(folder, "archive"));
		await writeScript("archive/old.sh");
		const old = job({ id: "archive-old-sh-abc123", fileName: "archive/old.sh", name: "Old" });
		const plugin = makePlugin([job(), old], ["hello.sh"]);
		service = new JobService(plugin as never);
		await service.initialize();
		await settle();

		await fs.chmod(path.join(folder, "archive"), 0o000);
		try {
			await service.refreshFromDisk();
			await settle();
			expect(plugin.settings.jobs).toEqual([job(), old]);
			expect(service.getDiagnostics()).toEqual([]);

			// Readable again: still the same job, not a new disabled one.
			await fs.chmod(path.join(folder, "archive"), 0o755);
			await service.refreshFromDisk();
			expect(plugin.settings.jobs).toEqual([job(), old]);
		} finally {
			await fs.chmod(path.join(folder, "archive"), 0o755);
		}
	});

	it("offers the scripts it could read when a folder cannot be read, so one can be picked to get past it", async () => {
		if (process.getuid?.() === 0) return;
		const folder = path.join(vault, ".obsidian", "jobs");
		await fs.mkdir(path.join(folder, "locked"));
		await writeScript("locked/inside.sh");
		await fs.chmod(path.join(folder, "locked"), 0o000);
		try {
			const plugin = makePlugin([]);
			service = new JobService(plugin as never);
			await service.initialize();
			await settle();

			expect(service.getScriptNames()).toBeNull();
			expect(service.getPickableScripts()).toEqual(["hello.sh"]);
			expect(service.getDiagnostics()[0].message).toBe(
				"The jobs folder could not be read, so the job list may be out of date."
			);
			// Nothing was reconciled against the partial list.
			expect(plugin.settings.jobs).toEqual([]);

			await service.includeFile("hello.sh");
			await settle();
			expect(service.getDiagnostics()).toEqual([]);
			expect(service.getViews().map((view) => view.job.fileName)).toEqual(["hello.sh"]);
		} finally {
			await fs.chmod(path.join(folder, "locked"), 0o755);
		}
	});

	it("takes a script off the command palette when it is left out, even while the folder cannot be read", async () => {
		await writeScript("other.sh");
		const plugin = makePlugin([job(), job({ id: OTHER_ID, fileName: "other.sh", name: "Other" })]);
		service = new JobService(plugin as never);
		await service.initialize();
		await settle();
		expect([...plugin.commands.keys()]).toEqual([`run-${JOB_ID}`, `run-${OTHER_ID}`]);
		const staleRun = plugin.commands.get(`run-${JOB_ID}`)!.callback;

		scanFails = true;
		await service.includeFile("other.sh");
		await settle();

		expect([...plugin.commands.keys()]).toEqual([`run-${OTHER_ID}`]);
		// A callback held from before the change does not run the script.
		notices.length = 0;
		staleRun();
		await settle();
		expect(notices).toEqual(["Obsidian Job (Hello): its script is not in Include files."]);
		expect(service.getViews().some((view) => view.running)).toBe(false);
	});

	it("names a job in a notice the way macOS lists it", async () => {
		// Jobs named before names dropped their folders keep the slash.
		service = makeService([job({ name: "Work / Backup", enabled: false })]);
		await service.initialize();
		await settle();
		notices.length = 0;

		await service.updateJob(JOB_ID, { enabled: true });

		expect(notices).toEqual(["Obsidian Job (Work - Backup) is now enabled."]);
	});

	it("does not announce a schedule for a job whose script cannot run", async () => {
		const folder = path.join(vault, ".obsidian", "jobs");
		await fs.writeFile(path.join(folder, "other.sh"), "#!/bin/sh\n", { mode: 0o644 });
		await fs.chmod(path.join(folder, "other.sh"), 0o644);
		service = makeService([job(), job({ id: OTHER_ID, fileName: "other.sh", name: "Other" })], ["hello.sh"]);
		await service.initialize();
		await settle();
		notices.length = 0;

		await service.excludeFile("hello.sh");
		await settle();

		expect(notices.some((text) => text.startsWith("Other"))).toBe(false);
		expect([...launchd.keys()]).toEqual([agentLabel(key, JOB_ID)]);
	});

	it("unloads every job on the first start after upgrading from the ignore lists", async () => {
		// What 0.9.0 left: an enabled job, loaded, whose script was deleted
		// while Obsidian was closed, and a script of the same name in a folder
		// the ignore lists kept out.
		const label = agentLabel(key, "backup-sh-abc123");
		await fs.mkdir(agentsDir, { recursive: true });
		await fs.writeFile(path.join(agentsDir, `${label}.plist`), "<plist/>");
		launchd.set(label, { running: false });
		const folder = path.join(vault, ".obsidian", "jobs");
		await fs.mkdir(path.join(folder, "lib"));
		await writeScript("lib/backup.sh");

		const plugin = makePlugin([]);
		plugin.settings = sanitizeSettings({
			jobs: [job({ id: "backup-sh-abc123", fileName: "backup.sh", name: "Backup" }), job()],
			ignoredFolders: ["lib"],
			ignoredFiles: [],
		});
		plugin.upgradedFromIgnoreLists = true;
		service = new JobService(plugin as never);
		await service.initialize();
		await settle();

		expect([...launchd.keys()]).toEqual([]);
		expect(await agentFiles()).toEqual([]);
		expect(plugin.settings.jobs.every((entry) => !entry.enabled)).toBe(true);
		expect(notices.some((text) => text.startsWith("Every job has been turned off"))).toBe(true);
	});

	it("unloads every job after the upgrade even when the first scan fails", async () => {
		const label = agentLabel(key, JOB_ID);
		await fs.mkdir(agentsDir, { recursive: true });
		await fs.writeFile(path.join(agentsDir, `${label}.plist`), "<plist/>");
		launchd.set(label, { running: false });

		scanFails = true;
		const plugin = makePlugin([]);
		plugin.settings = sanitizeSettings({ jobs: [job()], ignoredFolders: [], ignoredFiles: [] });
		plugin.upgradedFromIgnoreLists = true;
		service = new JobService(plugin as never);
		await service.initialize();
		await settle();

		expect(launchd.has(label)).toBe(false);
		expect(await agentFiles()).toEqual([]);
	});

	it("says so when an access check cannot start, rather than that it is waiting", async () => {
		const helper = getHelperPaths(root);
		await fs.rm(accessFilePath(helper, key));
		failBootstrap = true;
		service = makeService([]);
		await service.initialize();
		await settle();

		await service.checkAccess({ announce: true });
		expect(notices.some((text) => text.startsWith("Could not check folder access"))).toBe(true);
		expect(notices.some((text) => text.startsWith("Still waiting"))).toBe(false);
		expect(service.getDiagnostics().map((d) => d.message)).toContain("Folder access could not be checked.");
	});

	it("loads a job that runs at login with its login trigger in the file, and tells the runner to skip that start", async () => {
		service = makeService([job({ runAtLogin: true })]);
		await service.initialize();
		await settle();

		const plist = await fs.readFile(path.join(agentsDir, `${agentLabel(key, JOB_ID)}.plist`), "utf8");
		expect(plist).toContain("<key>RunAtLoad</key>");
		const marker = path.join(vault, ".obsidian", "jobs", "locks", `${JOB_ID}.skip-load`);
		expect(Number((await fs.readFile(marker, "utf8")).trim())).toBeGreaterThan(0);
	});
});

// --- a run under way -----------------------------------------------------------

const STARTED = "Sun Dec 20 13:58:58 2026";

/** A run of `jobId` held by `pid`, which `ps` reports as `command` started at `startedAt`. */
async function holdLock(jobId: string, pid: number, command: string, startedAt = STARTED): Promise<void> {
	const lock = getLockPath(service.getPaths()!, jobId);
	await fs.mkdir(path.dirname(lock), { recursive: true });
	await fs.writeFile(lock, `${pid}\n`);
	psOutput = `${String(pid).padStart(5)} ${startedAt}     ${command}`;
}

function runnerCommand(jobId: string): string {
	return `/bin/sh ${runnerPath} ${jobId} ${path.join(vault, ".obsidian", "jobs", "hello.sh")}`;
}

async function until(check: () => boolean, timeoutMs = 3_000): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

describe("Kill process", () => {
	let kill: Mock<typeof process.kill>;
	beforeEach(() => {
		// Nothing in these tests is a real process to signal.
		kill = spyOn(process, "kill").mockImplementation(() => true);
	});
	afterEach(() => {
		kill.mockRestore();
	});

	it("shows a scheduled run as running, stops it through its runner alone, and reports it once the runner lets go", async () => {
		service = makeService([job()]);
		await service.initialize();
		await settle();
		await holdLock(JOB_ID, 4242, runnerCommand(JOB_ID));
		await service.rescan();
		expect(service.getViews()[0].running).toBe(true);

		await service.killJob(JOB_ID);
		expect(kill.mock.calls).toEqual([[4242, "SIGTERM"]]);
		expect(notices).toContain("Stopping Obsidian Job (Hello)...");

		// What the runner does once it has seen the stop through.
		await fs.writeFile(getStatusPath(service.getPaths()!, JOB_ID), "1766239138 0 stopped\n");
		await fs.rm(getLockPath(service.getPaths()!, JOB_ID));
		await until(() => notices.includes("Obsidian Job (Hello) was stopped."));
		expect(service.getViews()[0].running).toBe(false);
		expect(service.getViews()[0].status).toMatchObject({ exitCode: 0, stopped: true });
	});

	it("finds the run through a lock directory, the form a filesystem without hard links gets", async () => {
		service = makeService([job()]);
		await service.initialize();
		await settle();
		const lock = getLockPath(service.getPaths()!, JOB_ID);
		await fs.mkdir(lock, { recursive: true });
		await fs.writeFile(path.join(lock, "pid"), "4242\n");
		psOutput = ` 4242 ${STARTED}     ${runnerCommand(JOB_ID)}`;

		expect(await service.findRun(JOB_ID)).toEqual({ pid: 4242, startedAt: STARTED });
	});

	it("signals nothing when the pid in the lock is another job's run", async () => {
		service = makeService([job()]);
		await service.initialize();
		await settle();
		// A stale lock whose pid has since gone to a run of another job.
		await holdLock(JOB_ID, 4242, runnerCommand(OTHER_ID));

		expect(await service.findRun(JOB_ID)).toBeNull();
		await service.killJob(JOB_ID);
		expect(kill).not.toHaveBeenCalled();
		expect(notices).toContain("Obsidian Job (Hello) is not running.");
	});

	it("signals nothing when the process cannot be looked up", async () => {
		service = makeService([job()]);
		await service.initialize();
		await settle();
		await holdLock(JOB_ID, 4242, runnerCommand(JOB_ID));
		psOutput = null;

		await service.killJob(JOB_ID);
		expect(kill).not.toHaveBeenCalled();
	});

	it("does not stop a run that started after the one the menu showed", async () => {
		service = makeService([job()]);
		await service.initialize();
		await settle();
		const shown = { pid: 4242, startedAt: "Sun Dec 20 13:00:00 2026" };
		// The pid came round again, for a later run.
		await holdLock(JOB_ID, 4242, runnerCommand(JOB_ID));

		await service.killJob(JOB_ID, shown);
		expect(kill).not.toHaveBeenCalled();
		expect(notices.at(-1)).toContain("started another run since");
	});
});

describe("Run now", () => {
	it("reports a run that was stopped from its own exit code", async () => {
		service = makeService([job()]);
		await service.initialize();
		await settle();
		runnerCode = STOPPED_EXIT_CODE;

		await service.runNow(JOB_ID);
		expect(notices.at(-1)).toBe("Obsidian Job (Hello) was stopped.");

		// A later run that succeeds is not reported as stopped.
		runnerCode = 0;
		await service.runNow(JOB_ID);
		expect(notices.at(-1)).toBe("Obsidian Job (Hello) finished.");
	});

	it("starts one run when asked twice at once", async () => {
		service = makeService([job()]);
		await service.initialize();
		await settle();

		await Promise.all([service.runNow(JOB_ID), service.runNow(JOB_ID)]);
		expect(runnerCalls).toBe(1);
		expect(notices).toContain("Obsidian Job (Hello) is already running.");
		expect(service.getViews()[0].running).toBe(false);
	});
});

describe("switching a job to Manual", () => {
	it("leaves a running job loaded until its run has finished, then unloads it", async () => {
		const label = agentLabel(key, JOB_ID);
		service = makeService([job()]);
		await service.initialize();
		await settle();

		launchd.set(label, { running: true });
		await service.updateJob(JOB_ID, { schedule: { kind: "manual" } });
		await settle();
		expect(launchd.get(label)).toEqual({ running: true });

		launchd.set(label, { running: false });
		await (service as unknown as { poll(): Promise<void> }).poll();
		await settle();
		expect(launchd.has(label)).toBe(false);
		expect(await agentFiles()).toEqual([]);
	});

	it("unloads an idle job at once", async () => {
		service = makeService([job()]);
		await service.initialize();
		await settle();

		await service.updateJob(JOB_ID, { schedule: { kind: "manual" } });
		await settle();
		expect(launchd.size).toBe(0);
	});

	it("tries again on a later poll when launchd will not unload it", async () => {
		const label = agentLabel(key, JOB_ID);
		service = makeService([job()]);
		await service.initialize();
		await settle();

		failBootout = true;
		await service.updateJob(JOB_ID, { schedule: { kind: "manual" } });
		await settle();
		expect(launchd.has(label)).toBe(true);
		expect(notices.filter((text) => text.startsWith("A job could not be unloaded"))).toHaveLength(1);

		failBootout = false;
		// The wait before a retry has passed.
		(service as unknown as { retryAt: number }).retryAt = 0;
		await (service as unknown as { poll(): Promise<void> }).poll();
		await settle();
		expect(launchd.has(label)).toBe(false);
	}, 15_000);
});
