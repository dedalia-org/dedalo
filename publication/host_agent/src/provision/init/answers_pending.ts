/**
 * THE ANSWERS OF A RUN THAT DID NOT CONVERGE (owner decision 2026-11-30, "Yes, keep them") — a
 * run that failed half-way was followed by a re-run that asked the operator everything again: the
 * vhost edit (typed yes), the owner of the site's home (typed yes), the group, the database names,
 * "Apply these N changes?". The operator had answered every one of them for exactly that change.
 *
 * WHAT IS KEPT, while the instance has not converged: the operator's ACTING, NON-SECRET answers —
 *   - a decision answered at the terminal with an option that makes init act (never `manual`,
 *     never `skip`: answers_kept.ts keeps "leave it" for good; never `--decide`, which the
 *     command line carries itself), typed confirmations included — the operator typed yes once
 *     for that exact change;
 *   - a value typed for the API configuration whose question is a VISIBLE one (VALUE_LABELS:
 *     the socket file, host, port, database names, account names). NEVER a secret: a password or
 *     v1's access code is asked with `secret()`, which this module never records, and a label
 *     outside VALUE_LABELS is never written nor read back;
 *   - "Apply these N changes?" answered yes: the changes it covered.
 * Each with a FINGERPRINT of exactly what was put (planFingerprint: the item's title, commands,
 * diff, options and actions — the planned change's content) or, for a value, its label
 * and the default it was offered with.
 *
 * WHEN A KEPT ANSWER IS USED (interactive runs only: it stands where a question would be put, and
 * `--yes` asks nothing): only when its fingerprint equals what THIS run would ask about. A decision
 * whose plan changed, a value offered with another default, is asked again and the stale answer is
 * dropped. "Apply these N changes?" is not asked only when EVERY change about to run was confirmed
 * then, unchanged; one new or changed change asks it again. `--decide` always wins (it answers
 * before anything is asked). Every answer taken is SAID ("kept from the run of <time>: …"): nothing
 * is silent. `--questions` reads them the same way (run.ts wraps the census prompter with the same
 * keptPrompter), so the census still equals the run.
 *
 * WHEN IT IS FORGOTTEN: on convergence (the run that ends with "converged" or "is right"); on
 * `--abort` (the operator wants to be asked again); and it is IGNORED — and said — when the site it
 * was given for is not this one (pendingIdentity: the instance and the site's domain).
 *
 * WHERE: `<INIT_BASE>/<instance>/answers_pending.json` — root 0600 (MODES.journal, the journal's
 * row), written whole through InitIo.writeBytesAtomic (temp + fsync + rename), removed through
 * InitIo.removeOperatorFile (a regular file whose bytes are the ones just read). Read back under
 * its own grammar (parsePending): a file that fails it is not used, and said.
 *
 * PURE except for the three doors it is handed (PendingIo).
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { API_QUESTIONS } from './api_questions';
import type { InitAction, Item, Prompter } from './types';

export const PENDING_ANSWERS_NAME = 'answers_pending.json';

/** The labels whose typed value may be kept: the VISIBLE questions only (never a password, never v1's access code). */
export const VALUE_LABELS: ReadonlySet<string> = new Set(
	[
		API_QUESTIONS.v2.socket,
		API_QUESTIONS.v2.host,
		API_QUESTIONS.v2.port,
		API_QUESTIONS.v2.names,
		API_QUESTIONS.v2.user,
		API_QUESTIONS.v1.socket,
		API_QUESTIONS.v1.host,
		API_QUESTIONS.v1.port,
		API_QUESTIONS.v1.db,
		API_QUESTIONS.v1.user,
	].map((question) => question.label),
);

export interface KeptDecision {
	readonly id: string;
	readonly option: string;
	readonly sha: string;
	readonly at: string;
}
export interface KeptValue {
	readonly label: string;
	readonly enter: string | null;
	readonly value: string;
	readonly at: string;
}
export interface KeptConfirmation {
	readonly id: string;
	readonly sha: string;
	readonly at: string;
	/**
	 * How many changes the question answered named ("Apply these 20 changes?"): a later run with
	 * fewer left quotes the question AS IT WAS ASKED, never one rebuilt from today's count (C11 S4
	 * F3, C10 F6: "Apply these 7 changes? yes" kept from a run that asked about 20).
	 */
	readonly asked: number;
}
export interface PendingAnswers {
	readonly v: 1;
	readonly identity: string;
	readonly decisions: readonly KeptDecision[];
	readonly values: readonly KeptValue[];
	readonly confirmed: readonly KeptConfirmation[];
}

