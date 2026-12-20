import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createIncludeRules } from "../src/obsidian/include-rules";
import { scanScripts } from "../src/obsidian/script-scanner";
import type { JobPaths } from "../src/obsidian/vault-paths";

let root: string;
let paths: JobPaths;

function jobPaths(folder: string): JobPaths {
	return {
		vault: path.dirname(folder),
		folder,
		runner: path.join(folder, "_runner.sh"),
		logs: path.join(folder, "logs"),
		locks: path.join(folder, "locks"),
	};
}

async function write(relative: string, contents = "#!/bin/sh\n", mode = 0o755): Promise<void> {
	const full = path.join(root, relative);
	await fs.mkdir(path.dirname(full), { recursive: true });
	await fs.writeFile(full, contents, { mode });
	// writeFile only applies the mode when it creates the file.
	await fs.chmod(full, mode);
}

/** Names only, in the order the scan returned them. */
async function scan(included: string[] = []): Promise<string[]> {
	const { needsFolder } = createIncludeRules(included);
	return (await scanScripts(paths, needsFolder)).scripts.map((script) => script.fileName);
}

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "jobs-scan-"));
	paths = jobPaths(root);
});

afterEach(async () => {
	// A test that dropped a mode to 0 would otherwise leave an undeletable tree.
	await fs.chmod(root, 0o755).catch(() => undefined);
	for (const entry of await fs.readdir(root).catch(() => [])) {
		await fs.chmod(path.join(root, entry), 0o755).catch(() => undefined);
	}
	await fs.rm(root, { recursive: true, force: true });
});

