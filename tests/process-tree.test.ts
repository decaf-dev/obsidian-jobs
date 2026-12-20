import { describe, expect, it } from "bun:test";
import { descendants, parseLockPid, parseProcessTable } from "../src/obsidian/process-tree";

describe("parseProcessTable", () => {
	it("maps each parent to its children, ignoring anything that is not a row", () => {
		const table = parseProcessTable("    1     0\n  100     1\n  101   100\n  102   100\n\ngarbage\n");
		expect(table.get(0)).toEqual([1]);
		expect(table.get(100)).toEqual([101, 102]);
		expect(table.has(101)).toBe(false);
	});
});

describe("descendants", () => {
	it("lists the whole tree below the root, deepest first, without the root", () => {
		const table = parseProcessTable("100 1\n101 100\n102 101\n103 100\n200 1\n");
		expect(descendants(table, 100)).toEqual([102, 101, 103]);
	});

	it("is empty for a process with no children, or one that is gone", () => {
		const table = parseProcessTable("100 1\n");
		expect(descendants(table, 100)).toEqual([]);
		expect(descendants(table, 999)).toEqual([]);
	});

	it("does not follow a loop", () => {
		const table = new Map([
			[100, [101]],
			[101, [100]],
		]);
		expect(descendants(table, 100)).toEqual([101]);
	});
});

describe("parseLockPid", () => {
	it("reads the pid the runner writes", () => {
		expect(parseLockPid("4242\n")).toBe(4242);
	});

	it("refuses anything that is not a usable pid", () => {
		for (const raw of ["", "\n", "abc", "12 34", "-5", "0", "1"]) expect(parseLockPid(raw)).toBeNull();
	});
});
