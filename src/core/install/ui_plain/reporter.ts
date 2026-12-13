/**
 * THE PLAIN REPORTER — the headless CLI's (and the plain mode's) printing of a
 * run (scripts/install.ts drives it): the announcement, the transcript, the
 * outcome. The full-screen twin is ui/reporter.ts.
 *
 * NO SECRET IS SHOWN (RCY-184): the run mints none, so there is no one-time
 * display — the DEDALO_SALT_STRING it once generated and printed has no v7
 * reader (core/install/config_persist.ts).
 *
 * A refused run (nothing was done) is worded `refused:`, never "install
 * failed" (campaign 3b N24 — screen_text.ts DONE_TEXT.failure).
 */

import { interactiveSuggestion } from '../install_plan.ts';
import type { InstallPrompter } from '../prompter_contract.ts';
import type { RunEnding, RunOutcomeView, RunReporter } from '../run_events.ts';
import { DONE_TEXT } from '../screen_text.ts';

/** Where the plain reporter writes (the process console by default; a gate injects one). */
export interface PlainSinks {
	log(line: string): void;
	warn(line: string): void;
	error(line: string): void;
}

const CONSOLE: PlainSinks = {
	log: (line) => console.log(line),
	warn: (line) => console.warn(line),
	error: (line) => console.error(line),
};

/** A complete run's closing lines. */
function completeLines(rootVerified: boolean, ending: RunEnding): string[] {
	// The developer route: the served block says what comes next (the command, the URLs).
	if (ending.served !== undefined) {
		return [`\n✔ ${DONE_TEXT.complete(rootVerified)}.`, ...servedLines(ending)];
	}
	return [`\n✔ ${DONE_TEXT.complete(rootVerified)}. ${DONE_TEXT.next(ending)}`];
}

/**
 * The developer route's served block (screen_text.ts DONE_TEXT.served) — the
 * same lines on every front end: printed here, left on the main screen by the
 * full-screen one when it closes (TODO-053). [] on every other route.
 */
export function servedLines(ending: RunEnding): string[] {
	return ending.served === undefined
		? []
		: ['', ...DONE_TEXT.served(ending.served).map((line) => `  ${line}`)];
}

/** The closing To-do block of a host route (campaign 3c D5 — the same lines on every front end). */
export function todoLines(ending: RunEnding): string[] {
	const told = ending.told ?? [];
	return told.length === 0 ? [] : ['', DONE_TEXT.todoHeading, ...told.map((line) => `  • ${line}`)];
}

/** A run that did not complete: its first line, then the hint (when a resume or abort is possible). */
export function printFailure(outcome: RunOutcomeView, sinks: PlainSinks = CONSOLE): void {
	if (outcome.hint.length === 0) {
		sinks.error(`\n✖ ${DONE_TEXT.failure(outcome)}\n`);
		return;
	}
	sinks.error(`\n✖ ${DONE_TEXT.failure(outcome)}`);
	for (const line of outcome.hint) sinks.error(line);
	sinks.error('');
}

export interface PlainReporterOptions {
	/** The interactive plain mode's prompter (advice in its words). */
	prompter?: InstallPrompter;
	sinks?: PlainSinks;
}

/** The plain reporter (see the header). */
export function plainReporter(options: PlainReporterOptions = {}): RunReporter {
	const { prompter } = options;
	const sinks = options.sinks ?? CONSOLE;
	return {
		io: {
			log: (line) => sinks.log(line),
			warn: (line) => sinks.warn(line),
		},
		announce: (announcement) => {
			sinks.log(`\n${announcement.title}\n`);
			for (const note of announcement.notes) sinks.log(`  note: ${note}`);
			for (const warning of announcement.warnings) sinks.warn(`  ⚠ ${warning}`);
			// The interactive plain mode words the advice for its screens, never CLI flags (C3-64).
			for (const suggestion of announcement.suggestions) {
				const said = prompter === undefined ? suggestion : interactiveSuggestion(suggestion);
				sinks.log(`  suggestion: ${said}`);
			}
		},
		finish: async (outcome, context) => {
			if (outcome.exitCode !== 0) return printFailure(outcome, sinks);
			const lines =
				outcome.result === 'aborted'
					? [`\n✔ ${DONE_TEXT.abortedFor(context.ending)}`]
					: completeLines(context.rootVerified, context.ending);
			for (const line of [...lines, ...todoLines(context.ending), '']) sinks.log(line);
		},
	};
}
