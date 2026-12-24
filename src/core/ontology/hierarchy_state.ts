import { isObjectLike } from '../concepts/guards.ts';
/**
 * HIERARCHY STATE — the single source of truth for "is this hierarchy usable?",
 * and the single writer that makes it so.
 *
 * WHY THIS EXISTS. The PHP-inherited design had THREE writers, each establishing a
 * DIFFERENT subset of the same invariant, and none of them checking the end state:
 *
 *   - tool_hierarchy "Generate" → provisioned the ontology and MINTED a new root term,
 *     skipping that step whenever the hierarchy45 locator was merely PRESENT;
 *   - the installer's activation → set the flags and LINKED a hard-coded `<tld>1`/1;
 *   - the ontology-main writer → its own literal locators.
 *
 * The seed ships a preset hierarchy45 locator on 158 of 269 hierarchy records, pointing
 * at `<tld>1`/1 — a record that does not exist until that tld's thesaurus is imported.
 * So "is the locator set?" answered YES while the target did not exist: the root term
 * was never created, the tree had nothing to hang children on, and the hierarchy could
 * not be activated at all (live: Albania, 2026-07-14). The same class of bug hid in the
 * model root, which PHP pinned to the literal `<tld>2`/2 — an id that exists in almost
 * no install.
 *
 * THE RULE THAT REPLACES ALL OF IT: never ask whether a locator is set; ask whether its
 * TARGET RECORD EXISTS. A dangling locator is treated as ABSENT, which repairs every one
 * of those 158 seed presets without touching the seed. And never hard-code a record id —
 * resolve the root, or create it.
 *
 * THE INVARIANT (what `inspect` checks and `ensure` converges to):
 *   registry      the hierarchy1 record exists
 *   tld           hierarchy6 is a safe tld
 *   typology      hierarchy9 names a typology (>= 1) — provisioning refuses without it
 *   source        hierarchy109 names a real section — the template the virtual sections
 *                 clone. DEFAULTED to hierarchy20 (thesaurus) when unset, never
 *                 OVERWRITTEN: it is the operator's "Real section tipo", and a hierarchy
 *                 built on another section is legitimate
 *   active        hierarchy4 → dd64/1, with a FULL locator (a bare one — no
 *                 from_component_tipo — is invisible to the jsonb @> containment behind
 *                 every portal's target_sections)
 *   thesaurus     hierarchy125 → dd64/1|2
 *   ontology      dd_ontology has `<tld>0|1|2`, and matrix_ontology has the two `<tld>0`
 *                 node records
 *   targets       hierarchy53 (terms section) and hierarchy58 (model section) each name a
 *                 real section — DEFAULTED to `<tld>1`/`<tld>2` when unset, never
 *                 OVERWRITTEN: like hierarchy109 they are operator data, and a hierarchy
 *                 may legitimately pair foreign sections (live: 'WW' pairs hierarchy53
 *                 `mht72` with hierarchy58 `ww2`)
 *   root_term     hierarchy45 → an EXISTING record in `<tld>1`
 *   root_model    hierarchy59 → an EXISTING record in `<tld>2` (a root-only
 *                 hierarchy with hierarchy58 unset has none: no model section)
 *
 * A root the engine creates is NAMED after the hierarchy (hierarchy5, all languages) —
 * it is the node the whole tree descends from, and an empty one at the top of the tree is
 * alarming and useless. The term component is resolved from the target section's
 * `section_map` (`hierarchy52`: `{thesaurus:{term:'hierarchy25', …}}`), never hard-coded:
 * a hierarchy on a non-hierarchy20 section names a different component. Fill-only — an
 * existing term (imported, or operator-edited) is never overwritten.
 *
 * `ensure` is idempotent: run it twice, get the same DB. `rebuild` = teardown + ensure,
 * and the teardown is ontology-only — the TERMS in `<tld>1` are never touched.
 *
 * THE TWO HIERARCHY KINDS (HIER-REBUILD, owner 2026-11-10;
 * WC-2026-11-10-hierarchy-rebuild-ownership). Case 1 PROVISIONED: the hierarchy
 * owns `<tld>0/1/2`, `<tld>1`/`<tld>2` virtuals of one real section outside the
 * tld (usually hierarchy20). Case 2 ROOT-ONLY: the hierarchy points at a defined
 * section (hierarchy53 outside its own `<tld>1`/`<tld>2`, or a stored `<tld>1`
 * that is not a provisioned virtual) and NEVER provisions `<tld>0/1/2`. ONE
 * classification, read from STORED structure (dd_ontology) — never from the
 * editable hierarchy109/hierarchy53 literals alone — decides both doors:
 * `ensure` provisions only case 1, and `rebuild` (force, FROM SCRATCH: every
 * node of the tld, every `<tld>0` record, the ontology35 row) runs only for an
 * OWNED case 1 hierarchy (classifyHierarchyRebuild), validated before the first
 * delete, teardown + provision in ONE transaction. A refusal is
 * `ontology.teardown_refused` with a `reason` (teardown_scope.ts).
 *
 * SINGLE WRITER: nothing outside this module may call generateVirtualSection or write a
 * root-term locator. Guarded by test/unit/hierarchy_single_writer_tripwire.test.ts.
 */

import { compareLocators } from '../concepts/locator.ts';
import { lockOntologyProjection } from '../db/dd_ontology.ts';
import { assertMatrixTable, MATRIX_TABLE_ALLOWLIST } from '../db/matrix.ts';
import { counterTableFor, updateMatrixKeyData } from '../db/matrix_write.ts';
import {
	isInTransaction,
	sql,
	withSavepointIfInTransaction,
	withTransaction,
} from '../db/postgres.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { type ReconcileDefinition, unjudgedUnits } from '../reconcile/registry.ts';
import { getParentTipo } from '../relations/children.ts';
import { applyAddNewElement } from '../relations/save.ts';
import { saveComponentData } from '../section/record/save_component.ts';
import {
	getSectionPermissions,
	type Principal,
	resolvePrincipal,
} from '../security/permissions.ts';
import { type BoundRows, rowScopeFor } from '../security/record_scope.ts';
import { SUPERUSER_ID } from '../security/superuser.ts';
import { authorizeRecordAccess } from '../security/write_door.ts';
import { requireReconcileActor } from './apply_actor.ts';
import { clearOntologyDerivedCaches } from './cache_invalidation.ts';
import { loggedFailureSentence } from './failure_sentence.ts';
import { generateVirtualSection } from './hierarchy_provision.ts';
import { deleteOwnedHierarchyOntology } from './ontology_delete.ts';
import {
	HIERARCHY_ACTIVE,
	HIERARCHY_ACTIVE_IN_THESAURUS,
	HIERARCHY_GENERAL_TERM,
	HIERARCHY_GENERAL_TERM_MODEL,
	HIERARCHY_SOURCE_REAL_SECTION,
	HIERARCHY_TARGET_SECTION,
	HIERARCHY_TARGET_SECTION_MODEL,
	HIERARCHY_TERM,
	HIERARCHY_TLD,
	HIERARCHY_TYPOLOGY,
	hierarchyTldEqualsSql,
	ONTOLOGY_MAIN_SECTION,
	RELATION_TYPE_CHILDREN,
	RELATION_TYPE_LINK,
	SI_NO_NO,
	SI_NO_YES,
	THESAURUS_SECTION,
	YES_NO_SECTION,
} from './ontology_tipos.ts';
import { getOntologyMainFromTld } from './ontology_write.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
	getSectionRealTipo,
	runtimeModelOfStored,
} from './resolver.ts';
import { getSectionMapFirstTipo } from './section_map.ts';
import {
	anotherRegistryRowDeclaresTld,
	isProtectedTld,
	isTeardownRefusal,
	type TeardownRefusalReason,
	teardownRefused,
} from './teardown_scope.ts';
import { getTldFromTipo, hierarchyTld } from './tld.ts';

/** The hierarchy registry section + its table. */
export const HIERARCHY_SECTION = 'hierarchy1';
const HIERARCHY_MAIN_TABLE = 'matrix_hierarchy_main';

export type HierarchyCheckId =
	| 'registry'
	| 'tld'
	| 'typology'
	| 'source'
	| 'active'
	| 'thesaurus'
	| 'ontology'
	| 'targets'
	| 'root_term'
	| 'root_model';

export interface HierarchyCheck {
	id: HierarchyCheckId;
	/** Short human label — the client renders these as the status checklist. */
	label: string;
	ok: boolean;
	/** What is actually there (or what is missing). Shown next to a failed check. */
	detail: string;
}

export interface HierarchyState {
	section_id: number;
	tld: string | null;
	typology: number | null;
	/** Every check passed → the hierarchy is browsable in the thesaurus. */
	usable: boolean;
	checks: HierarchyCheck[];
}

export interface EnsureOptions {
	/** Flag the hierarchy active (hierarchy4 → YES). Default true — that is the point. */
	activate?: boolean;
	/** hierarchy125. Default: keep the stored value, else true. */
	activeInThesaurus?: boolean;
	/**
	 * THE IMPORT FALLBACK (owner ruling 2026-12-07, TODO-100;
	 * WC-2026-12-07-hierarchy-import-root-section-id-1). When a root key has no valid
	 * locator and its section holds SEVERAL records without a parent, link record 1 of
	 * that section — but only when it exists and has no parent itself — and report a
	 * warning instead of refusing. Imported thesauri (toponymies) carry the country at
	 * section_id 1, and the model root at `<tld>2/1`. Only the hierarchy import passes
	 * it; repair and drift-apply keep the plain root link rule (the operator chooses).
	 */
	ambiguousRootFallback?: 'section_id_1';
	/**
	 * THE CALLER A DOOR ADMITS (SEC7-022, RDA-244): their right to run ensure is
	 * judged on the registry row this run LOCKED (judgeRepair) — a refusal is
	 * `perm.denied` before any write. Unset = an engine caller (installer, drift apply).
	 */
	admit?: Principal;
}

export interface EnsureResult {
	/** Did the hierarchy end up usable? (An INTERNAL outcome, never a wire body.) */
	ok: boolean;
	msg: string;
	errors: string[];
	/** The state AFTER the writes — what the client re-renders its checklist from. */
	state: HierarchyState;
	/** What ensure actually had to change (empty on a no-op re-run). */
	applied: string[];
	/**
	 * What ensure did that the operator should REVIEW — non-fatal (the import
	 * fallback's ambiguous-root link). Empty when there is nothing to review.
	 */
	warnings: string[];
}

/* ------------------------------------------------------------------ reads */

export interface RegistryRow {
	relation: Record<string, Record<string, unknown>[]> | null;
	string: Record<string, { value?: unknown }[]> | null;
}

async function readRegistry(sectionId: number): Promise<RegistryRow | null> {
	const rows = (await sql.unsafe(
		`SELECT relation, string FROM "${HIERARCHY_MAIN_TABLE}"
		 WHERE section_tipo = $1 AND section_id = $2`,
		[HIERARCHY_SECTION, sectionId],
	)) as RegistryRow[];
	return rows[0] ?? null;
}

const literal = (row: RegistryRow | null, tipo: string): string =>
	String(row?.string?.[tipo]?.[0]?.value ?? '');

const locator = (row: RegistryRow | null, tipo: string): Record<string, unknown> | null =>
	row?.relation?.[tipo]?.[0] ?? null;

/** EVERY stored locator of a relation key (a root key may hold several — OX4-03). */
const locators = (row: RegistryRow | null, tipo: string): Record<string, unknown>[] => {
	const items = row?.relation?.[tipo];
	return Array.isArray(items) ? items.filter(isObjectLike) : [];
};

/**
 * THE SECTIONS THIS HIERARCHY DECLARES — hierarchy53 (terms) and hierarchy58
 * (model), with the `<tld>1`/`<tld>2` convention as the FALLBACK when unset.
 *
 * One resolver, because there used to be none: the `targets` check read the
 * registry (correctly — those are operator data), and then every OTHER consumer
 * re-derived `${tld}1`/`${tld}2` from the TLD name and ignored what the row
 * said. On a hierarchy that pairs foreign sections the two answers disagree,
 * and the tld-derived one is simply wrong: live, 'WW' declares hierarchy53
 * `mht72`, so its perfectly good root term reported `points at mht72/…` — the
 * check announcing the correct value as the defect — and `ensure` would then
 * mint a SECOND root inside `ww1`, a section the operator never pointed at.
 *
 * The fallback is the documented law, not a guess: unset MEANS the convention
 * (`ensureTargetSectionDefaults` writes exactly this pair, fill-only), so on the
 * overwhelming majority of hierarchies — every one that never repointed a
 * target — this returns precisely what the old derivation returned.
 */
function declaredTargets(row: RegistryRow | null, tld: string): { terms: string; model: string } {
	const terms = literal(row, HIERARCHY_TARGET_SECTION);
	const model = literal(row, HIERARCHY_TARGET_SECTION_MODEL);
	return {
		terms: terms === '' ? `${tld}1` : terms,
		model: model === '' ? `${tld}2` : model,
	};
}

/**
 * WHOSE VIEW A RECORD PROBE ANSWERS FOR (RCY-222). hierarchy53/58 may declare ANY
 * section, so "does S hold records / does S/k exist / which record of S has no
 * parent" is an existence oracle on S unless it is asked inside the asker's own
 * scope. A probe builds its candidate rows as a bound SELECT and lets the view
 * narrow them: {@link SYSTEM_VIEW} keeps every row (the system's own converge,
 * an own provisioned section); a principal's view is security/record_scope
 * `rowScopeFor` — the section read grant + projects + record ACL, the list's
 * rule, never a second one (a global admin passes unscoped through it).
 */
export type ProbeView = (rows: BoundRows) => Promise<BoundRows>;

