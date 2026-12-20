import { createHash } from "node:crypto";
import type { CalendarInterval } from "./schedule";

/**
 * Every launchd label this plugin creates starts with this, followed by a key
 * for the vault and then the job's id:
 *
 *     com.github.decaf-dev.obsidian-jobs.<vault key>.<job id>
 *
 * The plist in `~/Library/LaunchAgents` is named after the label, which is how
 * the plugin finds its own agents again without keeping a list of them.
 */
export const LABEL_PREFIX = "com.github.decaf-dev.obsidian-jobs";

/**
 * A short, stable name for a vault, taken from its path.
 *
 * `~/Library/LaunchAgents` is shared by every vault on the Mac, so the label
 * has to say which vault a job belongs to or two vaults with a script of the
 * same name would overwrite each other. The path is used rather than an id
 * kept in `data.json` because a copied vault copies its `data.json` too.
 */
export function vaultKey(vaultPath: string): string {
	return createHash("sha256").update(vaultPath).digest("hex").slice(0, 8);
}

export function agentLabel(key: string, jobId: string): string {
	return `${LABEL_PREFIX}.${key}.${jobId}`;
}

/** The label prefix shared by every agent belonging to one vault. */
export function vaultLabelPrefix(key: string): string {
	return `${LABEL_PREFIX}.${key}.`;
}

/**
 * The label of the one-off agent that checks a vault's folder access.
 *
 * Outside the vault's job namespace on purpose. A job id is any slug, so a
 * check that shared the namespace could share a job's label, and unloading the
 * check would unload that job.
 */
export function accessCheckLabel(key: string): string {
	return `${LABEL_PREFIX}-access.${key}`;
}

export function agentFileName(label: string): string {
	return `${label}.plist`;
}

export interface ParsedLabel {
	vaultKey: string;
	jobId: string;
}

/** Splits a label this plugin wrote. Null for anything else in the folder. */
export function parseAgentLabel(label: string): ParsedLabel | null {
	if (!label.startsWith(`${LABEL_PREFIX}.`)) return null;
	const match = /^([0-9a-f]{8})\.([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(
		label.slice(LABEL_PREFIX.length + 1)
	);
	if (match === null) return null;
	return { vaultKey: match[1], jobId: match[2] };
}

/** A value that cannot be written into a property list at all. */
export class UnrepresentableValueError extends Error {
	constructor(readonly value: string) {
		super("Value contains a control character and cannot be written to a property list");
		this.name = "UnrepresentableValueError";
	}
}

/**
 * Whether a string can travel through an XML property list unchanged.
 *
 * XML 1.0 has no way to write most control characters, and a carriage return
 * is turned into a line feed on the way back in, so a path containing one
 * would name a different file by the time launchd read it.
 */
export function isPlistSafe(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code < 0x20 && code !== 0x09 && code !== 0x0a) return false;
		if (code === 0x7f || code === 0xfffe || code === 0xffff) return false;
	}
	return true;
}

function xml(value: string): string {
	if (!isPlistSafe(value)) throw new UnrepresentableValueError(value);
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export interface AgentOptions {
	label: string;
	/** The helper app's executable. See `helper-app.ts` for why jobs go through it. */
	program: string;
	/** Read by the helper, and by nothing else: it is how a job reaches it. */
	environment: Readonly<Record<string, string>>;
	intervals: readonly CalendarInterval[];
	/** Run once when launchd loads the job, which is at login. */
	runAtLoad: boolean;
	/** Ask launchd to schedule the job as background work. */
	background: boolean;
}

const INTERVAL_KEYS = ["Month", "Day", "Weekday", "Hour", "Minute"] as const;

/**
 * Builds the property list for one job.
 *
 * Written by hand rather than through a serializer: the document is a few
 * fixed keys, and a stable byte-for-byte result is what lets the plugin tell
 * whether the file on disk is already the one it wants.
 */
export function buildAgentPlist(options: AgentOptions): string {
	const lines: string[] = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		"<dict>",
		"\t<key>Label</key>",
		`\t<string>${xml(options.label)}</string>`,
		"\t<key>ProgramArguments</key>",
		"\t<array>",
		`\t\t<string>${xml(options.program)}</string>`,
		"\t</array>",
		"\t<key>EnvironmentVariables</key>",
		"\t<dict>",
	];

	for (const name of Object.keys(options.environment).sort()) {
		lines.push(`\t\t<key>${xml(name)}</key>`, `\t\t<string>${xml(options.environment[name])}</string>`);
	}
	lines.push("\t</dict>");

	if (options.intervals.length > 0) {
		lines.push("\t<key>StartCalendarInterval</key>", "\t<array>");
		for (const interval of options.intervals) {
			lines.push("\t\t<dict>");
			for (const key of INTERVAL_KEYS) {
				const value = (interval as Record<string, number | undefined>)[key];
				if (value === undefined) continue;
				lines.push(`\t\t\t<key>${key}</key>`, `\t\t\t<integer>${Math.trunc(value)}</integer>`);
			}
			lines.push("\t\t</dict>");
		}
		lines.push("\t</array>");
	}

	if (options.runAtLoad) lines.push("\t<key>RunAtLoad</key>", "\t<true/>");
	if (options.background) lines.push("\t<key>ProcessType</key>", "\t<string>Background</string>");

	lines.push("</dict>", "</plist>", "");
	return lines.join("\n");
}
