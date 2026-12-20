import { Notice, debounce } from "obsidian";
import nodeFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { removeJobCommands, syncJobCommands } from "./commands";
import { enqueueAgentWork as enqueueVaultWork } from "./agent-queue";
import { getEnvironmentDiagnostics, getJobDiagnostics, isSchedulable } from "./diagnostics";
import type { AccessCheck, Diagnostic } from "./diagnostics";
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
	isGuardedLocation,
	launcherName,
	pruneLauncherNames,
	pruneLaunchers,
	readAccessState,
	removeVaultLaunchers,
	removeVaultLaunchersSync,
} from "./helper-app";
import type { AccessState, LauncherPaths } from "./helper-app";
import { createIncludeRules, followMoves, sanitizeIncludeList } from "./include-rules";
import type { IncludeRules } from "./include-rules";
import {
	LABEL_PREFIX,
	accessCheckLabel,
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
	jobState,
	launchAgentsDir,
	listAgentLabels,
	listOwnedLabels,
	readAgentEnvironment,
	removeAgent,
	removeAgentsSync,
} from "./launchctl";
import { makeJobId, reconcileJobs } from "./reconcile";
import {
	PS_ENV,
	isRunnerOf,
	parseProcessList,
	parseStatus,
	psArgs,
	readLockPid,
	sameRun,
} from "./run-identity";
import type { JobStatus, RunHandle } from "./run-identity";
import { moveShownJob } from "./reorder";
import {
	PATH_PROBE_COMMAND,
	effectivePath,
	expandExtraPath,
	parseProbedPath,
	readLaunchdValues,
	scheduledEnvironment,
} from "./job-environment";
import type { LaunchdValues } from "./job-environment";
import { STOPPED_EXIT_CODE, detectLoginShell, ensureRunnerScript } from "./runner-script";
import { toCalendarIntervals } from "./schedule";
import {
	ensureJobFolders,
	makeExecutable,
	scanScripts,
	watchJobsFolder,
} from "./script-scanner";
import type { ScanResult, ScriptInfo, StopWatching } from "./script-scanner";
import { isSafeScriptPath } from "./settings";
import type { Job, JobsSettings } from "./settings";
import type JobsPlugin from "../main";
import { isVaultGone } from "./vault-presence";
import {
	fileUrl,
	getJobPaths,
	getLockPath,
	getLogPath,
	getScriptPath,
	getSkipLoadPath,
	getStatusPath,
} from "./vault-paths";
import type { JobPaths } from "./vault-paths";

export type { JobStatus, RunHandle } from "./run-identity";

export interface JobView {
	job: Job;
	script: ScriptInfo | undefined;
	diagnostics: Diagnostic[];
	scheduled: boolean;
	status: JobStatus | null;
	/** A run is under way, whether Run now or launchd started it. */
	running: boolean;
}

interface DesiredAgent {
	jobId: string;
	/** The named folder this job's program is reached through. */
	launcher: LauncherPaths;
	/** The agent's file, exactly as launchd should read it at the next login. */
	plist: string;
	runAtLoad: boolean;
}

/**
 * Why a job is not scheduled though it should be. `build`: its launchd file
 * could not be written at all. `load`: launchd would not take it.
 */
interface AgentError {
	kind: "build" | "load";
	message: string;
}

const POLL_INTERVAL_MS = 30_000;
/** First wait before a job launchd refused is tried again, doubled each time it fails. */
const RETRY_MIN_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;
/** How often polling tries again to build a helper app that failed to build. */
const HELPER_RETRY_MS = 5 * 60_000;
const SYNC_DEBOUNCE_MS = 800;
/**
 * How long a stopped run is followed before its outcome is reported: the
 * runner's five seconds of grace after SIGTERM, up to five more after SIGKILL,
 * and some to spare.
 */
const STOP_FOLLOW_MS = 15_000;
/** How long Run now's runner gets to see a stop through after a timeout, for the same reason. */
const RUN_NOW_KILL_GRACE_MS = 15_000;
/** How long an access check waits for the user to answer macOS before letting polling take over. */
const ACCESS_CHECK_WAIT_MS = 90_000;

export class JobService {
	private paths: JobPaths | null = null;
	/** Every script the scan found, whether or not the include list makes it a job. */
	private scripts: ScriptInfo[] = [];
	private statuses = new Map<string, JobStatus>();
	/** Jobs with a Run now under way from this window. One at a time per job. */
	private running = new Set<string>();
	/** Job id -> the run its lock says is under way, however it was started. Refreshed with the statuses. */
	private runs = new Map<string, RunHandle>();
	private setupError: string | null = null;
	private scanError: string | null = null;
	private pathError: string | null = null;
	private helperError: string | null = null;
	private launchdError: string | null = null;
	/** Job id -> why it is not scheduled though it should be. */
	private agentErrors = new Map<string, AgentError>();
	/** When jobs launchd refused may be tried again, and how long the wait after that is. */
	private retryAt = 0;
	private retryDelayMs = RETRY_MIN_MS;
	/** Set when a job needed reloading but was running, so it was left until it finishes. */
	private reloadDeferred = false;
	/** Set when launchd would not unload a job, so later polls try again rather than wait for a change. */
	private removalPending = false;
	private access: AccessState | null = null;
	private accessCheck: AccessCheck | null = null;
	private checkingAccess = false;
	/** Why Obsidian cannot read the runner, checked when the helper reports it blocked. */
	private runnerError: string | null = null;
	/** What launchd gives a job in this session, so Run now can start from the same. */
	private launchdValues: LaunchdValues | null = null;
	/** The PATH the login shell produces from launchd's starting point. */
	private shellPath: string | null = null;
	private loginShell = "/bin/zsh";
	private stopWatching: StopWatching | null = null;
	private listeners = new Set<() => void>();
	/** Command id -> the name it was registered under. */
	private commands: ReadonlyMap<string, string> = new Map();
	/** Guards against touching launchd when nothing it cares about changed. */
	private lastSignature: string | null = null;