/** Every row: the system, or a section this hierarchy owns. */
const SYSTEM_VIEW: ProbeView = async (rows) => rows;

/** The rows of `sectionTipo` in `table` matching `where` ($1 = the section), narrowed by `view`. */
async function viewedRows(
	view: ProbeView,
	table: string,
	sectionTipo: string,
	where: string,
	params: readonly unknown[],
): Promise<BoundRows> {
	return view({
		sql: `SELECT section_tipo, section_id FROM "${table}" WHERE section_tipo = $1${where}`,
		params: [sectionTipo, ...params],
	});
}

/** Does any row of the bound set exist? */
async function anyViewedRow(scoped: BoundRows): Promise<boolean> {
	const rows = (await sql.unsafe(
		`SELECT 1 FROM (${scoped.sql}) AS probe LIMIT 1`,
		scoped.params as (string | number)[],
	)) as unknown[];
	return rows.length > 0;
}

/** Does a record exist (in `view`)? The question the old code never asked. */
async function recordExists(
	sectionTipo: string,
	sectionId: number,
	view: ProbeView = SYSTEM_VIEW,
): Promise<boolean> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) return false;
	return anyViewedRow(
		await viewedRows(view, table, sectionTipo, ' AND section_id = $2', [sectionId]),
	);
}

/** Does the section hold any record at all (in `view`)? */
async function sectionHasRecords(
	sectionTipo: string,
	view: ProbeView = SYSTEM_VIEW,
): Promise<boolean> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) return false;
	return anyViewedRow(await viewedRows(view, table, sectionTipo, '', []));
}

/**
 * The bound "has no parent" predicate of a section's rows. "Parent" is the
 * section's component_relation_parent (hierarchy36 on a hierarchy20-based
 * section): a record whose key holds no locator is parentless. A section without
 * a parent component has no tree, so every record is. `next` = the first free
 * placeholder number.
 */
async function parentlessWhere(
	sectionTipo: string,
	next: number,
): Promise<{ where: string; params: unknown[] }> {
	const parentTipo = await getParentTipo(sectionTipo);
	if (parentTipo === null) return { where: '', params: [] };
	const column = getColumnNameByModel('component_relation_parent') ?? 'relation';
	return {
		where: ` AND NOT COALESCE("${column}"->$${next} @> '[{}]'::jsonb, false)`,
		params: [parentTipo],
	};
}

/** Up to `limit` records of a section (in `view`) that have NO parent — the root candidates. */
async function parentlessRecordIds(
	sectionTipo: string,
	limit: number,
	view: ProbeView = SYSTEM_VIEW,
): Promise<number[]> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) return [];
	const parentless = await parentlessWhere(sectionTipo, 2);
	const scoped = await viewedRows(view, table, sectionTipo, parentless.where, parentless.params);
	const rows = (await sql.unsafe(
		`SELECT section_id FROM (${scoped.sql}) AS probe ORDER BY section_id LIMIT ${Math.trunc(limit)}`,
		scoped.params as (string | number)[],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

/**
 * THE ROOT LINK RULE (T2 OX4-02, owner Q7 (b) 2026-11-19;
 * WC-2026-11-22-hierarchy-root-link-rule) — which record a missing or dangling
 * general-term link should point at:
 *   empty      the section holds no record → the root is CREATED;
 *   one        exactly one record has no parent → that record IS the root;
 *   ambiguous  several parentless records, or none (every record has a parent:
 *              a cycle, or a root that is itself a child) → NOTHING is written;
 *              the state check reports "root ambiguous" and the operator chooses.
 * The old rule linked the LOWEST section_id — an imported child as easily as
 * the root (Dédalo ids carry no tree meaning). Never a guess — with ONE
 * owner-ruled exception, the IMPORT's (EnsureOptions.ambiguousRootFallback,
 * WC-2026-12-07-hierarchy-import-root-section-id-1): 'several' links record 1
 * when it is one of the parentless records, and warns.
 */
type RootPick =
	| { kind: 'empty' }
	| { kind: 'one'; sectionId: number }
	| { kind: 'ambiguous'; parentless: 'several' | 'none' };

/**
 * The advisory-lock class (int4) of the per-TARGET-SECTION root-link lock: the
 * key is (class, hashtext(section tipo)). See {@link lockRootLink}.
 */
export const HIERARCHY_ROOT_LINK_LOCK_CLASS = 17580006;

/**
 * Serialize the root link rule's check-then-mint on the TARGET section (RCD-46
 * review): the registry row lock orders two ensures of ONE registry record, but
 * two records may declare the same target (a doubled registry, a foreign
 * pairing — see isOwnProvisionedSection), and an ordinary New-button create may
 * be in flight there. Taken inside the ensure's transaction, BEFORE
 * pickRootRecord, in this order:
 *   1. the advisory lock (HIERARCHY_ROOT_LINK_LOCK_CLASS, target) — every ensure
 *      of the section, whatever registry record, waits for the one holding it
 *      (also when the section has no counter row yet);
 *   2. the section's counter row FOR UPDATE — the allocator holds it from a
 *      create's insert to its COMMIT, so an in-flight create commits first and
 *      pickRootRecord's next statement sees its record ('one': linked, not a
 *      second mint).
 * Residual (documented): the FIRST create ever in a section (no counter row to
 * wait on) racing an ensure can still leave two parentless records.
 */
async function lockRootLink(targetSectionTipo: string): Promise<void> {
	if (!isInTransaction()) {
		throw new DedaloError('internal.invariant', {
			message:
				'lockRootLink: called outside a transaction; the lock would be ineffective (call inside withTransaction)',
			coordinates: { section_tipo: targetSectionTipo },
		});
	}
	await sql.unsafe('SELECT pg_advisory_xact_lock($1::int, hashtext($2))', [
		HIERARCHY_ROOT_LINK_LOCK_CLASS,
		targetSectionTipo,
	]);
	const table = await getMatrixTableFromTipo(targetSectionTipo);
	if (table === null) return;
	await sql.unsafe(`SELECT 1 FROM ${counterTableFor(table)} WHERE tipo = $1 FOR UPDATE`, [
		targetSectionTipo,
	]);
}

async function pickRootRecord(sectionTipo: string): Promise<RootPick> {
	if (!(await sectionHasRecords(sectionTipo))) return { kind: 'empty' };
	const ids = await parentlessRecordIds(sectionTipo, 2);
	if (ids.length === 1) return { kind: 'one', sectionId: ids[0] as number };
	return { kind: 'ambiguous', parentless: ids.length === 0 ? 'none' : 'several' };
}

/**
 * THE ROOT LINK RULE IN A PRINCIPAL'S VIEW (RCY-222 review DE4). The rule is
 * decided over the WHOLE section — never over the asker's partial view, where a
 * visible orphan would read as 'one' and be written into the shared registry, or
 * a hidden root as 'empty' and be minted a second time. A scoped asker may then
 * act only on what they could act on anyway: an empty section (a mint under
 * their create rule), or a single root they can see. Anything else — an
 * ambiguous section, a root outside their view — is ONE neutral answer
 * (`withheld`): which of those it is, and any id, stays untold.
 *
 * ONE DISCLOSURE, ACCEPTED (review R2-2): for a scoped asker 'empty' means the
 * section holds NO record at all — theirs or anyone's — so 'empty' vs `withheld`
 * tells a curator whether records they cannot see exist there (never how many,
 * nor which). Accepted because the mint needs it: refusing 'empty' too would
 * stop a non-admin from starting the root of an empty section they may create
 * in. Pinned by hierarchy_root_name_grant_native E.
 */
async function rootPickIn(sectionTipo: string, probe: RootProbe): Promise<RootPick | 'withheld'> {
	const pick = await pickRootRecord(sectionTipo);
	if (!probe.scoped || pick.kind === 'empty') return pick;
	if (pick.kind === 'one' && (await recordExists(sectionTipo, pick.sectionId, probe.view))) {
		return pick;
	}
	return 'withheld';
}

/** The one answer a scoped asker gets when the root cannot be chosen for them (DE4). */
function rootWithheld(targetSectionTipo: string): string {
	return `the root of ${targetSectionTipo} is not set — an administrator must link it`;
}

/**
 * Does record `sectionId` of `sectionTipo` exist and have NO parent?
 * The import fallback's guard: record 1 is linked only when it could be a root
 * at all (a record 1 that is some other record's child is never one). Same
 * parent predicate as {@link parentlessRecordIds}.
 */
async function isParentlessRecord(sectionTipo: string, sectionId: number): Promise<boolean> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) return false;
	const parentless = await parentlessWhere(sectionTipo, 3);
	return anyViewedRow(
		await viewedRows(SYSTEM_VIEW, table, sectionTipo, ` AND section_id = $2${parentless.where}`, [
			sectionId,
			...parentless.params,
		]),
	);
}

/** The record the import fallback links (see EnsureOptions.ambiguousRootFallback). */
const IMPORT_FALLBACK_ROOT_ID = 1;

/** The operator-facing sentence of an ambiguous pick (the check detail and the ensure error). */
function rootAmbiguous(
	componentTipo: string,
	sectionTipo: string,
	parentless: 'several' | 'none',
): string {
	const holds =
		parentless === 'several'
			? 'several records without a parent'
			: 'records but none without a parent';
	return `root ambiguous — ${sectionTipo} holds ${holds}; choose the root and link it in ${componentTipo} (nothing was changed)`;
}

/**
 * The view one root key's probes run in (RCY-222). `scoped` = a principal's
 * record scope, where "not found" cannot be told from "not yours".
 */
interface RootProbe {
	view: ProbeView;
	scoped: boolean;
}

const SYSTEM_PROBE: RootProbe = { view: SYSTEM_VIEW, scoped: false };

/**
 * WHO ASKS ABOUT A DECLARED ROOT SECTION, AND WHAT THEY MAY LEARN (RCY-222).
 * `asker` null = the system (installer, import, the converge's own reads). The
 * hierarchy's OWN provisioned section, and a global admin anywhere, probe every
 * row. A section the operator DECLARED (hierarchy53/58 — any section) is probed
 * only inside the asker's scope, and not at all without a section read grant
 * there: 'unreadable' — nothing about it is said or done.
 */
async function rootProbeFor(
	asker: Principal | null,
	targetSectionTipo: string,
	owner: { tld: string; row: RegistryRow | null; sectionId: number },
): Promise<RootProbe | 'unreadable'> {
	if (asker === null || asker.isGlobalAdmin) return SYSTEM_PROBE;
	if (await isOwnProvisionedSection(targetSectionTipo, owner.tld, owner.row, owner.sectionId)) {
		return SYSTEM_PROBE;
	}
	if ((await getSectionPermissions(asker, targetSectionTipo)) < 1) return 'unreadable';
	return { view: rowScopeFor(asker), scoped: true };
}

/** The sentence for a declared section the asker may not read (no probe ran). */
function unreadableTarget(targetSectionTipo: string): string {
	return `${targetSectionTipo} is not this hierarchy’s own section and you may not read it — not inspected`;
}

/** The sentence for a root key holding locators the asker cannot see. */
function unseenRoots(roots: string, unseen: readonly string[]): string {
	return `${roots === '' ? '' : `${roots}; `}${unseen.join('; ')} — left as it is`;
}

/**
 * A root key's stored locators, split (T2 OX4-03): `valid` = each locator that
 * names an EXISTING record of the declared section (first occurrence of a
 * record only, stored order kept); `invalid` = why every other one is not a
 * root — the ones ensure drops, each named.
 */
interface RootLocatorSplit {
	valid: { item: Record<string, unknown>; sectionId: number }[];
	invalid: string[];
	/**
	 * In a principal's view only: locators of the declared section that name no
	 * record THIS asker can see — missing or out of their scope, deliberately not
	 * told apart (that difference is the oracle, RCY-222). Never dropped: ensure
	 * leaves a key holding one as it is.
	 */
	unseen: string[];
}

async function splitRootLocators(
	items: readonly Record<string, unknown>[],
	targetSectionTipo: string,
	probe: RootProbe = SYSTEM_PROBE,
): Promise<RootLocatorSplit> {
	const split: RootLocatorSplit = { valid: [], invalid: [], unseen: [] };
	const seen = new Set<number>();
	for (const item of items) {
		const tipo = String(item.section_tipo ?? '');
		const id = Number(item.section_id);
		const address = `${tipo || '?'}/${String(item.section_id ?? '?')}`;
		if (tipo !== targetSectionTipo || !Number.isInteger(id)) {
			split.invalid.push(`${address} (not a record of ${targetSectionTipo})`);
		} else if (seen.has(id)) {
			split.invalid.push(`${address} (duplicate)`);
		} else if (!(await recordExists(tipo, id, probe.view))) {
			if (probe.scoped) split.unseen.push(`${address} (not a record you can see)`);
			else split.invalid.push(`DANGLING → ${address} does not exist`);
		} else {
			seen.add(id);
			split.valid.push({ item, sectionId: id });
		}
	}
	return split;
}

/**
 * The tld's ontology: the `<tld>0` container node plus its two node records, and
 * the two sections this hierarchy DECLARES.
 *
 * It used to assert the `<tld>0/1/2` triad literally, which asks the wrong
 * question twice over: a hierarchy pointing hierarchy53 at a foreign section
 * reported its ontology broken while nothing was, and a `<tld>1` that existed
 * but was not the declared target counted as proof. `<tld>0` stays tld-derived
 * because it IS the tld's container — provisioning creates it — while the term
 * and model sections are read from the row (see `declaredTargets`). When the
 * targets are unset this is byte-identical to the old check.
 */
