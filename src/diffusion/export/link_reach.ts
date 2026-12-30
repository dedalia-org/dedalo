/**
 * THE LINK REACH OF AN EXPORT WALK (owner ruling 2026-12-30,
 * WC-2026-12-30-link-targets-not-project-scoped, point 4).
 *
 * A link the reader holds always resolves: its target's values are exported
 * whatever PROJECT the target is in, but ONLY for the fields that link shows.
 * This module answers the one question the walk's record key cannot: "the
 * record key refused this record; was it reached through a link that shows
 * what the walk reads there?" (diffusion/resolve/resolver.ts
 * exportCrossingRefusal asks it after the record key, before the display
 * carve-out of WC-2026-11-09-export-relation-display).
 *
 * WHAT "THE LINK SHOWS" IS. The pairs `${section}_${component}` named by the
 * SHOW slot of the link component's own request_config, built for the reader
 * (an implicit config keeps only the children the reader may read):
 * read_floor.ts searchHopShown, the answer a search through the link gets too.
 * A field the link only hides, searches, offers to choose, filters or orders by
 * is not shown. A link raises its children only when the reader holds it on a
 * PROFILE basis (never a rule grant), or when the link before it on the walk
 * shows it — search/component_key.ts raisesChildren, restated for a walk.
 *
 * WHAT STILL BINDS A RECORD REACHED THIS WAY.
 *   - the reader's own dd478 record list (record_scope.ts linkTargetVisible),
 *     for a global admin too: a listed-out record is withheld everywhere. When
 *     the link holds in every other part the answer is LINK_TARGET_WITHHELD —
 *     the walk reads nothing there and exports the opaque `restricted` marker
 *     in the target's place (atoms.ts emitWithheldAtom), never a refusal;
 *   - the Users section and the owner-bound preset sections keep their full
 *     record rule (sql_assembler.ts linkSearchGates), and so do the
 *     Time Machine notes, which ask a section grant of their own;
 *   - a field the link does not show: the full record rule, as before.
 *
 * WHAT IT NEVER TOUCHES. An INVERSE relation (relation_children,
 * relation_index, component_inverse: they follow their own ruling), as the
 * link or as a component read at a target through any link, the parents
 * chain, the dedalo_raw media walk, the media ZIP's per-file authorization and
 * the publication surface — none of them passes a link here. Component grants
 * are not this module's: the walk's component key is asked before it.
 *
 * COST. An export walks many thousands of records. Everything here is kept for
 * the run: one config build per distinct (section, link component), one grant
 * read per distinct pair, one verdict per distinct target record. The dd478
 * list itself is the security cache's (filter_records.ts): no statement per
 * record.
 */

import { TM_NOTES_SECTION_TIPO } from '../../core/concepts/section.ts';
import { getModelByTipo } from '../../core/ontology/resolver.ts';
import { readsComputedLocators } from '../../core/relations/locator_source.ts';
import { linkSearchGates } from '../../core/search/sql_assembler.ts';
import type { Principal } from '../../core/security/permissions.ts';
import {
	profileComponentGrant,
	profileReadPair,
	searchHopShown,
} from '../../core/security/read_floor.ts';
import { linkTargetVisible } from '../../core/security/record_scope.ts';

/**
 * One link on the walk's current path: a relation component read on a record
 * of `sectionTipo`, and the link the walk came through to reach that record
 * (null at the exported record itself).
 */
export interface ExportLink {
	readonly tipo: string;
	readonly sectionTipo: string;
	readonly parent: ExportLink | null;
	/** A step of the DECLARED column path: Gate B asked its grant, and re-asks it. */
	readonly declared: boolean;
}

/** `tipo` read at `sectionTipo`, reached through `parent`. */
export function exportLink(
	parent: ExportLink | null | undefined,
	tipo: string,
	sectionTipo: string,
	declared = false,
): ExportLink {
	return { tipo, sectionTipo, parent: parent ?? null, declared };
}