/** What a run read: the answers it may use, and what it says about the file (null: nothing to say). */
export interface PendingRead {
	readonly answers: PendingAnswers | null;
	readonly said: string | null;
}

/** The three doors (InitIo's, at the run's root ids). */
export interface PendingIo {
	readRootFile(path: string): string | null;
	writeBytesAtomic(path: string, bytes: Uint8Array, mode: number, uid: number, gid: number): void;
	readSha(path: string): string | null;
	removeOperatorFile(path: string, sha256: string): void;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The site the answers were given for: the instance and the site's domain. */
export function pendingIdentity(instance: string, domain: string | null): string {
	return sha256(JSON.stringify(['pending-answers', instance, domain]));
}

/**
 * The planned change, exactly as it was put to the operator: the item's title, its commands, its
 * diff, its action, its options and what each does (with each option's own action and commands).
 * NOT its facts: they describe the host as observed, and a failed run changed the host (measured:
 * the pairing's "the engine fragment is written by provision apply earlier in this run" is gone
 * once apply ran) — what was confirmed is the change, and any change to it is in the fields above.
 */
/** A decision of compare.ts carries what each option does beyond the item's own action (ComparedItem). */
type PlannedItem = Item & {
	readonly optionActions?: Readonly<Record<string, InitAction>>;
	readonly optionCommands?: Readonly<Record<string, readonly string[]>>;
};

export function planFingerprint(item: PlannedItem): string {
	const options = (item.options ?? []).map((row) => [
		row.id,
		row.label,
		row.resolves,
		row.effect,
		row.confirm ?? null,
	]);
	return sha256(
		JSON.stringify([
			item.id,
			item.title,
			item.commands,
			item.diff ?? null,
			options,
			item.action ?? null,
			item.optionActions ?? null,
			item.optionCommands ?? null,
		]),
	);
}

/* ── the file's grammar ─────────────────────────────────────────────────────────── */

const HEX64 = /^[0-9a-f]{64}$/;
const WORD = /^[a-z0-9_.-]{1,128}$/;
// Exactly what init writes (Date#toISOString: milliseconds always, three digits) — no other spelling
// of a time is read back (review5 #1), so one instant has one spelling in an accepted file.
const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/**
 * The largest `asked` a row may hold: 9 digits, as install.sh's PENDING_ASKED_RE reads it (its
 * `--abort` lists a file only when every row is as this grammar admits — init_install_sh.test.ts
 * holds the two equal over one probe set; beta9 review of 8baab869cf #5). A plan never nears it.
 */
export const ASKED_MAX = 999_999_999;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
const TEXT = /^[^\u0000-\u001f\u007f]{0,1024}$/;

const isText = (value: unknown): value is string => typeof value === 'string' && TEXT.test(value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);
const matches = (pattern: RegExp) => (value: unknown) =>
	typeof value === 'string' && pattern.test(value);

/** One row's grammar: every key it holds, each with its test (a row with another key fails). */
type RowGrammar = Readonly<Record<string, (value: unknown) => boolean>>;

const DECISION_ROW: RowGrammar = {
	id: matches(WORD),
	option: matches(WORD),
	sha: matches(HEX64),
	at: matches(AT),
};
const VALUE_ROW: RowGrammar = {
	label: (value) => typeof value === 'string' && VALUE_LABELS.has(value),
	enter: (value) => value === null || isText(value),
	value: isText,
	at: matches(AT),
};
const HEADER: RowGrammar = { v: (value) => value === 1, identity: matches(HEX64) };
const CONFIRMATION_ROW: RowGrammar = {
	id: matches(WORD),
	sha: matches(HEX64),
	at: matches(AT),
	asked: (value) =>
		Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= ASKED_MAX,
};

/** The row when it is exactly what its grammar admits. */
function rowUnder<T>(grammar: RowGrammar, row: unknown): T | null {
	if (!isRecord(row)) return null;
	const keys = Object.keys(row);
	const exact =
		keys.length === Object.keys(grammar).length &&
		keys.every((key) => grammar[key]?.(row[key]) === true);
	return exact ? (row as T) : null;
}

/** Every row read under its grammar, or null when one fails it (the file is then not one init wrote). */
function rowsOf<T>(rows: unknown, grammar: RowGrammar): T[] | null {
	if (!Array.isArray(rows)) return null;
	const out = rows.map((row) => rowUnder<T>(grammar, row));
	return out.every((row): row is T => row !== null) ? out : null;
}

function jsonOf(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/**
 * JSON text with the TEXT values blanked (a value row's label, enter, value): every other byte —
 * keys, words, hashes, times, numbers, layout — as spelled. A text may be spelled with any JSON
 * escape (install.sh's PENDING_TEXT_RE admits them all; JSON.parse reads them as the same text);
 * every other string's grammar admits only characters JSON.stringify never escapes, so its one
 * spelling is the literal one, as install.sh's PENDING_WORD_RE / PENDING_HEX_RE / PENDING_AT_RE read it.
 */
const skeleton = (json: string): string =>
	json.replace(/("(?:label|enter|value)":)"(?:[^"\\]|\\.)*"/g, '$1""');

/** The file's text under its grammar, or null. */
export function parsePending(text: string): PendingAnswers | null {
	const json = jsonOf(text);
	if (!isRecord(json) || rowUnder(HEADER, { v: json.v, identity: json.identity }) === null)
		return null;
	// As init WRITES it, not only what it means: JSON.parse forgets a number's spelling ("asked":1.0,
	// 1e3), the layout (spaces, line breaks) and a word's escapes ("\u0061.b"), install.sh's reader
	// does not — the writer's bytes (beta9 review of 8baab869cf #5), but for a TEXT's escapes, which
	// both readers admit (\/, \uXXXX: the same text whoever wrote it — review of 57e43bb95e #2/#3).
	if (skeleton(JSON.stringify(json)) !== skeleton(text.replace(/\n$/, ''))) return null;
	const decisions = rowsOf<KeptDecision>(json.decisions, DECISION_ROW);
	const values = rowsOf<KeptValue>(json.values, VALUE_ROW);
	const confirmed = rowsOf<KeptConfirmation>(json.confirmed, CONFIRMATION_ROW);
	if (decisions === null || values === null || confirmed === null) return null;
	return { v: 1, identity: json.identity as string, decisions, values, confirmed };
}

/* ── read, write, forget ────────────────────────────────────────────────────────── */

export const pendingPath = (initDir: string): string => join(initDir, PENDING_ANSWERS_NAME);

/** The kept answers this run may use: none when there is no file, when it is not init's, or when it was given for another site (said). */
export function readPending(
	io: Pick<PendingIo, 'readRootFile'>,
	initDir: string,
	identity: string,
): PendingRead {
	const text = io.readRootFile(pendingPath(initDir));
	if (text === null) return { answers: null, said: null };
	const answers = parsePending(text);
	if (answers === null)
		return {
			answers: null,
			said: `provision init: ${pendingPath(initDir)} is not as init writes it: the answers of the earlier run are not used, every question is asked`,
		};
	if (answers.identity !== identity)
		return {
			answers: null,
			said: 'provision init: the answers an earlier run kept were given for another site (another instance or domain): they are not used, every question is asked',
		};
	return {
		answers,
		said: `provision init: an earlier run did not finish: the answers you gave it are used again where the question is exactly the same (each is said below). To be asked everything again: run init once with --abort`,
	};
}

/** Writes the answers whole (root 0600). */
export function writePending(
	io: Pick<PendingIo, 'writeBytesAtomic'>,
	initDir: string,
	answers: PendingAnswers,
	owner: { readonly uid: number; readonly gid: number; readonly mode: number },
): void {
	io.writeBytesAtomic(
		pendingPath(initDir),
		new TextEncoder().encode(`${JSON.stringify(answers)}\n`),
		owner.mode,
		owner.uid,
		owner.gid,
	);
}

/**
 * When the kept answers were given: each run's time once, oldest first (a row carried over from an
 * earlier run keeps that run's time). Null when the file is not as init writes it.
 */
export function pendingRunTimes(text: string): readonly string[] | null {
	const answers = parsePending(text);
	if (answers === null) return null;
	const times = [...answers.decisions, ...answers.values, ...answers.confirmed].map(
		(row) => row.at,
	);
	return byInstant(times);
}

/**
 * Times, each INSTANT once (its first spelling kept), oldest first by the instant — never by the
 * text ('…:00.500Z' sorts before '…:00Z' as text though it is later). The file's grammar admits one
 * spelling only; this is what every reader of its times orders them by all the same (review5 #1).
 */
export function byInstant(times: readonly string[]): string[] {
	const seen = new Map<number, string>();
	for (const time of times) {
		const instant = Date.parse(time);
		if (!seen.has(instant)) seen.set(instant, time);
	}
	return [...seen.entries()].sort(([a], [b]) => a - b).map(([, time]) => time);
}

/** Times said as a list: 'X', 'X and Y', 'X, Y and Z' (the one join: install.sh's awk matches it, gate-held). */
export function timeList(times: readonly string[]): string {
	if (times.length <= 1) return times.join('');
	return `${times.slice(0, -1).join(', ')} and ${times.at(-1)}`;
}

/**
 * "the run of X" / "the runs of X and Y" — one time per RUN: every row a run keeps carries that run's
 * one instant (run.ts stamps them all with it), so one failed run never reads as several (C10 S1
 * F3, S3 #5: five answers of one run read as "the runs of" five times). The words are install.sh's
 * forget_kept_answers' too (tests/support/kept_answers_words.ts holds both speakers to them).
 */
export function runsPhrase(times: readonly string[]): string {
	const runs = byInstant(times);
	return `the run${runs.length > 1 ? 's' : ''} of ${timeList(runs)}`;
}

/** Removes the file; true when there was one. */
export function forgetPending(
	io: Pick<PendingIo, 'readSha' | 'removeOperatorFile'>,
	initDir: string,
): boolean {
	const path = pendingPath(initDir);
	const sha = io.readSha(path);
	if (sha === null) return false;
	io.removeOperatorFile(path, sha);
	return true;
}

/* ── using them ─────────────────────────────────────────────────────────────────── */

/** What this run was answered, collected as it asks (keptPrompter) and once it confirmed (confirmedNow). */
export interface PendingCollector {
	readonly decisions: Map<string, KeptDecision>;
	readonly values: Map<string, KeptValue>;
	readonly confirmed: Map<string, KeptConfirmation>;
	/** The earlier run's answers this run met STALE (the question changed): dropped, by decision id or value label. */
	readonly dropped: Set<string>;
}

export function newCollector(): PendingCollector {
	return { decisions: new Map(), values: new Map(), confirmed: new Map(), dropped: new Set() };
}

/** The option an answer chose, when it makes init act (never manual, never skip). */
function acting(item: Item, option: string): boolean {
	const row = item.options?.find((candidate) => candidate.id === option);
	return row !== undefined && row.resolves !== 'manual' && row.resolves !== 'skip';
}

/** The kept answer to `item`, when the decision is exactly the one answered and the option is still offered and acting. */
export function keptDecision(answers: PendingAnswers | null, item: Item): KeptDecision | null {
	const kept = answers?.decisions.find((row) => row.id === item.id) ?? null;
	if (kept === null || kept.sha !== planFingerprint(item) || !acting(item, kept.option))
		return null;
	return kept;
}

/** The kept value for that question, when it is offered with the same default. */
export function keptValue(
	answers: PendingAnswers | null,
	label: string,
	enter: string | null,
): KeptValue | null {
	if (!VALUE_LABELS.has(label)) return null;
	return answers?.values.find((row) => row.label === label && row.enter === enter) ?? null;
}

/** True when every change about to run was confirmed by an earlier run, unchanged (and there is one at least). */
export function allConfirmed(answers: PendingAnswers | null, runnable: readonly Item[]): boolean {
	if (answers === null || runnable.length === 0) return false;
	return runnable.every((item) =>
		answers.confirmed.some((row) => row.id === item.id && row.sha === planFingerprint(item)),
	);
}

/** When the earlier run confirmed those changes (the latest of them). */
export function confirmedAt(answers: PendingAnswers | null, runnable: readonly Item[]): string {
	const ids = new Set(runnable.map((item) => item.id));
	const times = (answers?.confirmed ?? []).filter((row) => ids.has(row.id)).map((row) => row.at);
	return byInstant(times).at(-1) ?? '';
}

/** How many changes each question that confirmed these named, distinct, in order (one when one run asked). */
export function confirmedAskedCounts(
	answers: PendingAnswers | null,
	runnable: readonly Item[],
): number[] {
	const shas = new Map(runnable.map((item) => [item.id, planFingerprint(item)]));
	const rows = (answers?.confirmed ?? []).filter((row) => shas.get(row.id) === row.sha);
	return [...new Set(rows.map((row) => row.asked))].sort((a, b) => a - b);
}

/** The line that says an answer was taken from the earlier run. */
export const keptLine = (at: string, what: string): string => `kept from the run of ${at}: ${what}`;

/**
 * `prompter` with the kept answers in front: a decision or a visible value the earlier run was
 * given for exactly this question is answered with it, and said (`say`); anything else is asked.
 * What is answered — kept or asked — is collected (`collector`), so the run can keep it in turn.
 * `confirm` and `secret` pass through untouched: a secret is never kept.
 */
export function keptPrompter(
	prompter: Prompter,
	answers: PendingAnswers | null,
	collector: PendingCollector,
	say: (line: string) => void,
	now: () => string,
): Prompter {
	const kept = { answers, collector, say, now };
	return {
		interactive: prompter.interactive,
		showOnce: (lines) => prompter.showOnce(lines),
		keeps: (label, enter) => keptValue(answers, label, enter) !== null,
		confirm: (question) => prompter.confirm(question),
		secret: (label) => prompter.secret(label),
		choose: async (item) =>
			collectDecision(kept, item, keptOrAsked(kept, item) ?? (await prompter.choose(item))),
		visible: async (label, enter) =>
			collectValue(
				kept,
				label,
				enter,
				keptValueOrAsked(kept, label, enter) ?? (await prompter.visible(label, enter)),
			),
	};
}

interface Keeping {
	readonly answers: PendingAnswers | null;
	readonly collector: PendingCollector;
	readonly say: (line: string) => void;
	readonly now: () => string;
}

const optionLabel = (item: Item, option: string): string =>
	item.options?.find((row) => row.id === option)?.label ?? option;

/** The kept option for this decision (said), or null — then a kept answer to a CHANGED question is dropped. */
function keptOrAsked(k: Keeping, item: Item): string | null {
	const kept = keptDecision(k.answers, item);
	if (kept !== null) k.say(keptLine(kept.at, `${item.title}: ${optionLabel(item, kept.option)}`));
	else if (k.answers?.decisions.some((row) => row.id === item.id)) k.collector.dropped.add(item.id);
	return kept?.option ?? null;
}

/** An acting answer, collected with the time it was first given. */
function collectDecision(k: Keeping, item: Item, option: string | null): string | null {
	if (option === null || !acting(item, option)) return option;
	const earlier = keptDecision(k.answers, item);
	k.collector.decisions.set(item.id, {
		id: item.id,
		option,
		sha: planFingerprint(item),
		at: earlier?.option === option ? earlier.at : k.now(),
	});
	return option;
}

/** The kept value for this question (said), or null — then a kept value of a CHANGED question is dropped. */
function keptValueOrAsked(k: Keeping, label: string, enter: string | null): string | null {
	const kept = keptValue(k.answers, label, enter);
	if (kept !== null) k.say(keptLine(kept.at, `${label}: ${kept.value}`));
	else if (k.answers?.values.some((row) => row.label === label)) k.collector.dropped.add(label);
	return kept?.value ?? null;
}

/** A visible value, collected (never a secret: only VALUE_LABELS, only one line of text). */
function collectValue(
	k: Keeping,
	label: string,
	enter: string | null,
	value: string | null,
): string | null {
	if (value === null || !VALUE_LABELS.has(label) || !TEXT.test(value)) return value;
	const earlier = keptValue(k.answers, label, enter);
	k.collector.values.set(label, {
		label,
		enter,
		value,
		at: earlier?.value === value ? earlier.at : k.now(),
	});
	return value;
}

/** The changes confirmed now (or taken as confirmed), with the earlier run's time where it confirmed them. */
export function confirmedNow(
	collector: PendingCollector,
	answers: PendingAnswers | null,
	runnable: readonly Item[],
	now: string,
): void {
	for (const item of runnable) {
		const sha = planFingerprint(item);
		const before = answers?.confirmed.find((row) => row.id === item.id && row.sha === sha);
		// Taken as confirmed: the earlier question stays the one quoted; asked now: this question.
		collector.confirmed.set(
			item.id,
			before ?? { id: item.id, sha, at: now, asked: runnable.length },
		);
	}
}

/**
 * What the run keeps for the next one: what it was answered, and the earlier run's answers it did
 * not meet (a question this run did not reach). One it met STALE is dropped, unless answered again.
 */
export function pendingOf(
	identity: string,
	answers: PendingAnswers | null,
	collector: PendingCollector,
): PendingAnswers {
	const fresh = <T>(rows: readonly T[] | undefined, key: (row: T) => string): Map<string, T> =>
		new Map(
			(rows ?? [])
				.filter((row) => !collector.dropped.has(key(row)))
				.map((row): [string, T] => [key(row), row]),
		);
	return {
		v: 1,
		identity,
		decisions: merged(
			fresh(answers?.decisions, (row) => row.id),
			collector.decisions,
		),
		values: merged(
			fresh(answers?.values, (row) => row.label),
			collector.values,
		),
		confirmed: merged(
			fresh(answers?.confirmed, (row) => row.id),
			collector.confirmed,
		),
	};
}

/** `earlier`, with this run's rows over it. */
function merged<T>(earlier: Map<string, T>, now: ReadonlyMap<string, T>): T[] {
	for (const [key, row] of now) earlier.set(key, row);
	return [...earlier.values()];
}
