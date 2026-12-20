import { Notice, debounce } from "obsidian";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { removeJobCommands, syncJobCommands } from "./commands";
import { getEnvironmentDiagnostics, getJobDiagnostics, isSchedulable } from "./diagnostics";
import type { Diagnostic } from "./diagnostics";
import { run } from "./exec";
import {
	ENV_ACCESS_FILE,
	ENV_JOB_ID,
	ENV_JOB_SCRIPT,
	ENV_RUNNER,
	ENV_VAULT_PATH,
	accessFilePath,
	ensureHelperApp,
	ensureLauncher,
	getHelperPaths,
	getLauncherPaths,
	pruneLaunchers,
	readAccessState,
	removeVaultLaunchers,
	removeVaultLaunchersSync,
} from "./helper-app";
import type { AccessState, LauncherPaths } from "./helper-app";
import { createIgnoreRules } from "./ignore-rules";
import type { IgnoreRules } from "./ignore-rules";
import {
	LABEL_PREFIX,
	agentLabel,
	buildAgentPlist,
	parseAgentLabel,
	vaultKey,
	vaultLabelPrefix,
} from "./launch-agent";
import {
	bootout,
	bootstrap,
	guiDomain,
	installAgent,
	launchAgentsDir,
	listAgentLabels,
	readAgentEnvironment,
	removeAgent,
	removeAgentsSync,
} from "./launchctl";
import type { AgentFiles } from "./launchctl";
import { makeJobId, reconcileJobs } from "./reconcile";
import { moveJob as movedJobList } from "./reorder";
import { effectivePath, expandExtraPath, scheduledEnvironment } from "./job-environment";
import { detectLoginShell, ensureRunnerScript } from "./runner-script";
import { toCalendarIntervals } from "./schedule";
import {
	ensureJobFolders,
	makeExecutable,
	scanScripts,
	watchJobsFolder,
} from "./script-scanner";
import type { ScriptInfo, StopWatching } from "./script-scanner";
import { isSafeScriptPath } from "./settings";
import type { Job, JobsSettings } from "./settings";
import type JobsPlugin from "../main";
import { fileUrl, getJobPaths, getLogPath, getScriptPath, getStatusPath } from "./vault-paths";
import type { JobPaths } from "./vault-paths";

export interface JobStatus {
	/** Unix seconds of the last completed run, from either launchd or Run now. */
	ranAt: number;
	exitCode: number;
}

export interface JobView {
	job: Job;
	script: ScriptInfo | undefined;
	diagnostics: Diagnostic[];
	scheduled: boolean;
	status: JobStatus | null;
	running: boolean;
}

interface DesiredAgent extends AgentFiles {
	jobId: string;
	/** The named folder this job's program is reached through. */
	launcher: LauncherPaths;
}

const POLL_INTERVAL_MS = 30_000;
const SYNC_DEBOUNCE_MS = 800;
/** How long an access check waits for the user to answer macOS before letting polling take over. */
const ACCESS_CHECK_WAIT_MS = 90_000;

export class JobService {
	private paths: JobPaths | null = null;
	private scripts: ScriptInfo[] = [];
	private statuses = new Map<string, JobStatus>();
	private running = new Set<string>();
	private setupError: string | null = null;
	private scanError: string | null = null;
	private pathError: string | null = null;
	private helperError: string | null = null;
	private launchdError: string | null = null;
	/** Job id -> why launchd would not load it. */
	private agentErrors = new Map<string, string>();
	private access: AccessState | null = null;
	private checkingAccess = false;
	/** The PATH the login shell produces from launchd's starting point. */
	private shellPath: string | null = null;
	private loginShell = "/bin/zsh";
	private stopWatching: StopWatching | null = null;
	private listeners = new Set<() => void>();
	/** Command id -> the name it was registered under. */
	private commands: ReadonlyMap<string, string> = new Map();
	/** Guards against touching launchd when nothing it cares about changed. */
	private lastSignature: string | null = null;
	/** Tail of the chain that serializes changes to this vault's agents. */
	private agentQueue: Promise<unknown> = Promise.resolve();

