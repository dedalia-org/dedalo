/**
 * The install surface's ONE refusal helper (engineering/ERRORS_SPEC.md §4: a
 * helper may exist only if it THROWS — it may never build a body).
 *
 * Why it carries the sentence TWICE. The installer runs on a machine with no
 * ontology and no label catalog, so the exact reason must travel in the error
 * itself: the install codes are `disclosure: 'public'` and the reason rides
 * `publicMessage`. `message` is the SAME sentence for the LOG side and for
 * `Error.message`, which is what the terminal installer prints from its
 * top-level catch — without it the operator would read the generic registry
 * English instead of the detail. (The browser wizard that also read
 * `publicMessage` was removed on 2026-10-12.)
 */

import { DedaloError, type ErrorCode, isDedaloError } from '../errors/index.ts';
import { emit } from '../log/emit.ts';

/**
 * Refuse one install step with a caller-readable sentence.
 *
 * `code` picks the category (and therefore the HTTP status): `install.invalid_input`
 * for a bad submitted value, `install.state_conflict` for "not in this state",
 * `install.step_failed` for a machine-side failure (psql, filesystem).
 */
export function refuseInstall(code: ErrorCode, detail: string, cause?: unknown): never {
	throw new DedaloError(code, { message: detail, publicMessage: detail, cause });
}

/** What a sentence ends with when the thrown value it stands for was logged whole. */
const ON_STDERR = '— the full error is on stderr';

/**
 * Refuse a step that a machine-side failure stopped (an fs write, a decompress): the
 * operator reads `<sentence> (<errno or error class>) — the full error is on stderr`,
 * and the thrown value is LOGGED whole (the structured log; the installer's sink redacts
 * it to stderr) — never its text inside the refusal, which also lands in the run's state
 * file (P2-23).
 */
export function refuseInstallOnFailure(code: ErrorCode, sentence: string, error: unknown): never {
	emit({ severity: 'error', subsystem: 'install', event: 'step.failed', error });
	refuseInstall(code, `${sentence} (${failureLabel(error)}) ${ON_STDERR}`, error);
}

/** A refusal's own vetted sentence (`refuseInstall`, `hostRefuse`…), or null. */
function vettedSentence(error: unknown): string | null {
	return isDedaloError(error) ? (error.publicMessage ?? null) : null;
}

/**
 * THE ONE SENTENCE OF A RUN THAT THREW — the engine's executor and the host's (P2-23,
 * RDA-295): a refusal's vetted sentence; anything else is LOGGED whole as `event` (the
 * run's sink redacts it to stderr) and the outcome says where it is, never what it said —
 * a typed error WITHOUT a vetted sentence included: its registry sentence alone names no
 * cause. A refusal that carries its cause (run_files_core runFileRefusal) has that logged
 * too, unless its sentence says it already was. `unexpected` names an untyped failure.
 */
export function runFailureSentence(error: unknown, event: string, unexpected: string): string {
	const vetted = vettedSentence(error);
	const cause = (error as { cause?: unknown } | null)?.cause;
	if (vetted === null) emit({ severity: 'error', subsystem: 'install', event, error });
	else if (cause !== undefined && !vetted.endsWith(ON_STDERR))
		emit({ severity: 'error', subsystem: 'install', event, error: cause });
	if (vetted !== null) return vetted;
	const what = isDedaloError(error) ? `${error.spec.message} (${error.code})` : unexpected;
	return `${what} ${ON_STDERR}`;
}

/** An errno code (`ENOSPC`), else the error's class name — a token, never its text. */
function failureLabel(error: unknown): string {
	const code = (error as { code?: unknown } | null)?.code;
	if (typeof code === 'string' && /^E[A-Z0-9]+$/.test(code)) return code;
	const name = (error as { name?: unknown } | null)?.name;
	return typeof name === 'string' && /^\w+$/.test(name) ? name : 'unknown error';
}
