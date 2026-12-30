/**
 * THE LAZY-SCC ALLOWLIST — the cycles of the engine's module graph WITH `import()` edges,
 * frozen as a reasoned, shrink-only list (plan Q3.2; gate: test/unit/lazy_scc_tripwire.test.ts).
 *
 * `import_scc_tripwire` reads static edges only (a lazy edge cannot throw at module
 * evaluation) and its allowlist is empty. But a lazy edge is still a dependency: a knot
 * fused by `await import()` cannot be extracted or reasoned about member by member any
 * more than a static one. This list holds every such knot measured on 2026-12-20, each
 * with the reason it exists.
 *
 * The artifact: `{ generated_by, rule, components: [{members, lazy_edges, reason}],
 * summary, raises }`. `lazy_edges` is the SET of `import()`/`require()` edges with both
 * ends inside the knot (`from -> to`): membership alone would let a new lazy edge between
 * two files already in a knot pass unseen.
 *
 *  - A measured component must lie WITHIN one allowlisted component's members, and its
 *    internal lazy edges within that entry's `lazy_edges`. A new knot, a knot that grew or
 *    merged two entries, or a new lazy edge inside a knot, is a REGRESSION: the writer
 *    refuses it without `--allow-regression` and a `--reason` — a new knot takes the
 *    reason as its entry reason, a new edge in a held knot is ledgered in `raises`.
 *  - An allowlisted component the measure no longer matches exactly (it shrank, split or
 *    dissolved, or lost a lazy edge) is an IMPROVEMENT the writer banks flaglessly — each
 *    surviving piece keeps its parent's reason.
 *  - Every reason passes the shared validator; no file is in two entries.
 *  - The totals are PINNED IN CODE (`LAZY_SCC_CEILING`) and the summary must equal the
 *    components' sums: a member or an edge typed into the JSON by hand is red.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RatchetCheck } from './ratchet_check.ts';
import { thinReasonProblem } from './reason_validator.ts';

export const REPO_ROOT = join(import.meta.dir, '..', '..');

export const LAZY_SCC_ID = 'lazy_scc_allowlist';
export const LAZY_SCC_ALLOWLIST = 'engineering/lazy_scc_allowlist.json';
export const LAZY_SCC_FIX = `bun run scripts/source_census_baseline.ts ${LAZY_SCC_ID} --update`;

/** The fewest words a component's reason takes. */
export const SCC_REASON_MIN_WORDS = 12;

/**
 * THE FREEZE, PINNED IN CODE (measured at the Phase-B freeze, 2026-12-20): the artifact may
 * hold no more knots, members or lazy edges than this. A hand-grown entry (a member or a
 * `from -> to` edge typed into the JSON) is then red just as a hand-raised per-file entry
 * is; a flagged raise must lower nothing here and raise this in the same reviewed change.
 * Lower it when the allowlist shrinks. RAISED once: members 138 -> 142, the link-search modules
 * of WC-2026-12-30-link-targets-not-project-scoped (reason in the artifact's `raises`).
 */
export const LAZY_SCC_CEILING = { components: 4, members: 142, lazy_edges: 200 } as const;

/** One measured knot: its files and the lazy edges with both ends inside it (`from -> to`). */
export interface LazyKnot {
	members: string[];
	lazy_edges: string[];
}

export interface LazySccEntry extends LazyKnot {
	reason: string;
}

export interface LazySccAllowlist {
	generated_by: string;
	rule: string;
	components: LazySccEntry[];
	summary: { components: number; members: number; lazy_edges: number };
	/** Append-only: every flagged write, with its reason. */
	raises: string[];
}