	private readonly platform = os.platform();
	private readonly helper = getHelperPaths();
	private helperReady = false;
	private readonly domain = guiDomain();
	private readonly agentsDir = launchAgentsDir();
	/** Set with `paths`: which of the agents in the shared folder are this vault's. */
	private key = "";
	/**
	 * Set on unload. Start-up and syncing are asynchronous, so either can
	 * still be under way when the plugin is disabled, and a job loaded after
	 * the teardown would outlive the plugin with nothing left to remove it.
	 */
	private disposed = false;

	readonly requestAgentSync = debounce(() => void this.syncAgents(), SYNC_DEBOUNCE_MS, true);

	constructor(private readonly plugin: JobsPlugin) {}

	/**
	 * The ignore lists as a matcher. Rebuilt per use rather than cached: the
	 * lists are a handful of strings, and a stale copy would quietly disagree
	 * with what the scan just did.
	 */
	private ignoreRules(): IgnoreRules {
		const settings = this.plugin.settings;
		return createIgnoreRules(settings.ignoredFolders, settings.ignoredFiles);
	}

	// --- lifecycle ---------------------------------------------------------

	async initialize(): Promise<void> {
		try {
			this.paths = getJobPaths(this.plugin.app);
			this.key = vaultKey(this.paths.vault);
		} catch (error) {
			this.pathError = message(error);
			this.notify();
			return;
		}

		// launchd is the scheduler, so there is nothing to start anywhere else.
		// The diagnostics say so; see `getEnvironmentDiagnostics`.
		if (this.platform !== "darwin") {
			this.notify();
			return;
		}

		try {
			this.loginShell = detectLoginShell();

			await ensureJobFolders(this.paths);
			await this.writeRunner();
			await this.refreshFromDisk();

			this.stopWatching = watchJobsFolder(this.paths, () => void this.refreshFromDisk());
			this.setupError = null;
		} catch (error) {
			// A read-only vault or an unwritable runner must not leave the plugin
			// half-started and silent: record it, and let polling retry.
			this.setupError = message(error);
		}

		await this.prepareHelper();
		await this.readAccess();
		this.notify();

		// Sync once on load: this also heals agents left stale by a crash, by
		// settings edited while Obsidian was closed, or by a job switched off
		// in System Settings.
		await this.syncAgents({ force: true });
		void this.removeOrphanedAgents();
		void this.probeLoginShellPath();
	}

	private async prepareHelper(): Promise<void> {
		try {
			await ensureHelperApp(this.helper);
			this.helperReady = true;
			this.helperError = null;
		} catch (error) {
			this.helperReady = false;
			this.helperError = message(error);
		}
	}

	dispose(): void {
		this.disposed = true;
		this.requestAgentSync.cancel();
		this.stopWatching?.();
		this.stopWatching = null;
		removeJobCommands(this.plugin, this.commands);
		this.commands = new Map();
		this.listeners.clear();
	}

	/**
	 * Called from onunload on a real plugin disable, which cannot await.
	 * Unloads and deletes every agent this vault has, so nothing the plugin
	 * scheduled outlives it.
	 */
	teardownAgentsSync(): void {
		if (this.paths === null || this.platform !== "darwin") return;
		removeAgentsSync(this.agentsDir, this.domain, vaultLabelPrefix(this.key));
		removeVaultLaunchersSync(this.helper, this.key);
	}

	// --- state -------------------------------------------------------------

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private notify(): void {
		for (const listener of this.listeners) listener();
	}

	/**
	 * Writes settings to disk, reporting a failure instead of rejecting.
	 *
	 * Every caller has already changed the in-memory state and goes on to
	 * notify the UI, which has to happen whether or not the write lands: a
	 * rejection here used to escape into a discarded promise, leaving the
	 * settings pane showing a job the service had already dropped, and saying
	 * nothing about why.
	 */
	private async persistSettings(): Promise<void> {
		try {
			await this.plugin.saveSettings();
		} catch (error) {
			new Notice(`Could not save the job list: ${message(error)}`);
		}
	}

