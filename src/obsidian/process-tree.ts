/**
 * Finding the processes a job run started, so the run can be stopped.
 *
 * A run is found through its lock, which holds the runner's pid whether
 * launchd started it or Run now did. What gets signalled is everything below
 * the runner rather than the runner itself: once its script dies, the runner
 * carries on as it would after any failed run, writing the log's closing line
 * and the status file and releasing the lock.
 */

/** Parses `ps -A -o pid=,ppid=` into parent pid -> child pids. */
export function parseProcessTable(output: string): Map<number, number[]> {
	const children = new Map<number, number[]>();
	for (const line of output.split("\n")) {
		const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
		if (match === null) continue;
		const pid = Number(match[1]);
		const ppid = Number(match[2]);
		const siblings = children.get(ppid);
		if (siblings === undefined) children.set(ppid, [pid]);
		else siblings.push(pid);
	}
	return children;
}

/**
 * Every process below `root`, deepest first, so a parent is never signalled
 * before the children that would otherwise be left to it. `root` itself is
 * not included.
 */
export function descendants(children: ReadonlyMap<number, readonly number[]>, root: number): number[] {
	const order: number[] = [];
	const seen = new Set<number>([root]);
	const visit = (pid: number) => {
		for (const child of children.get(pid) ?? []) {
			// A table read mid-fork can in principle hold a loop. Never follow one.
			if (seen.has(child)) continue;
			seen.add(child);
			visit(child);
			order.push(child);
		}
	};
	visit(root);
	return order;
}

/** Reads the pid out of a lock file's contents, or null when it holds none. */
export function parseLockPid(raw: string): number | null {
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) return null;
	const pid = Number(trimmed);
	return pid > 1 ? pid : null;
}
