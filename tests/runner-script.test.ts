import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	STOPPED_EXIT_CODE,
	buildRunnerScript,
	detectLoginShell,
	resolveLoginShell,
} from "../src/obsidian/runner-script";
import { run } from "../src/obsidian/exec";
import { PS_ENV, isRunnerOf, parseProcessList, psArgs, readLockPid } from "../src/obsidian/run-identity";

let dir: string;
let runner: string;

async function writeRunner(overrides: Partial<Parameters<typeof buildRunnerScript>[0]> = {}) {
	const script = buildRunnerScript({
		pluginVersion: "0.1.0",
		loginShell: process.env.SHELL || "/bin/sh",
		vaultPath: dir,
		logsDir: path.join(dir, "logs"),
		locksDir: path.join(dir, "locks"),
		extraPath: [],
		logMaxBytes: 1024 * 1024,
		...overrides,
	});
	await fs.writeFile(runner, script, { mode: 0o755 });
	return script;
}

async function exists(file: string): Promise<boolean> {
	return fs.access(file).then(
		() => true,
		() => false
	);
}

async function job(name: string, body: string): Promise<string> {
	const file = path.join(dir, name);
	await fs.writeFile(file, body, { mode: 0o755 });
	return file;
}

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "obsidian-jobs-runner-"));
	runner = path.join(dir, "_runner.sh");
});

afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