	getPaths(): JobPaths | null {
		return this.paths;
	}

	getViews(): JobView[] {
		const byName = new Map(this.scripts.map((script) => [script.fileName, script]));
		const rules = this.ignoreRules();
		return this.plugin.settings.jobs.map((job) => {
			const script = byName.get(job.fileName);
			const ignored = script === undefined && rules.ignoresPath(job.fileName);
			const diagnostics = getJobDiagnostics(job, script, ignored);
			const agentError = this.agentErrors.get(job.id);
			if (agentError !== undefined) {
				diagnostics.push({
					level: "error",
					message: "launchd did not load this job, so it is not running on its schedule.",
					detail: `${agentError}. If it is switched off under System Settings > General > Login Items & Extensions, switch it back on, then rescan.`,
				});
			}
			return {
				job,
				script,
				diagnostics,
				scheduled: isSchedulable(job, script, ignored) && agentError === undefined,
				status: this.statuses.get(job.id) ?? null,
				running: this.running.has(job.id),
			};
		});
	}

	/** PATH a scheduled job runs with, or null until the login shell is probed. */
	getResolvedPath(): string | null {
		if (this.shellPath === null) return null;
		return effectivePath(expandExtraPath(this.plugin.settings.extraPath), this.shellPath).join(":");
	}

	getDiagnostics(): Diagnostic[] {
		if (this.pathError !== null) {
			return [{ level: "error", message: this.pathError }];
		}
		const diagnostics = getEnvironmentDiagnostics({
			platform: this.platform,
			vaultPath: this.paths?.vault ?? null,
			helperError: this.helperError,
			launchdError: this.launchdError,
			access: this.access,
		});
		if (this.scanError !== null) {
			diagnostics.unshift({
				level: "error",
				message: "The jobs folder could not be read, so the job list may be out of date.",
				detail: this.scanError,
			});
		}
		if (this.setupError !== null) {
			diagnostics.unshift({
				level: "error",
				message: "This plugin could not finish starting up.",
				detail: this.setupError,
			});
		}
		return diagnostics;
	}

	/** True when the environment cannot schedule anything at all. */
	isBlocked(): boolean {
		return this.pathError !== null || this.platform !== "darwin" || this.helperError !== null;
	}

	// --- discovery ---------------------------------------------------------

	async refreshFromDisk(): Promise<void> {
		if (this.paths === null) return;

		const rules = this.ignoreRules();
		try {
			this.scripts = await scanScripts(this.paths, rules);
			this.scanError = null;
		} catch (error) {
			// An unreadable folder is not an empty one. Reconciling against an
			// empty list would delete every job and unload every agent, so a
			// synced volume going quiet for a moment must not.
			this.scanError = message(error);
			this.notify();
			return;
		}

		const result = reconcileJobs(
			this.plugin.settings.jobs,
			this.scripts.map((script) => script.fileName),
			(fileName) => makeJobId(fileName, randomSuffix),
			(fileName) => rules.ignoresPath(fileName)
		);

		if (result.changed) {
			this.plugin.settings.jobs = result.jobs;
			await this.persistSettings();
		}

		// This path is otherwise silent, because the watch and the poll both
		// come through it. Moves and deletions are the exceptions: both change
		// what is scheduled, and nothing else on screen would say so — a deleted
		// job's row simply stops being there.
		if (result.moved.length === 1) {
			const [job] = result.moved;
			new Notice(`${job.name} now runs ${job.fileName}.`);
		} else if (result.moved.length > 1) {
			new Notice(`${result.moved.length} jobs followed their scripts to a new folder.`);
		}
		if (result.removed.length === 1) {
			const [job] = result.removed;
			new Notice(`${job.name} was removed: ${job.fileName} is no longer in the jobs folder.`);
		} else if (result.removed.length > 1) {
			new Notice(`${result.removed.length} jobs were removed: their scripts are gone.`);
		}

		this.syncCommands();
		await this.readStatuses();
		await this.readAccess();
		this.notify();

		// Unconditional: a script gaining or losing its executable bit outside
		// Obsidian changes what should be loaded without changing the job list.
		// The signature check in syncAgents makes this free when nothing
		// launchd cares about actually moved.
		this.requestAgentSync();
	}

