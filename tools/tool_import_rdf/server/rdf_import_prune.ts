/**
 * tool_import_rdf — PRUNING a plan before anything is fetched or written:
 *
 *   - `withoutKey`: the ops without some records and everything that reaches
 *     them (a linked term dropped as "not fetched", a record whose link the
 *     ontology maps off target).
 *   - `pruneOffTarget`: THE TARGET CHECK. A `link` (or an `intermediate`, whose
 *     record is linked too) puts a locator into section S in component C of a
 *     record. When S is not one of C's target sections, the insert door would
 *     refuse it (`relation.insert_refused`, off_target — relations/save.ts) —
 *     AFTER the term was looked up, fetched and created. It is asked here first,
 *     with the insert door's OWN resolution (picker_constraint.ts
 *     `resolveCallerTargets` + `isTargetAllowed`, never a second copy), and the
 *     op is skipped with the reason the operator can act on: the external
 *     ontology node maps a section the component does not target. The record it
 *     would have linked is not created either when no other (valid) link
 *     reaches it — it would be an orphan no later run could find — nor any record
 *     only IT led to (RDA-743), and every op that depends on them is skipped too.
 *
 * Called by the run (rdf_import_run.ts) before any linked term is looked up or
 * fetched, and by the executor before its transaction (a plan handed to it
 * directly is held to the same check). Nothing here writes, and nothing is
 * module state: the target memo is the call's own.
 */

import {
	isTargetAllowed,
	resolveCallerTargets,
} from '../../../src/core/relations/picker_constraint.ts';
import type {
	RdfFindOrCreateOp,
	RdfImportOp,
	RdfIntermediateOp,
	RdfLinkOp,
	RecordRef,
} from './rdf_import_plan.ts';

/** The refusal an off-target link would meet at the insert door. */
export const OFF_TARGET_CODE = 'relation.insert_refused';

/** One op the prune skipped: the component it addressed, why, and the refusal it stands for. */
export interface PrunedSkip {
	component_tipo: string;
	reason: string;
	code: string;
}

/** The skip of an op that names a record that failed (or will never be bound). */
export function dependsOn(key: string): string {
	return `depends on ${key}, which failed`;
}

/**
 * The ops without the records `keys` and everything that reaches them: ops on
 * them, links to them, intermediates under them (and, in turn, what reaches
 * those) — and the INTERMEDIATE that only leads to one of them (see
 * {@link deadIntermediates}) — and every record only THEY led to
 * ({@link orphansOf}). `linkedBy` is the list whose links say what was reached:
 * the caller's, when it already took refused links out of `ops`. One pass
 * suffices — a key is always emitted before any op names it.
 */
export function withoutKey(
	ops: readonly RdfImportOp[],
	keys: string | Iterable<string>,
	linkedBy: readonly RdfImportOp[] = ops,
): { kept: RdfImportOp[]; removed: RdfImportOp[]; dead: ReadonlySet<string> } {
	const dropped = new Set(typeof keys === 'string' ? [keys] : keys);
	const unfindable = new Set([...dropped, ...deadIntermediates(ops, dropped)]);
	const dead = new Set([...unfindable, ...orphansOf(linkedBy, ops, unfindable)]);
	const kept: RdfImportOp[] = [];
	const removed: RdfImportOp[] = [];
	for (const op of ops) {
		if (!reaches(op, dead)) {
			kept.push(op);
			continue;
		}
		removed.push(op);
		if (op.op === 'intermediate') dead.add(op.key);
	}
	return { kept, removed, dead };
}

/**
 * The records the caller led to before and no longer does (RDA-743): a region
 * described inside a mint that is not imported would be created with no record
 * pointing to it. A root of its own is a record no link named in the first place,
 * and one the ops are written ON but do not emit: a fetched linked term, whose
 * find_or_create is in the list that asked for it (RDA-931).
 */
function orphansOf(
	linkedBy: readonly RdfImportOp[],
	ops: readonly RdfImportOp[],
	dead: ReadonlySet<string>,
): string[] {
	const inbound = inboundLinks(linkedBy);
	const emitted = new Set(keysOf(linkedBy));
	const unlinked = [...emitted].filter((key) => !inbound.has(key));
	const outside = [...inbound.values()].flat().filter((key) => !emitted.has(key));
	const now = reachedKeys(ops, [CALLER_KEY, ...unlinked, ...outside], dead);
	return [...emitted].filter((key) => !now.has(key) && !dead.has(key));
}

