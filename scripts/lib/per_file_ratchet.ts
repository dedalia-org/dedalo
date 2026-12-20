/**
 * THE PER-FILE CENSUS RATCHET — one artifact shape, one drift, one write decision for
 * every census in scripts/lib/source_census.ts (catch_disposition, console,
 * dynamic_import_tag, json_parse_cast, double_cast).
 *
 * The artifact: `{ generated_by, rule, files: {<path>: count}, summary: {files, total,
 * zero_tier?}, raises: [{files, reason}] }`. `files` lists only counts > 0, keys sorted,
 * so the bytes are idempotent. The rules (mirrored from error_throw_ratchet):
 *
 *  1. SHRINK-ONLY — no file above its entry; a file absent from the list is capped at 0.
 *  2. STALENESS = FAILURE — an entry above reality, or for a file that is gone, is red:
 *     a too-high entry lets the file quietly climb back.
 *  3. RELOCATION IS NOT GROWTH (the CRAP ratchet's rule, its own packDebt, made exact):
 *     code MOVES between files (a god module split, a handler extracted). Every counted site
 *     is one unit of debt AND has an identity, its FINGERPRINT (the name of its innermost
 *     enclosing declaration plus its source text, comments stripped, whitespace collapsed,
 *     hashed — banked per file in `fingerprints`). A raised entry or a new file is a
 *     relocation when the measured units PACK into the frozen ones (the total, and the total
 *     under every zero-tier prefix, conserved or lower) AND every site of a risen file is one
 *     that vanished elsewhere (its fingerprint was frozen). Then it needs no flag, but a
 *     `--reason` naming what moved where, appended to `raises`. A "trade" — new code paid
 *     for by a fix, in another file or the same one (its count held) — has a new
 *     fingerprint: it is growth, not a relocation. Banked fingerprints that differ from the
 *     measure are drift (red) until re-frozen.
 *     HONEST LIMIT: two sites with the same text in same-named declarations share an
 *     identity (104 of 1253 catch sites at the freeze, mostly repeats inside one function);
 *     a copy of one of them, paid for by deleting another, would read as a move.
 *  4. THE WRITER REFUSES GROWTH — anything else needs `--allow-regression` AND a `--reason`
 *     the shared validator accepts. Under a ZERO-TIER prefix it is refused outright, flag or
 *     not: a prefix total that rose, or a NEW site (a fingerprint never frozen) in a
 *     zero-tier file.
 *  5. THE TOTALS ARE PINNED IN CODE (`totalCeiling`, `zeroTierCeiling` in the census) and
 *     must EQUAL the frozen totals: a hand-edited artifact that raises an entry and its
 *     summary together exceeds the ceiling, a shrink lowers the ceiling in the same change
 *     (no slack to raise into), and raising a ceiling is a reviewed code change.
 *  6. A conflicted (unparseable) baseline refuses every write; an absent one is a
 *     bootstrap that still needs the flag (every entry is new).
 *
 * Pure functions over (census, run, baseline); the CLI is scripts/source_census_baseline.ts.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type DebtHistogram, packDebt } from '../crap_baseline.ts';
import { classifyCount, type RatchetCheck } from './ratchet_check.ts';
import { thinReasonProblem } from './reason_validator.ts';
import type { CensusRun, PerFileCensus } from './source_census.ts';

export const REPO_ROOT = join(import.meta.dir, '..', '..');

/** The fewest words a raise's reason takes. */
export const RAISE_REASON_MIN_WORDS = 8;

export interface PerFileBaseline {
	generated_by: string;
	rule: string;
	files: Record<string, number>;
	summary: { files: number; total: number; zero_tier?: Record<string, number> };
	/** file → the fingerprints of its counted sites, sorted; one per counted site. */
	fingerprints: Record<string, string[]>;
	raises: { files: string[]; reason: string }[];
}

export type PreviousBaseline =
	| { kind: 'ok'; baseline: PerFileBaseline }
	| { kind: 'absent' }
	| { kind: 'unparseable'; error: string };