	/**
	 * A rescan the user asked for, which reports what it found. The watch and
	 * polling paths call `refreshFromDisk` directly so they stay silent.
	 */
	async rescan(): Promise<void> {
		if (this.paths === null) {
			new Notice("Jobs are unavailable for this vault.");
			return;
		}

		await this.refreshFromDisk();

		if (this.scanError !== null) {
			new Notice(`Could not read the jobs folder: ${this.scanError}`);
			return;
		}

		// Forced, so a rescan is also how a job launchd refused gets another try
		// once whatever stopped it has been put right.
		await this.syncAgents({ force: true });

		const count = this.scripts.length;
		new Notice(count === 1 ? "Rescanned: 1 script found." : `Rescanned: ${count} scripts found.`);
	}

	startPolling(register: (id: number) => void): void {
		// fs.watch can go silent on synced or network volumes, so poll as well.
		register(window.setInterval(() => void this.refreshFromDisk(), POLL_INTERVAL_MS));
	}

	private async readStatuses(): Promise<void> {
		if (this.paths === null) return;
		const paths = this.paths;
		await Promise.all(
			this.plugin.settings.jobs.map(async (job) => {
				try {
					const raw = await fs.readFile(getStatusPath(paths, job.id), "utf8");
					const [ranAt, exitCode] = raw.trim().split(/\s+/);
					const parsed = { ranAt: Number(ranAt), exitCode: Number(exitCode) };
					if (Number.isFinite(parsed.ranAt) && Number.isFinite(parsed.exitCode)) {
						this.statuses.set(job.id, parsed);
					} else {
						// Truncated, or read while the runner was writing it.
						// Showing the previous run's result would be a lie.
						this.statuses.delete(job.id);
					}
				} catch {
					this.statuses.delete(job.id);
				}
			})
		);
	}

	// --- mutations ---------------------------------------------------------

	async updateJob(id: string, patch: Partial<Job>): Promise<void> {
		const jobs = this.plugin.settings.jobs;
		const index = jobs.findIndex((job) => job.id === id);
		if (index === -1) return;

		const previous = jobs[index];
		const job = { ...previous, ...patch };
		jobs[index] = job;
		await this.persistSettings();
		this.syncCommands();
		this.notify();
		this.requestAgentSync();

		// Announces the user's intent, which launchd then follows. A job that
		// fails to load reports itself separately. Renames and schedule edits
		// stay quiet, since the row already shows their result.
		if (patch.enabled !== undefined && patch.enabled !== previous.enabled) {
			new Notice(`${job.name} is now ${job.enabled ? "enabled" : "disabled"}.`);
		}
	}

	/**
	 * Moves a job to another position in the list.
	 *
	 * The order is the array order, so this is the whole feature: the settings
	 * write persists it and `reconcileJobs` preserves it on every later scan.
	 * launchd has no notion of order, so nothing there changes.
	 *
	 * The commands are resequenced rather than diffed, since a reorder changes
	 * no name and the diff would therefore register nothing.
	 */
	async moveJob(id: string, toIndex: number): Promise<void> {
		const jobs = movedJobList(this.plugin.settings.jobs, id, toIndex);
		if (jobs === null) return;

		this.plugin.settings.jobs = jobs;
		await this.persistSettings();
		this.syncCommands({ resequence: true });
		this.notify();
	}