/** What one run remembers about its links (never module state: request isolation). */
export interface ExportLinkRun {
	/** `${section}\u0000${link}` → the pairs that link shows (null: its config cannot be built). */
	readonly shown: Map<string, Promise<ReadonlySet<string> | null>>;
	/** Same key (+ root flag) → the reader holds the link on a profile basis. */
	readonly held: Map<string, Promise<boolean>>;
	/** Section → its record rule is kept whatever link reaches it. */
	readonly kept: Map<string, Promise<boolean>>;
	/** `${section}:${id}` → the reader's dd478 list admits the record (bounded). */
	readonly visible: Map<string, boolean>;
	readonly visibleLimit: number;
}

export function createExportLinkRun(visibleLimit: number): ExportLinkRun {
	return { shown: new Map(), held: new Map(), kept: new Map(), visible: new Map(), visibleLimit };
}

/** One crossing asked of the link rule. */
interface ExportLinkCrossing {
	readonly link: ExportLink;
	readonly sectionTipo: string;
	readonly sectionId: number | string;
	/** The components the walk reads at the record (frame slots included). */
	readonly reads: readonly string[];
	/**
	 * A DECLARED hop: only the hop component's own shown set counts. Without
	 * it (the fan-out of a column) any link on the path may show the read: a
	 * nested child is read from the map of whichever link declared it.
	 */
	readonly hopOnly: boolean;
}

/** The link holds in every part, and the reader's own dd478 list withholds the record. */
export const LINK_TARGET_WITHHELD = 'withheld';

/**
 * Does the link admit the crossing? The links whose PROFILE grant the answer
 * leans on (the caller records the undeclared ones for the re-check of a
 * finished export); {@link LINK_TARGET_WITHHELD} when the link shows every read
 * and only the reader's dd478 list keeps the record back (the walk exports the
 * `restricted` marker in its place, as the list cell shows it); or null: the
 * full record rule stands.
 */
export async function exportLinkAdmits(
	run: ExportLinkRun,
	principal: Principal,
	crossing: ExportLinkCrossing,
): Promise<readonly ExportLink[] | typeof LINK_TARGET_WITHHELD | null> {
	const { sectionTipo, sectionId } = crossing;
	if (await recordRuleKept(run, sectionTipo)) return null;
	const leaned = await shownEvery(run, principal, crossing);
	if (leaned === null) return null;
	return (await recordVisible(run, principal, sectionTipo, sectionId))
		? [...new Set(leaned)]
		: LINK_TARGET_WITHHELD;
}

/** The links leaned on for EVERY read of the crossing, or null when one is not shown. */
async function shownEvery(
	run: ExportLinkRun,
	principal: Principal,
	crossing: ExportLinkCrossing,
): Promise<ExportLink[] | null> {
	// The bare target (nothing read there yet): the link itself must raise.
	if (crossing.reads.length === 0) return raisedBy(run, principal, crossing.link);
	const leaned: ExportLink[] = [];
	for (const componentTipo of new Set(crossing.reads)) {
		// An inverse relation read at the target keeps its own ruling (module header).
		if (!(await followsStoredLocators(componentTipo))) return null;
		const pair = `${crossing.sectionTipo}_${componentTipo}`;
		const through = await shownBy(run, principal, crossing.link, pair, !crossing.hopOnly);
		if (through === null) return null;
		leaned.push(...through);
	}
	return leaned;
}

/**
 * The links leaned on to show `pair` from `link` — the link itself, or (when
 * `climb`) any link before it on the path; null when none shows it.
 */
async function shownBy(
	run: ExportLinkRun,
	principal: Principal,
	link: ExportLink,
	pair: string,
	climb: boolean,
): Promise<ExportLink[] | null> {
	for (let node: ExportLink | null = link; node !== null; node = climb ? node.parent : null) {
		if ((await shownPairs(run, principal, node))?.has(pair) !== true) continue;
		const leaned = await raisedBy(run, principal, node);
		if (leaned !== null) return leaned;
	}
	return null;
}