/** The one command that regenerates a census's baseline. */
export function fixCommand(census: PerFileCensus): string {
	return `bun run scripts/source_census_baseline.ts ${census.id} --update`;
}

function byCodepoint(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** The zero-tier prefix a file falls under for this census, or null. */
export function zeroTierOf(census: PerFileCensus, file: string): string | null {
	return census.zeroTier?.find((prefix) => file === prefix || file.startsWith(prefix)) ?? null;
}

/** Per zero-tier prefix: the frozen total. Every prefix is present (0 included). */
export function zeroTierTotals(census: PerFileCensus, counts: ReadonlyMap<string, number>) {
	const totals: Record<string, number> = {};
	for (const prefix of census.zeroTier ?? []) totals[prefix] = 0;
	for (const [file, count] of counts) {
		const prefix = zeroTierOf(census, file);
		if (prefix !== null) totals[prefix] = (totals[prefix] ?? 0) + count;
	}
	return totals;
}

/** Counted sites as debt: every site is one unit (packDebt's histogram of excess values). */
function siteDebt(units: number): DebtHistogram {
	return units > 0 ? { '1': units } : {};
}

function totalOf(counts: ReadonlyMap<string, number>): number {
	let total = 0;
	for (const count of counts.values()) total += count;
	return total;
}

function countsOf(baseline: PerFileBaseline): Map<string, number> {
	return new Map(Object.entries(baseline.files));
}

/** How many times each fingerprint occurs. */
function multiset(lists: Iterable<readonly string[]>): Map<string, number> {
	const counts = new Map<string, number>();
	for (const list of lists) for (const print of list) bump(counts, print, 1);
	return counts;
}

function bump(counts: Map<string, number>, key: string, by: number): void {
	counts.set(key, (counts.get(key) ?? 0) + by);
}

/** Take one `key` out of a multiset; false when none is left. */
function takeOne(counts: Map<string, number>, key: string): boolean {
	const left = counts.get(key) ?? 0;
	if (left <= 0) return false;
	counts.set(key, left - 1);
	return true;
}

/**
 * Per file: how many of its measured sites are NEW — their fingerprint occurs more often in
 * the whole measure than in the whole freeze (multiset difference, charged to the files
 * that hold the surplus in path order). A site that MOVED keeps its fingerprint: it is
 * not new wherever it landed.
 */
export function newSitesByFile(
	frozen: Readonly<Record<string, readonly string[]>>,
	measured: ReadonlyMap<string, readonly string[]>,
): Map<string, number> {
	const surplus = multiset(measured.values());
	for (const [print, count] of multiset(Object.values(frozen))) bump(surplus, print, -count);
	const fresh = new Map<string, number>();
	for (const [file, prints] of [...measured].sort(([a], [b]) => byCodepoint(a, b))) {
		const novel = novelPrints(prints, multiset([frozen[file] ?? []]), surplus);
		if (novel > 0) fresh.set(file, novel);
	}
	return fresh;
}

/**
 * How many of one file's fingerprints are new: a fingerprint the file already held stays
 * its own; beyond that, only one the whole measure holds in SURPLUS over the freeze is new.
 */
function novelPrints(
	prints: readonly string[],
	frozenHere: Map<string, number>,
	surplus: Map<string, number>,
): number {
	return prints.filter((print) => !takeOne(frozenHere, print) && takeOne(surplus, print)).length;
}

/**
 * Do the measured sites PACK into the frozen ones (packDebt) — overall AND under every
 * zero-tier prefix? Then a per-file rise is a relocation, not growth. Read from the
 * entries, never from the (hand-editable) summary.
 */
export function relocationPacks(
	census: PerFileCensus,
	frozen: ReadonlyMap<string, number>,
	measured: ReadonlyMap<string, number>,
): boolean {
	if (!packDebt(siteDebt(totalOf(frozen)), siteDebt(totalOf(measured))).ok) return false;
	const before = zeroTierTotals(census, frozen);
	const after = zeroTierTotals(census, measured);
	return Object.keys(after).every(
		(prefix) => packDebt(siteDebt(before[prefix] ?? 0), siteDebt(after[prefix] ?? 0)).ok,
	);
}

/** The zero-tier prefixes whose total rose from `frozen` to `measured`. */
function zeroTierRises(
	census: PerFileCensus,
	frozen: ReadonlyMap<string, number>,
	measured: ReadonlyMap<string, number>,
): string[] {
	const before = zeroTierTotals(census, frozen);
	return Object.entries(zeroTierTotals(census, measured))
		.filter(([prefix, total]) => total > (before[prefix] ?? 0))
		.map(([prefix, total]) => `${prefix} ${before[prefix] ?? 0} -> ${total}`);
}

/** Build the artifact a census run freezes to. `raises` is carried from the previous one. */
export function buildBaseline(
	census: PerFileCensus,
	run: CensusRun,
	raises: PerFileBaseline['raises'] = [],
): PerFileBaseline {
	const files: Record<string, number> = {};
	for (const file of [...run.counts.keys()].sort(byCodepoint)) {
		files[file] = run.counts.get(file) as number;
	}
	const total = Object.values(files).reduce((sum, count) => sum + count, 0);
	const fingerprints: Record<string, string[]> = {};
	for (const file of Object.keys(files)) {
		fingerprints[file] = [...(run.fingerprints.get(file) ?? [])].sort(byCodepoint);
	}
	const summary: PerFileBaseline['summary'] = { files: Object.keys(files).length, total };
	if (census.zeroTier !== undefined) summary.zero_tier = zeroTierTotals(census, run.counts);
	return {
		generated_by: `${fixCommand(census)} (AST census of the engine server corpus — scripts/lib/source_census.ts over test/helpers/door_census.ts engineServerFiles)`,
		rule: [
			`SHRINK-ONLY per-file ratchet: ${census.counts}.`,
			"Each entry is that file's count frozen at today's value; a file absent from the list is capped at 0.",
			'An entry may only go DOWN. Every counted site has a FINGERPRINT (`fingerprints`: its source text, comments stripped, hashed). A RELOCATION (an entry rose or a file is new, every one of its new sites carries a fingerprint that vanished elsewhere, and the total — and every zero-tier prefix total — is conserved: code moved) needs no flag but a --reason naming what moved where. Anything else is GROWTH — a trade (a new fingerprint paid for by a fix elsewhere) included — refused without --allow-regression and a --reason. Both reasons are appended to `raises`.',
			census.zeroTier === undefined
				? ''
				: 'Under a ZERO-TIER prefix (summary.zero_tier) a total that rose, or a new fingerprint, is refused even with the flag.',
			'The totals are also pinned in code (scripts/lib/source_census.ts totalCeiling / zeroTierCeiling).',
			`A file now BELOW its entry, or an entry for a gone file, is a GATE FAILURE: re-freeze with ${fixCommand(census)}.`,
			`DO NOT hand-edit. Gate: ${census.gate}.`,
		]
			.filter((line) => line !== '')
			.join(' '),
		files,
		summary,
		fingerprints,
		raises,
	};
}

/** Read a baseline file: ok, absent, or unparseable (a conflict-marker file is never `absent`). */
export function readPreviousBaseline(path: string): PreviousBaseline {
	let raw: string;
	try {
		raw = readFileSync(path, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
		throw error;
	}
	try {
		return { kind: 'ok', baseline: validated(JSON.parse(raw) as unknown, path) };
	} catch (error) {
		return { kind: 'unparseable', error: String(error) };
	}
}

/** The artifact's shape, checked. THROWS naming what is wrong. */
function validated(parsed: unknown, path: string): PerFileBaseline {
	const candidate = parsed as Partial<PerFileBaseline> | null;
	if (!hasPerFileShape(candidate)) {
		throw new Error(`${path}: not a per-file census baseline (files / summary.total missing)`);
	}
	const files = candidate.files;
	const fingerprints = candidate.fingerprints ?? {};
	for (const [file, count] of Object.entries(files))
		checkEntry(path, file, count, fingerprints[file]);
	const orphans = Object.keys(fingerprints).filter((file) => !(file in files));
	if (orphans.length > 0) {
		throw new Error(`${path}: fingerprints for unlisted files: ${orphans.join(', ')}`);
	}
	return { ...(candidate as PerFileBaseline), raises: candidate.raises ?? [] };
}

/** Does it carry the two fields every reader of the artifact needs? */
function hasPerFileShape(
	candidate: Partial<PerFileBaseline> | null,
): candidate is Partial<PerFileBaseline> & Pick<PerFileBaseline, 'files' | 'summary'> {
	const files = candidate?.files;
	return (
		typeof files === 'object' && files !== null && typeof candidate?.summary?.total === 'number'
	);
}

/** One entry: a positive count, written together with exactly that many fingerprints. */
function checkEntry(path: string, file: string, count: number, prints: unknown): void {
	if (!Number.isInteger(count) || count <= 0) {
		throw new Error(`${path}: entry ${file} = ${String(count)} (entries are positive integers)`);
	}
	const held = Array.isArray(prints) ? prints.length : 'no';
	if (held !== count) {
		throw new Error(
			`${path}: entry ${file} = ${count} but ${held} fingerprint(s) — the two are written together, never by hand`,
		);
	}
}

/** The committed baseline. THROWS when missing or malformed — never "no constraints". */
export function loadBaseline(census: PerFileCensus, path = join(REPO_ROOT, census.baseline)) {
	const previous = readPreviousBaseline(path);
	if (previous.kind === 'ok') return previous.baseline;
	const why = previous.kind === 'absent' ? 'missing' : `unparseable (${previous.error})`;
	throw new Error(`${census.baseline} is ${why} — regenerate with ${fixCommand(census)}`);
}

export interface Drift {
	/** Files above their entry, or new files with a count — debt that does not pack. */
	regressions: string[];
	/** Files above their entry whose debt packs into the frozen total: moved code to bank with a reason. */
	relocated: string[];
	/** Entries above reality, entries for gone files. */
	stale: string[];
	/** Frozen-summary mismatches. */
	summary: string[];
	/** The scan saw too little to mean anything. */
	vacuity: string[];
	/** Zero-tolerance findings no baseline excuses. */
	problems: string[];
}

/** Files above their entry, split by whether the rise is moved sites (relocated) or new ones (grew). */
function risesOf(census: PerFileCensus, run: CensusRun, baseline: PerFileBaseline) {
	const rises = { regressions: [] as string[], relocated: [] as string[] };
	const packs = relocationPacks(census, countsOf(baseline), run.counts);
	const newSites = newSitesByFile(baseline.fingerprints, run.fingerprints);
	for (const rise of risenFiles(run, baseline, newSites)) {
		if (packs && rise.novel === 0) rises.relocated.push(relocatedLine(census, rise));
		else rises.regressions.push(grownLine(census, rise));
	}
	return rises;
}

/** Every file measured above its entry, in path order. */
function risenFiles(
	run: CensusRun,
	baseline: PerFileBaseline,
	newSites: ReadonlyMap<string, number>,
): Rise[] {
	return [...run.counts]
		.sort(([a], [b]) => byCodepoint(a, b))
		.map(([file, count]) => ({
			file,
			count,
			allowed: baseline.files[file] ?? 0,
			fresh: baseline.files[file] === undefined,
			novel: newSites.get(file) ?? 0,
		}))
		.filter((rise) => rise.count > rise.allowed || rise.novel > 0);
}

interface Rise {
	file: string;
	count: number;
	allowed: number;
	/** The file had no entry (cap 0). */
	fresh: boolean;
	/** Its sites with a fingerprint frozen nowhere. */
	novel: number;
}

function relocatedLine(census: PerFileCensus, rise: Rise): string {
	const fresh = rise.fresh ? ' — NEW file (cap 0)' : '';
	return `${rise.file}: ${rise.count} > entry ${rise.allowed}${fresh} — RELOCATED (the total is conserved and every site moved from elsewhere); bank it with \`${fixCommand(census)} --reason "<what moved where>"\``;
}

function grownLine(census: PerFileCensus, rise: Rise): string {
	const fresh = rise.fresh ? ' — NEW file (cap 0)' : '';
	const tier = zeroTierOf(census, rise.file);
	const where = tier === null ? '' : ` [zero-tier ${tier}: no growth is admitted]`;
	const why = rise.novel > 0 ? ` (${rise.novel} NEW site(s): a fingerprint frozen nowhere)` : '';
	return `${rise.file}: ${rise.count} > allowed ${rise.allowed}${fresh}${why}${where}`;
}

/** The measured total, and the artifact's own, against the ceilings pinned in code. */
function ceilingsOf(census: PerFileCensus, run: CensusRun, baseline: PerFileBaseline): string[] {
	const ceiling = census.totalCeiling;
	const measured = totalOf(run.counts);
	const frozen = totalOf(countsOf(baseline));
	const lines = [
		measured > ceiling
			? `measured total ${measured} > the code-pinned ceiling ${ceiling} (scripts/lib/source_census.ts totalCeiling)`
			: null,
		frozen > ceiling
			? `${census.baseline} totals ${frozen} > the code-pinned ceiling ${ceiling} — an entry was raised by hand`
			: null,
	];
	return [...lines.filter((line): line is string => line !== null), ...tierCeilings(census, run)];
}

/** Every zero-tier prefix whose measured total exceeds its code-pinned ceiling. */
function tierCeilings(census: PerFileCensus, run: CensusRun): string[] {
	const tiers = zeroTierTotals(census, run.counts);
	return Object.entries(census.zeroTierCeiling ?? {})
		.filter(([prefix, cap]) => (tiers[prefix] ?? 0) > cap)
		.map(
			([prefix, cap]) => `zero-tier ${prefix}: ${tiers[prefix]} > the code-pinned ceiling ${cap}`,
		);
}

function staleOf(run: CensusRun, baseline: PerFileBaseline): string[] {
	const stale: string[] = [];
	for (const [file, allowed] of Object.entries(baseline.files).sort(([a], [b]) =>
		byCodepoint(a, b),
	)) {
		const count = run.counts.get(file) ?? 0;
		if (count < allowed) stale.push(`${file}: entry ${allowed}, measured ${count}`);
	}
	return stale;
}

function summaryOf(census: PerFileCensus, run: CensusRun, baseline: PerFileBaseline): string[] {
	const fresh = buildBaseline(census, run).summary;
	const lines: string[] = [];
	if (fresh.files !== baseline.summary.files) {
		lines.push(`summary.files: baseline ${baseline.summary.files} vs measured ${fresh.files}`);
	}
	if (fresh.total !== baseline.summary.total) {
		lines.push(`summary.total: baseline ${baseline.summary.total} vs measured ${fresh.total}`);
	}
	if (JSON.stringify(fresh.zero_tier) !== JSON.stringify(baseline.summary.zero_tier)) {
		lines.push(
			`summary.zero_tier: baseline ${JSON.stringify(baseline.summary.zero_tier)} vs measured ${JSON.stringify(fresh.zero_tier)}`,
		);
	}
	return [...lines, ...fingerprintDrift(run, baseline), ...ceilingSlack(census, baseline)];
}

/**
 * The code-pinned ceilings must EQUAL the frozen totals: a ceiling left above a shrunk
 * total admits a hand-raised entry up to the slack. Lower them in the same change.
 */
function ceilingSlack(census: PerFileCensus, baseline: PerFileBaseline): string[] {
	const where = 'scripts/lib/source_census.ts';
	const frozen = totalOf(countsOf(baseline));
	const total =
		frozen < census.totalCeiling
			? [
					`totalCeiling ${census.totalCeiling} > the frozen total ${frozen} — lower it to ${frozen} in ${where}`,
				]
			: [];
	const tiers = zeroTierTotals(census, countsOf(baseline));
	const slack = Object.entries(census.zeroTierCeiling ?? {})
		.filter(([prefix, cap]) => (tiers[prefix] ?? 0) < cap)
		.map(
			([prefix, cap]) =>
				`zeroTierCeiling ${prefix} ${cap} > the frozen ${tiers[prefix] ?? 0} — lower it in ${where}`,
		);
	return [...total, ...slack];
}

/**
 * Files whose banked fingerprints are not what is measured (a site moved in, another out,
 * the count unchanged): the artifact must be re-frozen, or its identities lie about the tree.
 */
function fingerprintDrift(run: CensusRun, baseline: PerFileBaseline): string[] {
	const files = new Set([...Object.keys(baseline.fingerprints), ...run.fingerprints.keys()]);
	return [...files]
		.sort(byCodepoint)
		.filter(
			(file) => sortedKey(baseline.fingerprints[file]) !== sortedKey(run.fingerprints.get(file)),
		)
		.map((file) => `fingerprints of ${file} differ from the measure — re-freeze`);
}

function sortedKey(prints: readonly string[] | undefined): string {
	return [...(prints ?? [])].sort(byCodepoint).join(',');
}

/** Compare a census run against its frozen baseline. Both directions are drift. */
export function computeDrift(
	census: PerFileCensus,
	run: CensusRun,
	baseline: PerFileBaseline,
	floor: number,
): Drift {
	const rises = risesOf(census, run, baseline);
	return {
		regressions: [...rises.regressions, ...ceilingsOf(census, run, baseline)],
		relocated: rises.relocated,
		stale: staleOf(run, baseline),
		summary: summaryOf(census, run, baseline),
		vacuity:
			run.scanned < floor
				? [`only ${run.scanned} files scanned (floor ${floor}) — fix the walk, never the floor`]
				: [],
		problems: run.problems.map((problem) => `${problem.file}:${problem.line}: ${problem.what}`),
	};
}

export function hasDrift(drift: Drift): boolean {
	return Object.values(drift).some((lines) => lines.length > 0);
}

/** Human-readable drift. */
export function formatDrift(census: PerFileCensus, drift: Drift): string {
	const sections: [string, string[]][] = [
		[`GREW past the frozen baseline (${census.counts})`, drift.regressions],
		['RELOCATED (total conserved) — bank with --reason naming what moved where', drift.relocated],
		[`STALE entries — re-freeze with ${fixCommand(census)}`, drift.stale],
		['FROZEN SUMMARY mismatch', drift.summary],
		['VACUOUS scan', drift.vacuity],
		['ZERO-TOLERANCE problems (no baseline excuses these)', drift.problems],
	];
	return sections
		.filter(([, lines]) => lines.length > 0)
		.map(([title, lines]) => `${title} (${lines.length}):\n  ${lines.join('\n  ')}`)
		.join('\n');
}

/** The entries `next` raises or adds over `previous`. */
export function raisedEntries(previous: PerFileBaseline, next: PerFileBaseline): string[] {
	return Object.entries(next.files)
		.filter(([file, count]) => count > (previous.files[file] ?? 0))
		.map(([file]) => file)
		.sort(byCodepoint);
}

/** Raised entries, and files whose count held but that hold a NEW site (a same-count swap). */
function raisedOrSwapped(before: PerFileBaseline, next: PerFileBaseline, run: CensusRun): string[] {
	const novel = newSitesByFile(before.fingerprints, run.fingerprints);
	const files = new Set([...raisedEntries(before, next), ...novel.keys()]);
	return [...files].sort(byCodepoint);
}

export type UpdateDecision =
	| { write: true; baseline: PerFileBaseline }
	| { write: false; refusal: string };

/** What the flags a writer was run with admit. */
export interface UpdateFlags {
	allowRegression: boolean;
	reason: string | null;
}

/** A relocation's write: no flag, but the reason naming what moved where is required. */
function relocationDecision(
	next: PerFileBaseline,
	before: PerFileBaseline,
	raised: readonly string[],
	flags: UpdateFlags,
): UpdateDecision {
	const thin = thinReasonProblem(flags.reason, RAISE_REASON_MIN_WORDS);
	if (thin !== null) {
		return {
			write: false,
			refusal: `REFUSED: ${raised.join(', ')} rose but the total (and every zero-tier total) is conserved — a RELOCATION: say what moved where with --reason "<which code moved from where to where>" (no --allow-regression: nothing grew). --reason ${thin}`,
		};
	}
	const raise = { files: [...raised], reason: `relocation: ${flags.reason as string}` };
	return { write: true, baseline: { ...next, raises: [...before.raises, raise] } };
}

/**
 * THE WRITE DECISION, pure. Refuses: a conflicted previous baseline (always); a relocation
 * (an entry rose, the totals packed) without a validated `--reason`; growth without
 * `--allow-regression` and a validated `--reason`; a zero-tier total that rose (always).
 * An absent previous baseline is a bootstrap: every entry is new.
 */
export function updateDecision(
	census: PerFileCensus,
	previous: PreviousBaseline,
	run: CensusRun,
	flags: UpdateFlags,
): UpdateDecision {
	if (previous.kind === 'unparseable') {
		return {
			write: false,
			refusal: `REFUSED: ${census.baseline} is unparseable (${previous.error}) — resolve the conflict by hand first`,
		};
	}
	const before = previous.kind === 'ok' ? previous.baseline : buildBaseline(census, emptyRun(run));
	const next = buildBaseline(census, run, before.raises);
	const raised = raisedOrSwapped(before, next, run);
	if (raised.length === 0) return { write: true, baseline: next };
	const change: RaisedChange = {
		census,
		before,
		next,
		raised,
		run,
		bootstrap: previous.kind !== 'ok',
	};
	return raisedDecision(change, flags);
}

/** A run with nothing measured (the bootstrap's "previous" artifact). */
function emptyRun(run: CensusRun): CensusRun {
	return { ...run, counts: new Map(), fingerprints: new Map() };
}

/** A write that raises entries: what it is about to change. */
interface RaisedChange {
	census: PerFileCensus;
	before: PerFileBaseline;
	next: PerFileBaseline;
	raised: string[];
	run: CensusRun;
	/** No previous artifact: the freeze itself. */
	bootstrap: boolean;
}

/** A raise is a relocation (every site moved, the totals packed), refused zero-tier growth, or flagged growth. */
function raisedDecision(change: RaisedChange, flags: UpdateFlags): UpdateDecision {
	const { census, before, run } = change;
	const newSites = newSitesByFile(before.fingerprints, run.fingerprints);
	const novel = change.raised.filter((file) => (newSites.get(file) ?? 0) > 0);
	const packs = relocationPacks(census, countsOf(before), run.counts);
	if (!change.bootstrap && novel.length === 0 && packs) {
		return relocationDecision(change.next, before, change.raised, flags);
	}
	// The freeze itself (no previous baseline) records today's zero-tier debt; after it, a
	// zero-tier total only shrinks and admits no new site (code may move WITHIN a prefix:
	// that is a relocation, above). The frozen totals are pinned in code too
	// (zeroTierCeiling), so deleting the artifact launders nothing there.
	const zeroTier = change.bootstrap ? [] : zeroTierGrowth(census, before, run, newSites, novel);
	if (zeroTier.length > 0) {
		return {
			write: false,
			refusal: `REFUSED: no new debt is admitted under a zero-tier prefix, flag or not: ${zeroTier.join(', ')}`,
		};
	}
	return growthDecision(change, flags);
}

/** Zero-tier totals that rose, and zero-tier files holding a new site. */
function zeroTierGrowth(
	census: PerFileCensus,
	before: PerFileBaseline,
	run: CensusRun,
	newSites: ReadonlyMap<string, number>,
	novel: readonly string[],
): string[] {
	const tierFiles = novel.filter((file) => zeroTierOf(census, file) !== null);
	return [
		...zeroTierRises(census, countsOf(before), run.counts),
		...tierFiles.map((file) => `${file} holds ${newSites.get(file)} new site(s)`),
	];
}

/** Growth: admitted only with --allow-regression and a validated reason, ledgered in `raises`. */
function growthDecision(change: RaisedChange, flags: UpdateFlags): UpdateDecision {
	if (!flags.allowRegression) {
		return {
			write: false,
			refusal: `REFUSED to raise ${change.raised.join(', ')} — only shrinks without --allow-regression --reason "<why>"`,
		};
	}
	const thin = thinReasonProblem(flags.reason, RAISE_REASON_MIN_WORDS);
	if (thin !== null) return { write: false, refusal: `REFUSED: --reason ${thin}` };
	// The freeze records its size, not a second copy of every entry.
	const files = change.bootstrap ? [`(freeze: ${change.raised.length} files)`] : change.raised;
	const raise = { files, reason: flags.reason as string };
	return { write: true, baseline: { ...change.next, raises: [...change.before.raises, raise] } };
}

/** The bank's verdict (scripts/lib/ratchet_check.ts): what the flagless writer would bank, and what not. */
export function checkVerdict(
	census: PerFileCensus,
	run: CensusRun,
	baseline: PerFileBaseline,
	floor: number,
): RatchetCheck {
	const drift = computeDrift(census, run, baseline, floor);
	const verdict: RatchetCheck = {
		ratchet: census.id,
		baselines: [census.baseline],
		improvements: [...drift.stale],
		regressions: [
			...drift.regressions,
			// A relocation is not growth, but the flagless writer the bank runs refuses it:
			// it needs the reason only a person can give.
			...drift.relocated.map((line) => `relocation needs --reason: ${line}`),
			...drift.vacuity.map((line) => `vacuity: ${line}`),
			...drift.problems.map((line) => `problem: ${line}`),
		],
	};
	const fresh = buildBaseline(census, run).summary;
	if (drift.relocated.length > 0 && fresh.files > baseline.summary.files) {
		verdict.improvements.push(
			`summary.files: ${baseline.summary.files} → ${fresh.files} (relocated debt)`,
		);
	} else classifyCount(verdict, 'summary.files', baseline.summary.files, fresh.files);
	classifyCount(verdict, 'summary.total', baseline.summary.total, fresh.total);
	for (const [prefix, count] of Object.entries(fresh.zero_tier ?? {})) {
		classifyCount(
			verdict,
			`summary.zero_tier ${prefix}`,
			baseline.summary.zero_tier?.[prefix] ?? 0,
			count,
		);
	}
	classifySummaryDrift(verdict, drift);
	return verdict;
}

const PRINT_DRIFT = /^fingerprints of (.+) differ from the measure/;

/**
 * The summary legs the counts do not show: banked fingerprints that differ in a file that
 * did not rise (a site fixed or moved within — the flagless writer banks it), and a
 * code-pinned ceiling left above the frozen total (no writer can fix that: a code edit).
 */
function classifySummaryDrift(verdict: RatchetCheck, drift: Drift): void {
	const risen = new Set(
		[...drift.regressions, ...drift.relocated].map((line) => line.split(':')[0] ?? ''),
	);
	for (const line of drift.summary) {
		const file = PRINT_DRIFT.exec(line)?.[1];
		if (file !== undefined) {
			if (!risen.has(file)) verdict.improvements.push(line);
		} else if (/^(totalCeiling|zeroTierCeiling)/.test(line)) {
			verdict.regressions.push(`code edit needed: ${line}`);
		}
	}
}

/** Stable bytes. */
export function serializeBaseline(baseline: PerFileBaseline): string {
	return `${JSON.stringify(baseline, null, '\t')}\n`;
}
