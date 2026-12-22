/**
 * THE ONE READER OF A COMMITTED RATCHET BASELINE (P3-17).
 *
 * A baseline has exactly three states, and the defect was collapsing two of them: the
 * writers read their previous baseline through `try { … } catch { return null }`, so a
 * file that existed but did not parse — a merge conflict's markers, a truncated write, a
 * hand edit — read as ABSENT. Absent is the first run, where nothing can be "raised", so
 * the growth guard stood down and the regeneration laundered whatever had grown.
 *
 *   absent   — no file: the first run, the only state a writer may mint from;
 *   present  — parsed AND validated by the baseline's own shape check;
 *   CORRUPT  — on disk but unreadable, not JSON, or the wrong shape: THROWS, every time,
 *              for every caller. Never null, never "no constraints". Restore it from git.
 */

import { existsSync, readFileSync } from 'node:fs';

/** A baseline read: absent, or present and validated. Corrupt never returns — it throws. */
export type BaselineRead<T> = { kind: 'absent' } | { kind: 'present'; baseline: T };

/** The refusal a corrupt baseline raises: names the file, what is wrong, and the way out. */
export class CorruptBaselineError extends Error {
	constructor(label: string, problem: string, cause: unknown) {
		super(
			`${label} is CORRUPT (${problem}: ${cause instanceof Error ? cause.message : String(cause)}) — refused, never read as absent: restore it from git (git checkout -- <file>) and re-run.`,
		);
		this.name = 'CorruptBaselineError';
	}
}

/**
 * Read one baseline file. `validate` is the baseline's own shape check: it returns the
 * typed value or THROWS; a throw is corruption like a parse failure.
 */
export function readBaselineFile<T>(
	path: string,
	label: string,
	validate: (parsed: unknown) => T,
): BaselineRead<T> {
	if (!existsSync(path)) return { kind: 'absent' };
	const raw = readOrCorrupt(path, label);
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new CorruptBaselineError(label, 'not valid JSON', error);
	}
	try {
		return { kind: 'present', baseline: validate(parsed) };
	} catch (error) {
		throw new CorruptBaselineError(label, 'malformed', error);
	}
}

function readOrCorrupt(path: string, label: string): string {
	try {
		return readFileSync(path, 'utf8');
	} catch (error) {
		throw new CorruptBaselineError(label, 'unreadable', error);
	}
}

/** The baseline, or null when ABSENT. Corrupt throws (see {@link readBaselineFile}). */
export function baselineOrNull<T>(read: BaselineRead<T>): T | null {
	return read.kind === 'present' ? read.baseline : null;
}