	private readonly platform = os.platform();
	private readonly helper = getHelperPaths();
	private helperReady = false;
	private lastHelperAttempt = 0;
	/**
	 * Whether a scan has ever succeeded. Until one has, the script list is not
	 * known, and syncing against it would read every job as missing and unload
	 * them all.
	 */
	private scanSucceeded = false;
	/**
	 * The scripts the settings tab offers to pick from, or null before any
	 * scan. After a scan that could not read every folder, this is what it
	 * could read, while `scripts` keeps the last complete list: picking scripts
	 * outside an unreadable folder is how the scan gets past it.
	 */
	private pickable: string[] | null = null;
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
	/** Set when disabling the plugin removed this vault's agents. Work still under way must not put them back. */
	private tornDown = false;

	readonly requestAgentSync = debounce(() => void this.syncAgents(), SYNC_DEBOUNCE_MS, true);

	constructor(private readonly plugin: JobsPlugin) {}

	/**
	 * The include list as a matcher. Rebuilt per use rather than cached: the
	 * list is a handful of strings, and a stale copy would quietly disagree
	 * with the setting.
	 */
	private includeRules(): IncludeRules {
		return createIncludeRules(this.plugin.settings.includedFiles);
	}

	/**
	 * The jobs the include list lets through, which are the only ones listed,
	 * given a command or handed to launchd. The rest stay in the settings with
	 * their names and schedules, so including one again brings it back as it
	 * was.
	 */
	private includedJobs(): Job[] {
		const rules = this.includeRules();
		return this.plugin.settings.jobs.filter((job) => rules.includes(job.fileName));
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

		await this.unloadAfterUpgrade();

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
		this.launchdValues = await readLaunchdValues().catch(() => null);
		await this.readAccess();
		this.notify();

		// Sync once on load: this also heals agents left stale by a crash, by
		// settings edited while Obsidian was closed, or by a job switched off
		// in System Settings. Skipped by the sync itself when the scan above
		// failed; the first scan that succeeds syncs instead.
		await this.syncAgents({ force: true });
		void this.removeOrphanedAgents();
		void this.probeLoginShellPath();
	}

	private async prepareHelper(): Promise<void> {
		this.lastHelperAttempt = Date.now();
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
		this.tornDown = true;
		const unloaded = removeAgentsSync(this.agentsDir, this.domain, vaultLabelPrefix(this.key), [
			accessCheckLabel(this.key),
		]);
		removeVaultLaunchersSync(this.helper, this.key);
		try {
			nodeFs.rmSync(this.accessCheckPlist, { force: true });
		} catch {
			// A file nothing loads at login: harmless if it stays.
		}
		// The unloading finishes in the background. Anything that changes this
		// vault's agents next, including a copy of the plugin enabled again
		// straight away, waits for it rather than have its jobs unloaded.
		void enqueueVaultWork(this.key, () => unloaded);
	}

	/**
	 * Undoes what a sync did after the plugin was disabled under it. The
	 * teardown has already run, so whatever the sync loaded or wrote since is
	 * removed here, the same way.
	 */
	private async undoAfterTeardown(): Promise<void> {
		try {
			for (const label of await listOwnedLabels(this.agentsDir, vaultLabelPrefix(this.key))) {
				await removeAgent(this.agentsDir, this.domain, label).catch(() => undefined);
			}
		} catch {
			// Nothing left to report to.
		}
		await removeVaultLaunchers(this.helper, this.key).catch(() => undefined);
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
		return this.includedJobs().map((job) => {
			const script = byName.get(job.fileName);
			const diagnostics = getJobDiagnostics(job, script);
			// A manual job has no agent, so an error from when it had one is
			// history. The next sync drops it; until then it is not shown.
			const agentError = job.schedule.kind === "manual" ? undefined : this.agentErrors.get(job.id);
			if (agentError?.kind === "load") {
				diagnostics.push({
					level: "error",
					message: "launchd did not load this job, so it is not running on its schedule.",
					detail: `${agentError.message}. If it is switched off under System Settings > General > Login Items & Extensions, switch it back on, then rescan.`,
				});
			} else if (agentError?.kind === "build") {
				diagnostics.push({
					level: "error",
					message: "This job could not be written into a launchd file, so it is not scheduled.",
					detail: `${agentError.message}. This is usually a character in the vault's path that a property list cannot hold. Moving or renaming the vault folder fixes it.`,
				});
			}
			return {
				job,
				script,
				diagnostics,
				scheduled: isSchedulable(job, script) && agentError === undefined,
				status: this.statuses.get(job.id) ?? null,
				running: this.running.has(job.id) || this.runs.has(job.id),
			};
		});
	}

	/**
	 * Every script in the jobs folder, for the settings tab to offer, or null
	 * until a scan has read the folder and there is a list to speak of.
	 */
	getScriptNames(): string[] | null {
		if (!this.scanSucceeded) return null;
		return this.scripts.map((script) => script.fileName);
	}

	/**
	 * The scripts to offer under Include files, or null before any scan. Unlike
	 * `getScriptNames`, this includes what a scan that failed part of the way
	 * still found.
	 */
	getPickableScripts(): string[] | null {
		return this.pickable === null ? null : [...this.pickable];
	}