describe("buildRunnerScript", () => {
	it("produces a syntactically valid POSIX script", async () => {
		await writeRunner();
		const result = await run("/bin/sh", ["-n", runner]);
		expect(result.stderr).toBe("");
		expect(result.code).toBe(0);
	});

	it("stays valid when the vault path contains quotes and spaces", async () => {
		await writeRunner({ vaultPath: `/Users/t/Trey's "Vault" $HOME \`x\`` });
		const result = await run("/bin/sh", ["-n", runner]);
		expect(result.code).toBe(0);
		// The apostrophe survived as a literal rather than closing the quote.
		const text = await fs.readFile(runner, "utf8");
		expect(text).toContain(`'/Users/t/Trey'\\''s "Vault" $HOME \`x\`'`);
	});

	it("runs a job, logs it, and reports its exit code", async () => {
		await writeRunner();
		const script = await job("hello.sh", "#!/bin/sh\necho hello from job\nexit 0\n");

		const result = await run(runner, ["hello-1", script]);
		expect(result.code).toBe(0);

		const log = await fs.readFile(path.join(dir, "logs", "hello-1.log"), "utf8");
		expect(log).toContain("hello from job");
		expect(log).toContain("start hello-1");
		expect(log).toContain("exit 0");

		const status = await fs.readFile(path.join(dir, "logs", "hello-1.status"), "utf8");
		expect(status.trim()).toMatch(/^\d+ 0$/);
	});

	it("skips the start launchd makes when the plugin loads a job, and only that one", async () => {
		await writeRunner();
		const script = await job("hello.sh", "#!/bin/sh\necho hello from job\n");
		const marker = path.join(dir, "locks", "hello-1.skip-load");
		await fs.mkdir(path.dirname(marker), { recursive: true });
		await fs.writeFile(marker, `${Math.floor(Date.now() / 1000)}\n`);

		expect((await run(runner, ["hello-1", script])).code).toBe(0);
		// Nothing ran: no log, no status, and the marker is used up.
		expect(await exists(path.join(dir, "logs", "hello-1.log"))).toBe(false);
		expect(await exists(marker)).toBe(false);

		// The next start is a real one.
		expect((await run(runner, ["hello-1", script])).code).toBe(0);
		expect(await fs.readFile(path.join(dir, "logs", "hello-1.log"), "utf8")).toContain("hello from job");
	});

	it("runs anyway when the marker is old or unreadable", async () => {
		await writeRunner();
		const script = await job("hello.sh", "#!/bin/sh\necho hello from job\n");
		const marker = path.join(dir, "locks", "hello-1.skip-load");
		await fs.mkdir(path.dirname(marker), { recursive: true });

		await fs.writeFile(marker, `${Math.floor(Date.now() / 1000) - 600}\n`);
		expect((await run(runner, ["hello-1", script])).code).toBe(0);
		await fs.writeFile(marker, "garbage\n");
		expect((await run(runner, ["hello-1", script])).code).toBe(0);

		const log = await fs.readFile(path.join(dir, "logs", "hello-1.log"), "utf8");
		expect(log.match(/hello from job/g)).toHaveLength(2);
		expect(await exists(marker)).toBe(false);
	});

	it("propagates a failing exit code and captures stderr", async () => {
		await writeRunner();
		const script = await job("fail.sh", "#!/bin/sh\necho oh no >&2\nexit 3\n");

		const result = await run(runner, ["fail-1", script]);
		expect(result.code).toBe(3);

		const log = await fs.readFile(path.join(dir, "logs", "fail-1.log"), "utf8");
		expect(log).toContain("oh no");
		expect(log).toContain("exit 3");
		const status = await fs.readFile(path.join(dir, "logs", "fail-1.status"), "utf8");
		expect(status.trim()).toMatch(/^\d+ 3$/);
	});

	it("runs the job with the vault as its working directory", async () => {
		await writeRunner();
		const script = await job("pwd.sh", "#!/bin/sh\npwd\n");

		await run(runner, ["pwd-1", script]);
		const log = await fs.readFile(path.join(dir, "logs", "pwd-1.log"), "utf8");
		// pwd reports the logical path the runner cd'd into, not the resolved one.
		expect(log).toContain(dir);
	});

	it("exposes the job id and vault path to the script", async () => {
		await writeRunner();
		const script = await job(
			"env.sh",
			'#!/bin/sh\necho "id=$OBSIDIAN_JOB_ID vault=$OBSIDIAN_VAULT_PATH"\n'
		);

		await run(runner, ["env-1", script]);
		const log = await fs.readFile(path.join(dir, "logs", "env-1.log"), "utf8");
		expect(log).toContain(`id=env-1 vault=${dir}`);
	});

	it("prepends extraPath so jobs can find non-default binaries", async () => {
		const binDir = path.join(dir, "bin");
		await fs.mkdir(binDir);
		await fs.writeFile(path.join(binDir, "only-here"), "#!/bin/sh\necho found it\n", {
			mode: 0o755,
		});
		await writeRunner({ extraPath: [binDir] });
		const script = await job("uses-bin.sh", "#!/bin/sh\nonly-here\n");

		await run(runner, ["bin-1", script]);
		const log = await fs.readFile(path.join(dir, "logs", "bin-1.log"), "utf8");
		expect(log).toContain("found it");
	});

	it("puts extraPath ahead of the system directories", async () => {
		// A stand-in for a system command. Added to PATH before the login
		// shell starts, an entry ends up behind /bin, and the real one wins.
		const binDir = path.join(dir, "bin with space");
		await fs.mkdir(binDir);
		await fs.writeFile(path.join(binDir, "ls"), "#!/bin/sh\necho the override ran\n", {
			mode: 0o755,
		});
		await writeRunner({ extraPath: [binDir] });
		const script = await job(
			"overrides.sh",
			'#!/bin/sh\nls\necho "first=${PATH%%:*}"\necho "leak=${OBSIDIAN_JOBS_EXTRA_PATH:-none}"\n'
		);

		const result = await run(runner, ["bin-2", script]);
		expect(result.code).toBe(0);
		const log = await fs.readFile(path.join(dir, "logs", "bin-2.log"), "utf8");
		expect(log).toContain("the override ran");
		expect(log).toContain(`first=${binDir}`);
		// The variable that carries the entries in is not left for the script.
		expect(log).toContain("leak=none");
	});

	it("runs a script with no #! line when extraPath is set", async () => {
		await writeRunner({ extraPath: [path.join(dir, "bin")] });
		const script = await job("bare.sh", "echo ran without a shebang\n");

		const result = await run(runner, ["bare-1", script]);
		expect(result.code).toBe(0);
		const log = await fs.readFile(path.join(dir, "logs", "bare-1.log"), "utf8");
		expect(log).toContain("ran without a shebang");
	});

	it("skips a run with exit 75 while another holds the lock", async () => {
		await writeRunner();
		const slow = await job("slow.sh", "#!/bin/sh\nsleep 2\n");

		const first = run(runner, ["slow-1", slow]);
		// Give the first run time to take the lock before racing it.
		await new Promise((resolve) => setTimeout(resolve, 400));
		const second = await run(runner, ["slow-1", slow]);

		expect(second.code).toBe(75);
		expect((await first).code).toBe(0);
	});

	it("never lets two runs of the same job overlap", async () => {
		await writeRunner();
		// Every run that gets through appends a byte, so the file length is the
		// number of runs that were not skipped.
		const script = await job(
			"race.sh",
			'#!/bin/sh\nprintf x >> "$OBSIDIAN_VAULT_PATH/hits"\nsleep 1\n'
		);

		// Started together, so they contend for the lock rather than finding it
		// already held: this is the window a two-step lock leaves open.
		const results = await Promise.all(
			Array.from({ length: 8 }, () => run(runner, ["race-1", script]))
		);

		expect(await fs.readFile(path.join(dir, "hits"), "utf8")).toBe("x");
		expect(results.filter((result) => result.code === 0)).toHaveLength(1);
		expect(results.filter((result) => result.code === 75)).toHaveLength(7);
	});

	it("publishes the holder's pid at the same moment as the lock", async () => {
		await writeRunner();
		const script = await job("held.sh", "#!/bin/sh\nsleep 1\n");
		const lock = path.join(dir, "locks", "held-1.lock");

		const running = run(runner, ["held-1", script]);
		// Poll from the instant the lock appears: it must never be readable
		// without a live pid in it, or a second run would call it stale.
		for (let i = 0; i < 200; i++) {
			const pid = await fs.readFile(lock, "utf8").catch(() => null);
			if (pid !== null) {
				expect(pid.trim()).toMatch(/^\d+$/);
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 5));
		}

		await running;
		expect(await fs.readFile(lock, "utf8").catch(() => null)).toBeNull();
	});

	it("reclaims a stale lock left behind by a killed run", async () => {
		await writeRunner();
		const script = await job("ok.sh", "#!/bin/sh\necho ran\n");
		await fs.mkdir(path.join(dir, "locks"), { recursive: true });
		// A pid that cannot be running, so kill -0 fails and the lock is stale.
		await fs.writeFile(path.join(dir, "locks", "stale-1.lock"), "999999\n");

		const result = await run(runner, ["stale-1", script]);
		expect(result.code).toBe(0);
	});

	it("reclaims a lock directory left by an older version of the plugin", async () => {
		await writeRunner();
		const script = await job("ok.sh", "#!/bin/sh\necho ran\n");
		const lock = path.join(dir, "locks", "legacy-1.lock");
		await fs.mkdir(lock, { recursive: true });
		await fs.writeFile(path.join(lock, "pid"), "999999\n");

		const result = await run(runner, ["legacy-1", script]);
		expect(result.code).toBe(0);
	});

	it("releases the lock when the job finishes", async () => {
		await writeRunner();
		const script = await job("twice.sh", "#!/bin/sh\necho ran\n");

		expect((await run(runner, ["twice-1", script])).code).toBe(0);
		expect((await run(runner, ["twice-1", script])).code).toBe(0);
	});

	it("truncates a log that has grown past the cap", async () => {
		await writeRunner({ logMaxBytes: 2048 });
		await fs.mkdir(path.join(dir, "logs"), { recursive: true });
		const log = path.join(dir, "logs", "big-1.log");
		await fs.writeFile(log, "x".repeat(10_000));
		const script = await job("small.sh", "#!/bin/sh\necho after truncate\n");

		await run(runner, ["big-1", script]);
		const size = (await fs.stat(log)).size;
		expect(size).toBeLessThan(4096);
		expect(await fs.readFile(log, "utf8")).toContain("after truncate");
	});

	it("fails cleanly when the script is missing", async () => {
		await writeRunner();
		const result = await run(runner, ["gone-1", path.join(dir, "not-here.sh")]);
		expect(result.code).not.toBe(0);
	});

	it("requires both arguments", async () => {
		await writeRunner();
		expect((await run(runner, [])).code).not.toBe(0);
		expect((await run(runner, ["only-id"])).code).not.toBe(0);
	});

	it("keeps runs apart on a filesystem without hard links, and publishes the pid there too", async () => {
		await writeRunner();
		// An ln that always fails, as on FAT or exFAT, sends the runner to its
		// directory lock.
		const bin = path.join(dir, "bin");
		await fs.mkdir(bin);
		await fs.writeFile(path.join(bin, "ln"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		const env = { ...process.env, PATH: `${bin}:/usr/bin:/bin` };
		const script = await job("dir.sh", '#!/bin/sh\ntouch "$OBSIDIAN_VAULT_PATH/started"\nsleep 1\n');

		const first = start("dir-1", script, env);
		await waitFor(() => exists(path.join(dir, "started")));
		const lock = path.join(dir, "locks", "dir-1.lock");
		expect((await fs.stat(lock)).isDirectory()).toBe(true);
		expect((await fs.readFile(path.join(lock, "pid"), "utf8")).trim()).toBe(String(first.pid));

		expect((await run(runner, ["dir-1", script], { env })).code).toBe(75);
		expect(await first.done).toBe(0);
		expect(await exists(lock)).toBe(false);
	});

	it("treats a lock directory still waiting for its pid as taken", async () => {
		await writeRunner();
		const script = await job("ok.sh", "#!/bin/sh\necho ran\n");
		const lock = path.join(dir, "locks", "fresh-1.lock");
		await fs.mkdir(lock, { recursive: true });
		expect((await run(runner, ["fresh-1", script])).code).toBe(75);

		// One left empty for longer than a run takes to fill it in is stale.
		const old = new Date(Date.now() - 5 * 60_000);
		await fs.utimes(lock, old, old);
		expect((await run(runner, ["fresh-1", script])).code).toBe(0);
	});
});

/** Starts the runner as launchd or Run now would, with its pid to signal. */
function start(id: string, script: string, env: NodeJS.ProcessEnv = process.env) {
	const child = spawn(runner, [id, script], { env, stdio: "ignore" });
	const done = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
	return { pid: child.pid as number, done };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
	const until = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > until) throw new Error("timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function statusLine(id: string): Promise<string> {
	return (await fs.readFile(path.join(dir, "logs", `${id}.status`), "utf8")).trim();
}

describe("stopping a run", () => {
	it("stops the script and everything it started, records the run as stopped, and only then releases the lock", async () => {
		await writeRunner();
		// A child of a child, the kind a stop taken from a list of the
		// script's children at one moment can miss.
		const script = await job(
			"tree.sh",
			'#!/bin/sh\n(sleep 300 & echo $! > "$OBSIDIAN_VAULT_PATH/grandchild"; wait) &\ntouch "$OBSIDIAN_VAULT_PATH/started"\nwait\n'
		);
		const running = start("tree-1", script);
		await waitFor(() => exists(path.join(dir, "grandchild")));
		await waitFor(() => exists(path.join(dir, "started")));
		const grandchild = Number((await fs.readFile(path.join(dir, "grandchild"), "utf8")).trim());
		expect(isAlive(grandchild)).toBe(true);

		process.kill(running.pid, "SIGTERM");
		expect(await running.done).toBe(STOPPED_EXIT_CODE);

		expect(isAlive(grandchild)).toBe(false);
		expect(await statusLine("tree-1")).toMatch(/^\d+ \d+ stopped$/);
		expect(await fs.readFile(path.join(dir, "logs", "tree-1.log"), "utf8")).toMatch(/stopped \(exit \d+\)/);
		expect(await exists(path.join(dir, "locks", "tree-1.lock"))).toBe(false);
	});

	it("records a stop even when the script handles SIGTERM and exits cleanly", async () => {
		await writeRunner();
		const script = await job(
			"tidy.sh",
			'#!/bin/sh\ntrap \'exit 0\' TERM\ntouch "$OBSIDIAN_VAULT_PATH/started"\nwhile :; do sleep 0.1; done\n'
		);
		const running = start("tidy-1", script);
		await waitFor(() => exists(path.join(dir, "started")));

		process.kill(running.pid, "SIGTERM");
		expect(await running.done).toBe(STOPPED_EXIT_CODE);
		expect(await statusLine("tidy-1")).toMatch(/^\d+ 0 stopped$/);
	});

	it("kills a script that ignores SIGTERM once the grace period is up", async () => {
		await writeRunner({ stopGraceSeconds: 1 });
		const script = await job(
			"stubborn.sh",
			'#!/bin/sh\ntrap \'\' TERM\ntouch "$OBSIDIAN_VAULT_PATH/started"\nsleep 300\n'
		);
		const running = start("stubborn-1", script);
		await waitFor(() => exists(path.join(dir, "started")));

		const stoppedAt = Date.now();
		process.kill(running.pid, "SIGTERM");
		expect(await running.done).toBe(STOPPED_EXIT_CODE);
		expect(Date.now() - stoppedAt).toBeLessThan(4_000);
		expect(await statusLine("stubborn-1")).toMatch(/^\d+ \d+ stopped$/);
		expect(await exists(path.join(dir, "locks", "stubborn-1.lock"))).toBe(false);
	});

	it("never starts the script when the stop comes while the run is starting it", async () => {
		// A login shell slow to get going: the stop lands before the script.
		const slowShell = path.join(dir, "slow-shell");
		await fs.writeFile(slowShell, '#!/bin/sh\ntouch "$OBSIDIAN_VAULT_PATH/shell"\nsleep 2\nexec /bin/sh "$@"\n', {
			mode: 0o755,
		});
		await writeRunner({ loginShell: slowShell });
		const script = await job("never.sh", '#!/bin/sh\ntouch "$OBSIDIAN_VAULT_PATH/ran"\n');
		const running = start("never-1", script);
		await waitFor(() => exists(path.join(dir, "shell")));

		process.kill(running.pid, "SIGTERM");
		expect(await running.done).toBe(STOPPED_EXIT_CODE);
		expect(await exists(path.join(dir, "ran"))).toBe(false);
		expect(await statusLine("never-1")).toMatch(/^\d+ \d+ stopped$/);
	});

	it("is recognised by the plugin through its lock and ps, in a folder whose name ps would otherwise escape", async () => {
		const folder = path.join(dir, "Vault é");
		await fs.mkdir(folder);
		runner = path.join(folder, "_runner.sh");
		await writeRunner();
		const script = await job("seen.sh", '#!/bin/sh\ntouch "$OBSIDIAN_VAULT_PATH/started"\nsleep 2\n');
		const running = start("seen-1", script);
		await waitFor(() => exists(path.join(dir, "started")));

		const pid = await readLockPid(path.join(dir, "locks", "seen-1.lock"));
		expect(pid).toBe(running.pid);
		const ps = await run("/bin/ps", psArgs([pid as number]), { env: PS_ENV });
		const found = parseProcessList(ps.stdout).get(pid as number);
		expect(found).toBeDefined();
		expect(isRunnerOf(found!.command, runner, "seen-1")).toBe(true);
		expect(isRunnerOf(found!.command, runner, "seen-2")).toBe(false);

		process.kill(running.pid, "SIGTERM");
		expect(await running.done).toBe(STOPPED_EXIT_CODE);
	});

	it("keeps the script's own result when nothing asks it to stop", async () => {
		await writeRunner();
		const script = await job("plain.sh", "#!/bin/sh\nexit 3\n");
		expect((await run(runner, ["plain-1", script])).code).toBe(3);
		expect(await statusLine("plain-1")).toMatch(/^\d+ 3$/);
		expect(await fs.readFile(path.join(dir, "logs", "plain-1.log"), "utf8")).not.toContain("Done");
	});
});

describe("resolveLoginShell", () => {
	it("keeps a shell the runner can drive", () => {
		expect(resolveLoginShell("/bin/zsh")).toBe("/bin/zsh");
		expect(resolveLoginShell("/bin/bash")).toBe("/bin/bash");
		expect(resolveLoginShell(" /opt/homebrew/bin/fish ")).toBe("/opt/homebrew/bin/fish");
	});

	it("uses zsh for a shell that does not take sh-style commands", () => {
		expect(resolveLoginShell("/opt/homebrew/bin/nu")).toBe("/bin/zsh");
		expect(resolveLoginShell("/usr/local/bin/xonsh")).toBe("/bin/zsh");
	});

	it("uses zsh when the account's shell is unknown or not a path", () => {
		expect(resolveLoginShell(null)).toBe("/bin/zsh");
		expect(resolveLoginShell(undefined)).toBe("/bin/zsh");
		expect(resolveLoginShell("  ")).toBe("/bin/zsh");
		expect(resolveLoginShell("zsh")).toBe("/bin/zsh");
	});
});

describe("detectLoginShell", () => {
	it("returns an absolute path to a supported shell", () => {
		const shell = detectLoginShell();
		expect(shell.startsWith("/")).toBe(true);
		expect(resolveLoginShell(shell)).toBe(shell);
	});
});
