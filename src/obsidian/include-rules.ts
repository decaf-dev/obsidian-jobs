/**
 * Which scripts become jobs.
 *
 * One list, picked in the settings tab from the scripts the scan found. Each
 * entry is a script's path relative to the jobs folder, compared exactly: the
 * entries come from a scan rather than from typing, so there is no pattern to
 * interpret. An empty list includes every script, which is how the plugin
 * behaves until a first one is picked.
 */

export interface IncludeRules {
	/** False while the list is empty, when every script is included. */
	readonly restricted: boolean;
	/** `relativePath` is `/`-separated and relative to the jobs folder. */
	readonly includes: (relativePath: string) => boolean;
	/**
	 * Whether an included script could sit in this folder or below it. The scan
	 * can step past an unreadable folder when the answer is no, where it would
	 * otherwise have to stop. `relativeDir` is `""` for the jobs folder itself.
	 */
	readonly needsFolder: (relativeDir: string) => boolean;
}

/**
 * Puts one entry into the form a scanned path has, or returns null for one that
 * could never match a script inside the jobs folder.
 *
 * Only what a scanned path can never contain is tidied: a leading `./`, and
 * repeated, leading or trailing slashes. Spaces and backslashes are left as
 * they are, because both can be part of a real filename on macOS, and
 * changing them would make the entry name some other script, or none.
 */
export function normalizeIncludeEntry(entry: string): string | null {
	const cleaned = entry
		.replace(/^\.\//, "")
		.replace(/\/+/g, "/")
		.replace(/^\/+|\/+$/g, "");

	if (cleaned.trim() === "" || cleaned === ".") return null;
	if (cleaned.split("/").some((segment) => segment === "." || segment === "..")) return null;
	return cleaned;
}

/**
 * The list as it should be stored: normalised, and each script once. Tolerates
 * anything, because `data.json` is a file the user can edit by hand.
 */
export function sanitizeIncludeList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	for (const entry of value) {
		if (typeof entry !== "string") continue;
		const normalized = normalizeIncludeEntry(entry);
		if (normalized !== null) seen.add(normalized);
	}
	return [...seen];
}

export function createIncludeRules(files: unknown): IncludeRules {
	const entries = sanitizeIncludeList(files);
	if (entries.length === 0) {
		return { restricted: false, includes: () => true, needsFolder: () => true };
	}

	const included = new Set(entries);
	return {
		restricted: true,
		includes: (relativePath) => included.has(relativePath),
		needsFolder: (relativeDir) =>
			relativeDir === "" || entries.some((entry) => entry.startsWith(`${relativeDir}/`)),
	};
}

/**
 * Re-points entries at scripts that have moved, given as old path to new.
 *
 * Without this, moving an included script would leave the list naming a path
 * that is gone and the script itself left out, and the job that followed the
 * move would drop out of the list and off its schedule. Which script moved
 * where is reconciliation's call; this only keeps the list in step with it.
 */
export function followMoves(
	included: readonly string[],
	moves: ReadonlyMap<string, string>
): string[] {
	return sanitizeIncludeList(included.map((entry) => moves.get(entry) ?? entry));
}
