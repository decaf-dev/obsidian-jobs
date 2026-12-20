import type { AccessState } from "./helper-app";
import { isPlistSafe } from "./launch-agent";
import { validateSchedule } from "./schedule";
import { isSafeScriptPath } from "./settings";
import type { Job } from "./settings";
import type { ScriptInfo } from "./script-scanner";

export type DiagnosticLevel = "error" | "warning";

/** A fix the settings UI offers, gathered into one banner above the job list. */
export type DiagnosticFix = "make-executable";

export interface Diagnostic {
	level: DiagnosticLevel;
	message: string;
	/** Longer explanation, rendered under the message. */
	detail?: string;
	fix?: DiagnosticFix;
}

/**
 * How the last folder-access check went, when it did not simply get an answer.
 * `pending`: macOS has not been answered yet. `failed`: the check itself could
 * not be run, so nothing is known.
 */
export type AccessCheck = { state: "pending"; startedAt: number } | { state: "failed"; error: string };

export interface EnvironmentStatus {
	platform: NodeJS.Platform;
	vaultPath: string | null;
	/** Why the helper app could not be built, when it could not. */
	helperError: string | null;
	/** Why `~/Library/LaunchAgents` could not be used, when it could not. */
	launchdError: string | null;
	/** What the helper last found when it tried to reach this vault. */
	access: AccessState | null;
	/** How the last access check went, when it got no answer. */
	accessCheck?: AccessCheck | null;
	/**
	 * Why Obsidian itself cannot read the runner, when it cannot. A helper that
	 * cannot read it either has not been refused by macOS: there is nothing
	 * there to read.
	 */
	runnerError?: string | null;
}

export function getEnvironmentDiagnostics(status: EnvironmentStatus): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];

	if (status.platform !== "darwin") {
		diagnostics.push({
			level: "error",
			message: "Jobs are scheduled through launchd, which only exists on macOS.",
			detail: "This plugin does not support Windows or Linux.",
		});
		return diagnostics;
	}

	if (status.vaultPath === null) {
		diagnostics.push({
			level: "error",
			message: "This vault is not stored on the local file system.",
			detail: "A scheduled job runs against real paths, so it cannot reach this vault.",
		});
		return diagnostics;
	}

	if (status.helperError !== null) {
		diagnostics.push({
			level: "error",
			message: "The helper app that runs scheduled jobs could not be built.",
			detail: status.helperError,
		});
	}

	if (status.launchdError !== null) {
		diagnostics.push({
			level: "error",
			message: "Your LaunchAgents folder could not be used, so nothing is being scheduled.",
			detail: status.launchdError,
		});
	}

	if (status.access?.state === "blocked" && status.runnerError) {
		diagnostics.push({
			level: "error",
			message: "The runner script is missing or unreadable, so scheduled jobs cannot start.",
			detail: `${status.runnerError}. The plugin writes the runner again on its next check, within a minute, unless the jobs folder cannot be written to.`,
		});
	} else if (status.access?.state === "blocked") {
		diagnostics.push({
			level: "error",
			message: "macOS is blocking scheduled jobs from reaching this vault.",
			detail: [
				"Scheduled jobs run through a helper app called Obsidian Jobs, and macOS has not given it access to the folder this vault is in. Until it does, every scheduled run is refused before it starts.",
				"Open System Settings > Privacy & Security > Files & Folders, switch that folder on under Obsidian Jobs, then use Check folder access below. macOS grants a whole folder, such as Desktop, and cannot be limited to one folder inside it, so the other fix is to keep the vault somewhere that is not guarded, such as ~/Vaults.",
				"Run now is not affected: it runs with Obsidian's own access.",
			].join("\n\n"),
		});
	}

	if (status.accessCheck?.state === "failed") {
		diagnostics.push({
			level: "warning",
			message: "Folder access could not be checked.",
			detail: `${status.accessCheck.error}. Use Check folder access to try again.`,
		});
	} else if (status.accessCheck?.state === "pending" && status.access?.state !== "blocked") {
		diagnostics.push({
			level: "warning",
			message: "Waiting for your answer to macOS.",
			detail: "macOS is asking whether Obsidian Jobs may use the folder this vault is in. Scheduled jobs cannot reach the vault until it is answered. If no prompt is showing, use Check folder access.",
		});
	}

	return diagnostics;
}

/**
 * Problems with one job. An error here means the job cannot be scheduled;
 * a warning is worth showing but does not block.
 */
export function getJobDiagnostics(
	job: Job,
	script: ScriptInfo | undefined,
	ignored = false
): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];

	// Ahead of everything else: a job pointing outside the jobs folder is never
	// something the scan produced, so no other diagnostic about it is meaningful.
	if (!isSafeScriptPath(job.fileName)) {
		diagnostics.push({
			level: "error",
			message: "This job's script path is not inside the jobs folder.",
			detail: `${job.fileName} was not found by a scan, so it was written into data.json by hand or by whatever syncs your vault. Remove the job.`,
		});
		return diagnostics;
	}

	// Checked before the missing case: an ignored script is still on disk, and
	// telling the user to put it back would send them looking for nothing.
	if (ignored) {
		diagnostics.push({
			level: "error",
			message: "This script is excluded by your ignore settings.",
			detail: "Take it out of the ignored folders or ignored files to schedule it again.",
		});
		return diagnostics;
	}

	if (job.missing || script === undefined) {
		diagnostics.push({
			level: "error",
			message: "Script not found in the jobs folder.",
			detail: `Put ${job.fileName} back to schedule it again. A rescan removes this job once its script is gone.`,
		});
		return diagnostics;
	}

	// The scan found the file but could not look inside it, so the two checks
	// below have nothing to go on. A warning rather than an error: the script is
	// on disk, launchd can still run it, and unscheduling a working job over a
	// permission bit or a sync client holding the file would be worse than
	// saying so and carrying on.
	if (script.readError !== null) {
		diagnostics.push({
			level: "warning",
			message: "This script could not be read, so it was not checked.",
			detail: `${script.readError}. The job keeps its schedule, and the next scan tries again.`,
		});
	} else {
		if (!script.executable) {
			diagnostics.push({
				level: "error",
				message: "Script is not executable.",
				fix: "make-executable",
			});
		}

		if (!script.hasShebang) {
			diagnostics.push({
				level: "warning",
				message: "Script has no #! line.",
				detail: "It will still run under your login shell, but adding #!/bin/sh makes that explicit.",
			});
		}
	}

	const validation = validateSchedule(job.schedule);
	if (!validation.ok) {
		diagnostics.push({ level: "error", message: validation.error });
	}

	if (!isPlistSafe(job.fileName)) {
		diagnostics.push({
			level: "error",
			message: "The filename contains a control character and cannot be scheduled.",
		});
	}

	return diagnostics;
}

/**
 * Whether a job should actually be handed to launchd.
 *
 * `enabled` is the user's intent; this is the derived answer that accounts for
 * a missing script, a bad schedule or a file that cannot be executed.
 */
export function isSchedulable(job: Job, script: ScriptInfo | undefined, ignored = false): boolean {
	if (!job.enabled) return false;
	return !getJobDiagnostics(job, script, ignored).some((d) => d.level === "error");
}
