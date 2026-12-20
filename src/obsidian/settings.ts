import { DEFAULT_SCHEDULE, validateSchedule } from "./schedule";
import type { Schedule } from "./schedule";

export interface Job {
	/**
	 * Stable and slug-safe. The same value is used as the Obsidian command id,
	 * the log filename, the lock directory name and the last part of the
	 * launchd label, so it is constrained to `[a-z0-9-]`.
	 */
	id: string;
	/**
	 * Identity key for reconciliation: the script's path relative to the jobs
	 * folder, `/`-separated. A script sitting at the top level is just its
	 * filename.
	 */
	fileName: string;
	name: string;
	schedule: Schedule;
	/**
	 * Also run once whenever launchd loads the job, which is at login. Ignored
	 * for a schedule that is already "only at login".
	 */
	runAtLogin: boolean;
	/**
	 * The user's intent, never mutated by reconciliation. Whether a job is
	 * actually scheduled is derived — see `isSchedulable`.
	 */
	enabled: boolean;
	/**
	 * The script is not in the scan's results. Reconciliation deletes a job
	 * whose script is genuinely gone, so after a scan this means the ignore
	 * settings are excluding a file that is still on disk. It can also be true
	 * for a job read from `data.json` before the first scan has run.
	 */
	missing: boolean;
}

export interface JobsSettings {
	version: 2;
	jobs: Job[];
	/** Overrides the detected login shell when set. */
	loginShellOverride: string | null;
	/** Prepended to PATH inside the runner. */
	extraPath: string[];
	logMaxBytes: number;
	/** Asks launchd to treat scheduled runs as background work. */
	backgroundPriority: boolean;
	/** Folders inside the jobs folder that the scan does not descend into. */
	ignoredFolders: string[];
	/** Scripts the scan does not turn into jobs. */
	ignoredFiles: string[];
}

export const DEFAULT_SETTINGS: JobsSettings = {
	version: 2,
	jobs: [],
	loginShellOverride: null,
	extraPath: [],
	logMaxBytes: 1024 * 1024,
	backgroundPriority: false,
	ignoredFolders: [],
	ignoredFiles: [],
};

export const JOBS_FOLDER_NAME = "jobs";
export const RUNNER_FILE_NAME = "_runner.sh";
export const LOGS_DIR_NAME = "logs";
export const LOCKS_DIR_NAME = "locks";

/**
 * Whether a job's `fileName` is a path that stays inside the jobs folder.
 *
 * The scan only ever produces such paths, but `data.json` is a file the user
 * can edit and a synced vault can deliver, and `fileName` is joined onto the
 * jobs folder to build the path a scheduled run executes, so it has to be
 * checked rather than trusted.
 */
export function isSafeScriptPath(fileName: string): boolean {
	if (fileName === "" || fileName.startsWith("/") || fileName.includes("\\")) return false;
	return !fileName
		.split("/")
		.some((segment) => segment === "" || segment === "." || segment === "..");
}

/**
 * Whether an id is the slug the plugin generates. It becomes a filename under
 * `logs/` and in `~/Library/LaunchAgents`, so an id from a hand-edited
 * `data.json` must not be able to name a path.
 */
export function isSafeJobId(id: unknown): id is string {
	return typeof id === "string" && id.length <= 64 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(id);
}

function stringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((entry): entry is string => typeof entry === "string");
}

function sanitizeJob(input: unknown): Job | null {
	if (typeof input !== "object" || input === null) return null;
	const value = input as Record<string, unknown>;
	// Without these three there is nothing to show or reconcile. Dropping the
	// entry is safe: if its script is still there, the scan adds it back as a
	// new, disabled job.
	if (!isSafeJobId(value.id)) return null;
	if (typeof value.fileName !== "string" || value.fileName === "") return null;
	if (typeof value.name !== "string" || value.name.trim() === "") return null;

	const schedule = validateSchedule(value.schedule);
	return {
		id: value.id,
		fileName: value.fileName,
		name: value.name,
		schedule: schedule.ok ? schedule.schedule : DEFAULT_SCHEDULE,
		runAtLogin: value.runAtLogin === true,
		// A job whose schedule could not be read is turned off rather than
		// started on a schedule nobody chose for it.
		enabled: value.enabled === true && schedule.ok,
		missing: value.missing === true,
	};
}

/**
 * Turns whatever `data.json` holds into settings the rest of the plugin can
 * rely on. Anything unreadable falls back to its default, field by field, so
 * one bad value does not discard the rest.
 */
export function sanitizeSettings(stored: unknown): JobsSettings {
	if (typeof stored !== "object" || stored === null) return { ...DEFAULT_SETTINGS, jobs: [] };
	const value = stored as Record<string, unknown>;

	const jobs: Job[] = [];
	const seen = new Set<string>();
	for (const entry of Array.isArray(value.jobs) ? value.jobs : []) {
		const job = sanitizeJob(entry);
		// Two jobs with one id would share a log, a lock and a launchd label.
		if (job === null || seen.has(job.id)) continue;
		seen.add(job.id);
		jobs.push(job);
	}

	const shell = typeof value.loginShellOverride === "string" ? value.loginShellOverride.trim() : "";
	const logMaxBytes = value.logMaxBytes;

	return {
		version: 2,
		jobs,
		loginShellOverride: shell === "" ? null : shell,
		extraPath: stringList(value.extraPath),
		logMaxBytes:
			typeof logMaxBytes === "number" && Number.isFinite(logMaxBytes) && logMaxBytes >= 1024
				? Math.floor(logMaxBytes)
				: DEFAULT_SETTINGS.logMaxBytes,
		backgroundPriority: value.backgroundPriority === true,
		ignoredFolders: stringList(value.ignoredFolders),
		ignoredFiles: stringList(value.ignoredFiles),
	};
}
