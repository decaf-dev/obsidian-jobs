/**
 * The confirmation asked before removing every managed job: only its confirm
 * button may go ahead, and only once.
 */
import { beforeEach, describe, expect, it, mock } from "bun:test";

interface StandInButton {
	text: string;
	click: () => void;
}

let buttons: StandInButton[] = [];
/** How many times a modal closed. */
let closes = 0;

void mock.module("obsidian", () => ({
	Modal: class {
		contentEl = { createEl: () => undefined, empty: () => undefined };
		isOpen = false;
		constructor(readonly app: unknown) {}
		setTitle() {
			return this;
		}
		open() {
			this.isOpen = true;
			(this as unknown as { onOpen: () => void }).onOpen();
		}
		// Escape, the close button and a click outside all end up here.
		close() {
			if (!this.isOpen) return;
			this.isOpen = false;
			closes++;
			(this as unknown as { onClose: () => void }).onClose();
		}
	},
	Setting: class {
		addButton(build: (button: unknown) => void) {
			const entry: StandInButton = { text: "", click: () => undefined };
			const button = {
				setButtonText: (text: string) => ((entry.text = text), button),
				setDestructive: () => button,
				setCta: () => button,
				onClick: (callback: () => void) => ((entry.click = callback), button),
			};
			build(button);
			buttons.push(entry);
			return this;
		}
	},
}));

const { ConfirmModal } = await import("../src/obsidian/confirm-modal");

function openModal() {
	const onConfirm = mock(() => undefined);
	const modal = new ConfirmModal({} as never, {
		title: "Remove all managed jobs?",
		message: "Every job is turned off.",
		confirmText: "Remove all",
		onConfirm,
	});
	modal.open();
	const button = (text: string) => buttons.find((entry) => entry.text === text)!;
	return { modal, onConfirm, cancel: button("Cancel"), confirm: button("Remove all") };
}

describe("ConfirmModal", () => {
	beforeEach(() => {
		buttons = [];
		closes = 0;
	});

	it("does nothing when opened", () => {
		const { onConfirm } = openModal();
		expect(onConfirm).not.toHaveBeenCalled();
	});

	it("does nothing on Cancel", () => {
		const { onConfirm, cancel } = openModal();
		cancel.click();
		expect(closes).toBe(1);
		expect(onConfirm).not.toHaveBeenCalled();
	});

	it("does nothing when closed any other way, such as Escape", () => {
		const { modal, onConfirm } = openModal();
		modal.close();
		expect(onConfirm).not.toHaveBeenCalled();
	});

	it("goes ahead once when confirmed", () => {
		const { onConfirm, confirm } = openModal();
		confirm.click();
		expect(closes).toBe(1);
		expect(onConfirm).toHaveBeenCalledTimes(1);
	});
});
