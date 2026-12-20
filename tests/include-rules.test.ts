import { describe, expect, it } from "bun:test";
import {
	createIncludeRules,
	followMoves,
	normalizeIncludeEntry,
	sanitizeIncludeList,
} from "../src/obsidian/include-rules";

describe("normalizeIncludeEntry", () => {
	it("puts an entry into the form a scanned path has", () => {
		expect(normalizeIncludeEntry("./tools/sync.sh")).toBe("tools/sync.sh");
		expect(normalizeIncludeEntry("/tools//sync.sh/")).toBe("tools/sync.sh");
	});

	// Both are legal in a macOS filename, and the scan keeps them.
	it("keeps spaces and backslashes, which are part of the filename", () => {
		expect(normalizeIncludeEntry(" backup.sh")).toBe(" backup.sh");
		expect(normalizeIncludeEntry("backup.sh ")).toBe("backup.sh ");
		expect(normalizeIncludeEntry("tools\\sync.sh")).toBe("tools\\sync.sh");
	});

	it("rejects entries that say nothing", () => {
		expect(normalizeIncludeEntry("")).toBeNull();
		expect(normalizeIncludeEntry("   ")).toBeNull();
		expect(normalizeIncludeEntry(".")).toBeNull();
		expect(normalizeIncludeEntry("/")).toBeNull();
	});

	it("rejects a path that reaches outside the jobs folder", () => {
		expect(normalizeIncludeEntry("..")).toBeNull();
		expect(normalizeIncludeEntry("../secrets.sh")).toBeNull();
		expect(normalizeIncludeEntry("tools/../../secrets.sh")).toBeNull();
	});
});

describe("createIncludeRules with filenames that differ only by a space", () => {
	it("includes exactly the script that was picked", () => {
		const spaced = createIncludeRules([" backup.sh"]);
		expect(spaced.includes(" backup.sh")).toBe(true);
		expect(spaced.includes("backup.sh")).toBe(false);

		const plain = createIncludeRules(["backup.sh"]);
		expect(plain.includes("backup.sh")).toBe(true);
		expect(plain.includes(" backup.sh")).toBe(false);
	});

	it("follows a move of the spaced script without touching the other", () => {
		const moves = new Map([[" backup.sh", "tools/ backup.sh"]]);
		expect(followMoves([" backup.sh", "backup.sh"], moves)).toEqual(["tools/ backup.sh", "backup.sh"]);
	});
});

describe("sanitizeIncludeList", () => {
	it("keeps each script once, in the order given", () => {
		expect(sanitizeIncludeList(["b.sh", "a.sh", "./b.sh"])).toEqual(["b.sh", "a.sh"]);
	});

	it("survives a hand-edited data.json", () => {
		expect(sanitizeIncludeList(null)).toEqual([]);
		expect(sanitizeIncludeList("backup.sh")).toEqual([]);
		expect(sanitizeIncludeList(["ok.sh", 7, undefined, "../no.sh"])).toEqual(["ok.sh"]);
	});
});

describe("createIncludeRules", () => {
	it("includes every script while the list is empty", () => {
		const rules = createIncludeRules([]);
		expect(rules.restricted).toBe(false);
		expect(rules.includes("anything.sh")).toBe(true);
		expect(rules.includes("lib/_shared.sh")).toBe(true);
	});

	it("includes only the scripts on the list once there is one", () => {
		const rules = createIncludeRules(["backup.sh", "tools/sync.sh"]);
		expect(rules.restricted).toBe(true);
		expect(rules.includes("backup.sh")).toBe(true);
		expect(rules.includes("tools/sync.sh")).toBe(true);
		expect(rules.includes("other.sh")).toBe(false);
	});

	it("compares the whole path, so a script by the same name elsewhere is left out", () => {
		const rules = createIncludeRules(["tools/sync.sh"]);
		expect(rules.includes("sync.sh")).toBe(false);
		expect(rules.includes("old/tools/sync.sh")).toBe(false);
		expect(rules.includes("Tools/Sync.sh")).toBe(false);
	});

	it("treats a list with nothing usable in it as empty", () => {
		expect(createIncludeRules(["", "../no.sh"]).restricted).toBe(false);
		expect(createIncludeRules(null).restricted).toBe(false);
	});
});

describe("needsFolder", () => {
	it("needs every folder while the list is empty", () => {
		expect(createIncludeRules([]).needsFolder("anywhere")).toBe(true);
	});

	it("needs the folders on the way to an included script, and no others", () => {
		const rules = createIncludeRules(["top.sh", "backup/tools/nightly.sh"]);
		expect(rules.needsFolder("")).toBe(true);
		expect(rules.needsFolder("backup")).toBe(true);
		expect(rules.needsFolder("backup/tools")).toBe(true);
		expect(rules.needsFolder("backup/tools/deeper")).toBe(false);
		expect(rules.needsFolder("lib")).toBe(false);
	});

	it("does not mistake a folder for one whose name it starts", () => {
		expect(createIncludeRules(["backups/weekly.sh"]).needsFolder("backup")).toBe(false);
	});
});

describe("followMoves", () => {
	it("re-points an entry at its script's new path, in place", () => {
		const moves = new Map([["sync.sh", "tools/sync.sh"]]);
		expect(followMoves(["backup.sh", "sync.sh", "last.sh"], moves)).toEqual([
			"backup.sh",
			"tools/sync.sh",
			"last.sh",
		]);
	});

	it("leaves the list alone when the script that moved was not on it", () => {
		const moves = new Map([["other.sh", "tools/other.sh"]]);
		expect(followMoves(["backup.sh"], moves)).toEqual(["backup.sh"]);
	});
});