describe("scanScripts", () => {
	it("finds scripts in nested folders, keyed by their relative path", async () => {
		await write("top.sh");
		await write("backup/nightly.sh");
		await write("a/b/c/deep.sh");

		expect(await scan()).toEqual(["top.sh", "a/b/c/deep.sh", "backup/nightly.sh"]);
	});

	it("sorts by folder, then by name", async () => {
		await write("zebra.sh");
		await write("alpha.sh");
		await write("backup/b.sh");
		await write("backup/a.sh");

		expect(await scan()).toEqual(["alpha.sh", "zebra.sh", "backup/a.sh", "backup/b.sh"]);
	});

	it("skips the plugin's own files at the top level", async () => {
		await write("_runner.sh");
		await write("logs/stray.sh");
		await write("locks/stray.sh");
		await write("keep.sh");

		expect(await scan()).toEqual(["keep.sh"]);
	});

	it("scans a nested folder that happens to be called logs", async () => {
		await write("backup/logs/rotate.sh");
		await write("tools/_runner.sh");

		expect(await scan()).toEqual(["backup/logs/rotate.sh", "tools/_runner.sh"]);
	});

	it("skips dotted names at any depth", async () => {
		await write(".hidden.sh");
		await write(".git/hooks/pre-commit.sh");
		await write("backup/.draft.sh");
		await write("backup/keep.sh");

		expect(await scan()).toEqual(["backup/keep.sh"]);
	});

	it("skips anything that is not a .sh file", async () => {
		await write("notes.md");
		await write("backup/README");
		await write("backup/run.sh");

		expect(await scan()).toEqual(["backup/run.sh"]);
	});

	it("reports the executable bit and the shebang for a nested script", async () => {
		await write("backup/plain.sh", "echo hi\n", 0o644);
		await write("backup/ready.sh", "#!/bin/sh\necho hi\n", 0o755);

		const { scripts } = await scanScripts(paths);
		expect(scripts).toEqual([
			{ fileName: "backup/plain.sh", executable: false, hasShebang: false, readError: null },
			{ fileName: "backup/ready.sh", executable: true, hasShebang: true, readError: null },
		]);
	});

	// Reporting an unreadable script as gone is what marks its job missing,
	// takes it off its schedule and offers to remove it, only for the next
	// scan to add it back as a new job.
	it.skipIf(process.getuid?.() === 0)(
		"keeps a script it cannot read instead of dropping it from the scan",
		async () => {
			await write("backup/locked.sh", "#!/bin/sh\n", 0o311);

			const { scripts } = await scanScripts(paths);
			expect(scripts).toHaveLength(1);
			expect(scripts[0]).toMatchObject({
				fileName: "backup/locked.sh",
				executable: true,
				hasShebang: false,
			});
			expect(scripts[0].readError).toBeTruthy();
		}
	);

	it("lists the scripts the include list leaves out as well", async () => {
		await write("nightly.sh");
		await write("lib/_shared.sh");

		expect(await scan(["nightly.sh"])).toEqual(["nightly.sh", "lib/_shared.sh"]);
	});

	it("follows a symlinked folder", async () => {
		await write("elsewhere/linked.sh");
		await fs.symlink(path.join(root, "elsewhere"), path.join(root, "shortcut"));

		expect(await scan()).toEqual(["elsewhere/linked.sh", "shortcut/linked.sh"]);
	});

	it("does not loop on a symlink cycle", async () => {
		await write("a/inner.sh");
		await fs.symlink(path.join(root, "a"), path.join(root, "a", "loop"));

		expect(await scan()).toEqual(["a/inner.sh"]);
	});

	it("does not list the same script twice through a symlink back to the root", async () => {
		await write("top.sh");
		await fs.symlink(root, path.join(root, "self"));

		expect(await scan()).toEqual(["top.sh"]);
	});

	it("skips a broken symlink", async () => {
		await write("real.sh");
		await fs.symlink(path.join(root, "nothing.sh"), path.join(root, "dangling.sh"));

		expect(await scan()).toEqual(["real.sh"]);
	});

	it("does not descend past the depth cap of eight folders", async () => {
		await write("a/b/c/d/e/f/g/h/deep.sh");
		await write("a/b/c/d/e/f/g/h/i/too-deep.sh");

		expect(await scan()).toEqual(["a/b/c/d/e/f/g/h/deep.sh"]);
	});

	it("reports an unreadable folder as an error rather than as empty, and lists the rest", async () => {
		// Running as root defeats the permission bits entirely.
		if (process.getuid?.() === 0) return;
		await write("top.sh");
		await write("backup/nightly.sh");
		await fs.chmod(path.join(root, "backup"), 0o000);

		const result = await scanScripts(paths);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toMatch(/^backup:/);
		// Enough to pick from, so a script can be picked to get past the folder.
		expect(result.scripts.map((script) => script.fileName)).toEqual(["top.sh"]);
		expect(result.skippedFolders).toEqual([]);
	});

	it("still reports an error when an included script sits in the unreadable folder", async () => {
		if (process.getuid?.() === 0) return;
		await write("backup/tools/nightly.sh");
		await fs.chmod(path.join(root, "backup"), 0o000);

		const { needsFolder } = createIncludeRules(["backup/tools/nightly.sh"]);
		const result = await scanScripts(paths, needsFolder);
		expect(result.errors[0]).toMatch(/^backup:/);
	});

	it("steps past an unreadable folder that holds no included script, and says it did", async () => {
		if (process.getuid?.() === 0) return;
		await write("top.sh");
		await write("backup/nightly.sh");
		await write("backups/weekly.sh");
		await fs.chmod(path.join(root, "backup"), 0o000);

		const { needsFolder } = createIncludeRules(["top.sh", "backups/weekly.sh"]);
		const result = await scanScripts(paths, needsFolder);
		expect(result.scripts.map((script) => script.fileName)).toEqual(["top.sh", "backups/weekly.sh"]);
		expect(result.skippedFolders).toEqual(["backup"]);
		expect(result.errors).toEqual([]);
	});

	it("reports an error when the jobs folder itself cannot be read", async () => {
		await fs.rm(root, { recursive: true, force: true });
		await fs.writeFile(root, "not a folder");

		const result = await scanScripts(paths);
		expect(result.errors).toHaveLength(1);
		expect(result.scripts).toEqual([]);
	});
});
