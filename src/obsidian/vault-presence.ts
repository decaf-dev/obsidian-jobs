import fs from "node:fs/promises";
import path from "node:path";

/**
 * True only when a vault is known to have been moved or deleted.
 *
 * "No such file" alone does not show that. A vault on a drive that is not
 * plugged in, or on a network share that is not mounted, gives the same
 * answer, and removing its schedules would leave it with none once the drive
 * is back. So the folder the vault sat in must still be there, and a vault
 * under /Volumes must have its volume mounted.
 */
export async function isVaultGone(vault: string): Promise<boolean> {
	const target = path.resolve(vault);
	if ((await errorCode(target)) !== "ENOENT") return false;

	const parent = path.dirname(target);
	if (parent === target || (await errorCode(parent)) !== null) return false;

	const volume = volumeRoot(target);
	// A vault that was the whole volume is missing exactly when the volume is.
	if (volume !== null && (volume === target || !(await isMountPoint(volume)))) return false;
	return true;
}

/** `/Volumes/<name>` for a path on another volume, null for anything else. */
export function volumeRoot(target: string): string | null {
	const parts = path.resolve(target).split(path.sep);
	if (parts[1] !== "Volumes" || parts.length < 3 || parts[2] === "") return null;
	return path.join(path.sep, "Volumes", parts[2]);
}

/** The error a stat gives, or null when it succeeds. */
async function errorCode(target: string): Promise<string | null> {
	try {
		await fs.stat(target);
		return null;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
	}
}

/**
 * Whether something is mounted at `dir`. A folder left behind in /Volumes after
 * a drive went away sits on the same device as /Volumes itself.
 */
async function isMountPoint(dir: string): Promise<boolean> {
	try {
		const [own, parent] = await Promise.all([fs.stat(dir), fs.stat(path.dirname(dir))]);
		return own.dev !== parent.dev;
	} catch {
		return false;
	}
}
