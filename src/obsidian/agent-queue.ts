/**
 * One queue per vault for every change to its agents, shared by every copy of
 * the plugin in this window.
 *
 * Disabling the plugin and enabling it again makes a new copy while the old one
 * may still be finishing a sync or a teardown. Two copies working through
 * queues of their own would undo each other: the old one unloading the jobs the
 * new one has just loaded. A queue kept on the window outlives both.
 */
const QUEUES = Symbol.for("obsidian-jobs.agent-queues");

type Queues = Map<string, Promise<unknown>>;

function queues(): Queues {
	const holder = window as Window & { [QUEUES]?: Queues };
	holder[QUEUES] ??= new Map();
	return holder[QUEUES];
}

/** Runs `work` after everything already queued for `key`, whether that succeeded or not. */
export function enqueueAgentWork<T>(key: string, work: () => Promise<T>): Promise<T> {
	const all = queues();
	const tail = all.get(key) ?? Promise.resolve();
	const result = tail.then(work, work);
	all.set(
		key,
		result.catch(() => undefined)
	);
	return result;
}