async function ontologyPresent(
	tld: string,
	targets: { terms: string; model: string },
): Promise<{ ok: boolean; detail: string }> {
	const wanted = [...new Set([`${tld}0`, targets.terms, targets.model])];
	const nodes = (await sql.unsafe(
		"SELECT tipo FROM dd_ontology WHERE tipo = ANY(string_to_array($1, ',')) ORDER BY tipo",
		[wanted.join(',')],
	)) as { tipo: string }[];
	const records = (await sql.unsafe(
		'SELECT section_id FROM matrix_ontology WHERE section_tipo = $1 ORDER BY section_id',
		[`${tld}0`],
	)) as { section_id: number }[];
	const haveNodes = nodes.map((node) => node.tipo);
	const haveRecords = records.map((record) => Number(record.section_id));
	const ok =
		haveNodes.length === wanted.length && haveRecords.includes(1) && haveRecords.includes(2);
	return {
		ok,
		detail: ok
			? `${haveNodes.join(', ')} + ${haveRecords.length} node record(s)`
			: `nodes: [${haveNodes.join(', ') || 'none'}], ${tld}0 records: [${haveRecords.join(', ') || 'none'}]`,
	};
}

/**
 * A root key is OK only when EVERY locator names an EXISTING record of the
 * declared section (the whole Albania bug, in one line) — and it holds at least
 * one. A broken key's detail also says what ensure will do about it (the root
 * link rule: create / link the only parentless record / "root ambiguous").
 */
async function rootTermCheck(
	row: RegistryRow | null,
	componentTipo: string,
	targetSectionTipo: string,
	probe: RootProbe | 'unreadable' = SYSTEM_PROBE,
): Promise<{ ok: boolean; detail: string }> {
	if (probe === 'unreadable') return { ok: false, detail: unreadableTarget(targetSectionTipo) };
	const items = locators(row, componentTipo);
	const split = await splitRootLocators(items, targetSectionTipo, probe);
	const roots = split.valid.map((root) => `${targetSectionTipo}/${root.sectionId}`).join(', ');
	if (split.unseen.length > 0) return { ok: false, detail: unseenRoots(roots, split.unseen) };
	if (split.valid.length > 0) {
		return split.invalid.length === 0
			? { ok: true, detail: roots }
			: { ok: false, detail: `${roots}; ensure drops ${split.invalid.join('; ')}` };
	}
	const head = items.length === 0 ? 'not set' : split.invalid.join('; ');
	const pick = await rootPickIn(targetSectionTipo, probe);
	if (pick === 'withheld')
		return { ok: false, detail: `${head} — ${rootWithheld(targetSectionTipo)}` };
	const next =
		pick.kind === 'empty'
			? 'ensure creates the root'
			: pick.kind === 'one'
				? `ensure links ${targetSectionTipo}/${pick.sectionId}, its only record without a parent`
				: rootAmbiguous(componentTipo, targetSectionTipo, pick.parentless);
	return { ok: false, detail: `${head} — ${next}` };
}

/**
 * Does a si/no flag locator say YES? Through compareLocators — the locator law (S2-04):
 * section_id is LOOSE-numeric (a stored '05' must match 5), which an inline `===` gets
 * wrong. Matches on the (section_tipo, section_id) pair only; `type` and
 * `from_component_tipo` are shape, not identity, and are checked separately where they
 * matter.
 */
const siNoIsYes = (candidate: Record<string, unknown> | null, yes: boolean): boolean =>
	candidate !== null &&
	compareLocators(
		candidate as never,
		{ section_tipo: YES_NO_SECTION, section_id: yes ? SI_NO_YES : SI_NO_NO } as never,
		['section_tipo', 'section_id'],
	);

/** Is this locator the full, portal-visible shape (bare = invisible to the @> filter)? */
function activeCheck(row: RegistryRow | null): { ok: boolean; detail: string } {
	const current = locator(row, HIERARCHY_ACTIVE);
	if (current === null) return { ok: false, detail: 'not set' };
	if (!siNoIsYes(current, true)) return { ok: false, detail: 'No' };
	if (current.from_component_tipo === undefined) {
		return { ok: false, detail: 'Yes, but the locator is BARE (invisible to the portals)' };
	}
	return { ok: true, detail: 'Yes' };
}

/**
 * The two model checks (`targets` model half, `root_model`). A root-only
 * hierarchy with hierarchy58 UNSET has no model root — both pass with "none".
 */
async function modelChecks(
	row: RegistryRow | null,
	rootOnly: boolean,
	modelTarget: string,
	targetCheck: (value: string, fallback: string) => Promise<[boolean, string]>,
	probe: RootProbe | 'unreadable' = SYSTEM_PROBE,
): Promise<{ target: [boolean, string]; root: { ok: boolean; detail: string } }> {
	if (!hasModelRoot(row, rootOnly)) {
		return { target: [true, NO_MODEL_ROOT], root: { ok: true, detail: NO_MODEL_ROOT } };
	}
	return {
		target: await targetCheck(literal(row, HIERARCHY_TARGET_SECTION_MODEL), modelTarget),
		root: await rootTermCheck(row, HIERARCHY_GENERAL_TERM_MODEL, modelTarget, probe),
	};
}

/**
 * Read the full state of ONE hierarchy. Pure — no writes, safe to call on every render.
 * `viewer` = who will SEE the answer (a request's principal): the root checks of
 * a declared section are then asked inside that principal's scope (rootProbeFor,
 * RCY-222). Omitted = the system (installer, import, the converge's own reads).
 */
export async function inspectHierarchy(
	sectionId: number,
	viewer: Principal | null = null,
): Promise<HierarchyState> {
	const row = await readRegistry(sectionId);
	const checks: HierarchyCheck[] = [];
	const add = (id: HierarchyCheckId, label: string, ok: boolean, detail: string) =>
		checks.push({ id, label, ok, detail });

	if (row === null) {
		add('registry', 'Hierarchy record', false, `${HIERARCHY_SECTION}/${sectionId} not found`);
		return { section_id: sectionId, tld: null, typology: null, usable: false, checks };
	}
	add('registry', 'Hierarchy record', true, `${HIERARCHY_SECTION}/${sectionId}`);

	const rawTld = literal(row, HIERARCHY_TLD);
	const tld = hierarchyTld(rawTld);
	add('tld', 'TLD', tld !== null, tld ?? `invalid or empty ('${rawTld}')`);

	const typologyLocator = locator(row, HIERARCHY_TYPOLOGY);
	const typology = typologyLocator ? Math.trunc(Number(typologyLocator.section_id)) : 0;
	add(
		'typology',
		'Typology',
		Number.isInteger(typology) && typology >= 1,
		typology >= 1 ? String(typology) : 'not set (provisioning refuses without it)',
	);

	// The source section is OPERATOR DATA, not a constant. hierarchy109 names the REAL
	// section the virtual ones are cloned from; the tool exposes it as an editable field
	// ("Real section tipo"), and a thesaurus hierarchy just happens to use hierarchy20.
	// So the check is "does it name a section that EXISTS", not "is it hierarchy20" —
	// asserting the constant would let `ensure` silently rewrite a hierarchy built on some
	// other section (live: hierarchy1/266 'Exposición' points at `actv1`, which is in no
	// ontology — that record needs an operator, not a rewrite).
	const source = literal(row, HIERARCHY_SOURCE_REAL_SECTION);
	const sourceModel = source === '' ? null : await getModelByTipo(source);
	add(
		'source',
		'Source section',
		sourceModel === 'section',
		source === ''
			? `not set (defaults to ${THESAURUS_SECTION})`
			: sourceModel === 'section'
				? source
				: `'${source}' is not a section (model: ${sourceModel ?? 'unknown tipo'})`,
	);

	const active = activeCheck(row);
	add('active', 'Active', active.ok, active.detail);

	const thesaurusLocator = locator(row, HIERARCHY_ACTIVE_IN_THESAURUS);
	add(
		'thesaurus',
		'Active in thesaurus',
		thesaurusLocator !== null,
		thesaurusLocator === null ? 'not set' : siNoIsYes(thesaurusLocator, true) ? 'Yes' : 'No',
	);

	if (tld === null) {
		// Every remaining check is tld-derived; report them as blocked, not as false negatives.
		for (const [id, label] of [
			['ontology', 'Ontology'],
			['targets', 'Target sections'],
			['root_term', 'General term'],
			['root_model', 'General term model'],
		] as [HierarchyCheckId, string][]) {
			add(id, label, false, 'blocked: no valid TLD');
		}
		return { section_id: sectionId, tld: null, typology, usable: false, checks };
	}

	// Resolved ONCE, and used by every check below it: the ontology question, the
	// target check's fallback message, and — the fix — the two root checks, which
	// used to re-derive `<tld>1`/`<tld>2` and contradict this very row.
	const targets = declaredTargets(row, tld);

	const ontology = await ontologyCheck(row, tld, targets);
	add('ontology', 'Ontology', ontology.ok, ontology.detail);

	// The target sections are OPERATOR DATA too, not tld-derived constants — the same rule
	// as `source` above. hierarchy53 names the TERMS section, hierarchy58 the MODEL section
	// the terms are typed by, and a hierarchy may legitimately pair foreign sections
	// (live: hierarchy1/250 'WW' points hierarchy53 at `mht72` — a real section with
	// records — and hierarchy58 at `ww2`). So the check is "does each name a section that
	// EXISTS", not "does each equal `<tld>1`/`<tld>2`" — asserting the constants let
	// `ensure` silently repoint that operator pairing at `ww1`, which the model-section
	// resolver (ontology/model_section.ts) now READS, so a rewrite is no longer harmless.
	// A set value that names a non-section is a data defect this check SURFACES — it is
	// never silently repaired (live: hierarchy1/253 hierarchy58 `mht2`, a diffusion_element;
	// hierarchy1/251 and /252 have no hierarchy58 at all).
	const targetCheck = async (value: string, fallback: string): Promise<[boolean, string]> => {
		if (value === '') return [false, `not set (defaults to ${fallback})`];
		const model = await getModelByTipo(value);
		return model === 'section'
			? [true, value]
			: [false, `'${value}' is not a section (model: ${model ?? 'unknown tipo'})`];
	};
	const [targetOk, targetDetail] = await targetCheck(
		literal(row, HIERARCHY_TARGET_SECTION),
		targets.terms,
	);
	// C1: a root-only hierarchy with hierarchy58 UNSET has no model root — not a
	// defect (a SET hierarchy58 naming a non-section still is).
	const owner = { tld, row, sectionId };
	const model = await modelChecks(
		row,
		ontology.rootOnly,
		targets.model,
		targetCheck,
		await rootProbeFor(viewer, targets.model, owner),
	);
	const [targetModelOk, targetModelDetail] = model.target;
	add(
		'targets',
		'Target sections',
		targetOk && targetModelOk,
		`${targetDetail} / ${targetModelDetail}`,
	);

	const rootTerm = await rootTermCheck(
		row,
		HIERARCHY_GENERAL_TERM,
		targets.terms,
		await rootProbeFor(viewer, targets.terms, owner),
	);
	add('root_term', 'General term', rootTerm.ok, rootTerm.detail);
	const rootModel = model.root;
	add('root_model', 'General term model', rootModel.ok, rootModel.detail);

	return {
		section_id: sectionId,
		tld,
		typology,
		usable: checks.every((check) => check.ok),
		checks,
	};
}

/* --------------------------------------------------------- classification */

/**
 * The STORED shape of a tld's `<tld>1`/`<tld>2` (dd_ontology — never the
 * registry literals; plan HIER-REBUILD §1a / F18):
 *   provisioned       each present one is a `section`, the VIRTUAL of exactly one
 *                     real section OUTSIDE the tld (es1 → hierarchy20). Extra
 *                     children of any model are ignored (no model allowlist).
 *   absent            neither exists and the tld holds nothing but `<tld>0`.
 *   root_only         a present one is a REAL section (tchi1): the definition IS
 *                     the hierarchy's section — case 2.
 *   ontology_package  anything else: not a section (numisdata1 = area), a virtual
 *                     of a section INSIDE the tld (tch1 → tch7), of several
 *                     sections, of a virtual; or a tld holding definitions with
 *                     no `<tld>1`/`<tld>2` at all — an installed package.
 */
type StoredShape = 'provisioned' | 'absent' | 'root_only' | 'ontology_package';

interface StoredNode {
	model: string | null;
	relatedTipos: string[];
}

/** The stored dd_ontology rows of `tipos` (runtime model + related tipos), read fresh. */
async function readStoredNodes(tipos: readonly string[]): Promise<Map<string, StoredNode>> {
	const found = new Map<string, StoredNode>();
	if (tipos.length === 0) return found;
	const rows = (await sql.unsafe(
		"SELECT tipo, model, relations FROM dd_ontology WHERE tipo = ANY(string_to_array($1, ','))",
		[tipos.join(',')],
	)) as { tipo: string; model: string | null; relations: unknown }[];
	for (const row of rows) {
		const relations = Array.isArray(row.relations) ? row.relations : [];
		found.set(row.tipo, {
			model: await runtimeModelOfStored(row.tipo, row.model),
			relatedTipos: relations
				.map((relation) => (relation as { tipo?: unknown } | null)?.tipo)
				.filter((tipo): tipo is string => typeof tipo === 'string' && tipo !== ''),
		});
	}
	return found;
}

/** The related tipos of a node whose runtime model is `section`. */
async function relatedSections(node: StoredNode): Promise<string[]> {
	const related = await readStoredNodes(node.relatedTipos);
	return node.relatedTipos.filter((tipo) => related.get(tipo)?.model === 'section');
}

/** One present `<tld>1`/`<tld>2`: null when it is the provisioned shape, else its verdict. */
async function sectionNodeShape(
	tipo: string,
	tld: string,
	node: StoredNode,
): Promise<{ shape: StoredShape; detail: string } | null> {
	if (node.model !== 'section') {
		return { shape: 'ontology_package', detail: `${tipo} is a ${node.model}, not a section` };
	}
	const sources = await relatedSections(node);
	if (sources.length === 0) {
		return { shape: 'root_only', detail: `${tipo} is a real section (a defined section)` };
	}
	return virtualSourceShape(tipo, tld, sources);
}

