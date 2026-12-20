import { describe, expect, it } from "bun:test";

// There is no window outside Obsidian, so the global object stands in for it.
(globalThis as unknown as { window: unknown }).window = globalThis;
const { enqueueAgentWork } = await import("../src/obsidian/agent-queue");

describe("enqueueAgentWork", () => {
	it("runs one vault's work in order", async () => {
		const order: string[] = [];
		let release = (): void => undefined;
		const blocked = new Promise<void>((resolve) => (release = resolve));

		const first = enqueueAgentWork("vault-a", async () => {
			await blocked;
			order.push("first");
		});
		const second = enqueueAgentWork("vault-a", async () => {
			order.push("second");
		});

		release();
		await Promise.all([first, second]);
		expect(order).toEqual(["first", "second"]);
	});

	it("keeps its queues on the window, where a reloaded copy of the plugin finds them", async () => {
		const pending = enqueueAgentWork("vault-e", async () => undefined);
		const holder = window as unknown as Record<symbol, Map<string, Promise<unknown>> | undefined>;
		expect(holder[Symbol.for("obsidian-jobs.agent-queues")]?.has("vault-e")).toBe(true);
		await pending;
	});

	it("carries on after work that failed", async () => {
		const failed = await enqueueAgentWork("vault-b", () => Promise.reject(new Error("no"))).then(
			() => null,
			(error: Error) => error.message
		);
		expect(failed).toBe("no");
		expect(await enqueueAgentWork("vault-b", async () => "next")).toBe("next");
	});

	it("does not hold one vault up behind another", async () => {
		let release = (): void => undefined;
		const blocked = new Promise<void>((resolve) => (release = resolve));
		const slow = enqueueAgentWork("vault-c", () => blocked);
		expect(await enqueueAgentWork("vault-d", async () => "done")).toBe("done");
		release();
		await slow;
	});
});
