/**
 * Thrown when a value cannot be written into the generated runner script.
 *
 * A newline can be single-quoted in principle, but it would break the runner
 * across lines for anyone reading it, and a path containing one is far more
 * likely to be a mistake than a choice. It is refused rather than written.
 */
export class UnquotableValueError extends Error {
	constructor(readonly value: string) {
		super("Value contains a newline and cannot be used in the runner script");
		this.name = "UnquotableValueError";
	}
}

/**
 * Wraps a value in single quotes for POSIX shells, escaping embedded single
 * quotes as `'\''` (close, escaped literal, reopen).
 *
 * Single quoting is used deliberately: inside single quotes no character is
 * special to the shell, so paths containing spaces, `$`, backticks or
 * apostrophes are all safe.
 */
export function shellSingleQuote(value: string): string {
	if (value.includes("\n") || value.includes("\r")) {
		throw new UnquotableValueError(value);
	}
	return `'${value.split("'").join(`'\\''`)}'`;
}