/** A virtual `<tld>1`/`<tld>2`: provisioned only as the virtual of ONE real section outside the tld. */
async function virtualSourceShape(
	tipo: string,
	tld: string,
	sources: readonly string[],
): Promise<{ shape: StoredShape; detail: string } | null> {
	const source = sources[0] as string;
	if (sources.length > 1 || getTldFromTipo(source) === tld) {
		return {
			shape: 'ontology_package',
			detail: `${tipo} is a virtual of ${sources.join(', ')} — not one real section outside the tld`,
		};
	}
	const sourceNode = (await readStoredNodes([source])).get(source);
	const sourceIsReal = sourceNode !== undefined && (await relatedSections(sourceNode)).length === 0;
	return sourceIsReal
		? null
		: { shape: 'ontology_package', detail: `${tipo}'s source ${source} is not a real section` };
}

/** Neither `<tld>1` nor `<tld>2` exists: absent, unless the tld holds other definitions (a package). */
async function shapeWithoutSections(tld: string): Promise<{ shape: StoredShape; detail: string }> {
	const others = (await sql.unsafe(
		'SELECT count(*)::int AS n FROM dd_ontology WHERE tld = $1 AND tipo <> $2',
		[tld, `${tld}0`],
	)) as { n: number }[];
	return (others[0]?.n ?? 0) > 0
		? { shape: 'ontology_package', detail: `'${tld}' holds definitions but no ${tld}1/${tld}2` }
		: { shape: 'absent', detail: `'${tld}' holds no ${tld}1/${tld}2` };
}

/** The tld's stored projection: every dd_ontology node (tipo → parent) and every `<tld>0` record id. */
interface StoredProjection {
	parents: Map<string, string | null>;
	recordIds: number[];
}

async function readStoredProjection(tld: string): Promise<StoredProjection> {
	const nodes = (await sql.unsafe('SELECT tipo, parent FROM dd_ontology WHERE tld = $1', [
		tld,
	])) as { tipo: string; parent: string | null }[];
	const records = (await sql.unsafe(
		'SELECT section_id FROM matrix_ontology WHERE section_tipo = $1 ORDER BY section_id',
		[`${tld}0`],
	)) as { section_id: number }[];
	return {
		parents: new Map(nodes.map((node) => [node.tipo, node.parent])),
		recordIds: records.map((record) => Number(record.section_id)),
	};
}

/**
 * TEARDOWN-ONLY (A1): the projection must be CONSISTENT — record `<tld>0`/N
 * projects node `<tld>N`, and every node but the `<tld>0` container has its
 * record. A half-projected tld (live: `mdcat` — 12 `<tld>0` records, one node)
 * is an installed package the engine did not build; a teardown would wipe it.
 */
function projectionInconsistency(tld: string, projection: StoredProjection): string | null {
	const unprojected = projection.recordIds.filter((id) => !projection.parents.has(`${tld}${id}`));
	if (unprojected.length > 0) {
		return `${tld}0 record(s) [${unprojected.join(', ')}] have no dd_ontology node`;
	}
	const recordTipos = new Set(projection.recordIds.map((id) => `${tld}${id}`));
	const sourceless = [...projection.parents.keys()].filter(
		(tipo) => tipo !== `${tld}0` && !recordTipos.has(tipo),
	);
	return sourceless.length > 0
		? `node(s) [${sourceless.sort().join(', ')}] have no ${tld}0 record`
		: null;
}

/**
 * TEARDOWN-ONLY (A2): every node but `<tld>0/1/2` must descend from `<tld>1`
 * or `<tld>2` — the legacy extras a provisioned thesaurus carries. A node hung
 * anywhere else (a sibling section under `<tld>0`) is package structure. No
 * model allowlist: WHERE a node hangs decides, not what it is.
 */
function strayNode(tld: string, projection: StoredProjection): string | null {
	const anchors = new Set([`${tld}1`, `${tld}2`]);
	for (const tipo of projection.parents.keys()) {
		if (tipo === `${tld}0` || anchors.has(tipo)) continue;
		if (!descendsFrom(tipo, anchors, projection.parents)) {
			return `${tipo} does not descend from ${tld}1/${tld}2`;
		}
	}
	return null;
}

/** Does `tipo`'s parent chain reach one of `anchors`? (Hop-bounded: a parent cycle ends it.) */
function descendsFrom(
	tipo: string,
	anchors: ReadonlySet<string>,
	parents: ReadonlyMap<string, string | null>,
): boolean {
	let current = parents.get(tipo);
	for (let hops = 0; typeof current === 'string' && hops <= parents.size; hops++) {
		if (anchors.has(current)) return true;
		current = parents.get(current);
	}
	return false;
}

/**
 * TEARDOWN-ONLY (A1): an ABSENT shape (no `<tld>1`/`<tld>2`) holding `<tld>0`
 * records or an ontology35 row is not "nothing to lose" — it is an installed
 * (or inactive) package with no projected sections. Provisioning writes the
 * three together, so an owned hierarchy is never in this state.
 */
async function absentButHolding(tld: string, projection: StoredProjection): Promise<string | null> {
	if (projection.recordIds.length > 0) {
		return `'${tld}' has no ${tld}1/${tld}2 but holds ${projection.recordIds.length} ${tld}0 record(s)`;
	}
	return (await getOntologyMainFromTld(tld)) !== null
		? `'${tld}' has no ${tld}1/${tld}2 but has an ontology35 registry row`
		: null;
}

/** The repair of an installed package / orphan tld: not this hierarchy's to rebuild. */
const UPDATE_ADVICE = 'repair it with an ontology update';

/** The teardown-only package probes (A1/A2), after the stored shape said provisioned or absent. */
async function packageStructure(tld: string, shape: StoredShape): Promise<string | null> {
	const projection = await readStoredProjection(tld);
	if (shape === 'absent') {
		const holding = await absentButHolding(tld, projection);
		if (holding !== null) return `${holding} — ${UPDATE_ADVICE}`;
	}
	const drift = projectionInconsistency(tld, projection);
	if (drift !== null) return `${drift} — ${driftAdvice(tld, shape)}`;
	const stray = strayNode(tld, projection);
	return stray === null ? null : `${stray} — ${UPDATE_ADVICE}`;
}

/**
 * The repair of an inconsistent projection. Under a PROVISIONED shape it is the
 * hierarchy's OWN ontology that drifted (a node lost while its record stays):
 * Force must not run on it, but the hierarchy needs no ontology update — the
 * tld is re-projected from its own records (Ontology parser), then the tool
 * runs without Force. Any other shape keeps the package advice.
 */
function driftAdvice(tld: string, shape: StoredShape): string {
	return shape === 'provisioned'
		? `this hierarchy's own ontology has drifted: re-project '${tld}' from its records (Ontology parser), then run the tool without "Force to create"`
		: UPDATE_ADVICE;
}

async function storedShape(tld: string): Promise<{ shape: StoredShape; detail: string }> {
	const tipos = [`${tld}1`, `${tld}2`];
	const nodes = await readStoredNodes(tipos);
	if (nodes.size === 0) return shapeWithoutSections(tld);
	for (const [tipo, node] of nodes) {
		const verdict = await sectionNodeShape(tipo, tld, node);
		if (verdict !== null) return verdict;
	}
	return { shape: 'provisioned', detail: `${tld}1/${tld}2 are provisioned virtual sections` };
}

/** hierarchy53 names a section OTHER than the hierarchy's own `<tld>1`/`<tld>2` (case 2 by declaration). */
function declaredElsewhere(row: RegistryRow | null, tld: string): boolean {
	const terms = literal(row, HIERARCHY_TARGET_SECTION).trim();
	return terms !== '' && terms !== `${tld}1` && terms !== `${tld}2`;
}

/**
 * CASE 2 (root-only): rooted at a section the hierarchy does not provision —
 * by declaration (hierarchy53) or by stored shape. ensure never provisions
 * `<tld>0/1/2` for it, and its `ontology` check is "the declared sections exist
 * as sections" (plan HIER-REBUILD §3.5, owner decision D7).
 */
async function isRootOnlyHierarchy(row: RegistryRow | null, tld: string): Promise<boolean> {
	if (declaredElsewhere(row, tld)) return true;
	const { shape } = await storedShape(tld);
	return shape === 'root_only' || shape === 'ontology_package';
}

/** The detail of the model checks of a root-only hierarchy that declares no model section. */
const NO_MODEL_ROOT = 'none (root-only, hierarchy58 unset: no model section)';

/**
 * Does this hierarchy HAVE a model root? Always for case 1 (it provisions
 * `<tld>2`). For a root-only (case 2) hierarchy only when hierarchy58 is SET:
 * unset means "no model section" — there is no `<tld>2` it would ever create,
 * so the convention fallback would name a section nothing makes (C1, owner
 * decision 2026-11-10).
 */
function hasModelRoot(row: RegistryRow | null, rootOnly: boolean): boolean {
	return !rootOnly || literal(row, HIERARCHY_TARGET_SECTION_MODEL).trim() !== '';
}

/** The `ontology` check of a root-only hierarchy: its declared sections are sections. */
async function declaredSectionsPresent(
	declared: readonly string[],
): Promise<{ ok: boolean; detail: string }> {
	const missing: string[] = [];
	for (const tipo of new Set(declared)) {
		const model = await getModelByTipo(tipo);
		if (model !== 'section') missing.push(`${tipo} (${model ?? 'unknown tipo'})`);
	}
	return missing.length === 0
		? { ok: true, detail: `root-only: ${declared.join(' / ')} (defined sections)` }
		: { ok: false, detail: `root-only: not a section: ${missing.join(', ')}` };
}

/** The `ontology` check, by kind: case 1 = the provisioned triad; case 2 = the declared sections. */
async function ontologyCheck(
	row: RegistryRow | null,
	tld: string,
	targets: { terms: string; model: string },
): Promise<{ ok: boolean; detail: string; rootOnly: boolean }> {
	const rootOnly = await isRootOnlyHierarchy(row, tld);
	const check = rootOnly
		? await declaredSectionsPresent(
				hasModelRoot(row, true) ? [targets.terms, targets.model] : [targets.terms],
			)
		: await ontologyPresent(tld, targets);
	return { ...check, rootOnly };
}

/** Can "Force to create" run on this hierarchy, and if not, WHY (the client panel reads it). */
interface RebuildVerdict {
	allowed: boolean;
	reason: TeardownRefusalReason | null;
	tld: string | null;
	detail: string;
}

type RefusalProbe = (
	row: RegistryRow,
	tld: string,
	sectionId: number,
) => Promise<{ reason: TeardownRefusalReason; detail: string } | null>;

/**
 * The refusal probes, IN ORDER — the first that answers decides the reason
 * (core before duplicates: `lg` is both core and declared by a registry row).
 */
const REBUILD_REFUSAL_PROBES: readonly RefusalProbe[] = [
	async (_row, tld) =>
		isProtectedTld(tld)
			? { reason: 'core', detail: `'${tld}' is a core TLD — repair it with an ontology update` }
			: null,
	async (_row, tld, sectionId) =>
		(await anotherRegistryRowDeclaresTld(HIERARCHY_SECTION, sectionId, tld))
			? { reason: 'not_sole_declarer', detail: `another hierarchy record declares '${tld}'` }
			: null,
	async (row, tld) =>
		declaredElsewhere(row, tld)
			? {
					reason: 'root_only',
					detail: `the hierarchy is rooted at '${literal(row, HIERARCHY_TARGET_SECTION)}', a section it does not provision`,
				}
			: null,
	async (_row, tld) => {
		const { shape, detail } = await storedShape(tld);
		if (shape === 'root_only') return { reason: 'root_only', detail };
		const packaged =
			shape === 'ontology_package'
				? `${detail} — ${UPDATE_ADVICE}`
				: await packageStructure(tld, shape);
		return packaged === null ? null : { reason: 'ontology_package', detail: packaged };
	},
	async (row) => {
		const source = literal(row, HIERARCHY_SOURCE_REAL_SECTION);
		const blocker = provisionBlocker(row, source === '' ? null : await getModelByTipo(source));
		return blocker === null ? null : { reason: 'invalid_source', detail: blocker };
	},
];

/**
 * MAY "Force to create" tear this hierarchy down and rebuild it from scratch?
 * Read-only. Allowed only for an OWNED case 1 hierarchy: not a protected TLD
 * (core / `test`), the SOLE hierarchy1 record declaring its TLD, rooted at its
 * own `<tld>1` (hierarchy53 unset or `<tld>1`/`<tld>2`), a stored shape that is
 * provisioned or absent, and every provisioning precondition valid (a row whose
 * hierarchy109 names no section — the 110 `hiearachy20` master rows — is
 * `invalid_source`, never a torn-down hierarchy). rebuildHierarchy re-runs it
 * inside its transaction, under the tld's projection lock.
 */
async function classifyHierarchyRebuild(
	sectionId: number,
	lockedRow?: RegistryRow | null,
): Promise<RebuildVerdict> {
	// The rebuild hands in the row it read FOR UPDATE, so the tld classified is
	// the tld torn down (A3); every other caller reads it fresh.
	const row = lockedRow === undefined ? await readRegistry(sectionId) : lockedRow;
	const tld = registryTld(row);
	if (row === null || tld === null) {
		return {
			allowed: false,
			reason: 'invalid_source',
			tld,
			detail: 'the hierarchy record is missing or has no valid TLD (hierarchy6)',
		};
	}
	for (const probe of REBUILD_REFUSAL_PROBES) {
		const refusal = await probe(row, tld, sectionId);
		if (refusal !== null) return { allowed: false, tld, ...refusal };
	}
	return { allowed: true, reason: null, tld, detail: `'${tld}' is this hierarchy's own` };
}