const RULE = [
	'SHRINK-ONLY reasoned allowlist of the strongly connected components of the engine module graph (src/** + tools/<tool>/server/**) WITH import()/require() edges.',
	'A measured component must lie within one entry and its internal lazy edges within the entry lazy_edges; a new or grown knot, or a new lazy edge inside a knot, is refused by the writer without --allow-regression and a --reason.',
	'An entry the measure no longer matches exactly (shrank, split, dissolved, lost a lazy edge) is re-frozen flaglessly; each surviving piece keeps its reason.',
	`DO NOT hand-edit members or lazy_edges. Regenerate with: ${LAZY_SCC_FIX}. Gate: test/unit/lazy_scc_tripwire.test.ts.`,
].join(' ');

function byCodepoint(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Build the artifact from entries (members and edges sorted, entries ordered by first member). */
export function buildAllowlist(
	entries: readonly LazySccEntry[],
	raises: readonly string[] = [],
): LazySccAllowlist {
	const components = entries
		.map((entry) => ({
			members: [...entry.members].sort(byCodepoint),
			lazy_edges: [...new Set(entry.lazy_edges)].sort(byCodepoint),
			reason: entry.reason,
		}))
		.sort((a, b) => byCodepoint(a.members[0] ?? '', b.members[0] ?? ''));
	return {
		generated_by: `${LAZY_SCC_FIX} (Tarjan over test/helpers/door_census.ts moduleGraph, static + reexport + import() + require() edges)`,
		rule: RULE,
		components,
		summary: {
			components: components.length,
			members: components.reduce((sum, entry) => sum + entry.members.length, 0),
			lazy_edges: components.reduce((sum, entry) => sum + entry.lazy_edges.length, 0),
		},
		raises: [...raises],
	};
}

/** Is this a well-formed entry (every field the drift reads is there)? */
function wellFormed(entry: unknown): boolean {
	const candidate = entry as Partial<LazySccEntry> | null;
	return (
		Array.isArray(candidate?.members) &&
		Array.isArray(candidate?.lazy_edges) &&
		typeof candidate?.reason === 'string'
	);
}

export type PreviousAllowlist =
	| { kind: 'ok'; allowlist: LazySccAllowlist }
	| { kind: 'absent' }
	| { kind: 'unparseable'; error: string };

/** Read the allowlist: ok, absent, or unparseable (a conflict-marker file is never `absent`). */
export function readAllowlist(path: string): PreviousAllowlist {
	let raw: string;
	try {
		raw = readFileSync(path, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
		throw error;
	}
	try {
		return { kind: 'ok', allowlist: checkedAllowlist(JSON.parse(raw) as unknown) };
	} catch (error) {
		return { kind: 'unparseable', error: String(error) };
	}
}

/** The artifact's shape, checked. THROWS naming what is wrong. */
function checkedAllowlist(parsed: unknown): LazySccAllowlist {
	const candidate = parsed as Partial<LazySccAllowlist> | null;
	if (!Array.isArray(candidate?.components)) throw new Error('components is not an array');
	if (!candidate.components.every(wellFormed))
		throw new Error('a component lacks members, lazy_edges or reason');
	if (!Array.isArray(candidate.raises)) throw new Error('raises is not an array');
	return candidate as LazySccAllowlist;
}

/** The allowlist at `path` (default: the committed one). THROWS when missing or unparseable. */
export function loadAllowlist(path = join(REPO_ROOT, LAZY_SCC_ALLOWLIST)): LazySccAllowlist {
	const read = readAllowlist(path);
	if (read.kind === 'ok') return read.allowlist;
	const why = read.kind === 'absent' ? 'missing' : `unparseable (${read.error})`;
	throw new Error(`${LAZY_SCC_ALLOWLIST} is ${why} — regenerate with ${LAZY_SCC_FIX}`);
}

/** The entry whose members hold every file of `component`, or undefined. */
function containing(allowlist: LazySccAllowlist, component: readonly string[]) {
	return allowlist.components.find((entry) =>
		component.every((file) => entry.members.includes(file)),
	);
}

/** The knot's lazy edges its entry does not hold. */
function unheldEdges(knot: LazyKnot, entry: LazySccEntry): string[] {
	const held = new Set(entry.lazy_edges);
	return knot.lazy_edges.filter((edge) => !held.has(edge));
}

/** The artifact's summary must be its components' sums, and every sum within the code-pinned freeze. */
export function ceilingProblems(allowlist: LazySccAllowlist): string[] {
	const sums = buildAllowlist(allowlist.components).summary;
	const problems: string[] = [];
	for (const key of ['components', 'members', 'lazy_edges'] as const) {
		if (allowlist.summary?.[key] !== sums[key]) {
			problems.push(
				`summary.${key} = ${String(allowlist.summary?.[key])} but the components hold ${sums[key]} — never hand-edit; regenerate with ${LAZY_SCC_FIX}`,
			);
		}
		if (sums[key] !== LAZY_SCC_CEILING[key]) {
			problems.push(
				`${sums[key]} ${key} ≠ the code-pinned ceiling ${LAZY_SCC_CEILING[key]} (scripts/lib/lazy_scc_allowlist.ts LAZY_SCC_CEILING) — a raise is a reviewed code change; after a shrink, lower it to ${sums[key]}`,
			);
		}
	}
	return problems;
}

/** Structural problems of the artifact itself: thin reasons, a file in two entries. */
export function allowlistProblems(allowlist: LazySccAllowlist): string[] {
	const problems: string[] = [];
	const owner = new Map<string, number>();
	allowlist.components.forEach((entry, at) => {
		const thin = thinReasonProblem(entry.reason, SCC_REASON_MIN_WORDS);
		if (thin !== null) problems.push(`entry ${at} (${entry.members[0]} …): ${thin}`);
		for (const file of entry.members) {
			if (owner.has(file)) problems.push(`${file} is in entries ${owner.get(file)} and ${at}`);
			owner.set(file, at);
		}
	});
	return problems;
}

export interface SccDrift {
	/** Knots outside every entry: new, grown, or merged. */
	regressions: string[];
	/** Entries the measure no longer matches exactly. */
	improvements: string[];
	problems: string[];
}

/** A measured knot no entry holds, or holds without all its lazy edges — or null. */
function knotRegression(knot: LazyKnot, allowlist: LazySccAllowlist): string | null {
	const entry = containing(allowlist, knot.members);
	if (entry === undefined) {
		return `a lazy cycle outside every allowlisted knot (${knot.members.length} files): ${knot.members.join(', ')}`;
	}
	const unheld = unheldEdges(knot, entry);
	if (unheld.length === 0) return null;
	return `${unheld.length} new lazy edge(s) inside the knot at ${entry.members[0]}: ${unheld.join(', ')}`;
}

/** An entry the measure no longer matches exactly (members or lazy edges) — or null. */
function entryImprovement(entry: LazySccEntry, measured: readonly LazyKnot[]): string | null {
	const pieces = measured.filter((knot) =>
		knot.members.every((file) => entry.members.includes(file)),
	);
	const kept = pieces.flatMap((knot) => knot.members).length;
	if (pieces.length !== 1 || kept !== entry.members.length) {
		return `the knot of ${entry.members.length} files at ${entry.members[0]} is now ${pieces.length === 0 ? 'dissolved' : `${pieces.length} piece(s) of ${kept} files`}`;
	}
	const live = new Set(pieces.flatMap((knot) => knot.lazy_edges));
	const gone = entry.lazy_edges.filter((edge) => !live.has(edge)).length;
	return gone === 0 ? null : `the knot at ${entry.members[0]} lost ${gone} lazy edge(s)`;
}

/** Compare the measured knots against the allowlist. */
export function sccDrift(measured: readonly LazyKnot[], allowlist: LazySccAllowlist): SccDrift {
	const regressions = measured
		.map((knot) => knotRegression(knot, allowlist))
		.filter((line): line is string => line !== null);
	const improvements = allowlist.components
		.map((entry) => entryImprovement(entry, measured))
		.filter((line): line is string => line !== null);
	return {
		regressions,
		improvements,
		problems: [...allowlistProblems(allowlist), ...ceilingProblems(allowlist)],
	};
}

export type AllowlistDecision =
	| { write: true; allowlist: LazySccAllowlist }
	| { write: false; refusal: string };

/** The measured knots split by what the previous allowlist holds of them. */
interface Classified {
	/** Held whole, each with its parent's reason. */
	held: LazySccEntry[];
	/** Held, but with lazy edges the parent does not hold. */
	grownEdges: { entry: LazySccEntry; unheld: string[] }[];
	/** In no entry: new, grown, or merged. */
	fresh: LazyKnot[];
}

function classify(before: LazySccAllowlist, measured: readonly LazyKnot[]): Classified {
	const classified: Classified = { held: [], grownEdges: [], fresh: [] };
	for (const knot of measured) {
		const parent = containing(before, knot.members);
		if (parent === undefined) {
			classified.fresh.push(knot);
			continue;
		}
		const entry = { ...knot, reason: parent.reason };
		const unheld = unheldEdges(knot, parent);
		if (unheld.length === 0) classified.held.push(entry);
		else classified.grownEdges.push({ entry, unheld });
	}
	return classified;
}

/** A flagged write's ledger lines (append-only `raises`). */
function raiseLines(classified: Classified, reason: string): string[] {
	return [
		...classified.fresh.map(
			(knot) => `new knot at ${knot.members[0]} (${knot.members.length} files): ${reason}`,
		),
		...classified.grownEdges.map(
			({ entry, unheld }) => `knot at ${entry.members[0]} +${unheld.join(', ')}: ${reason}`,
		),
	];
}

/**
 * THE WRITE DECISION, pure. Each measured knot inherits the reason of the entry that holds
 * it; a knot no entry holds, or a new lazy edge inside a held one, needs `--allow-regression`
 * and a validated `--reason` (ledgered in `raises`). A conflicted previous allowlist refuses
 * outright.
 */
export function allowlistDecision(
	previous: PreviousAllowlist,
	measured: readonly LazyKnot[],
	flags: { allowRegression: boolean; reason: string | null },
): AllowlistDecision {
	if (previous.kind === 'unparseable') {
		return {
			write: false,
			refusal: `REFUSED: ${LAZY_SCC_ALLOWLIST} is unparseable (${previous.error})`,
		};
	}
	const before = previous.kind === 'ok' ? previous.allowlist : buildAllowlist([]);
	const classified = classify(before, measured);
	const grown = classified.fresh.length + classified.grownEdges.length;
	if (grown === 0)
		return { write: true, allowlist: buildAllowlist(classified.held, before.raises) };
	if (!flags.allowRegression) {
		return {
			write: false,
			refusal: `REFUSED: ${classified.fresh.length} new or grown lazy knot(s), ${classified.grownEdges.length} knot(s) with new lazy edges — only shrinks without --allow-regression --reason "<why the knot is irreducible>"`,
		};
	}
	const thin = thinReasonProblem(flags.reason, SCC_REASON_MIN_WORDS);
	if (thin !== null) return { write: false, refusal: `REFUSED: --reason ${thin}` };
	const reason = flags.reason as string;
	const entries = [
		...classified.held,
		...classified.grownEdges.map(({ entry }) => entry),
		...classified.fresh.map((knot) => ({ ...knot, reason })),
	];
	return {
		write: true,
		allowlist: buildAllowlist(entries, [...before.raises, ...raiseLines(classified, reason)]),
	};
}

/** The bank's verdict. */
export function sccVerdict(
	measured: readonly LazyKnot[],
	allowlist: LazySccAllowlist,
): RatchetCheck {
	const drift = sccDrift(measured, allowlist);
	return {
		ratchet: LAZY_SCC_ID,
		baselines: [LAZY_SCC_ALLOWLIST],
		improvements: drift.improvements,
		regressions: [...drift.regressions, ...drift.problems.map((line) => `problem: ${line}`)],
	};
}

export function serializeAllowlist(allowlist: LazySccAllowlist): string {
	return `${JSON.stringify(allowlist, null, '\t')}\n`;
}
