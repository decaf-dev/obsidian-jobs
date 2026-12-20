import { Notice, Plugin } from "obsidian";
import { JobService } from "./obsidian/job-service";
import { fileUrl } from "./obsidian/vault-paths";
import { DEFAULT_SETTINGS, isFromBeforeIncludeFiles, sanitizeSettings } from "./obsidian/settings";
import type { JobsSettings } from "./obsidian/settings";
import { JobsSettingTab } from "./obsidian/settings-tab";

export default class JobsPlugin extends Plugin {
	settings: JobsSettings = { ...DEFAULT_SETTINGS };
	service!: JobService;
	/**
	 * `data.json` came from a version with the ignore lists. Its jobs were all
	 * turned off when it was read, and the service unloads them from launchd
	 * when it starts. See `isFromBeforeIncludeFiles`.
	 */
	upgradedFromIgnoreLists = false;

	/**
	 * onunload fires on app quit as well as on a real disable. Jobs are meant
	 * to keep running while Obsidian is closed, so quitting must not unload
	 * them from launchd.
	 */
	private quitting = false;

	async onload() {
		await this.loadSettings();

		this.service = new JobService(this);

		this.registerDomEvent(window, "beforeunload", () => {
			this.quitting = true;
		});

		this.addCommand({
			id: "rescan-scripts",
			name: "Rescan script folder",
			callback: () => void this.service.rescan(),
		});

		this.addCommand({
			id: "open-script-folder",
			name: "Open script folder",
			callback: () => {
				const paths = this.service.getPaths();
				if (paths === null) {
					new Notice("This vault is not stored on the local file system.");
					return;
				}
				window.open(fileUrl(paths.folder));
			},
		});

		this.addSettingTab(new JobsSettingTab(this.app, this));

		this.app.workspace.onLayoutReady(() => {
			// initialize records its own failures as diagnostics; the catch is
			// here so an unforeseen one still cannot stop polling, which is what
			// recovers the plugin once the underlying problem goes away.
			void this.service
				.initialize()
				.catch((error: unknown) => {
					new Notice(`Jobs could not start: ${error instanceof Error ? error.message : String(error)}`);
				})
				.finally(() => {
					this.service.startPolling((id) => this.registerInterval(id));
				});
		});
	}

	onunload() {
		// Quitting Obsidian leaves launchd alone, so jobs keep running.
		// Disabling or uninstalling the plugin unloads and deletes every agent
		// it created for this vault.
		if (!this.quitting) {
			this.service.teardownAgentsSync();
		}
		this.service.dispose();
	}

	async loadSettings() {
		// data.json is a file the user can edit and a synced vault can deliver,
		// so it is read as untrusted rather than cast to the settings type.
		const stored: unknown = await this.loadData();
		this.settings = sanitizeSettings(stored);
		this.upgradedFromIgnoreLists = isFromBeforeIncludeFiles(stored);
		if (this.upgradedFromIgnoreLists) {
			// Written back at once, so the ignore lists are gone from data.json
			// and the jobs it holds are off even if the plugin stops before
			// anything else saves. A failed write is tried again on the next
			// load, which reads the same old file.
			await this.saveSettings().catch(() => undefined);
		}
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}