/** The records the ops emit. */
function keysOf(ops: readonly RdfImportOp[]): string[] {
	return ops.flatMap((op) => identityOf(op)?.key ?? []);
}

/** The records a chain of links from `roots` reaches, through no dead one. */
function reachedKeys(
	ops: readonly RdfImportOp[],
	roots: readonly string[],
	dead: ReadonlySet<string>,
): Set<string> {
	const children = linkedFrom(
		ops,
		(parent) => parent,
		(_, child) => child,
	);
	const reached = new Set<string>();
	const next = [...roots];
	for (let key = next.pop(); key !== undefined; key = next.pop()) {
		if (reached.has(key) || dead.has(key)) continue;
		reached.add(key);
		next.push(...(children.get(key) ?? []));
	}
	return reached;
}

/** The caller in {@link inboundLinks} (no record key is empty). */
export const CALLER_KEY = '';

/** Each record → the records that link it ({@link CALLER_KEY}: the caller does). */
export function inboundLinks(ops: readonly RdfImportOp[]): Map<string, string[]> {
	return linkedFrom(
		ops,
		(_, child) => child,
		(parent) => parent,
	);
}

/** The links of `ops`, grouped by one end of each. */
function linkedFrom(
	ops: readonly RdfImportOp[],
	by: (parent: string, child: string) => string,
	value: (parent: string, child: string) => string,
): Map<string, string[]> {
	const groups = new Map<string, string[]>();
	for (const op of ops) {
		const child = isEdge(op) ? linkedKey(op) : null;
		if (child === null) continue;
		const parent = keyOf((op as EdgeOp).target);
		const name = by(parent, child);
		const group = groups.get(name);
		if (group === undefined) groups.set(name, [value(parent, child)]);
		else group.push(value(parent, child));
	}
	return groups;
}

/** The record an edge leads to; null when it leads back to the caller. */
function linkedKey(op: EdgeOp): string | null {
	if (op.op === 'intermediate') return op.key;
	return op.to.kind === 'caller' ? null : op.to.key;
}

function keyOf(ref: RecordRef): string {
	return ref.kind === 'caller' ? CALLER_KEY : ref.key;
}

/** A record an op emits: its key and the identifier it is found by. */
function identityOf(op: RdfImportOp): { key: string; identifier: string } | null {
	if (op.op !== 'find_or_create' && op.op !== 'intermediate') return null;
	return { key: op.key, identifier: op.match_value };
}

/**
 * The INTERMEDIATES that die with a dead record. An intermediate (creators →
 * person → URI) is found again ONLY through its path to the resource it is
 * pinned to; when that resource's record is dropped, the intermediate would be
 * created EMPTY, linked from the caller, and never found by the next run, which
 * would create another. So an intermediate that links (or nests) a dead record
 * of ITS OWN identifier dies too, and so, in turn, does one above it. Children
 * are emitted after their parent, so one backward pass reaches the top.
 */
function deadIntermediates(ops: readonly RdfImportOp[], dead: ReadonlySet<string>): Set<string> {
	const { identifiers, pins } = identitiesOf(ops);
	const killed = new Set<string>();
	for (const op of [...ops].reverse()) {
		const edge = childEdge(op);
		if (edge === null || !(dead.has(edge.child) || killed.has(edge.child))) continue;
		if (pinnedTo(pins, edge.parent, identifiers.get(edge.child))) killed.add(edge.parent);
	}
	return killed;
}

/** Every emitted record's identifier, and every intermediate's pin (its resource's identifier). */
function identitiesOf(ops: readonly RdfImportOp[]): {
	identifiers: Map<string, string>;
	pins: Map<string, string>;
} {
	const identifiers = new Map<string, string>();
	const pins = new Map<string, string>();
	for (const op of ops) {
		const identity = identityOf(op);
		if (identity !== null) identifiers.set(identity.key, identity.identifier);
		if (op.op === 'intermediate') pins.set(op.key, op.match_value);
	}
	return { identifiers, pins };
}

