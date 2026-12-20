import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isVaultGone, volumeRoot } from "../src/obsidian/vault-presence";

let dir: string;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "obsidian-jobs-presence-"));
});

afterEach(async () => {
	await fs.rm(dir, { recursive: true, force: true });
});

describe("isVaultGone", () => {
	it("is not gone while it is there", async () => {
		await fs.mkdir(path.join(dir, "Notes"));
		expect(await isVaultGone(path.join(dir, "Notes"))).toBe(false);
	});

	it("is gone when its folder is there and it is not", async () => {
		expect(await isVaultGone(path.join(dir, "Notes"))).toBe(true);
	});

	it("is not known to be gone when the folder it sat in is missing too", async () => {
		// What an unmounted share or drive looks like below its mount point.
		expect(await isVaultGone(path.join(dir, "share", "Notes"))).toBe(false);
	});

	it("is not known to be gone on a volume that is not mounted", async () => {
		expect(await isVaultGone("/Volumes/obsidian-jobs-no-such-drive/Notes")).toBe(false);
		expect(await isVaultGone("/Volumes/obsidian-jobs-no-such-drive")).toBe(false);
	});
});

describe("volumeRoot", () => {
	it("finds the volume a path is on", () => {
		expect(volumeRoot("/Volumes/USB/Vaults/Notes")).toBe("/Volumes/USB");
		expect(volumeRoot("/Volumes/USB")).toBe("/Volumes/USB");
	});

	it("is null for the startup disk", () => {
		expect(volumeRoot("/Users/me/Notes")).toBeNull();
		expect(volumeRoot("/Volumes")).toBeNull();
	});
});