/** One button of the tool, as the caller may use it (`reason` null when allowed). */
export interface HierarchyActionVerdict {
	allowed: boolean;
	reason: TeardownRefusalReason | 'requires_admin' | null;
}

const ADMITTED: HierarchyActionVerdict = { allowed: true, reason: null };
const REQUIRES_ADMIN: HierarchyActionVerdict = { allowed: false, reason: 'requires_admin' };

/**
 * Does ANY record table hold a row of this section — whether or not the ontology still
 * defines it? Deleting a hierarchy removes its ontology and keeps its terms, and without
 * the node nothing says which table they are in (RDA-1767).
 */
async function sectionHasStoredRows(sectionTipo: string): Promise<boolean> {
	for (const table of MATRIX_TABLE_ALLOWLIST) {
		assertMatrixTable(table);
		const rows = (await sql.unsafe(`SELECT 1 FROM "${table}" WHERE section_tipo = $1 LIMIT 1`, [
			sectionTipo,
		])) as unknown[];
		if (rows.length > 0) return true;
	}
	return false;
}

/**
 * May `principal` write in both sections a tld's provisioning owns? A section with no
 * ontology node AND no stored record asks nothing: there is nothing in it to protect.
 */
async function writesOwnSections(principal: Principal, tld: string): Promise<boolean> {
	for (const tipo of [`${tld}1`, `${tld}2`]) {
		if ((await getModelByTipo(tipo)) === null && !(await sectionHasStoredRows(tipo))) continue;
		if ((await getSectionPermissions(principal, tipo)) < 2) return false;
	}
	return true;
}

/**
 * MAY THIS CALLER RUN "Activate / repair" HERE (SEC7-022, RDA-244)? ensure links,
 * mints and names roots as the SYSTEM in `<tld>1`/`<tld>2`, on the strength of
 * hierarchy6 — an editable literal. A global admin always may. Anybody else:
 *   - never on a tld the hierarchy does not own (classifyHierarchyRebuild);
 *   - on a tld whose two sections do not exist and hold no record: yes — this run
 *     provisions it;
 *   - otherwise only with write level on the sections themselves: provisioning GRANTS
 *     the caller's profile level 2 on them, so terms that outlived their ontology
 *     (RDA-1767) count like a living one. A row declaring the tld is no evidence that
 *     it was ever provisioned from there.
 * `invalid_source` is let through: ensure refuses that record itself, before any
 * write, and names the field to correct.
 */
async function judgeRepair(
	principal: Principal,
	verdict: RebuildVerdict,
): Promise<HierarchyActionVerdict> {
	if (principal.isGlobalAdmin || verdict.reason === 'invalid_source') return ADMITTED;
	if (!verdict.allowed || verdict.tld === null) return REQUIRES_ADMIN;
	return (await writesOwnSections(principal, verdict.tld)) ? ADMITTED : REQUIRES_ADMIN;
}

/** "Force to create" deletes an ontology: a global admin, and only what the hierarchy owns. */
function judgeRebuild(principal: Principal, verdict: RebuildVerdict): HierarchyActionVerdict {
	if (!principal.isGlobalAdmin) return REQUIRES_ADMIN;
	return { allowed: verdict.allowed, reason: verdict.reason };
}

/**
 * What THIS caller may do with this hierarchy: the one verdict the panel shows
 * (inspect_hierarchy) and the write doors enforce (RDA-248).
 */
export async function hierarchyActionsFor(
	principal: Principal,
	sectionId: number,
	lockedRow?: RegistryRow | null,
): Promise<{ rebuild: HierarchyActionVerdict; repair: HierarchyActionVerdict }> {
	const verdict = await classifyHierarchyRebuild(sectionId, lockedRow);
	return {
		rebuild: judgeRebuild(principal, verdict),
		repair: await judgeRepair(principal, verdict),
	};
}

/**
 * The write door's half, on the LOCKED row. `'settled'`: a caller who may not
 * repair, on a hierarchy that is already usable (the second press of a double
 * click on a hierarchy they just created) — nothing to do, so nothing is written.
 */
async function admitRepair(
	principal: Principal,
	sectionId: number,
	lockedRow: RegistryRow | null,
): Promise<'converge' | 'settled'> {
	const { repair } = await hierarchyActionsFor(principal, sectionId, lockedRow);
	if (repair.allowed) return 'converge';
	if ((await inspectHierarchy(sectionId, principal)).usable) return 'settled';
	throw new DedaloError('perm.denied', {
		coordinates: { section_tipo: HIERARCHY_SECTION, section_id: sectionId },
		message: `hierarchy ${sectionId}: activate / repair here requires a global admin — the TLD already has an ontology or stored terms this caller may not write`,
	});
}

/* ----------------------------------------------------------------- writes */

const write = (
	sectionId: number,
	column: 'relation' | 'string',
	tipo: string,
	value: unknown,
): Promise<void> =>
	updateMatrixKeyData(HIERARCHY_MAIN_TABLE, HIERARCHY_SECTION, sectionId, column, tipo, value);

// section_id is the INT constant itself (WC-2026-08-10-section-id-int-canonical
// repeals the String() minting); the readers above compare loose-numerically
// through compareLocators, so legacy '1'/'2' rows still match.
const siNoLocator = (componentTipo: string, yes: boolean) => [
	{
		id: 1,
		type: RELATION_TYPE_LINK,
		section_id: yes ? SI_NO_YES : SI_NO_NO,
		section_tipo: YES_NO_SECTION,
		from_component_tipo: componentTipo,
	},
];

/** The canonical root-term locator ITEM (the component's stored value is [this]). */
const rootLocatorItem = (componentTipo: string, targetSectionTipo: string, targetId: number) => ({
	id: 1,
	// dd48 (Child): the general term is the ROOT CHILD of the hierarchy. Nothing
	// resolves ON the type (area/tree.ts keys on section_tipo+section_id only), but
	// PHP's activation and ontology_write both stamp Child — so we stamp Child.
	type: RELATION_TYPE_CHILDREN,
	// canonical INT address (WC-2026-08-10-section-id-int-canonical)
	section_id: targetId,
	section_tipo: targetSectionTipo,
	from_component_tipo: componentTipo,
});

/**
 * The canonical stored value of a root key holding several VALID roots
 * (OX4-03): each re-stamped to the canonical item, stored order kept. A stored
 * item id is kept when it is a positive integer not already taken; any other
 * (a bare locator carries none) gets the next free one.
 */
function canonicalRootItems(
	componentTipo: string,
	targetSectionTipo: string,
	valid: RootLocatorSplit['valid'],
): Record<string, unknown>[] {
	const used = new Set<number>();
	const keptIds = valid.map(({ item }) => {
		const id = Number(item.id);
		if (!Number.isInteger(id) || id <= 0 || used.has(id)) return null;
		used.add(id);
		return id;
	});
	let next = Math.max(0, ...used) + 1;
	return valid.map(({ sectionId }, index) => ({
		...rootLocatorItem(componentTipo, targetSectionTipo, sectionId),
		id: keptIds[index] ?? next++,
	}));
}

/**
 * Is the stored key already exactly `wanted`? Through compareLocators (S2-04
 * locator law — loose-numeric section_id) over the FULL quad: a locator naming
 * the right record with the wrong type / no from_component_tipo is still the
 * wrong SHAPE; plus the item id.
 */
function sameRootItems(
	stored: readonly Record<string, unknown>[],
	wanted: readonly Record<string, unknown>[],
): boolean {
	return (
		stored.length === wanted.length &&
		stored.every(
			(item, index) =>
				Number(item.id) === Number(wanted[index]?.id) &&
				compareLocators(item as never, wanted[index] as never, [
					'section_tipo',
					'section_id',
					'type',
					'from_component_tipo',
				]),
		)
	);
}

/**
 * Give a root term the hierarchy's own NAME (hierarchy5 → e.g. "Albania").
 *
 * A root term is the node every other term in the hierarchy descends from, so an unnamed
 * one shows up as an empty row at the top of the tree — alarming and useless.
 *
 * The term component is NOT hard-coded to hierarchy25: a section declares which of its
 * components carries the term in its `section_map` (`hierarchy52` = the thesaurus map,
 * `{thesaurus: {term: 'hierarchy25', model: 'hierarchy27', …}}`), and a hierarchy built on
 * a real section other than hierarchy20 will name a different one. The role may be a LIST
 * of tipos (`["hierarchy25","hierarchy90"]`): the root is named through the FIRST
 * (getSectionMapFirstTipo — T2 OX4-01; reading the list as one string named nothing). The
 * map resolves through a VIRTUAL section to its real one with the scope fallback, so
 * `<tld>1` and `<tld>2` both answer correctly.
 *
 * ONLY A LITERAL STRING COMPONENT IS NAMEABLE (OX4-01): the name is hierarchy5's
 * `{id, lang, value}` string items, copied verbatim — they belong in the `string`
 * column and nowhere else. A term naming any other model (a number, a relation…) is
 * reported, never written into (it used to receive the string items in its own column).
 *
 * FILL-ONLY, NEVER OVERWRITE. A root that already carries a term is left exactly as it is —
 * it may be an imported root, or one an operator renamed, and neither is ours to clobber.
 * That is also what makes this safe to run on every ensure (it backfills the roots created
 * before this existed) instead of only at creation.
 *
 * The name is copied VERBATIM from hierarchy5 — every language item it holds — so the root
 * reads "Albania" in English and "Albània" in Catalan, exactly like the hierarchy.
 * Non-fatal by contract: an unnamed root is ugly, not broken.
 */
async function nameRootTerm(
	targetSectionTipo: string,
	rootSectionId: number,
	row: RegistryRow | null,
	writeName: RootNameWriter = writeProvisionedRootName,
): Promise<{ named: boolean; error: string | null }> {
	const nameItems = row?.string?.[HIERARCHY_TERM];
	if (!Array.isArray(nameItems) || nameItems.length === 0) {
		return { named: false, error: `the hierarchy has no name (${HIERARCHY_TERM})` };
	}
	const termTipo = await getSectionMapFirstTipo(targetSectionTipo, 'thesaurus', 'term');
	if (termTipo === null) {
		return {
			named: false,
			error: `no term component in the section_map of '${targetSectionTipo}'`,
		};
	}
	const termModel = await getModelByTipo(termTipo);
	const column = termModel === null ? null : getColumnNameByModel(termModel);
	if (column !== 'string') {
		return {
			named: false,
			error: `the term component '${termTipo}' (${termModel ?? 'unknown model'}) is not a literal string component — the hierarchy name is not written into it`,
		};
	}
	const table = await getMatrixTableFromTipo(targetSectionTipo);
	if (table === null) {
		return { named: false, error: `no matrix table for '${targetSectionTipo}'` };
	}

	// Already named? Leave it alone.
	const rows = (await sql.unsafe(
		`SELECT "${column}"->$3 AS term FROM "${table}" WHERE section_tipo = $1 AND section_id = $2`,
		[targetSectionTipo, rootSectionId, termTipo],
	)) as { term: { value?: unknown }[] | null }[];
	const current = rows[0]?.term;
	const hasTerm =
		Array.isArray(current) && current.some((item) => String(item?.value ?? '').trim() !== '');
	if (hasTerm) return { named: false, error: null };

	const refusal = await writeName({
		table,
		sectionTipo: targetSectionTipo,
		sectionId: rootSectionId,
		termTipo,
		items: structuredClone(nameItems) as Record<string, unknown>[],
	});
	return refusal === null ? { named: true, error: null } : { named: false, error: refusal };
}

/** Where a root's name goes; answers null when written, else why not (nothing written). */
type RootNameWriter = (target: {
	table: string;
	sectionTipo: string;
	sectionId: number;
	termTipo: string;
	items: Record<string, unknown>[];
}) => Promise<string | null>;

/**
 * The hierarchy's OWN provisioned root (isOwnProvisionedSection): system state
 * no user curates — the raw per-key fill, as provisioning writes it.
 */
const writeProvisionedRootName: RootNameWriter = async (target) => {
	await updateMatrixKeyData(
		target.table,
		target.sectionTipo,
		target.sectionId,
		'string',
		target.termTipo,
		target.items,
	);
	return null;
};

/**
 * A root in a section the operator DECLARED (hierarchy53/58 may name any
 * section — RCX-111, WC-2026-11-30-hierarchy-root-name-write-grant): the name is
 * a curated value in someone else's record, so it is written only when the
 * ACTING principal may write that term on that record (section floor, the
 * (section, term) pair at 2, record scope — authorizeRecordAccess), and through
 * the save door, one language per save: a TM row, the modified stamp, the save
 * event, the observers. A refusal writes nothing and is reported.
 */
function principalRootNameWriter(principal: Principal, door: string): RootNameWriter {
	return async (target) => {
		try {
			await authorizeRecordAccess(
				principal,
				{
					section_tipo: target.sectionTipo,
					component_tipo: target.termTipo,
					section_id: target.sectionId,
				},
				{ mode: 'write', level: 2, sectionFloor: 1, door },
			);
		} catch (error) {
			if (!(error instanceof DedaloError) || !error.code.startsWith('perm.')) throw error;
			return `the acting user may not write ${target.sectionTipo}/${target.sectionId} ${target.termTipo} (${error.code})`;
		}
		try {
			// ALL LANGUAGES OR NONE (RCY-391 review): one save per language, under a
			// savepoint of the ensure transaction (or a transaction of its own) — a
			// refused later language rolls back the ones already saved, TM rows
			// included. The saves JOIN that transaction, so their own refusal
			// rollback no longer applies; the refusal throws and maps back here.
			await withSavepointIfInTransaction(() =>
				withTransaction(() => saveRootNameLangs(principal, target)),
			);
		} catch (error) {
			if (error instanceof RootNameRefused) return error.refusal;
			throw error;
		}
		return null;
	};
}