/** The record an op hangs under another one: a link's target, a nested intermediate's. */
function childEdge(op: RdfImportOp): { parent: string; child: string } | null {
	if (op.op !== 'link' && op.op !== 'intermediate') return null;
	const child = op.op === 'link' ? op.to : refOf(op.key);
	if (op.target.kind !== 'found_or_created' || child.kind !== 'found_or_created') return null;
	return { parent: op.target.key, child: child.key };
}

function refOf(key: string): RecordRef {
	return { kind: 'found_or_created', key };
}

/** Is `key` an intermediate pinned to `identifier`? */
function pinnedTo(
	pins: ReadonlyMap<string, string>,
	key: string,
	identifier: string | undefined,
): boolean {
	return identifier !== undefined && pins.get(key) === identifier;
}

/** Does `op` emit a dead record, or name one? */
function reaches(op: RdfImportOp, dead: ReadonlySet<string>): boolean {
	const own = identityOf(op);
	if (own !== null && dead.has(own.key)) return true;
	if (op.op === 'find_or_create') return false;
	return refsOf(op).some((ref) => ref.kind === 'found_or_created' && dead.has(ref.key));
}

function refsOf(op: Exclude<RdfImportOp, RdfFindOrCreateOp>): RecordRef[] {
	return op.op === 'link' ? [op.target, op.to] : [op.target];
}

// ---------------------------------------------------------------------------
// The target check
// ---------------------------------------------------------------------------

/** An op that puts a locator into a relation component. */
type EdgeOp = RdfLinkOp | RdfIntermediateOp;

/** The call's memo: `${component}|${host}` → C's target sections. */
type TargetMemo = Map<string, readonly string[]>;

function isEdge(op: RdfImportOp): op is EdgeOp {
	return op.op === 'link' || op.op === 'intermediate';
}

/** The section the locator points into: the linked record's, or the intermediate's own. */
function linkedSection(op: EdgeOp): string {
	return op.op === 'link' ? op.to_section_tipo : op.intermediate_section_tipo;
}

/** The section of the record holding the component: the caller's, else the plan's. */
export function hostSection(
	ref: RecordRef,
	op: { readonly section_tipo: string },
	callerSection: string,
): string {
	return ref.kind === 'caller' ? callerSection : op.section_tipo;
}

async function targetsOf(op: EdgeOp, host: string, memo: TargetMemo): Promise<readonly string[]> {
	const name = `${op.component_tipo}|${host}`;
	const known = memo.get(name);
	if (known !== undefined) return known;
	const targets = await resolveCallerTargets(op.component_tipo, host);
	memo.set(name, targets);
	return targets;
}

/** The ontology node that MAPS the linked section: the class of the term, else the property. */
function mappedBy(op: EdgeOp, classes: ReadonlyMap<string, string>): string {
	if (op.op === 'link' && op.to.kind === 'found_or_created') {
		return classes.get(op.to.key) ?? op.ontology_tipo;
	}
	return op.ontology_tipo;
}

/** Why `op` links a section its component does not target, or null. */
async function offTargetReason(
	op: EdgeOp,
	callerSection: string,
	classes: ReadonlyMap<string, string>,
	memo: TargetMemo,
): Promise<string | null> {
	const section = linkedSection(op);
	const targets = await targetsOf(op, hostSection(op.target, op, callerSection), memo);
	if (await isTargetAllowed(targets, section)) return null;
	return (
		`ontology ${mappedBy(op, classes)} maps ${section}, but ${op.component_tipo} ` +
		`targets ${targets.join(', ')} — fix the ontology node`
	);
}

/** find_or_create key → its class tipo (the node that maps the term's section). */
function classesOf(ops: readonly RdfImportOp[]): Map<string, string> {
	const classes = new Map<string, string>();
	for (const op of ops) {
		if (op.op === 'find_or_create') classes.set(op.key, op.class_tipo);
	}
	return classes;
}

/** Every off-target edge of `ops`, with its reason. */
async function offTargetEdges(
	ops: readonly RdfImportOp[],
	callerSection: string,
): Promise<Map<EdgeOp, string>> {
	const classes = classesOf(ops);
	const memo: TargetMemo = new Map();
	const verdicts = new Map<EdgeOp, string>();
	for (const op of ops) {
		if (!isEdge(op)) continue;
		const reason = await offTargetReason(op, callerSection, classes, memo);
		if (reason !== null) verdicts.set(op, reason);
	}
	return verdicts;
}