	/**
	 * Only meaningful for a job the scan cannot see: while the file is still
	 * visible to the scan, the next one re-adds the job with a new id and the
	 * default name and schedule. A script that is gone is removed by
	 * reconciliation without asking, so in practice this is the ignored case —
	 * a job the user wants gone for good rather than parked.
	 */
	async removeJob(id: string): Promise<void> {
		this.plugin.settings.jobs = this.plugin.settings.jobs.filter((job) => job.id !== id);
		await this.persistSettings();
		this.syncCommands();
		this.notify();
		this.requestAgentSync();
	}

	/**
	 * Sets the executable bit on every script whose diagnostic asks for it.
	 *
	 * One script that refuses to chmod does not stop the rest: the failures are
	 * reported together and keep their diagnostic, so the banner offering this
	 * comes back for them alone.
	 */
	async grantExecutePermissions(): Promise<void> {
		if (this.paths === null) return;
		const jobs = this.getViews()
			.filter((view) => view.diagnostics.some((d) => d.fix === "make-executable"))
			.map((view) => view.job);
		if (jobs.length === 0) return;

		const failures: string[] = [];
		for (const job of jobs) {
			try {
				await makeExecutable(this.paths, job.fileName);
			} catch (error) {
				failures.push(`${job.fileName}: ${message(error)}`);
			}
		}
		if (failures.length > 0) {
			new Notice(`Could not make these scripts executable:\n${failures.join("\n")}`);
		}
		// refreshFromDisk syncs the agents itself.
		await this.refreshFromDisk();
	}

	async updateSettings(patch: Partial<JobsSettings>): Promise<void> {
		Object.assign(this.plugin.settings, patch);
		await this.persistSettings();

		if ("extraPath" in patch || "logMaxBytes" in patch) {
			await this.writeRunner();
		}
		if ("ignoredFolders" in patch || "ignoredFiles" in patch) {
			// The lists decide what the scan finds, so the job list is stale the
			// moment either changes. refreshFromDisk notifies and requests the
			// agent sync itself; the pair below is debounced and
			// signature-guarded, so repeating them costs nothing.
			await this.refreshFromDisk();
		}
		this.notify();
		this.requestAgentSync();
	}

	// --- running -----------------------------------------------------------

	async runNow(id: string): Promise<void> {
		const job = this.findJob(id);
		if (job === undefined || this.paths === null) return;

		if (!isSafeScriptPath(job.fileName)) {
			// Reconciliation marks such a job missing, so this is only reachable
			// from a data.json written by hand or by whatever syncs the vault.
			new Notice(`${job.name}: its script path is not inside the jobs folder.`);
			return;
		}
		if (job.missing) {
			new Notice(`${job.name}: script not found in the jobs folder.`);
			return;
		}
		if (this.running.has(id)) {
			new Notice(`${job.name} is already running.`);
			return;
		}

		await this.writeRunner();
		this.running.add(id);
		this.notify();
		new Notice(`Running ${job.name}...`);

		try {
			// Identical arguments to a scheduled run, and the same starting
			// environment, so the two cannot diverge in what they do or in which
			// commands they find. They do differ in who macOS thinks is asking: this
			// is a child of Obsidian and has Obsidian's access to guarded
			// folders, where a scheduled run has the helper app's. Its own
			// process group, so a run that overruns the timeout is stopped along
			// with the script it started rather than being left behind holding
			// the job's lock.
			const result = await run(
				this.paths.runner,
				[job.id, getScriptPath(this.paths, job.fileName)],
				{ timeoutMs: 10 * 60_000, ownProcessGroup: true, env: scheduledEnvironment() }
			);
			if (result.code === 75) {
				new Notice(`${job.name} is already running.`);
			} else if (result.code === 0) {
				new Notice(`${job.name} finished.`);
			} else {
				new Notice(`${job.name} failed with exit code ${result.code}. Check its log.`);
			}
		} catch (error) {
			new Notice(`${job.name} could not be started: ${message(error)}`);
		} finally {
			this.running.delete(id);
			await this.readStatuses();
			this.notify();
		}
	}

	async openLog(id: string): Promise<void> {
		if (this.paths === null) return;
		const logPath = getLogPath(this.paths, id);
		try {
			await fs.access(logPath);
		} catch {
			new Notice("This job has not produced a log yet.");
			return;
		}
		window.open(fileUrl(logPath));
	}