	/** The include list as saved. A copy, so a caller holding it sees a change as a change. */
	getIncludedFiles(): string[] {
		return [...this.plugin.settings.includedFiles];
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
			accessCheck: this.accessCheck,
			runnerError: this.runnerError,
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

		let scan: ScanResult;
		try {
			scan = await scanScripts(this.paths, this.includeRules().needsFolder);
		} catch (error) {
			scan = { scripts: [], skippedFolders: [], errors: [message(error)] };
		}
		const found = scan.scripts.map((script) => script.fileName);

		if (scan.errors.length > 0) {
			// An unreadable folder is not an empty one. Reconciling against a
			// short list would delete jobs and unload their agents, so a synced
			// volume going quiet for a moment must not. What could be read is
			// still offered to pick from, unless nothing could.
			this.scanError = scan.errors.join(" ");
			if (found.length > 0 || this.pickable === null) this.pickable = found;
			// The include list may just have changed, and the commands follow
			// it even when the job list cannot be brought up to date.
			this.syncCommands();
			this.notify();
			return;
		}

		this.scripts = scan.scripts;
		this.pickable = found;
		this.scanError = null;
		this.scanSucceeded = true;
		// A job under a folder the scan stepped past is out of sight, not gone.
		const skipped = scan.skippedFolders;
		const unobserved = (fileName: string) => skipped.some((dir) => fileName.startsWith(`${dir}/`));

		// Every script on disk is reconciled, not only the included ones. A
		// script the include list leaves out still has its job, which is what
		// lets it keep a name and schedule, and what lets a move be told apart
		// from a script that has only just turned up.
		const settings = this.plugin.settings;
		const before = settings.jobs;
		const listed = this.includeRules();
		const result = reconcileJobs(
			before,
			found,
			(fileName) => makeJobId(fileName, randomSuffix),
			unobserved
		);

		if (result.changed) {
			settings.jobs = result.jobs;
			if (result.moved.length > 0 && settings.includedFiles.length > 0) {
				const from = new Map(before.map((job) => [job.id, job.fileName]));
				settings.includedFiles = followMoves(
					settings.includedFiles,
					new Map(result.moved.map((job) => [from.get(job.id) ?? job.fileName, job.fileName]))
				);
			}
			await this.persistSettings();
		}

		// This path is otherwise silent, because the watch and the poll both
		// come through it. Moves and deletions are the exceptions: both change
		// what is scheduled, and nothing else on screen would say so — a deleted
		// job's row simply stops being there. A job the include list leaves out
		// was never on screen or on a schedule, so it comes and goes quietly.
		const relisted = this.includeRules();
		const moved = result.moved.filter((job) => relisted.includes(job.fileName));
		const removed = result.removed.filter((job) => listed.includes(job.fileName));
		if (moved.length === 1) {
			const [job] = moved;
			new Notice(`${jobLabel(job.name)} now runs ${job.fileName}.`);
		} else if (moved.length > 1) {
			new Notice(`${moved.length} jobs followed their scripts to a new folder.`);
		}
		if (removed.length === 1) {
			const [job] = removed;
			new Notice(`${jobLabel(job.name)} was removed: ${job.fileName} is no longer in the jobs folder.`);
		} else if (removed.length > 1) {
			new Notice(`${removed.length} jobs were removed: their scripts are gone.`);
		}

		this.syncCommands();
		await this.readStatuses();
		await this.readRuns();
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

		// Also the way out of a failed start-up, so it retries that first.
		await this.recover({ now: true });
		await this.refreshFromDisk();

		if (this.scanError !== null) {
			new Notice(`Could not read the jobs folder: ${this.scanError}`);
			return;
		}

		// Forced, so a rescan is also how a job launchd refused gets another try
		// once whatever stopped it has been put right.
		await this.syncAgents({ force: true });

		const count = this.scripts.length;
		const found = count === 1 ? "1 script found" : `${count} scripts found`;
		const rules = this.includeRules();
		if (!rules.restricted) {
			new Notice(`Rescanned: ${found}.`);
			return;
		}
		const included = this.scripts.filter((script) => rules.includes(script.fileName)).length;
		new Notice(`Rescanned: ${found}, ${included} of them in Include files.`);
	}

	startPolling(register: (id: number) => void): void {
		// fs.watch can go silent on synced or network volumes, so poll as well.
		register(window.setInterval(() => void this.poll(), POLL_INTERVAL_MS));
	}

	private async poll(): Promise<void> {
		if (this.disposed) return;
		await this.recover();
		await this.repairRunner();
		await this.refreshFromDisk();
	}

	/**
	 * Retries whatever failed at start-up: the folders and runner, and the
	 * helper app. Polling calls this, so a failure that clears up on its own
	 * does not need a restart. The helper is retried less often than every
	 * poll, since building it runs several programs; `now` skips that wait.
	 */
	private async recover(options: { now?: boolean } = {}): Promise<void> {
		if (this.paths === null || this.platform !== "darwin" || this.disposed) return;
		const paths = this.paths;

		if (this.setupError !== null) {
			try {
				await ensureJobFolders(paths);
				await this.writeRunner();
				this.stopWatching ??= watchJobsFolder(paths, () => void this.refreshFromDisk());
				this.setupError = null;
			} catch (error) {
				this.setupError = message(error);
			}
		}

		if (!this.helperReady && (options.now || Date.now() - this.lastHelperAttempt >= HELPER_RETRY_MS)) {
			await this.prepareHelper();
			// Nothing was synced while it was missing, so the next sync must run.
			if (this.helperReady) this.lastSignature = null;
		}
		this.notify();
	}

	/**
	 * Writes the runner again when it has gone, such as when whatever syncs the
	 * vault deleted it. Scheduled runs all go through it, and without it the
	 * helper can only report that it could not read it.
	 */
	private async repairRunner(): Promise<void> {
		if (this.paths === null || this.platform !== "darwin" || this.setupError !== null) return;
		try {
			await fs.access(this.paths.runner);
			return;
		} catch {
			// Gone: written again below.
		}
		try {
			await this.writeRunner();
		} catch {
			// Reported through the access diagnostics, which check the runner.
			return;
		}
		// The helper's last answer was about a runner that was not there. Ask
		// again rather than keep showing it.
		if (this.access?.state === "blocked") void this.checkAccess();
	}