/** A refused op, mapped to the reason the operator is told. */
export type PruneVerdicts = ReadonlyMap<RdfImportOp, string>;

/**
 * The records that die with their refused ops: a refused intermediate or term
 * (the record itself is refused), and a term this list emits that NO
 * unrefused link reaches (a term linked validly elsewhere is still bound; only
 * the bad link goes).
 */
function deadKeys(ops: readonly RdfImportOp[], verdicts: PruneVerdicts): Set<string> {
	const dead = new Set(
		ops.flatMap((op) => {
			const own = verdicts.has(op) ? identityOf(op) : null;
			return own === null ? [] : [own.key];
		}),
	);
	const { offLinked, onLinked } = linkedKeys(ops, verdicts);
	const emitted = new Set(ops.filter((op) => op.op === 'find_or_create').map((op) => op.key));
	for (const key of offLinked) {
		if (emitted.has(key) && !onLinked.has(key)) dead.add(key);
	}
	return dead;
}

/** The records links reach: through an off-target link, through an on-target one. */
function linkedKeys(
	ops: readonly RdfImportOp[],
	verdicts: PruneVerdicts,
): { offLinked: Set<string>; onLinked: Set<string> } {
	const offLinked = new Set<string>();
	const onLinked = new Set<string>();
	for (const op of ops) {
		if (op.op !== 'link' || op.to.kind !== 'found_or_created') continue;
		(verdicts.has(op) ? offLinked : onLinked).add(op.to.key);
	}
	return { offLinked, onLinked };
}

/** The record `op` depends on: the first dead record it names, else its own. */
function blamedKey(op: Exclude<RdfImportOp, RdfFindOrCreateOp>, dead: ReadonlySet<string>): string {
	const refs = op.op === 'link' ? [op.target, op.to] : [op.target];
	for (const ref of refs) {
		if (ref.kind === 'found_or_created' && dead.has(ref.key)) return ref.key;
	}
	return op.op === 'intermediate' ? op.key : refKey(op.target);
}

function refKey(ref: RecordRef): string {
	return ref.kind === 'caller' ? 'caller' : ref.key;
}

/** The skip of every removed op but a dead term's own find_or_create (its link says why). */
function dependentSkips(
	removed: readonly RdfImportOp[],
	dead: ReadonlySet<string>,
	code: string,
): PrunedSkip[] {
	const skips: PrunedSkip[] = [];
	for (const op of removed) {
		if (op.op === 'find_or_create') continue;
		const reason = dependsOn(blamedKey(op, dead));
		skips.push({ component_tipo: op.component_tipo ?? '', reason, code });
	}
	return skips;
}

/** The component a refused op addressed (a term's: its identifier). */
function prunedComponent(op: RdfImportOp): string {
	return op.op === 'find_or_create' ? op.match_component_tipo : (op.component_tipo ?? '');
}

/**
 * The ops without every op `verdicts` refuses (each skipped with its reason
 * and `code`), and the records only those ops reached or emitted — never
 * looked up, fetched or created — with every op on them, each skipped as
 * depending on it. The one pruning tail of every pre-write check.
 */
export function pruneByVerdicts(
	ops: readonly RdfImportOp[],
	verdicts: PruneVerdicts,
	code: string,
): { ops: RdfImportOp[]; skipped: PrunedSkip[] } {
	if (verdicts.size === 0) return { ops: [...ops], skipped: [] };
	const skipped: PrunedSkip[] = [...verdicts].map(([op, reason]) => ({
		component_tipo: prunedComponent(op),
		reason,
		code,
	}));
	const live = ops.filter((op) => !verdicts.has(op));
	const { kept, removed, dead } = withoutKey(live, deadKeys(ops, verdicts), ops);
	return { ops: kept, skipped: [...skipped, ...dependentSkips(removed, dead, code)] };
}

/**
 * The ops with every off-target edge removed (skipped with the ontology's
 * reason), and the records only those edges reached — their find_or_create
 * never looked up, fetched or created — with every op on them, each skipped
 * as depending on it.
 */
export async function pruneOffTarget(
	ops: readonly RdfImportOp[],
	callerSection: string,
): Promise<{ ops: RdfImportOp[]; skipped: PrunedSkip[] }> {
	return pruneByVerdicts(ops, await offTargetEdges(ops, callerSection), OFF_TARGET_CODE);
}