	// --- launchd -----------------------------------------------------------

	private get accessFile(): string {
		return accessFilePath(this.helper, this.key);
	}

	/** What the helper needs to find this vault, shared by every job and by the access check. */
	private helperEnvironment(paths: JobPaths): Record<string, string> {
		return {
			[ENV_RUNNER]: paths.runner,
			[ENV_ACCESS_FILE]: this.accessFile,
			[ENV_VAULT_PATH]: paths.vault,
		};
	}

	/** The agents this vault should have right now, by label. */
	private buildAgents(): Map<string, DesiredAgent> {
		const agents = new Map<string, DesiredAgent>();
		if (this.paths === null) return agents;
		const paths = this.paths;
		const byName = new Map(this.scripts.map((script) => [script.fileName, script]));
		const rules = this.ignoreRules();

		for (const job of this.plugin.settings.jobs) {
			const script = byName.get(job.fileName);
			const ignored = script === undefined && rules.ignoresPath(job.fileName);
			if (!isSchedulable(job, script, ignored)) continue;

			const label = agentLabel(this.key, job.id);
			// Reached through a folder named after the job, so that is the name
			// macOS lists it under. See the launchers in `helper-app.ts`.
			const launcher = getLauncherPaths(this.helper, this.key, job.id, job.name);
			const options = {
				label,
				program: launcher.executable,
				environment: {
					...this.helperEnvironment(paths),
					[ENV_JOB_ID]: job.id,
					[ENV_JOB_SCRIPT]: getScriptPath(paths, job.fileName),
				},
				intervals: toCalendarIntervals(job.schedule),
				background: this.plugin.settings.backgroundPriority,
			};
			const runAtLoad = job.schedule.kind === "login" || job.runAtLogin;

			try {
				agents.set(label, {
					jobId: job.id,
					launcher,
					plist: buildAgentPlist({ ...options, runAtLoad }),
					loadPlist: buildAgentPlist({ ...options, runAtLoad: false }),
				});
			} catch {
				// A path that cannot be written to a property list. The job's
				// own diagnostics cover a filename; a vault path like that is
				// reported when the runner is written.
			}
		}
		return agents;
	}

	/**
	 * A sync reads the folder, compares and then changes it, so two overlapping
	 * ones could each undo what the other did. Every change goes through here.
	 */
	private enqueueAgentWork<T>(work: () => Promise<T>): Promise<T> {
		const result = this.agentQueue.then(work, work);
		this.agentQueue = result.catch(() => undefined);
		return result;
	}

	syncAgents(options: { force?: boolean } = {}): Promise<void> {
		return this.enqueueAgentWork(() => this.performAgentSync(options));
	}