	private async readStatuses(): Promise<void> {
		if (this.paths === null) return;
		const paths = this.paths;
		// Only the jobs on screen show a status. A job left out is read again
		// when it is included, since including one refreshes from disk.
		await Promise.all(
			this.includedJobs().map(async (job) => {
				try {
					const parsed = parseStatus(await fs.readFile(getStatusPath(paths, job.id), "utf8"));
					if (parsed !== null) {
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
		// The UI is told before the write, not after: a second edit made while
		// the write is under way, such as a second weekday clicked, has to
		// start from this one or it would undo it.
		this.syncCommands();
		this.notify();
		await this.persistSettings();
		this.requestAgentSync();

		// Announces the user's intent, which launchd then follows. A job that
		// fails to load reports itself separately. Renames and schedule edits
		// stay quiet, since the row already shows their result.
		if (patch.enabled !== undefined && patch.enabled !== previous.enabled) {
			new Notice(`${jobLabel(job.name)} is now ${job.enabled ? "enabled" : "disabled"}.`);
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
	 *
	 * `toIndex` is a position in the list on screen, which leaves out the jobs
	 * the include list does.
	 */
	async moveJob(id: string, toIndex: number): Promise<void> {
		const rules = this.includeRules();
		const jobs = moveShownJob(
			this.plugin.settings.jobs,
			(job) => rules.includes(job.fileName),
			id,
			toIndex
		);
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
	 * reconciliation without asking, so in practice this is a job read from
	 * `data.json` while the jobs folder cannot be scanned to settle it.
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
		if ("includedFiles" in patch) {
			// The list decides which scripts are jobs, so the job list and its
			// commands are stale the moment it changes. refreshFromDisk notifies
			// and requests the agent sync itself; the pair below is debounced and
			// signature-guarded, so repeating them costs nothing.
			await this.refreshFromDisk();
		}
		this.notify();
		this.requestAgentSync();
	}

	/** Adds a script to the include list. The first one added leaves every other script out. */
	async includeFile(fileName: string): Promise<void> {
		await this.setIncludedFiles([...this.plugin.settings.includedFiles, fileName]);
	}

	/** Takes a script off the include list. Taking the last one off includes every script again. */
	async excludeFile(fileName: string): Promise<void> {
		await this.setIncludedFiles(
			this.plugin.settings.includedFiles.filter((entry) => entry !== fileName)
		);
	}

	/**
	 * Changes the include list, and says which jobs that takes off their
	 * schedule or puts back on it. The list is a setting about what is shown,
	 * and without this nothing would say that it had also changed what runs.
	 *
	 * Only a job that can be scheduled counts, one that is enabled and has a
	 * runnable script, so a job that would not run either way is not
	 * mentioned. The notices say what the list change means, not what launchd
	 * did: the sync that follows is queued, and a job launchd refuses shows its
	 * own error on its row.
	 */
	private async setIncludedFiles(files: string[]): Promise<void> {
		const before = new Set(this.schedulableJobs().map((job) => job.id));
		await this.updateSettings({ includedFiles: sanitizeIncludeList(files) });
		const after = new Set(this.schedulableJobs().map((job) => job.id));

		const jobs = this.plugin.settings.jobs;
		const stopped = jobs.filter((job) => before.has(job.id) && !after.has(job.id));
		const resumed = jobs.filter((job) => !before.has(job.id) && after.has(job.id));

		if (stopped.length === 1) {
			new Notice(`${jobLabel(stopped[0].name)} is no longer in Include files, so it is coming off its schedule.`);
		} else if (stopped.length > 1) {
			new Notice(
				`${stopped.length} enabled jobs are no longer in Include files, so they are coming off their schedules.`
			);
		}
		if (resumed.length === 1) {
			new Notice(`${jobLabel(resumed[0].name)} is in Include files again, so it is going back on its schedule.`);
		} else if (resumed.length > 1) {
			new Notice(
				`${resumed.length} enabled jobs are in Include files again, so they are going back on their schedules.`
			);
		}
	}

	/** The included jobs that are enabled and whose script can run, as of the last scan. */
	private schedulableJobs(): Job[] {
		const byName = new Map(this.scripts.map((script) => [script.fileName, script]));
		return this.includedJobs().filter((job) => isSchedulable(job, byName.get(job.fileName)));
	}

	// --- running -----------------------------------------------------------

	async runNow(id: string): Promise<void> {
		const job = this.findJob(id);
		if (job === undefined || this.paths === null) return;
		// A command registered before the script was left out can outlive the
		// change while the folder cannot be scanned. It must not run a script
		// the user has just taken off the list.
		if (!this.includeRules().includes(job.fileName)) {
			new Notice(`${jobLabel(job.name)}: its script is not in Include files.`);
			return;
		}

		if (!isSafeScriptPath(job.fileName)) {
			// Reconciliation marks such a job missing, so this is only reachable
			// from a data.json written by hand or by whatever syncs the vault.
			new Notice(`${jobLabel(job.name)}: its script path is not inside the jobs folder.`);
			return;
		}
		if (job.missing) {
			new Notice(`${jobLabel(job.name)}: script not found in the jobs folder.`);
			return;
		}
		if (this.running.has(id)) {
			new Notice(`${jobLabel(job.name)} is already running.`);
			return;
		}
		// Claimed before anything is awaited, so two quick starts from the
		// palette cannot both get past the check above.
		this.running.add(id);
		this.notify();

		try {
			await this.writeRunner();
			// A marker left for a load whose start never came would otherwise make
			// the runner skip this run as that start.
			await fs.rm(getSkipLoadPath(this.paths, id), { force: true }).catch(() => undefined);
			new Notice(`Running ${jobLabel(job.name)}...`);

			// Identical arguments to a scheduled run, and the same starting
			// environment, so the two cannot diverge in what they do or in which
			// commands they find. They do differ in who macOS thinks is asking: this
			// is a child of Obsidian and has Obsidian's access to guarded
			// folders, where a scheduled run has the helper app's. Its own
			// process group, so a run that overruns the timeout is stopped along
			// with the script it started rather than being left behind holding
			// the job's lock. The runner sees such a stop through itself, which
			// takes longer than the usual grace before SIGKILL.
			const result = await run(
				this.paths.runner,
				[job.id, getScriptPath(this.paths, job.fileName)],
				{
					timeoutMs: 10 * 60_000,
					ownProcessGroup: true,
					killGraceMs: RUN_NOW_KILL_GRACE_MS,
					env: this.scheduledEnvironment(),
				}
			);
			// This invocation's own exit code, so a stop of some other run of
			// the job can never be reported as this one's.
			if (result.code === STOPPED_EXIT_CODE) {
				new Notice(`${jobLabel(job.name)} was stopped.`);
			} else if (result.code === 75) {
				new Notice(`${jobLabel(job.name)} is already running.`);
			} else if (result.code === 0) {
				new Notice(`${jobLabel(job.name)} finished.`);
			} else {
				new Notice(`${jobLabel(job.name)} failed with exit code ${result.code}. Check its log.`);
			}
		} catch (error) {
			new Notice(`${jobLabel(job.name)} could not be started: ${message(error)}`);
		} finally {
			this.running.delete(id);
			await this.readStatuses();
			await this.readRuns();
			this.notify();
		}
	}

	/**
	 * The run of this job under way right now, or null when there is none, or
	 * none that can be confirmed. Found through the job's lock, so it sees a
	 * scheduled run as well as one started with Run now. Also brings what the
	 * job's row shows up to date.
	 */
	async findRun(id: string): Promise<RunHandle | null> {
		const found = (await this.lookUpRuns([id])).get(id) ?? null;
		const had = this.runs.has(id);
		if (found === null) this.runs.delete(id);
		else this.runs.set(id, found);
		if (had !== (found !== null)) this.notify();
		return found;
	}

	/** Refreshes which jobs on screen have a run under way. */
	private async readRuns(): Promise<void> {
		this.runs = await this.lookUpRuns(this.includedJobs().map((job) => job.id));
	}

	/**
	 * Confirms, with one `ps`, which of these jobs' locks belong to a run under
	 * way. A pid alone proves nothing: a lock left by a run that died can name
	 * a pid since given to anything, another job's run included. Only the
	 * vault's runner, running this very job, counts, and the moment it started
	 * goes with its pid, so a later process given the same pid never passes for
	 * it. When that cannot be established, the job is treated as not running:
	 * nothing is offered that would signal a process nobody can vouch for.
	 */
	private async lookUpRuns(ids: readonly string[]): Promise<Map<string, RunHandle>> {
		const runs = new Map<string, RunHandle>();
		if (this.paths === null) return runs;
		const paths = this.paths;
		const pids = new Map<string, number>();
		await Promise.all(
			ids.map(async (id) => {
				const pid = await readLockPid(getLockPath(paths, id));
				if (pid !== null) pids.set(id, pid);
			})
		);
		if (pids.size === 0) return runs;

		let processes;
		try {
			const result = await run("/bin/ps", psArgs([...new Set(pids.values())]), {
				timeoutMs: 5_000,
				env: PS_ENV,
			});
			// ps exits 1 when any pid is gone, and still lists the others.
			processes = parseProcessList(result.stdout);
		} catch {
			return runs;
		}
		for (const [id, pid] of pids) {
			const found = processes.get(pid);
			if (found !== undefined && isRunnerOf(found.command, paths.runner, id)) {
				runs.set(id, { pid, startedAt: found.startedAt });
			}
		}
		return runs;
	}

	/**
	 * Stops the run of a job that is under way, whether launchd or Run now
	 * started it. `observed` is the run the user was shown: when given, only
	 * that run is stopped, never one that started after it.
	 *
	 * Only the runner is signalled. It stops the script's whole process group,
	 * SIGTERM and then SIGKILL after a grace period, waits until all of it has
	 * gone, records the run as stopped in the log and the status file, and
	 * releases the lock. See the runner script.
	 */
	async killJob(id: string, observed?: RunHandle): Promise<void> {
		const job = this.findJob(id);
		if (job === undefined || this.paths === null) return;

		const current = await this.findRun(id);
		if (current === null) {
			new Notice(
				observed === undefined ? `${jobLabel(job.name)} is not running.` : `${jobLabel(job.name)} has already finished.`
			);
			return;
		}
		if (observed !== undefined && !sameRun(current, observed)) {
			new Notice(`${jobLabel(job.name)} has started another run since. Open its menu again to stop that one.`);
			return;
		}

		try {
			process.kill(current.pid, "SIGTERM");
		} catch (error) {
			new Notice(`${jobLabel(job.name)} could not be stopped: ${message(error)}`);
			return;
		}
		new Notice(`Stopping ${jobLabel(job.name)}...`);

		// Run now reports on its own run when it returns. Any other is
		// followed here until its runner has let go of the lock.
		if (!this.running.has(id)) void this.followStop(job, current);
	}

	private async followStop(job: Job, stopped: RunHandle): Promise<void> {
		if (this.paths === null) return;
		const lock = getLockPath(this.paths, job.id);
		const until = Date.now() + STOP_FOLLOW_MS;
		let gone = false;
		while (!this.disposed && Date.now() < until) {
			await pause(250);
			if ((await readLockPid(lock)) !== stopped.pid) {
				gone = true;
				break;
			}
		}
		if (this.disposed) return;
		await this.readStatuses();
		await this.readRuns();
		this.notify();
		if (!gone) {
			new Notice(`${jobLabel(job.name)} has not stopped yet. Check its log.`);
		} else if (this.statuses.get(job.id)?.stopped) {
			new Notice(`${jobLabel(job.name)} was stopped.`);
		} else {
			new Notice(`${jobLabel(job.name)} finished before it could be stopped.`);
		}
	}

	/** Shows a job's script in Finder. */
	async revealScript(id: string): Promise<void> {
		const job = this.findJob(id);
		if (job === undefined || this.paths === null) return;
		if (!isSafeScriptPath(job.fileName)) {
			new Notice(`${jobLabel(job.name)}: its script path is not inside the jobs folder.`);
			return;
		}
		const scriptPath = getScriptPath(this.paths, job.fileName);
		try {
			await fs.access(scriptPath);
		} catch {
			new Notice(`${jobLabel(job.name)}: script not found in the jobs folder.`);
			return;
		}
		try {
			// -R reveals the file in its folder rather than opening it, which for
			// a script could mean running it.
			const result = await run("/usr/bin/open", ["-R", scriptPath], { timeoutMs: 10_000 });
			if (result.code !== 0) throw new Error(result.stderr.trim() || `exit code ${result.code}`);
		} catch (error) {
			new Notice(`Could not show ${job.fileName} in Finder: ${message(error)}`);
		}
	}

	async openLog(id: string): Promise<void> {
		if (this.paths === null) return;
		const logPath = getLogPath(this.paths, id);
		try {
			await fs.access(logPath);
		} catch {
			const name = this.findJob(id)?.name;
			new Notice(
				name === undefined
					? "This job has not produced a log yet."
					: `${jobLabel(name)} has not produced a log yet.`
			);
			return;
		}
		window.open(fileUrl(logPath));
	}

	// --- launchd -----------------------------------------------------------

	private get accessFile(): string {
		return accessFilePath(this.helper, this.key);
	}

	/** Kept out of LaunchAgents: the access check must not come back at login. */
	private get accessCheckPlist(): string {
		return path.join(this.helper.accessDir, `${this.key}.plist`);
	}

	/** What the helper needs to find this vault, shared by every job and by the access check. */
	private helperEnvironment(paths: JobPaths): Record<string, string> {
		return {
			[ENV_RUNNER]: paths.runner,
			[ENV_ACCESS_FILE]: this.accessFile,
			[ENV_VAULT_PATH]: paths.vault,
		};
	}

	/** Whether an agent no longer wanted belongs to a job just switched to Manual that is running right now. */
	private async switchedToManualMidRun(label: string): Promise<boolean> {
		const jobId = parseAgentLabel(label)?.jobId;
		const job = jobId === undefined ? undefined : this.findJob(jobId);
		if (job === undefined || job.schedule.kind !== "manual" || !job.enabled) return false;
		if (!this.includeRules().includes(job.fileName)) return false;
		try {
			return (await jobState(this.domain, label)) === "running";
		} catch {
			return false;
		}
	}

	/**
	 * The agents this vault should have right now, by label, and the jobs that
	 * should have one but whose file could not be written.
	 */
	private buildAgents(): { agents: Map<string, DesiredAgent>; errors: Map<string, AgentError> } {
		const agents = new Map<string, DesiredAgent>();
		const errors = new Map<string, AgentError>();
		if (this.paths === null) return { agents, errors };
		const paths = this.paths;
		const byName = new Map(this.scripts.map((script) => [script.fileName, script]));

		for (const job of this.includedJobs()) {
			const script = byName.get(job.fileName);
			if (!isSchedulable(job, script)) continue;

			const label = agentLabel(this.key, job.id);
			// Reached through a program named after the job, so that is the name
			// macOS lists it under. See the launchers in `helper-app.ts`.
			const launcher = getLauncherPaths(this.helper, this.key, job.id, job.name);
			const runAtLoad = job.schedule.kind === "login" || job.runAtLogin;

			try {
				agents.set(label, {
					jobId: job.id,
					launcher,
					runAtLoad,
					plist: buildAgentPlist({
						label,
						program: launcher.executable,
						environment: {
							...this.helperEnvironment(paths),
							[ENV_JOB_ID]: job.id,
							[ENV_JOB_SCRIPT]: getScriptPath(paths, job.fileName),
						},
						intervals: toCalendarIntervals(job.schedule),
						background: this.plugin.settings.backgroundPriority,
						runAtLoad,
					}),
				});
			} catch (error) {
				// A path that cannot be written to a property list. The job's own
				// diagnostics cover a filename, so this is the vault's path.
				errors.set(job.id, { kind: "build", message: message(error) });
			}
		}
		return { agents, errors };
	}

	/**
	 * A sync reads the folder, compares and then changes it, so two overlapping
	 * ones could each undo what the other did. Every change goes through here,
	 * in one queue per vault that a reloaded copy of the plugin shares.
	 */
	private enqueueAgentWork<T>(work: () => Promise<T>): Promise<T> {
		return enqueueVaultWork(this.key, work);
	}

	syncAgents(options: { force?: boolean } = {}): Promise<void> {
		return this.enqueueAgentWork(() => this.performAgentSync(options));
	}

	private async performAgentSync(options: { force?: boolean }): Promise<void> {
		if (this.paths === null || !this.helperReady || this.disposed) return;
		// No scan has succeeded, so every job would look missing. Wait for one
		// rather than unload the lot; it requests a sync itself.
		if (!this.scanSucceeded) return;

		const { agents: desired, errors: buildErrors } = this.buildAgents();
		// The whole file takes part, so anything launchd would read differently
		// triggers a sync. That includes a rename, because the job's name is
		// in the path of its program. Sorted by label, so a reorder, which
		// launchd never sees, does not.
		const signature = JSON.stringify(
			[...desired]
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([label, agent]) => [label, agent.plist])
		);
		const changed = signature !== this.lastSignature;
		// A job launchd refused, or would not unload, is tried again on a later
		// poll, with a growing wait in between, so a passing hiccup does not
		// leave it unscheduled, or still scheduled after it was switched off.
		const refused = [...this.agentErrors.values()].some((error) => error.kind === "load");
		const retrying =
			!options.force && !changed && (refused || this.removalPending) && Date.now() >= this.retryAt;
		if (!options.force && !changed && !retrying && !this.reloadDeferred) return;

		let existing: string[];
		try {
			await fs.mkdir(this.agentsDir, { recursive: true });
			// launchd's own list as well as the files: a job it would not unload
			// last time has lost its file, and is found only there.
			existing = await listOwnedLabels(this.agentsDir, vaultLabelPrefix(this.key));
			this.launchdError = null;
		} catch (error) {
			this.launchdError = message(error);
			this.notify();
			return;
		}

		let deferred = false;
		let removalFailed = false;
		for (const label of existing) {
			if (this.disposed) break;
			if (desired.has(label)) continue;
			// Switching a job to Manual is a schedule edit like any other, so it
			// does not stop a run in progress either: the agent goes once the
			// run has finished. Turning a job off, or removing it, still does.
			if (await this.switchedToManualMidRun(label)) {
				deferred = true;
				continue;
			}
			try {
				await removeAgent(this.agentsDir, this.domain, label);
			} catch (error) {
				removalFailed = true;
				// Said once, not on every retry.
				if (!this.removalPending) new Notice(`A job could not be unloaded: ${message(error)}`);
			}
		}

		const errors = new Map<string, AgentError>(buildErrors);
		for (const [label, agent] of desired) {
			if (this.disposed) break;
			try {
				await ensureLauncher(agent.launcher, this.helper);
				const result = await installAgent(this.agentsDir, this.domain, label, agent.plist, {
					beforeLoad: agent.runAtLoad ? () => this.markLoadSkip(agent.jobId) : undefined,
				});
				if (result === "deferred") {
					// Running: reloaded on a later poll, once it has finished.
					deferred = true;
					continue;
				}
				// Only now that launchd runs the job through its current launcher
				// can one under an earlier name go.
				await pruneLauncherNames(agent.launcher).catch(() => undefined);
			} catch (error) {
				errors.set(agent.jobId, { kind: "load", message: message(error) });
				if (agent.runAtLoad) await this.clearLoadSkip(agent.jobId);
			}
		}

		if (this.disposed) {
			// Disabled while this was under way. The teardown removed everything
			// it found, and this may have written or loaded more since: remove
			// that too, or it would outlive the plugin. Quitting Obsidian also
			// disposes, but leaves the jobs alone on purpose.
			if (this.tornDown) await this.undoAfterTeardown();
			return;
		}

		// Launchers of jobs that are no longer loaded. Tidying only: one left
		// behind is an empty folder that nothing runs.
		const loaded = new Set([...desired.values()].map((agent) => agent.jobId));
		await pruneLaunchers(this.helper, this.key, loaded).catch(() => undefined);

		const newFailures = [...errors.keys()].filter((id) => !this.agentErrors.has(id));
		if (newFailures.length === 1) {
			const name = this.findJob(newFailures[0])?.name;
			const label = name === undefined ? "A job" : jobLabel(name);
			new Notice(`${label} could not be scheduled. See its row in the settings.`);
		} else if (newFailures.length > 1) {
			new Notice(`${newFailures.length} jobs could not be scheduled. See the settings.`);
		}

		const loadFailures = [...errors.values()].filter((error) => error.kind === "load").length;
		if (!retrying) this.retryDelayMs = RETRY_MIN_MS;
		if (loadFailures > 0 || removalFailed) {
			this.retryAt = Date.now() + this.retryDelayMs;
			this.retryDelayMs = Math.min(this.retryDelayMs * 2, RETRY_MAX_MS);
		}

		this.agentErrors = errors;
		this.removalPending = removalFailed;
		this.lastSignature = signature;
		// A job left as it was because it was running is not in line yet, so
		// the next poll syncs again even though nothing new has changed.
		this.reloadDeferred = deferred;
		this.notify();

		// Asked here, while the user is at the keyboard having just turned a job
		// on, rather than left to the job's first run in the middle of the
		// night, which would sit waiting on a question nobody is there to
		// answer. Only when something changed: a retry happens unattended.
		if ((changed || options.force) && desired.size > loadFailures && this.access?.state !== "ok") {
			void this.checkAccess();
		}
	}

	/**
	 * Leaves the runner a marker saying the start launchd is about to make is
	 * the plugin loading the job, not a login. Best effort: without it, the job
	 * runs once now, which is what loading it would do anyway.
	 */
	private async markLoadSkip(jobId: string): Promise<void> {
		if (this.paths === null) return;
		try {
			await fs.mkdir(this.paths.locks, { recursive: true });
			await fs.writeFile(getSkipLoadPath(this.paths, jobId), `${Math.floor(Date.now() / 1000)}\n`);
		} catch {
			// See above.
		}
	}

	private async clearLoadSkip(jobId: string): Promise<void> {
		if (this.paths === null) return;
		await fs.rm(getSkipLoadPath(this.paths, jobId), { force: true }).catch(() => undefined);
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

		try {
			const failures = await this.unloadAllAgents();
			if (failures.length === 0) {
				new Notice("Unloaded this vault's jobs from launchd, and turned every job off.");
			} else {
				new Notice(
					`Turned every job off, but launchd did not unload ${failures.length === 1 ? "one of them" : `${failures.length} of them`}: ${failures[0]}. Rescan to try again.`
				);
			}
		} catch (error) {
			new Notice(message(error));
		}
		this.notify();
	}

	/**
	 * Unloads and deletes every agent this vault has, and returns why any that
	 * launchd would not let go of stayed. One that will not go does not stop
	 * the rest.
	 */
	private unloadAllAgents(): Promise<string[]> {
		return this.enqueueAgentWork(async () => {
			const labels = await listOwnedLabels(this.agentsDir, vaultLabelPrefix(this.key));
			const failures: string[] = [];
			for (const label of labels) {
				try {
					await removeAgent(this.agentsDir, this.domain, label);
				} catch (error) {
					failures.push(message(error));
				}
			}
			await removeVaultLaunchers(this.helper, this.key);
			this.lastSignature = null;
			this.agentErrors = new Map();
			return failures;
		});
	}

	/**
	 * The first start after upgrading from a version with the ignore lists.
	 * Every job was turned off when the settings were read; this takes them out
	 * of launchd as well, before any scan, so a scan that fails cannot leave an
	 * old schedule running a script the user has not chosen again.
	 */
	private async unloadAfterUpgrade(): Promise<void> {
		if (this.plugin.upgradedFromIgnoreLists !== true) return;
		this.plugin.upgradedFromIgnoreLists = false;
		try {
			const failures = await this.unloadAllAgents();
			if (failures.length > 0) {
				new Notice(
					`Jobs could not unload every old job from launchd: ${failures[0]}. Use Remove all managed jobs to try again.`
				);
				return;
			}
		} catch (error) {
			new Notice(`Jobs could not unload the old jobs from launchd: ${message(error)}`);
			return;
		}
		new Notice(
			"Every job has been turned off and unloaded from launchd, since the ignore lists are gone. Turn on the jobs you want."
		);
	}

	/**
	 * Removes agents left behind by a vault that no longer exists.
	 *
	 * A vault's agents are named after its path, so moving or deleting the
	 * vault while the plugin is not running to tidy up leaves them loaded,
	 * firing at a runner that is not there. Only a vault that is definitely
	 * gone counts. One this process cannot see into, or one on a drive or share
	 * that is not mounted right now, keeps its agents: see `isVaultGone`.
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
					if (!(await isVaultGone(vault))) continue;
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
		// An answer that came in after a check stopped waiting settles it.
		if (
			this.accessCheck?.state === "pending" &&
			this.access !== null &&
			this.access.at >= this.accessCheck.startedAt
		) {
			this.accessCheck = null;
		}
		// "Blocked" means the helper could not read the runner, which is also
		// what a runner that is not there looks like. Obsidian can always read
		// its own vault, so if it cannot read the runner either, macOS is not
		// the reason.
		this.runnerError = null;
		if (this.access?.state === "blocked") {
			try {
				await fs.access(this.paths.runner, nodeFs.constants.R_OK);
			} catch (error) {
				this.runnerError = message(error);
			}
		}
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

		const label = accessCheckLabel(this.key);
		const plistPath = this.accessCheckPlist;
		const startedAt = Math.floor(Date.now() / 1000);
		let answered = false;
		let failure: string | null = null;

		try {
			// The prompt macOS is about to show asks for a whole folder, for an
			// app that runs whatever it is pointed at. Say so before it appears.
			if (this.access === null && isGuardedLocation(paths.vault)) {
				new Notice(
					"macOS will ask whether the helper app may use the folder this vault is in. Allowing it lets any program running as you reach that whole folder through the helper, not only these jobs. The security section of the readme explains more.",
					20_000
				);
			}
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
			if (!this.disposed) await bootout(this.domain, label);
			if (!this.disposed) await bootstrap(this.domain, plistPath);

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
			failure = message(error);
		} finally {
			this.checkingAccess = false;
		}

		if (this.disposed) {
			// Disabled while checking. The teardown unloads the check too, but
			// may have run before it was loaded.
			if (this.tornDown) {
				await bootout(this.domain, label).catch(() => undefined);
				await fs.rm(plistPath, { force: true }).catch(() => undefined);
			}
			return;
		}

		this.accessCheck =
			failure !== null
				? { state: "failed", error: failure }
				: answered
					? null
					: { state: "pending", startedAt };
		await this.readAccess();
		this.notify();

		if (!options.announce) return;
		if (failure !== null) {
			new Notice(`Could not check folder access: ${failure}`);
		} else if (!answered) {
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
			this.includedJobs(),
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
		if (this.paths === null) return;
		try {
			// From where a scheduled run starts: launchd's environment, not
			// Obsidian's, and the vault as the working directory, as the runner
			// has it. The PATH is printed between markers, so whatever the
			// profile prints is not taken for part of it.
			const result = await run(this.loginShell, ["-l", "-c", PATH_PROBE_COMMAND], {
				timeoutMs: 10_000,
				cwd: this.paths.vault,
				env: this.scheduledEnvironment(),
			});
			const probed = result.code === 0 ? parseProbedPath(result.stdout) : null;
			if (probed !== null) {
				this.shellPath = probed;
				this.notify();
			}
		} catch {
			// Not being able to probe is not itself a problem worth reporting.
		}
	}

	/** The environment a scheduled run starts from, for anything run from here that must match one. */
	private scheduledEnvironment(): NodeJS.ProcessEnv {
		return scheduledEnvironment(process.env, this.launchdValues);
	}
}

function randomSuffix(): string {
	return Math.random().toString(36).slice(2, 8).padEnd(6, "0");
}

/**
 * How a toast names a job: `Obsidian Job (Nightly backup)`. It is the name
 * macOS lists the job under, so a slash in the name shows as a dash here too.
 */
function jobLabel(name: string): string {
	return launcherName(name);
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => window.setTimeout(resolve, ms));
}