/** A root-name save that answered ok:false inside the naming savepoint; carries the refusal. */
class RootNameRefused extends Error {
	constructor(readonly refusal: string) {
		super(refusal);
	}
}

/** Save the name one language per save; the first refusal THROWS (see principalRootNameWriter). */
async function saveRootNameLangs(
	principal: Principal,
	target: Parameters<RootNameWriter>[0],
): Promise<void> {
	for (const [lang, items] of itemsByLang(target.items)) {
		const result = await saveComponentData({
			componentTipo: target.termTipo,
			sectionTipo: target.sectionTipo,
			sectionId: target.sectionId,
			lang,
			userId: principal.userId,
			changedData: [{ action: 'set_data', value: items }],
		} as never);
		if (result.ok !== true) {
			throw new RootNameRefused(`the name was refused by the save door (${result.message})`);
		}
	}
}

/** Name items grouped by their language, in first-seen order. */
function itemsByLang(items: readonly Record<string, unknown>[]): Map<string, unknown[]> {
	const byLang = new Map<string, unknown[]>();
	for (const item of items) {
		const lang = typeof item.lang === 'string' ? item.lang : 'lg-nolan';
		byLang.set(lang, [...(byLang.get(lang) ?? []), item]);
	}
	return byLang;
}

/**
 * Name the root (step 2 of ensureRootTerm): the system fill in the hierarchy's
 * OWN provisioned section, the acting principal's save anywhere else.
 */
async function nameEnsuredRoot(
	targetSectionTipo: string,
	rootId: number,
	row: RegistryRow | null,
	actor: { tld: string; userId: number },
	sectionId: number,
): Promise<{ named: boolean; error: string | null }> {
	if (await isOwnProvisionedSection(targetSectionTipo, actor.tld, row, sectionId)) {
		return nameRootTerm(targetSectionTipo, rootId, row);
	}
	const writer = principalRootNameWriter(
		await resolvePrincipal(actor.userId),
		'tool_hierarchy.name_root',
	);
	return nameRootTerm(targetSectionTipo, rootId, row, writer);
}

/**
 * Clause 1 of isOwnProvisionedSection: the target is one of the two addresses
 * provisioning mints for a TLD — `<tld>1` (the terms) or `<tld>2` (the models).
 * Any other section is never "the hierarchy's own".
 */
function isProvisionedAddress(targetSectionTipo: string, tld: string): boolean {
	return targetSectionTipo === `${tld}1` || targetSectionTipo === `${tld}2`;
}

/**
 * Clauses 2+3 of isOwnProvisionedSection: the target is a SECTION, and a
 * VIRTUAL one whose real section is the source the registry row declares
 * (hierarchy109; unset ⇒ the default thesaurus section). A real section (its
 * own real tipo) or a virtual of some other source is not a provisioned one.
 */
async function isVirtualOfDeclaredSource(
	targetSectionTipo: string,
	row: RegistryRow | null,
): Promise<boolean> {
	if ((await getModelByTipo(targetSectionTipo)) !== 'section') return false;
	const declaredSource = literal(row, HIERARCHY_SOURCE_REAL_SECTION);
	const source = declaredSource === '' ? THESAURUS_SECTION : declaredSource;
	const realTipo = await getSectionRealTipo(targetSectionTipo);
	return realTipo !== targetSectionTipo && realTipo === source;
}

/**
 * IS `targetSectionTipo` A SECTION THIS HIERARCHY'S OWN PROVISIONING CREATED?
 * The shape hierarchy_provision.ts generateVirtualSection writes, checked
 * exactly as follows (and nothing more):
 *   1. the tipo is `<tld>1` or `<tld>2` of the row's own TLD (hierarchy6);
 *   2. its dd_ontology node is a `section`;
 *   3. it is a VIRTUAL section — `getSectionRealTipo(target) !== target` — whose
 *      real section is the row's declared source (hierarchy109, unset =
 *      hierarchy20). A REAL section named `<X>1`/`<X>2` with hierarchy109 set to
 *      itself is NOT a provisioned virtual and fails here;
 *   4. the TLD is THIS row's: no OTHER hierarchy1 record declares the same
 *      hierarchy6 (trim + lower-case, the `findHierarchyByTld` spelling).
 *
 * WHY (T0-2 review finding F2): hierarchy53 / hierarchy58 are operator data on
 * the registry row, so an editor can steer them at ANY empty section; minting
 * the root there in `system` mode created a record in a section no create rule
 * was ever asked about. A foreign pairing is legitimate (live: WW → mht72), so
 * "the target belongs to the TLD" is NOT a universal invariant — only the
 * hierarchy's OWN provisioned sections are structurally its own. Those keep the
 * system mint (a brand-new `<tld>1` carries no profile grants yet, so asking
 * them would block every non-root activation); any other declared target is a
 * user's choice and is minted under the ACTING principal's New-button
 * predicate ({@link mintDeclaredRootTerm}).
 *
 * WHY 4 IS A UNIQUENESS SCAN (final review S1): hierarchy6 is itself an
 * editor-writable literal — an editor setting it to ANOTHER installed
 * hierarchy's TLD made that hierarchy's `<tld>1` look like this row's own.
 * Provisioning records no row-level ownership fact the editor cannot also
 * write: the only tie from a `<tld>0`/`<tld>1` node back to its registry record
 * is the hierarchy53/58 write-back ON that record (editable), and the `<tld>0`
 * node's grouper parent is not uniform across installs. So the row owns its TLD
 * only when it is the sole record declaring it; a duplicate declaration (the
 * hijack, or a genuinely doubled registry) falls back to the acting principal's
 * create rule. A TLD that has NO hierarchy1 row at all (an ontology-only TLD
 * whose `<tld>1` is a virtual section) is "owned" by whichever row declares it
 * first — so the shape alone admits nobody: the tool's door asks judgeRepair.
 */
async function isOwnProvisionedSection(
	targetSectionTipo: string,
	tld: string,
	row: RegistryRow | null,
	sectionId: number,
): Promise<boolean> {
	if (!isProvisionedAddress(targetSectionTipo, tld)) return false;
	if (!(await isVirtualOfDeclaredSource(targetSectionTipo, row))) return false;
	// The sole-declarer scan — ONE function, shared with the rebuild
	// classification and the registry-delete cascade (teardown_scope.ts).
	return !(await anotherRegistryRowDeclaresTld(HIERARCHY_SECTION, sectionId, tld));
}

/**
 * Mint the root in the hierarchy's OWN provisioned section (isOwnProvisionedSection
 * holds): a structural record no user chose — `system` access.
 */
async function mintProvisionedRootTerm(
	sectionId: number,
	componentTipo: string,
	targetSectionTipo: string,
): Promise<{ items: unknown[]; sectionId: number } | null> {
	return applyAddNewElement([], targetSectionTipo, componentTipo, HIERARCHY_SECTION, sectionId, {
		access: {
			mode: 'system',
			reason:
				'the hierarchy invariant mints the root term its tree hangs on, in the hierarchy’s OWN provisioned section (isOwnProvisionedSection: <tld>1/<tld>2, a virtual of its declared source, the TLD declared by no other registry row) — a structural record no user chose (hierarchy_state is the single writer)',
		},
	});
}

/**
 * Mint the root in an operator-DECLARED section that is not the hierarchy's own
 * (F2): the ACTING principal's New-button predicate on the target
 * (applyAddNewElement `create` access; the declared pairing is the structural
 * membership). The installer acts as the superuser, the tool as its caller.
 */
async function mintDeclaredRootTerm(
	sectionId: number,
	componentTipo: string,
	targetSectionTipo: string,
	principal: Principal,
): Promise<{ items: unknown[]; sectionId: number } | null> {
	return applyAddNewElement([], targetSectionTipo, componentTipo, HIERARCHY_SECTION, sectionId, {
		access: { mode: 'create', principal, membership: 'structural' },
	});
}

/**
 * Mint the root of an EMPTY target section: as the system in the hierarchy's OWN
 * provisioned section, else under the acting principal's create rule (F2 — a
 * steered target). A permission refusal comes back as the error text.
 */
async function mintRootTerm(
	sectionId: number,
	componentTipo: string,
	targetSectionTipo: string,
	row: RegistryRow | null,
	actor: { tld: string; userId: number },
): Promise<{ sectionId: number } | { error: string }> {
	let outcome: { sectionId: number } | null;
	if (await isOwnProvisionedSection(targetSectionTipo, actor.tld, row, sectionId)) {
		outcome = await mintProvisionedRootTerm(sectionId, componentTipo, targetSectionTipo);
	} else {
		try {
			outcome = await mintDeclaredRootTerm(
				sectionId,
				componentTipo,
				targetSectionTipo,
				await resolvePrincipal(actor.userId),
			);
		} catch (error) {
			if (!(error instanceof DedaloError) || !error.code.startsWith('perm.')) throw error;
			// The refusal's CODE on the payload (SEC-18: never raw exception text).
			return {
				error: `${componentTipo}: may not create a root in ${targetSectionTipo} — it is not this hierarchy’s own section and the acting user may not create there (${error.code})`,
			};
		}
	}
	return outcome ?? { error: `${componentTipo}: could not create a root in ${targetSectionTipo}` };
}

/**
 * Make `componentTipo` point at REAL, NAMED root record(s) in `targetSectionTipo`:
 *   - stored locators naming existing records → KEEP EVERY ONE (re-stamped to the
 *     canonical shape); only the dangling / foreign / duplicate ones are dropped,
 *     each named in `changed` (T2 OX4-03 — the key used to be rewritten with its
 *     first locator only);
 *   - none valid → the ROOT LINK RULE (pickRootRecord): an empty section gets
 *     its root CREATED, a section with exactly one parentless record gets that
 *     one LINKED, anything else is "root ambiguous" — nothing written, the error
 *     returned for the operator (T2 OX4-02, owner Q7 (b)). EXCEPT with
 *     `options.ambiguousRootFallback` (the import only): several parentless
 *     records, record 1 among them → record 1 LINKED + a review warning.
 * Then NAME the first root after the hierarchy, if it has no term yet.
 * Never trusts the stored locator, and never hard-codes an id.
 */
async function ensureRootTerm(
	sectionId: number,
	componentTipo: string,
	targetSectionTipo: string,
	row: RegistryRow | null,
	actor: { tld: string; userId: number },
	options: Pick<EnsureOptions, 'ambiguousRootFallback'> = {},
): Promise<{ changed: string[]; warnings: string[]; error: string | null }> {
	const changed: string[] = [];
	const warnings: string[] = [];

	// --- 1. resolve the root record(s) -------------------------------------
	// In the ACTING principal's view (RCY-222): a declared section they may not
	// read is left as it is, and they link only records they can see.
	const probe = await rootProbeFor(await resolvePrincipal(actor.userId), targetSectionTipo, {
		tld: actor.tld,
		row,
		sectionId,
	});
	if (probe === 'unreadable') {
		return { changed, warnings, error: `${componentTipo}: ${unreadableTarget(targetSectionTipo)}` };
	}
	const stored = locators(row, componentTipo);
	const split = await splitRootLocators(stored, targetSectionTipo, probe);
	if (split.unseen.length > 0) {
		// Never dropped, never re-stamped: what the actor cannot see is not theirs to judge.
		return { changed, warnings, error: `${componentTipo}: ${unseenRoots('', split.unseen)}` };
	}
	let rootId: number;
	if (split.valid.length > 0) {
		rootId = (split.valid[0] as RootLocatorSplit['valid'][number]).sectionId;
		// Re-stamp: the seed's are dd151 and some are bare.
		const wanted = canonicalRootItems(componentTipo, targetSectionTipo, split.valid);
		if (!sameRootItems(stored, wanted)) {
			await write(sectionId, 'relation', componentTipo, wanted);
			if (split.invalid.length > 0) {
				changed.push(`${componentTipo}: dropped ${split.invalid.join('; ')}`);
			}
			const restamped = split.valid.some(
				({ item }, index) => !sameRootItems([item], [wanted[index] as Record<string, unknown>]),
			);
			if (restamped) changed.push(`${componentTipo}: locator normalized`);
		}
	} else {
		await lockRootLink(targetSectionTipo);
		const pick = await rootPickIn(targetSectionTipo, probe);
		if (pick === 'withheld') {
			return { changed, warnings, error: `${componentTipo}: ${rootWithheld(targetSectionTipo)}` };
		}
		const fallback =
			pick.kind === 'ambiguous' &&
			pick.parentless === 'several' &&
			options.ambiguousRootFallback === 'section_id_1' &&
			(await isParentlessRecord(targetSectionTipo, IMPORT_FALLBACK_ROOT_ID));
		if (pick.kind === 'ambiguous' && !fallback) {
			return {
				changed,
				warnings,
				error: `${componentTipo}: ${rootAmbiguous(componentTipo, targetSectionTipo, pick.parentless)}`,
			};
		}
		if (fallback) {
			rootId = IMPORT_FALLBACK_ROOT_ID;
			await write(sectionId, 'relation', componentTipo, [
				rootLocatorItem(componentTipo, targetSectionTipo, rootId),
			]);
			changed.push(
				`${componentTipo}: linked ${targetSectionTipo}/${rootId} as the root (import fallback)`,
			);
			warnings.push(
				`${componentTipo}: ${targetSectionTipo} holds several records without a parent — the root is ambiguous; ${targetSectionTipo}/${rootId} was linked as the root (imported thesauri keep their root term at section_id ${rootId}). Review the hierarchy.`,
			);
		} else if (pick.kind === 'one') {
			rootId = pick.sectionId;
			await write(sectionId, 'relation', componentTipo, [
				rootLocatorItem(componentTipo, targetSectionTipo, rootId),
			]);
			changed.push(
				`${componentTipo}: linked the existing root ${targetSectionTipo}/${rootId} (its only record without a parent)`,
			);
		} else {
			// The section is empty — mint the root the tree hangs its children on.
			const outcome = await mintRootTerm(sectionId, componentTipo, targetSectionTipo, row, actor);
			if ('error' in outcome) return { changed, warnings, error: outcome.error };
			rootId = outcome.sectionId;
			await write(sectionId, 'relation', componentTipo, [
				rootLocatorItem(componentTipo, targetSectionTipo, rootId),
			]);
			changed.push(`${componentTipo}: created the root ${targetSectionTipo}/${rootId}`);
		}
		if (split.invalid.length > 0) {
			changed.push(`${componentTipo}: dropped ${split.invalid.join('; ')}`);
		}
	}

	// --- 2. name it ---------------------------------------------------------
	// Runs on EVERY branch, not just creation: the roots minted before this existed are
	// unnamed, and backfilling them is exactly what an idempotent converge is for. Existing
	// names are never touched (nameRootTerm is fill-only).
	const named = await nameEnsuredRoot(targetSectionTipo, rootId, row, actor, sectionId);
	if (named.error !== null) {
		// Non-fatal: the root EXISTS and the hierarchy is usable; it is just unnamed.
		changed.push(`${componentTipo}: root left unnamed (${named.error})`);
	} else if (named.named) {
		changed.push(
			`${componentTipo}: named the root ${targetSectionTipo}/${rootId} after the hierarchy`,
		);
	}
	return { changed, warnings, error: null };
}