	private async performAgentSync(options: { force?: boolean }): Promise<void> {
		if (this.paths === null || !this.helperReady || this.disposed) return;

		const desired = this.buildAgents();
		// The whole file takes part, so anything launchd would read differently
		// triggers a sync. That includes a rename, because the job's name is
		// in the path of its program. A reorder, which launchd never sees, does
		// not.
		const signature = JSON.stringify([...desired].map(([label, agent]) => [label, agent.plist]));
		if (!options.force && signature === this.lastSignature) return;

		let existing: string[];
		try {
			await fs.mkdir(this.agentsDir, { recursive: true });
			existing = await listAgentLabels(this.agentsDir, vaultLabelPrefix(this.key));
			this.launchdError = null;
		} catch (error) {
			this.launchdError = message(error);
			this.notify();
			return;
		}

		for (const label of existing) {
			if (desired.has(label)) continue;
			try {
				await removeAgent(this.agentsDir, this.domain, label);
			} catch (error) {
				new Notice(`A job could not be unloaded: ${message(error)}`);
			}
		}

		const errors = new Map<string, string>();
		for (const [label, agent] of desired) {
			if (this.disposed) return;
			try {
				await ensureLauncher(agent.launcher, this.helper);
				await installAgent(this.agentsDir, this.domain, label, agent);
			} catch (error) {
				errors.set(agent.jobId, message(error));
			}
		}

		// Launchers of jobs that are no longer loaded. Tidying only: one left
		// behind is an empty folder that nothing runs.
		const loaded = new Set([...desired.values()].map((agent) => agent.jobId));
		await pruneLaunchers(this.helper, this.key, loaded).catch(() => undefined);

		const newFailures = [...errors.keys()].filter((id) => !this.agentErrors.has(id));
		if (newFailures.length === 1) {
			const name = this.findJob(newFailures[0])?.name ?? "A job";
			new Notice(`${name} could not be scheduled. See its row in the settings.`);
		} else if (newFailures.length > 1) {
			new Notice(`${newFailures.length} jobs could not be scheduled. See the settings.`);
		}

		this.agentErrors = errors;
		this.lastSignature = signature;
		this.notify();

		// Asked here, while the user is at the keyboard having just turned a job
		// on, rather than left to the job's first run in the middle of the
		// night, which would sit waiting on a question nobody is there to
		// answer.
		if (desired.size > errors.size && this.access?.state !== "ok") void this.checkAccess();
	}

	async removeAllManagedJobs(): Promise<void> {
		if (this.paths === null) return;

		// Disable first. Leaving the jobs enabled would have the next sync — a
		// rename, a settings change, a new script — load them all again.
		const jobs = this.plugin.settings.jobs;
		if (jobs.some((job) => job.enabled)) {
			this.plugin.settings.jobs = jobs.map((job) => ({ ...job, enabled: false }));
			await this.persistSettings();
		}

		await this.enqueueAgentWork(async () => {
			try {
				const labels = await listAgentLabels(this.agentsDir, vaultLabelPrefix(this.key));
				for (const label of labels) await removeAgent(this.agentsDir, this.domain, label);
				await removeVaultLaunchers(this.helper, this.key);
				this.lastSignature = null;
				this.agentErrors = new Map();
				new Notice("Unloaded this vault's jobs from launchd, and turned every job off.");
			} catch (error) {
				new Notice(message(error));
			}
		});
		this.notify();
	}

	/**
	 * Removes agents left behind by a vault that no longer exists.
	 *
	 * A vault's agents are named after its path, so moving or deleting the
	 * vault while the plugin is not running to tidy up leaves them loaded,
	 * firing at a runner that is not there. Only a path that is definitely gone
	 * counts: a vault this process merely cannot see into is left alone. A
	 * vault on a drive that is unplugged looks the same as a deleted one, and
	 * gets its agents back the next time it is opened.
	 */
	private async removeOrphanedAgents(): Promise<void> {
		await this.enqueueAgentWork(async () => {
			if (this.disposed) return;
			try {
				const labels = await listAgentLabels(this.agentsDir, `${LABEL_PREFIX}.`);
				for (const label of labels) {
					const parsed = parseAgentLabel(label);
					if (parsed === null || parsed.vaultKey === this.key) continue;
					const vault = await readAgentEnvironment(this.agentsDir, label, ENV_VAULT_PATH);
					if (vault === null || vault === "") continue;
					if (!(await isGone(vault))) continue;
					await removeAgent(this.agentsDir, this.domain, label);
					await removeVaultLaunchers(this.helper, parsed.vaultKey);
				}
			} catch {
				// Housekeeping for other vaults: never worth interrupting this one.
			}
		});
	}

	// --- folder access -----------------------------------------------------

	private async readAccess(): Promise<void> {
		if (this.paths === null) return;
		this.access = await readAccessState(this.accessFile);
	}

