import type { Job } from "./settings";

/**
 * Moves one job to another position in the list.
 *
 * The job list has no separate order field: the array order *is* the order, so
 * a reorder is a permutation of `settings.jobs` and nothing else. That is also
 * why the order survives a restart for free, and why a script discovered later
 * lands at the end — `reconcileJobs` appends.
 *
 * Returns null when nothing would change, so the caller can skip the settings
 * write. `reconcileJobs` reports the same thing through
 * its `changed` flag.
 */
export function moveJob(
	jobs: readonly Job[],
	id: string,
	toIndex: number
): Job[] | null {
	const from = jobs.findIndex((job) => job.id === id);
	if (from === -1) return null;
	// A drop past the last card, or above the first, is an ordinary gesture
	// rather than an error, so the target is clamped rather than refused.
	if (!Number.isFinite(toIndex)) return null;
	const to = Math.min(Math.max(Math.trunc(toIndex), 0), jobs.length - 1);
	if (to === from) return null;

	const next = [...jobs];
	const [job] = next.splice(from, 1);
	next.splice(to, 0, job);
	return next;
}

/**
 * The same move, for a list shown with some of its jobs left out.
 *
 * `toIndex` is a position among the jobs `isShown` accepts, which is the only
 * numbering the screen has. The jobs shown are reordered among themselves and
 * put back into the slots they already filled, so every job not shown stays
 * at exactly the index it had and comes back there when it is shown again.
 */
export function moveShownJob(
	jobs: readonly Job[],
	isShown: (job: Job) => boolean,
	id: string,
	toIndex: number
): Job[] | null {
	const slots: number[] = [];
	jobs.forEach((job, index) => {
		if (isShown(job)) slots.push(index);
	});
	const reordered = moveJob(
		slots.map((slot) => jobs[slot]),
		id,
		toIndex
	);
	if (reordered === null) return null;

	const next = [...jobs];
	slots.forEach((slot, position) => {
		next[slot] = reordered[position];
	});
	return next;
}