/**
 * Step 4 of ensureHierarchy — the target sections. generateVirtualSection
 * writes them; when it was skipped (ontology already present) they may still be
 * missing on an older record. DEFAULT them when unset — never OVERWRITE them
 * (the same law as the source section, step 1). hierarchy53/hierarchy58 are the
 * operator's pairing of terms section and model section, and a pairing that
 * names foreign sections is legitimate (live: hierarchy1/250 'WW' →
 * `mht72`/`ww2`) — rewriting it to the tld constants would quietly repoint the
 * hierarchy, and the model-section resolver reads this pairing. A set value
 * that does not name a section is a data defect the `targets` check surfaces —
 * repairing it here would destroy the evidence the operator needs.
 *
 * A ROOT-ONLY (case 2) hierarchy provisions no `<tld>1`/`<tld>2`, so the
 * convention is defaulted there only when that section EXISTS (a stored real
 * `<tld>1`, tchi-style) — never a pointer at a section nothing will create.
 *
 * Re-reads the registry row itself (the steps before it write to the row) and
 * answers the `applied` lines it produced.
 */
async function ensureTargetSectionDefaults(
	sectionId: number,
	tld: string,
	rootOnly: boolean,
): Promise<string[]> {
	const applied: string[] = [];
	const row = await readRegistry(sectionId);
	for (const [componentTipo, fallback, what] of [
		[HIERARCHY_TARGET_SECTION, `${tld}1`, 'target section'],
		[HIERARCHY_TARGET_SECTION_MODEL, `${tld}2`, 'target model section'],
	] as const) {
		if (literal(row, componentTipo) !== '') continue;
		if (rootOnly && (await getModelByTipo(fallback)) !== 'section') continue;
		await write(sectionId, 'string', componentTipo, [{ id: 1, lang: 'lg-nolan', value: fallback }]);
		applied.push(`${what} set to ${fallback}`);
	}
	return applied;
}

/**
 * Step 5 for ONE root. A root-only hierarchy whose declared (or defaulted)
 * section is not a section gets the reason, not a mint attempt: it provisions
 * no section of its own, so the operator must declare one (hierarchy53/58).
 */
async function ensureDeclaredRoot(
	sectionId: number,
	componentTipo: string,
	targetSectionTipo: string,
	row: RegistryRow | null,
	actor: { tld: string; userId: number; rootOnly: boolean },
	options: Pick<EnsureOptions, 'ambiguousRootFallback'> = {},
): Promise<{ changed: string[]; warnings: string[]; error: string | null }> {
	if (actor.rootOnly && (await getModelByTipo(targetSectionTipo)) !== 'section') {
		return {
			changed: [],
			warnings: [],
			error: `${componentTipo}: '${targetSectionTipo}' is not a section — a root-only hierarchy provisions none; declare its section (hierarchy53/hierarchy58)`,
		};
	}
	return ensureRootTerm(sectionId, componentTipo, targetSectionTipo, row, actor, options);
}

/**
 * The roots ensure converges — [component, declared section] — read from the
 * row AFTER step 4. No model root for a root-only row with hierarchy58 unset (C1).
 */
function declaredRoots(
	row: RegistryRow | null,
	tld: string,
	rootOnly: boolean,
): [string, string][] {
	const targets = declaredTargets(row, tld);
	const roots: [string, string][] = [[HIERARCHY_GENERAL_TERM, targets.terms]];
	if (hasModelRoot(row, rootOnly)) roots.push([HIERARCHY_GENERAL_TERM_MODEL, targets.model]);
	return roots;
}

/** A typology locator (hierarchy9) naming a positive integer record. */
function hasTypology(row: RegistryRow): boolean {
	const typologyLocator = locator(row, HIERARCHY_TYPOLOGY);
	const typology = typologyLocator ? Math.trunc(Number(typologyLocator.section_id)) : 0;
	return Number.isInteger(typology) && typology >= 1;
}

/**
 * WHY ensureHierarchy REFUSES a registry record — null when it can provision it.
 * Pure, and the ONE statement of the rule: ensureHierarchy decides with it, and
 * so does the install seed builder (install/seed_build.ts) over the registry it
 * is about to ship, so a seed whose records cannot be activated is refused at
 * BUILD time, not at the first install (measured 2026-10-09: 110 records with
 * hierarchy109 'hiearachy20' — lg among them — made every fresh install fail).
 *
 * hierarchy109 is the operator's choice of real section ("Real section tipo" in
 * the tool form); a thesaurus hierarchy uses hierarchy20, but a hierarchy built
 * on another section is legitimate, and rewriting it to the thesaurus template
 * would quietly change what the hierarchy IS. Unset is defaulted by the caller;
 * a value naming no section is an operator error we REFUSE to paper over.
 *
 * `sourceModel`: the model of the tipo hierarchy109 names (null when unset or
 * unknown) — resolved by the caller against ITS database.
 */
export function provisionBlocker(row: RegistryRow, sourceModel: string | null): string | null {
	if (hierarchyTld(literal(row, HIERARCHY_TLD)) === null) {
		return 'the hierarchy has no valid TLD (hierarchy6) — cannot provision';
	}
	if (!hasTypology(row)) return 'the hierarchy has no typology (hierarchy9) — cannot provision';
	const source = literal(row, HIERARCHY_SOURCE_REAL_SECTION);
	if (source !== '' && sourceModel !== 'section') {
		return `the source section '${source}' (hierarchy109) is not a section — fix "Real section tipo" first`;
	}
	return null;
}

/**
 * The inputs provisionBlocker reads, for EVERY registry record, from a database
 * the engine pool is NOT bound to (the seed builder's scratch, over psql): one
 * json array of {section_id, string, relation, source_model}.
 */
export const REGISTRY_PROVISION_INPUTS_SQL = `SELECT COALESCE(json_agg(json_build_object(
	'section_id', h.section_id, 'string', h.string, 'relation', h.relation,
	'source_model', (SELECT o.model FROM dd_ontology o WHERE o.tipo = h.string->'${HIERARCHY_SOURCE_REAL_SECTION}'->0->>'value' LIMIT 1)
) ORDER BY h.section_id), '[]'::json) FROM "${HIERARCHY_MAIN_TABLE}" h WHERE h.section_tipo = '${HIERARCHY_SECTION}'`;

/**
 * Why provisioning did not happen, as the operator should read it. "already
 * generated" is the precondition firing on a PARTIAL ontology (the node records
 * exist but a dd_ontology node was purged): Rebuild is the honest fix — but only
 * named when "Force to create" may actually run here; otherwise the refusal's
 * reason is named instead of steering the operator at a door that refuses.
 */
async function provisionFailureMessage(
	sectionId: number,
	tld: string,
	detail: string,
	provision: { msg: string; errors: string[] },
): Promise<string> {
	if (!provision.msg.includes('already generated')) {
		return `provisioning failed: ${provision.errors.join('; ')}`;
	}
	const verdict = await classifyHierarchyRebuild(sectionId);
	return verdict.allowed
		? `the ontology of '${tld}' is INCOMPLETE (${detail}) — use Rebuild`
		: `the ontology of '${tld}' is INCOMPLETE (${detail}) — Rebuild is not available here (${verdict.reason}: ${verdict.detail})`;
}

/**
 * Converge ONE hierarchy to the invariant. THE only writer. Idempotent: the second run
 * reports `applied: []`. Safe on a live hierarchy — it never deletes anything.
 *
 * SERIALIZED PER REGISTRY RECORD (RCD-46, WC-2026-11-28-hierarchy-ensure-serialized):
 * the whole converge is ONE transaction that first takes the registry row FOR NO KEY
 * UPDATE (the rebuild's lock order: registry row before anything provisioning locks).
 * The root link rule reads "the section is empty" and then mints; unlocked, two
 * concurrent ensures (a double-clicked Generate) both read empty and both minted —
 * two parentless roots, and every later ensure answered "root ambiguous". Now the
 * second waits, reads the first one's committed root locator and keeps it. A THROWN
 * failure rolls every write of the converge back (a returned `ok:false` still commits
 * what it wrote, as before); joined to a caller's transaction, both are the caller's.
 */
export async function ensureHierarchy(
	sectionId: number,
	userId: number,
	options: EnsureOptions = {},
): Promise<EnsureResult> {
	const ambient = isInTransaction();
	try {
		return await withTransaction(async () =>
			convergeHierarchy(sectionId, userId, options, await lockRegistryRow(sectionId)),
		);
	} catch (error) {
		// Reads inside the rolled-back transaction may have cached its state.
		if (!ambient) await clearOntologyDerivedCaches();
		throw error;
	}
}

const NOTHING_TO_DO = 'Already consistent — nothing to do';

/** What a provisioning reports. Root is given no grant (RDA-929), so nobody else sees the sections yet. */
const provisionedLines = (tld: string, userId: number): string[] => [
	`provisioned the ontology (${tld}0, ${tld}1, ${tld}2)`,
	...(userId === SUPERUSER_ID
		? [`no user profile was given access to ${tld}1 and ${tld}2: set it in Profiles`]
		: []),
];

/**
 * The "active in thesaurus" flag: what the caller asked for, else what is stored, else Yes.
 * Written when it differs or its locator is bare. Returns what changed.
 */
async function convergeThesaurusFlag(
	sectionId: number,
	row: RegistryRow,
	asked: boolean | undefined,
): Promise<string[]> {
	const stored = locator(row, HIERARCHY_ACTIVE_IN_THESAURUS);
	const want = asked ?? (stored === null || siNoIsYes(stored, true));
	const settled =
		stored !== null && siNoIsYes(stored, want) && stored.from_component_tipo !== undefined;
	if (settled) return [];
	await write(
		sectionId,
		'relation',
		HIERARCHY_ACTIVE_IN_THESAURUS,
		siNoLocator(HIERARCHY_ACTIVE_IN_THESAURUS, want),
	);
	return [`active in thesaurus: ${want ? 'Yes' : 'No'}`];
}