/**
 * Does `link` raise its children, and on what: the path before it shows it
 * (nothing more to lean on than that path), else the reader's own profile
 * grant on it. Null: it raises nothing.
 */
async function raisedBy(
	run: ExportLinkRun,
	principal: Principal,
	link: ExportLink,
): Promise<ExportLink[] | null> {
	if (!(await followsStoredLocators(link.tipo))) return null;
	if (link.parent !== null) {
		const pair = `${link.sectionTipo}_${link.tipo}`;
		const through = await shownBy(run, principal, link.parent, pair, true);
		if (through !== null) return through;
	}
	return (await profileHeld(run, principal, link)) ? [link] : null;
}

/**
 * A component that is not an INVERSE relation — the computed ones
 * (relation_children / relation_index) and component_inverse (who points at
 * this record): those are never lifted, as a link or as a field read through one.
 */
async function followsStoredLocators(tipo: string): Promise<boolean> {
	const model = await getModelByTipo(tipo);
	return model !== null && model !== 'component_inverse' && !readsComputedLocators(model);
}

/** The reader's profile (or the superuser) reads the link: the read door's pair at the exported record, the component alone past it. */
function profileHeld(run: ExportLinkRun, principal: Principal, link: ExportLink): Promise<boolean> {
	const isRoot = link.parent === null;
	const key = `${link.sectionTipo}\u0000${link.tipo}\u0000${isRoot ? 'root' : 'hop'}`;
	let held = run.held.get(key);
	if (held === undefined) {
		held = isRoot
			? profileReadPair(principal, link.sectionTipo, link.tipo)
			: profileComponentGrant(principal, link.sectionTipo, link.tipo);
		run.held.set(key, held);
	}
	return held;
}

/** The pairs `link` shows, built once per run. */
function shownPairs(
	run: ExportLinkRun,
	principal: Principal,
	link: ExportLink,
): Promise<ReadonlySet<string> | null> {
	const key = `${link.sectionTipo}\u0000${link.tipo}`;
	let shown = run.shown.get(key);
	if (shown === undefined) {
		shown = buildShownPairs(principal, link);
		run.shown.set(key, shown);
	}
	return shown;
}

/**
 * The pairs of the link's SHOW slot, built for the reader: the same answer a
 * search through the link gets (read_floor.ts searchHopShown). A config that
 * cannot be built shows nothing.
 */
async function buildShownPairs(
	principal: Principal,
	link: ExportLink,
): Promise<ReadonlySet<string> | null> {
	try {
		return await searchHopShown(principal, link.tipo, [link.sectionTipo]);
	} catch {
		// swallow:probe a link whose config cannot be built shows no field: the full record rule stands
		return null;
	}
}

/** Sections whose record rule no link lifts: Users, owner-bound presets, Time Machine notes. */
function recordRuleKept(run: ExportLinkRun, sectionTipo: string): Promise<boolean> {
	let kept = run.kept.get(sectionTipo);
	if (kept === undefined) {
		kept =
			sectionTipo === TM_NOTES_SECTION_TIPO ? Promise.resolve(true) : linkSearchGates(sectionTipo);
		run.kept.set(sectionTipo, kept);
	}
	return kept;
}

/** The reader's dd478 list admits the record — one verdict per record per run. */
async function recordVisible(
	run: ExportLinkRun,
	principal: Principal,
	sectionTipo: string,
	sectionId: number | string,
): Promise<boolean> {
	const key = `${sectionTipo}:${String(sectionId)}`;
	const known = run.visible.get(key);
	if (known !== undefined) return known;
	const visible = await linkTargetVisible(principal, sectionTipo, sectionId);
	if (run.visible.size >= run.visibleLimit) {
		const oldest = run.visible.keys().next();
		if (oldest.done !== true) run.visible.delete(oldest.value);
	}
	run.visible.set(key, visible);
	return visible;
}
