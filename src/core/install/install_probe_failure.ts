/**
 * THE PROBE FAILURE SENTENCE (terminal installer, 2026-10-12) — what a probe
 * answer says when a probe THREW instead of answering.
 *
 * A refusal of ours (refuseInstall: a DedaloError with a vetted
 * `publicMessage`) IS the deliberate sentence and travels verbatim — every
 * expected failure of the probes (an unreachable ontology server, a bad
 * archive, a version mismatch) is one.
 *
 * Any other throw is a DEFECT the operator must be able to report (campaign 3,
 * 2026-10-13: a bare "(Error)" said nothing). The answer names the error's
 * class, its errno code when it has one (`ENOENT`), and WHERE the full text
 * (message, stack, cause) was written — never the thrown text itself, which
 * goes to that log ONLY (P2-23, decision 1: a caught error's text is the log's;
 * it named paths and connection strings): a 0600 file of its own under the
 * system temp dir, created exclusively (the probe child's stderr is dropped by
 * the parent once the child answered — install_probe_client.ts — so stderr is
 * no place to send the operator). This answer is the INSTALLER OPERATOR'S
 * TERMINAL on their own machine, never an HTTP wire (engineering/ERRORS_SPEC.md
 * SEC-17/SEC-18 govern the API envelope; the logged text is credential-masked
 * and secret-redacted the same way a log line is).
 *
 * Config-free on purpose: the probe child imports it before seeding its boot
 * environment.
 */

import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDedaloError } from '../errors/dedalo_error.ts';
import { sanitizeLine } from './display_text.ts';
import { redactSecrets } from './run_files_core.ts';

/** Where the full text goes: answers the path written, or null when it could not be. */
export type FailureLogWriter = (what: string, text: string) => string | null;

/** The default writer: a fresh 0600 file under the system temp dir (`wx`: never follows or reuses one). */
export const tempFileFailureLog: FailureLogWriter = (what, text) => {
	const path = join(
		tmpdir(),
		`dedalo-install-probe-${what.replace(/[^a-z0-9_-]/gi, '_')}-${process.pid}-${Date.now()}.log`,
	);
	try {
		writeFileSync(path, text, { mode: 0o600, flag: 'wx' });
		return path;
	} catch {
		return null;
	}
};

/** A URL scheme character (`[a-z0-9+.-]` under the retired regex's `i` flag). */
const SCHEME_CHAR = /^[A-Za-z0-9+.-]$/;
const SCHEME_LETTER = /^[A-Za-z]$/;
const WORD_CHAR = /^\w$/;

/** Does a scheme start at `index` — a letter at a word boundary (`\b[a-z]`, flag `i`)? */
function isSchemeStart(text: string, index: number): boolean {
	return (
		SCHEME_LETTER.test(text.charAt(index)) &&
		(index === 0 || !WORD_CHAR.test(text.charAt(index - 1)))
	);
}

/**
 * Whether the scheme-character run ending just before `colon` holds a scheme
 * start — what the retired `\b[a-z][a-z0-9+.-]*` before `://` required. Read
 * backwards from the `://` once (W3 ReDoS lint: the regex started at EVERY
 * letter of a long run and re-scanned it). Runs of different `://` are
 * disjoint (`:` is no scheme character), so the whole mask stays linear.
 */
function hasSchemeBefore(text: string, colon: number): boolean {
	for (let index = colon - 1; index >= 0 && SCHEME_CHAR.test(text.charAt(index)); index -= 1) {
		if (isSchemeStart(text, index)) return true;
	}
	return false;
}

/** Credentials a message may carry by accident: `scheme://user:pass@` and `password=…` pairs. */
export function maskCredentials(text: string): string {
	return text
		.replace(/:\/\/[^\s/@]*@/g, (userinfo: string, offset: number) =>
			hasSchemeBefore(text, offset) ? '://***@' : userinfo,
		)
		.replace(/\b(pass(?:word)?|pwd|secret|token)(\s*[=:]\s*)\S+/gi, '$1$2***');
}

/** The class an operator reports: a registry code, an Error's name, else 'unknown error'. */
function thrownClass(error: unknown): string {
	if (isDedaloError(error)) return error.code;
	const name = (error as { name?: unknown } | null)?.name;
	return typeof name === 'string' && name !== '' ? name : 'unknown error';
}

/** The errno token of a system error (`ENOENT`, `EACCES`) — a token, never text — else ''. */
function errnoToken(error: unknown): string {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === 'string' && /^E[A-Z0-9]{1,30}$/.test(code) ? `, ${code}` : '';
}

/**
 * The operator's sentence for a probe that threw (`what` names the probe).
 * `secrets`: the request's secret values (redacted from the
 * logged text); `log`: where the full text goes (a gate injects one).
 */
export function probeFailureSentence(
	what: string,
	error: unknown,
	secrets: readonly string[] = [],
	log: FailureLogWriter = tempFileFailureLog,
): string {
	if (isDedaloError(error) && error.publicMessage !== undefined) return error.publicMessage;
	// inert for a terminal first (an escape before a scheme would hide its credentials from the mask)
	const full = redactSecrets(maskCredentials(sanitizeLine(Bun.inspect(error))), secrets);
	console.error(`install probe '${what}': unexpected failure\n${full}`);
	const path = log(what, `install probe '${what}': unexpected failure\n${full}\n`);
	const where =
		path === null
			? 'the full text could not be written to a log file (it is on stderr)'
			: `full text logged to ${path}`;
	return `the ${what} probe failed unexpectedly (${thrownClass(error)}${errnoToken(error)}) — ${where}`;
}