/** ensureHierarchy's body, under the registry row lock; `lockedRow` was read FOR NO KEY UPDATE. */
async function convergeHierarchy(
	sectionId: number,
	userId: number,
	options: EnsureOptions,
	lockedRow: RegistryRow | null,
): Promise<EnsureResult> {
	const applied: string[] = [];
	const errors: string[] = [];
	const warnings: string[] = [];
	// The state goes back to the actor: its root checks answer in THEIR view (RCY-222).
	const viewer = await resolvePrincipal(userId);
	const fail = async (msg: string): Promise<EnsureResult> => ({
		ok: false,
		msg,
		errors: [...errors, msg],
		state: await inspectHierarchy(sectionId, viewer),
		applied,
		warnings,
	});

	if (options.admit !== undefined) {
		const admission = await admitRepair(options.admit, sectionId, lockedRow);
		if (admission === 'settled') {
			const state = await inspectHierarchy(sectionId, viewer);
			return { ok: true, msg: NOTHING_TO_DO, errors, state, applied, warnings };
		}
	}

	let row = lockedRow;
	if (row === null) return fail(`hierarchy record ${HIERARCHY_SECTION}/${sectionId} not found`);

	const currentSource = literal(row, HIERARCHY_SOURCE_REAL_SECTION);
	const blocker = provisionBlocker(
		row,
		currentSource === '' ? null : await getModelByTipo(currentSource),
	);
	if (blocker !== null) return fail(blocker);
	const tld = hierarchyTld(literal(row, HIERARCHY_TLD)) as string;

	// 1. the template the virtual sections clone. MUST precede provisioning.
	// DEFAULT it when unset — never OVERWRITE it (provisionBlocker refuses a set
	// value that names no section).
	if (currentSource === '') {
		await write(sectionId, 'string', HIERARCHY_SOURCE_REAL_SECTION, [
			{ id: 1, lang: 'lg-nolan', value: THESAURUS_SECTION },
		]);
		applied.push(`source section set to ${THESAURUS_SECTION}`);
	}

	// 2. the flags. A FULL active locator, or the portals cannot see the hierarchy.
	if (options.activate !== false && !activeCheck(row).ok) {
		await write(sectionId, 'relation', HIERARCHY_ACTIVE, siNoLocator(HIERARCHY_ACTIVE, true));
		applied.push('flagged active');
	}
	applied.push(...(await convergeThesaurusFlag(sectionId, row, options.activeInThesaurus)));

	// 3. the ontology. generateVirtualSection re-reads the record and sees the flags
	// above: it joins this transaction, on the connection that wrote them.
	// Asked about the sections the row DECLARES (unset → the `<tld>1`/`<tld>2`
	// convention, which is what provisioning is about to create anyway). A ROOT-ONLY
	// (case 2) hierarchy is NEVER provisioned: it has no `<tld>0/1/2` of its own, its
	// sections follow their ontology definition (HIER-REBUILD, owner decision D7).
	const ontology = await ontologyCheck(row, tld, declaredTargets(row, tld));
	if (!ontology.ok && !ontology.rootOnly) {
		const provision = await generateVirtualSection({
			section_tipo: HIERARCHY_SECTION,
			section_id: sectionId,
			userId,
		});
		if (!provision.ok) {
			return fail(await provisionFailureMessage(sectionId, tld, ontology.detail, provision));
		}
		applied.push(...provisionedLines(tld, userId));
		warnings.push(...provision.errors); // the profile grant: non-fatal, never silent (RDA-1602)
	}

	// 4. the target sections — defaulted when unset, never overwritten (see
	// ensureTargetSectionDefaults for the law).
	applied.push(...(await ensureTargetSectionDefaults(sectionId, tld, ontology.rootOnly)));

	// 5. the roots — resolve-or-create, never trust the stored locator.
	row = await readRegistry(sectionId);
	// Re-read AFTER step 4, so a target just defaulted is seen: the roots go into
	// the sections the row DECLARES, never into `<tld>1`/`<tld>2` derived behind
	// its back (that minted a second root in a section the operator never
	// pointed at, and left the declared one empty).
	for (const [componentTipo, targetSectionTipo] of declaredRoots(row, tld, ontology.rootOnly)) {
		const outcome = await ensureDeclaredRoot(
			sectionId,
			componentTipo,
			targetSectionTipo,
			row,
			{ tld, userId, rootOnly: ontology.rootOnly },
			{ ambiguousRootFallback: options.ambiguousRootFallback },
		);
		if (outcome.error !== null) errors.push(outcome.error);
		applied.push(...outcome.changed);
		warnings.push(...outcome.warnings);
	}

	// ANNOUNCE THE REGISTRY WRITE (2026-08-14). Everything above goes to the
	// registry through updateMatrixKeyData, which writes the row but fires NO
	// save event — this module is not the ordinary record-save path. That was
	// invisible until the hierarchy53/hierarchy58 pairing became READ DATA
	// (ontology/model_section.ts): defaulting an absent hierarchy53 here, or
	// provisioning a hierarchy, changes what a component_relation_model targets,
	// and without the event the pairing map (and every option list derived from
	// it) keeps the pre-write answer until an unrelated invalidation. Fired ONCE
	// per ensure, after the last write, and only when something actually
	// changed — no new writer, so the single-writer tripwire is unaffected.
	if (applied.length > 0) {
		const { fireSaveEvent } = await import('../section_record/save_event.ts');
		await fireSaveEvent(HIERARCHY_SECTION);
	}

	const state = await inspectHierarchy(sectionId, viewer);
	return {
		ok: state.usable && errors.length === 0,
		msg: state.usable
			? applied.length === 0
				? NOTHING_TO_DO
				: `Hierarchy '${tld}' is ready`
			: `Hierarchy '${tld}' is still incomplete`,
		errors,
		state,
		applied,
		warnings,
	};
}

/** A rebuild whose re-provisioning did not end usable: thrown to roll the teardown back. */
class RebuildRolledBack extends Error {
	constructor(readonly outcome: EnsureResult) {
		super(`hierarchy rebuild rolled back: ${outcome.msg}`);
	}
}

/** The safe tld a registry row declares (hierarchy6), or null. */
function registryTld(row: RegistryRow | null): string | null {
	return row === null ? null : hierarchyTld(literal(row, HIERARCHY_TLD));
}

/** The registry row, read FOR NO KEY UPDATE (ensure + rebuild: one writer per registry record; hierarchy6 cannot move under a teardown). */
async function lockRegistryRow(sectionId: number): Promise<RegistryRow | null> {
	const rows = (await sql.unsafe(
		`SELECT relation, string FROM "${HIERARCHY_MAIN_TABLE}"
		 WHERE section_tipo = $1 AND section_id = $2 FOR NO KEY UPDATE`,
		[HIERARCHY_SECTION, sectionId],
	)) as RegistryRow[];
	return rows[0] ?? null;
}

/**
 * The ROW locks of everything the teardown deletes — every `<tld>0` record
 * (section_id order) and the tld's ontology35 row — taken BEFORE the
 * projection lock. The ordinary record delete takes its row lock first and the
 * projection lock second (delete_record → projectOntologyRecordLifecycle), so
 * the rebuild must take them in the same order or the two deadlock (B1).
 */
async function lockTeardownRows(tld: string): Promise<void> {
	// A protected tld is refused before any teardown: nothing to row-lock.
	if (isProtectedTld(tld)) return;
	await sql.unsafe(
		'SELECT section_id FROM matrix_ontology WHERE section_tipo = $1 ORDER BY section_id FOR UPDATE',
		[`${tld}0`],
	);
	await sql.unsafe(
		`SELECT section_id FROM "matrix_ontology_main"
		 WHERE section_tipo = $1 AND ${hierarchyTldEqualsSql('$2')} ORDER BY section_id FOR UPDATE`,
		[ONTOLOGY_MAIN_SECTION, tld],
	);
}

/**
 * Inside the rebuild's transaction, in the one lock order (B1): the registry
 * row FOR UPDATE (A3 — read ONCE, its tld is the tld classified and torn
 * down), the tld's teardown rows, THEN the tld's projection lock; classify
 * under all of them and throw the refusal — with the checklist `state` —
 * unless owned. Answers the owned tld.
 */
async function lockAndAdmitRebuild(sectionId: number, viewer: Principal): Promise<string> {
	const row = await lockRegistryRow(sectionId);
	const declared = registryTld(row);
	if (declared !== null) {
		await lockTeardownRows(declared);
		await lockOntologyProjection([declared]);
	}
	const verdict = await classifyHierarchyRebuild(sectionId, row);
	if (verdict.allowed && verdict.tld !== null) return verdict.tld;
	throw teardownRefused(verdict.tld ?? '', verdict.reason ?? 'invalid_source', {
		detail: verdict.detail,
		coordinates: { section_tipo: HIERARCHY_SECTION, section_id: sectionId },
		state: await inspectHierarchy(sectionId, viewer),
	});
}

/**
 * "Force to create": delete the hierarchy's ontology FROM SCRATCH and provision it
 * again (owner decision D10) — every dd_ontology node of the tld, every `<tld>0`
 * record (legacy/install extras included), the tld's ontology35 row; then
 * `ensure`. The `<tld>1` TERMS are never touched, so ensure relinks the root.
 *
 * Only for an OWNED case 1 hierarchy (classifyHierarchyRebuild); otherwise
 * `ontology.teardown_refused` + `reason`, before any write. ONE transaction,
 * ONE lock order (lockAndAdmitRebuild): the registry row FOR UPDATE, the
 * teardown rows, the tld's projection lock; the classification read under
 * them, then the teardown and the re-provisioning. ANY failure after
 * admission — a provisioning that does not end usable, a SQL error anywhere in
 * the teardown or the provisioning — rolls the whole transaction back and
 * answers `ok:false` with the state re-inspected AFTER the rollback (nothing
 * changed). Joined to a caller's transaction, the rollback is the caller's:
 * the failure is re-thrown.
 *
 * RESIDUAL (B3, not this module's to fix): the per-record delete pipeline
 * (delete_record.ts steps 6-7) moves a record's media to `deleted/` and
 * settles its unpublish intent AFTER its own withTransaction returns — which,
 * joined to this one, is before the rebuild commits, and neither is undone by
 * a rollback. A `<tld>0` node record carrying media files or a diffusion
 * target would keep those side effects after a rolled-back rebuild. Ontology
 * node records carry neither today; deferring them to commit
 * (registerCommitAction) is a delete_record change, ledgered, not made here.
 */
export async function rebuildHierarchy(
	sectionId: number,
	userId: number,
	deleteRecord: (sectionTipo: string, sectionId: number) => Promise<unknown>,
	options: EnsureOptions = {},
): Promise<EnsureResult> {
	const ambient = isInTransaction();
	const viewer = await resolvePrincipal(userId);
	try {
		return await withTransaction(async () => {
			const tld = await lockAndAdmitRebuild(sectionId, viewer);
			await deleteOwnedHierarchyOntology({ owned: true, tld }, deleteRecord);
			const ensured = await ensureHierarchy(sectionId, userId, options);
			if (!ensured.ok) throw new RebuildRolledBack(ensured);
			if (ensured.state.tld !== tld) {
				throw new DedaloError('internal.invariant', {
					message: `rebuild of '${tld}' converged a hierarchy declaring '${ensured.state.tld}'`,
					coordinates: { section_tipo: HIERARCHY_SECTION, section_id: sectionId },
				});
			}
			return {
				...ensured,
				applied: [`tore down the ontology of '${tld}' (from scratch)`, ...ensured.applied],
			};
		});
	} catch (error) {
		// Reads inside the rolled-back transaction may have cached its state.
		await clearOntologyDerivedCaches();
		if (ambient || isTeardownRefusal(error)) throw error;
		return rolledBackOutcome(error, sectionId, viewer);
	}
}

/** The `ok:false` answer of a rolled-back rebuild — the state read AFTER the rollback. */
async function rolledBackOutcome(
	error: unknown,
	sectionId: number,
	viewer: Principal,
): Promise<EnsureResult> {
	const outcome = error instanceof RebuildRolledBack ? error.outcome : null;
	const cause =
		outcome === null ? loggedFailureSentence('hierarchy_state rebuild', error) : outcome.msg;
	return {
		ok: false,
		msg: `rebuild failed and was rolled back — nothing changed (${cause})`,
		errors: outcome === null ? [cause] : outcome.errors,
		state: await inspectHierarchy(sectionId, viewer),
		applied: [],
		warnings: [],
	};
}

/** Every hierarchy1 record's state — the maintenance overview (`viewer`: as inspectHierarchy). */
export async function inspectAllHierarchies(
	viewer: Principal | null = null,
): Promise<HierarchyState[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${HIERARCHY_MAIN_TABLE}" WHERE section_tipo = $1 ORDER BY section_id`,
		[HIERARCHY_SECTION],
	)) as { section_id: number }[];
	const states: HierarchyState[] = [];
	for (const row of rows) {
		states.push(await inspectHierarchy(Number(row.section_id), viewer));
	}
	return states;
}

/* --------------------------------------------------------------- registry */

/**
 * Drift of ONE hierarchy under the invariant this module owns: an ACTIVE
 * hierarchy must be usable. An inactive registry row (a shipped country
 * nobody activated) is not drift — its provisioning is deliberately absent.
 */
export function hierarchyIsDrifted(state: HierarchyState): boolean {
	const active = state.checks.find((check) => check.id === 'active')?.ok === true;
	return active && !state.usable;
}

/** The scoped ids that are no hierarchy1 record: nothing was judged for them (RDA-1167). */
function missingRecords(states: readonly HierarchyState[]): number[] {
	return states
		.filter((state) => state.checks.some((check) => check.id === 'registry' && !check.ok))
		.map((state) => state.section_id);
}

/**
 * The registry shape (core/reconcile/registry.ts, S-10): the hierarchy1
 * registry versus the provisioning it promises (ontology, root term, targets).
 * Apply = `ensureHierarchy` on each drifted row (the single writer, idempotent
 * — but it WRITES registry defaults and roots, so never automatically).
 * `scope` = hierarchy1 section ids.
 */
export const HIERARCHY_RECONCILE: ReconcileDefinition = {
	name: 'hierarchy',
	stores: [
		'hierarchy1 registry (active rows)',
		'hierarchy provisioning (ontology, root term, targets)',
	],
	description:
		'Check that every ACTIVE hierarchy is provisioned and browsable; apply runs ensure on each broken one (creates the missing root/targets, relinks a dangling root).',
	scopeLabel: 'hierarchy1 section id',
	applyInServer: {
		reason: 'it provisions dd_ontology nodes and hierarchy records, which the ontology caches hold',
	},
	schedule: 'operator',
	sources: ['src/core/ontology/hierarchy_state.ts'],
	async run({ apply, scope, actorUserId }) {
		// RCY-070: ensure WRITES (registry defaults, a root link, a root name in a
		// declared section, a minted root) — as the person who pressed apply, under
		// their grants, never as the superuser. A system run reports only.
		const actor = apply ? requireReconcileActor('hierarchy', actorUserId) : actorUserId;
		const viewer = actor === undefined ? null : await resolvePrincipal(actor);
		const states =
			scope === undefined
				? await inspectAllHierarchies(viewer)
				: await Promise.all(scope.map((id) => inspectHierarchy(Number(id), viewer)));
		const drifted = states.filter(hierarchyIsDrifted);
		const ensured: Record<number, EnsureResult> = {};
		let applied = 0;
		if (actor !== undefined && apply) {
			for (const state of drifted) {
				const outcome = await ensureHierarchy(state.section_id, actor);
				ensured[state.section_id] = outcome;
				if (outcome.ok) applied++;
			}
		}
		const missing = missingRecords(states);
		return {
			drift: drifted.length,
			applied,
			unjudged: unjudgedUnits({ missing }),
			detail: { inspected: states.length, missing, drifted, ensured },
		};
	},
};

/** For the gates (engineering/CONVENTIONS.md §3). */
export const __test = { classifyHierarchyRebuild };
