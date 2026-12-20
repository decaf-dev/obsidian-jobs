import type { JobService, JobView } from "../obsidian/job-service";
import type { Diagnostic } from "../obsidian/diagnostics";

export interface JobStore {
	readonly views: JobView[];
	readonly diagnostics: Diagnostic[];
	readonly blocked: boolean;
	readonly resolvedPath: string | null;
	/**
	 * Every script in the jobs folder, included or not, in the scan's order.
	 * Null until a scan has read the folder.
	 */
	readonly scripts: string[] | null;
	/**
	 * The scripts to offer under Include files. Unlike `scripts`, this keeps
	 * what a scan that could not read every folder still found. Null until a
	 * scan has run.
	 */
	readonly pickable: string[] | null;
	/** The include list as saved. Empty means every script is a job. */
	readonly includedFiles: string[];
}

/**
 * Mirrors the service's state into runes.
 *
 * Created once per settings tab and shared by the components, so there is a
 * single subscription rather than one per component. `subscribe` returns its
 * own unsubscribe, which the caller owns.
 */
export function createJobStore(service: JobService): JobStore & { dispose(): void } {
	let views = $state<JobView[]>(service.getViews());
	let diagnostics = $state<Diagnostic[]>(service.getDiagnostics());
	let blocked = $state<boolean>(service.isBlocked());
	let resolvedPath = $state<string | null>(service.getResolvedPath());
	let scripts = $state<string[] | null>(service.getScriptNames());
	let pickable = $state<string[] | null>(service.getPickableScripts());
	let includedFiles = $state<string[]>(service.getIncludedFiles());

	const unsubscribe = service.subscribe(() => {
		views = service.getViews();
		diagnostics = service.getDiagnostics();
		blocked = service.isBlocked();
		resolvedPath = service.getResolvedPath();
		scripts = service.getScriptNames();
		pickable = service.getPickableScripts();
		includedFiles = service.getIncludedFiles();
	});

	return {
		get views() {
			return views;
		},
		get diagnostics() {
			return diagnostics;
		},
		get blocked() {
			return blocked;
		},
		get resolvedPath() {
			return resolvedPath;
		},
		get scripts() {
			return scripts;
		},
		get pickable() {
			return pickable;
		},
		get includedFiles() {
			return includedFiles;
		},
		dispose: unsubscribe,
	};
}

export function formatLastRun(ranAt: number): string {
	const seconds = Math.max(0, Math.floor(Date.now() / 1000 - ranAt));
	if (seconds < 60) return "just now";
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.floor(hours / 24)}d ago`;
}
