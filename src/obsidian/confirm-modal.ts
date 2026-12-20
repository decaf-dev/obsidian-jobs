import { Modal, Setting } from "obsidian";
import type { App } from "obsidian";

interface ConfirmOptions {
	title: string;
	message: string;
	/** The confirming button's text. It is drawn as the destructive primary action. */
	confirmText: string;
	onConfirm: () => void;
}

/**
 * Asks before something that cannot be undone. Closing the modal any other
 * way, Escape included, counts as cancelling.
 */
export class ConfirmModal extends Modal {
	constructor(
		app: App,
		private readonly options: ConfirmOptions
	) {
		super(app);
	}

	onOpen(): void {
		const { title, message, confirmText, onConfirm } = this.options;
		this.setTitle(title);
		this.contentEl.createEl("p", { text: message });
		new Setting(this.contentEl)
			.addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText(confirmText)
					.setDestructive()
					.setCta()
					.onClick(() => {
						this.close();
						onConfirm();
					})
			);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