	/**
	 * Asks macOS, through launchd and the helper app, whether a scheduled run
	 * can reach this vault.
	 *
	 * It has to take that route to mean anything. macOS decides by who started
	 * the process, so the same question asked from here would be answered for
	 * Obsidian, which can plainly reach its own vault. A throwaway agent that
	 * runs once is the smallest thing that asks it as a scheduled job would.
	 *
	 * The first time, in a guarded folder, macOS shows its prompt, and the
	 * check waits on the user's answer.
	 */
	async checkAccess(options: { announce?: boolean } = {}): Promise<void> {
		if (this.paths === null || !this.helperReady || this.checkingAccess || this.disposed) return;
		const paths = this.paths;
		this.checkingAccess = true;

		const label = agentLabel(this.key, "access-check");
		const plistPath = path.join(this.helper.accessDir, `${this.key}.plist`);
		const startedAt = Math.floor(Date.now() / 1000);
		let answered = false;

		try {
			// Kept out of LaunchAgents: this one must not come back at login.
			await fs.writeFile(
				plistPath,
				buildAgentPlist({
					label,
					program: this.helper.executable,
					environment: this.helperEnvironment(paths),
					intervals: [],
					runAtLoad: true,
					background: false,
				})
			);
			await bootout(this.domain, label);
			await bootstrap(this.domain, plistPath);

			const deadline = Date.now() + ACCESS_CHECK_WAIT_MS;
			while (Date.now() < deadline && !this.disposed) {
				await pause(1_000);
				const state = await readAccessState(this.accessFile);
				if (state !== null && state.at >= startedAt) {
					answered = true;
					break;
				}
			}
			// Left loaded when the user has not answered yet: unloading it would
			// take macOS's prompt down with it. The regular poll picks the
			// answer up, and the next check clears this one out.
			if (answered) await bootout(this.domain, label).catch(() => undefined);
		} catch (error) {
			if (options.announce) new Notice(`Could not check folder access: ${message(error)}`);
		} finally {
			this.checkingAccess = false;
		}

		await this.readAccess();
		this.notify();

		if (!options.announce) return;
		if (!answered) {
			new Notice("Still waiting on macOS. If it is showing a prompt, answer it.");
		} else if (this.access?.state === "ok") {
			new Notice("Scheduled jobs can reach this vault.");
		} else {
			new Notice("macOS is blocking scheduled jobs from reaching this vault. See the settings.");
		}
	}

	// --- helpers -----------------------------------------------------------

	private syncCommands(options: { resequence?: boolean } = {}): void {
		this.commands = syncJobCommands(
			this.plugin,
			this.plugin.settings.jobs,
			this.commands,
			(jobId) => void this.runNow(jobId),
			options
		);
	}

	private findJob(id: string): Job | undefined {
		return this.plugin.settings.jobs.find((job) => job.id === id);
	}

	private async writeRunner(): Promise<void> {
		if (this.paths === null) return;
		await ensureRunnerScript(this.paths.runner, {
			pluginVersion: this.plugin.manifest.version,
			loginShell: this.loginShell,
			vaultPath: this.paths.vault,
			logsDir: this.paths.logs,
			locksDir: this.paths.locks,
			extraPath: expandExtraPath(this.plugin.settings.extraPath),
			logMaxBytes: this.plugin.settings.logMaxBytes,
		});
	}

	/**
	 * Shows the user the PATH their jobs will actually see. A login shell does
	 * not read .zshrc, so this is often not the PATH they expect.
	 */
	private async probeLoginShellPath(): Promise<void> {
		try {
			// From launchd's starting point, not Obsidian's: a shell started
			// with Obsidian's PATH keeps whatever was already on it.
			const result = await run(this.loginShell, ["-l", "-c", 'printf %s "$PATH"'], {
				timeoutMs: 10_000,
				env: scheduledEnvironment(),
			});
			if (result.code === 0) {
				this.shellPath = result.stdout.trim();
				this.notify();
			}
		} catch {
			// Not being able to probe is not itself a problem worth reporting.
		}
	}
}

function randomSuffix(): string {
	return Math.random().toString(36).slice(2, 8).padEnd(6, "0");
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/** True only when the path is known not to exist, never when it merely cannot be read. */
async function isGone(target: string): Promise<boolean> {
	try {
		await fs.stat(target);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}
