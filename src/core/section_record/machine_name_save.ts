/**
 * THE MACHINE-NAME SAVE RULES AT THE RECORD-WRITE CHOKEPOINT (plan §4,
 * WC-2026-11-04-ontology-machine-names). The pure rules and the restore kernel
 * live in ontology/machine_name_rules.ts; this module reads what they need —
 * the record before the write, UNDER ITS ROW LOCK, inside the write's own
 * transaction — and acts on the verdict:
 *
 *  - every SAVE door (record_write.ts persistRecordKeys and its siblings,
 *    persistAppendedKeyItems: the edit form, ts_object / dd_ts_api term saves,
 *    CSV/JSON import, MCP fields_write / records_write — all of them reach
 *    saveComponentData → these entries) → `assertMachineNameWrite` with the
 *    door's MODE (machine_name_rules.ts THE VERDICT, owner decisions D4–D7):
 *      · `stage` (a user's component save — persistRecordKeys, the atomic
 *        append): a write introducing a STAGED kind (without_flag / required /
 *        flag_mismatch) COMMITS, and the record is registered for the
 *        post-commit notice (staged_config_notices.ts registerStagedConfigRecord
 *        — counted + logged at COMMIT, a `ontology.machine_name_staged` notice
 *        where a collector listens); the projection holds the node meanwhile;
 *      · `strict` (D7 — the removal and observer doors, and ANY write run inside
 *        `withStrictMachineNameRules`: the converter's reconcile applies and its
 *        package-import rewrite): every introduced violation throws;
 *      · a HARD kind (invalid, the write-scoped D5 emptying, every override
 *        kind — D6) throws in both modes;
 *    a refusal is a typed `ontology.machine_name_*` DedaloError (400, caller)
 *    and its transaction rolls back;
 *  - the CONFIG STATE readers (`readNodeConfigState`, `configStateOf`): the
 *    live state of a whole record (no lock, the model from its live dd_ontology
 *    row) judged by the ONE predicate (nodeConfigDefects) — the save handler's
 *    `config_state`, the notice drain's recompute — plus, for a canonical record,
 *    the `model_unresolved` the projection would hold it for (configStateOf, its
 *    model tld installed). They may disagree with the projection on an overridden
 *    node (the projection judges the merged model);
 *    the projection's verdict is authoritative for a held node;
 *  - every RESTORE door (persistRestoredKeys: the TM component restore and the
 *    bulk revert-undo; persistRecordColumns / the birth: the TM whole-record
 *    restore and the undelete) → `convertRestoredKeys` / `convertRestoredColumns`:
 *    never refused, the restored state passes through the conversion kernel.
 *
 * SCOPE, decided without a database read (machine_name_rules.ts `machineNameScope`): a canonical node
 * section `<tld>0` (tld.ts requiredOntologyTld) whose write touches one of the
 * keys the rules read (TRIGGER_KEYS), or a localontology0 override touching
 * ontology42/43/44. Every other write pays one Set lookup. And the rules are
 * ARMED only on an ontology that defines ontology43 AND ontology44
 * (getModelByTipo): an ontology release older than them (the vendored 7.0 today)
 * has no component an operator could satisfy the guidance with, so nothing is
 * refused there and the parser's legacy rungs carry the names.
 *
 * KNOWN SIMPLIFICATIONS (stated, not hidden):
 *  - a canonical record is classified by ITS OWN model (ontology6), not the
 *    override-merged one the parser uses for an override (plan §5): an override
 *    that changes a node's model is reported by inspect, not refused here;
 *  - an undelete (birth) has no "current" record: its snapshot is compared with
 *    itself, so a legacy snapshot reborn into a converted tld stays legacy and
 *    shows up in inspect (`flag_mismatch` / rung counters) for the converter;
 *  - a conversion that writes ontology43/44 next to a restored ontology5 writes
 *    those siblings without a Time Machine row of their own (the restore door
 *    records the key it restored) — reported as a counter + log line.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { incrementCounter } from '../api/counter_store.ts';
import { AUDIT_TIPOS } from '../concepts/section.ts';
import { readDdOntologyRow, tldHoldsNodes } from '../db/dd_ontology.ts';
import { type MatrixJsonbColumn, readMatrixRecord } from '../db/matrix.ts';
import type { MatrixWriteValues } from '../db/matrix_write.ts';
import { readMatrixKeyForUpdate } from '../db/matrix_write.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import {
	deriveLegacyMachineName,
	isNameClassNode,
	LEGACY_NAME_LANG,
	modelNameOf,
} from '../ontology/machine_name.ts';
import {
	type CanonicalNameState,
	canonicalTransitionVerdict,
	convertRestoredMachineName,
	defectComponentsOf,
	flagFromItems,
	introducedViolation,
	literalStrings,
	type MachineNameRuleMode,
	type MachineNameScope,
	type MachineNameViolation,
	machineNameFlagItems,
	machineNameItems,
	machineNameScope,
	machineNameSectionScope,
	modelUnresolvedDefects,
	modelUnresolvedEntries,
	type NodeConfigDefectEntry,
	nodeConfigDefectEntries,
	nodeConfigDefects,
	type OverrideNameState,
	overrideNameViolations,
	type ProjectionDefect,
	type ProjectionModel,
	type RestoreConversion,
	type StoredLiteralItem,
	termItemsFromStored,
} from '../ontology/machine_name_rules.ts';
import {
	ONTOLOGY_IS_MODEL,
	ONTOLOGY_MACHINE_NAME,
	ONTOLOGY_MODEL,
	ONTOLOGY_OVERWRITE,
	ONTOLOGY_TERM,
	ONTOLOGY_USE_MACHINE_NAME,
} from '../ontology/ontology_tipos.ts';
import { getTermIdFromLocator } from '../ontology/parser.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
} from '../ontology/resolver.ts';
import { buildTipo, getTldFromTipo, requiredOntologyTld } from '../ontology/tld.ts';
import { ddoIsAuthorized, type Principal } from '../security/permissions.ts';

/** The record a rule reads (record_write.ts RecordWriteTarget, structurally). */
export interface MachineNameTarget {
	table: string;
	sectionTipo: string;
	sectionId: number;
}

/** One key write (record_write.ts SavePathItem, structurally). */
export interface MachineNameKeyWrite {
	column: MatrixJsonbColumn;
	key: string;
	value: unknown;
}

/**
 * True when this ontology defines both components — the rules' ARMING
 * condition (module header). Exported so the chokepoint opens its transaction
 * only for a write the rules will actually read.
 */
export async function machineNameComponentsDefined(): Promise<boolean> {
	return (
		(await getModelByTipo(ONTOLOGY_MACHINE_NAME)) !== null &&
		(await getModelByTipo(ONTOLOGY_USE_MACHINE_NAME)) !== null
	);
}

type Columns = Partial<Record<MatrixJsonbColumn, unknown>>;

/** The column a component's data lives in (its model's), or null when the tipo is unknown. */
async function columnOf(componentTipo: string): Promise<MatrixJsonbColumn | null> {
	const model = await getModelByTipo(componentTipo);
	return model === null ? null : (getColumnNameByModel(model) as MatrixJsonbColumn | null);
}

/** A column value as a keyed bag, or null when it is none (NULL, an array, a scalar). */
function bagOf(value: unknown): Record<string, unknown> | null {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
	return value as Record<string, unknown>;
}

/** A stored key value as items (PHP coerces a scalar to [$data]; absent → []). */
function asItems(value: unknown): unknown[] {
	if (value === undefined || value === null) return [];
	return Array.isArray(value) ? value : [value];
}

/** One component's raw items in a columns bag (null/'' holes dropped, like component_data). */
async function itemsOf(columns: Columns, componentTipo: string): Promise<unknown[] | null> {
	const column = await columnOf(componentTipo);
	if (column === null) return null;
	const items = asItems(bagOf(columns[column])?.[componentTipo]).filter(
		(item) => item !== null && item !== '',
	);
	return items.length > 0 ? items : null;
}

/** `columns` with the key writes applied (value null removes the key) — a fresh object. */
function withKeyWrites(columns: Columns, writes: readonly MachineNameKeyWrite[]): Columns {
	const out: Columns = { ...columns };
	for (const write of writes) {
		const bag = { ...(bagOf(out[write.column]) ?? {}) };
		if (write.value === null) delete bag[write.key];
		else bag[write.key] = write.value;
		out[write.column] = bag;
	}
	return out;
}

/** The record's columns under the row lock (empty when the row is absent). */
async function lockedColumns(target: MachineNameTarget): Promise<Columns> {
	// The lock is the row's: any key works (record_write.ts lockRecordRow).
	await readMatrixKeyForUpdate(
		target.table,
		target.sectionTipo,
		target.sectionId,
		'date',
		AUDIT_TIPOS.modifiedDate,
	);
	const record = await readMatrixRecord(target.table, target.sectionTipo, target.sectionId);
	return (record?.columns ?? {}) as Columns;
}

/** The model a canonical record names (its ontology6) and that model's live name (null = resolves to nothing). */
async function canonicalModel(columns: Columns): Promise<ProjectionModel> {
	const modelLocator = (await itemsOf(columns, ONTOLOGY_MODEL))?.[0] as
		| { section_tipo?: unknown; section_id?: unknown }
		| undefined;
	const modelTipo =
		modelLocator === undefined
			? null
			: await getTermIdFromLocator(modelLocator as Parameters<typeof getTermIdFromLocator>[0]);
	const model = modelTipo === null ? null : modelNameOf(await readDdOntologyRow(modelTipo)).model;
	return { modelTipo, model };
}

/** A canonical record's state for the rules: its name, flag, label and classification. */
function canonicalState(target: MachineNameTarget, columns: Columns): Promise<CanonicalNameState> {
	return canonicalModel(columns).then((model) => canonicalStateWith(target, columns, model));
}

/** canonicalState over an already-resolved model (configStateOf reuses it for model_unresolved). */
async function canonicalStateWith(
	target: MachineNameTarget,
	columns: Columns,
	{ modelTipo, model }: ProjectionModel,
): Promise<CanonicalNameState> {
	const tld = requiredOntologyTld(target.sectionTipo) as string;
	return {
		nameValues: literalStrings(await itemsOf(columns, ONTOLOGY_MACHINE_NAME)),
		flag: flagFromItems(await itemsOf(columns, ONTOLOGY_USE_MACHINE_NAME)),
		termItems: termItemsFromStored(await itemsOf(columns, ONTOLOGY_TERM)),
		nameClass: isNameClassNode({
			tipo: buildTipo(tld, target.sectionId),
			tld,
			is_model: flagFromItems(await itemsOf(columns, ONTOLOGY_IS_MODEL)) === true,
			model_tipo: modelTipo,
			model,
		}),
	};
}

/** The tipo of the node an override record overrides (its ontology42), or null. */
async function overriddenNodeTipo(columns: Columns): Promise<string | null> {
	const locator = (await itemsOf(columns, ONTOLOGY_OVERWRITE))?.[0];
	if (locator === undefined) return null;
	return getTermIdFromLocator(locator as Parameters<typeof getTermIdFromLocator>[0]);
}

/** The overridden node's effective flag: its derived row's, else the legacy derivation. */
async function nodeFlagOf(nodeTipo: string | null): Promise<boolean | null> {
	if (nodeTipo === null) return null;
	const row = await readDdOntologyRow(nodeTipo);
	if (row === null) return null;
	if (row.use_machine_name !== null && row.use_machine_name !== undefined) {
		return row.use_machine_name;
	}
	return deriveLegacyMachineName(row).use_machine_name;
}

/** An override record's state for the rules. */
async function overrideState(columns: Columns): Promise<OverrideNameState> {
	return {
		nameValues: literalStrings(await itemsOf(columns, ONTOLOGY_MACHINE_NAME)),
		overrideFlag: flagFromItems(await itemsOf(columns, ONTOLOGY_USE_MACHINE_NAME)),
		nodeFlag: await nodeFlagOf(await overriddenNodeTipo(columns)),
		// RCY-334: the lg-spa Term — the kernel's rename rung while no ontology43 is stated.
		legacyName: termItemsFromStored(await itemsOf(columns, ONTOLOGY_TERM))
			.filter((item) => item.lang === LEGACY_NAME_LANG)
			.map((item) => item.value),
	};
}

/** True when the write puts at least one non-empty ontology43 value. */
function writesName(writes: readonly MachineNameKeyWrite[]): boolean {
	return writes.some(
		(write) =>
			write.key === ONTOLOGY_MACHINE_NAME &&
			literalStrings(Array.isArray(write.value) ? write.value : null).some((value) => value !== ''),
	);
}

// --- The door mode -------------------------------------------------------------

/**
 * The STRICT scope (D7): every machine-name verdict run inside it is strict,
 * whatever mode its door declares — so an automated writer that reaches the
 * save door (the converter's saveComponentData calls, its persistRecordKeys
 * import rewrite) is refused instead of staged. AsyncLocalStorage, never a
 * module flag: two concurrent writers must never share it
 * (engineering/REQUEST_ISOLATION.md).
 */
const strictScope = new AsyncLocalStorage<true>();

/** Run `work` with every machine-name verdict strict (module header, D7). */
export function withStrictMachineNameRules<T>(work: () => Promise<T>): Promise<T> {
	return strictScope.run(true, work);
}

/** The mode a verdict applies: the strict scope wins over the door's declared mode. */
function effectiveMode(mode: MachineNameRuleMode): MachineNameRuleMode {
	return strictScope.getStore() === true ? 'strict' : mode;
}

/**
 * THE SAVE DOORS' CHECK — call INSIDE the write's transaction, before the
 * UPDATE: locks the row, reads it, and applies the door's verdict (module
 * header): throws a refused violation, registers a staged one. A write out of
 * scope, or on an ontology without ontology43/44, returns without a read.
 */
export async function assertMachineNameWrite(
	target: MachineNameTarget,
	writes: readonly MachineNameKeyWrite[],
	mode: MachineNameRuleMode,
): Promise<void> {
	const scope = machineNameScope(
		target.sectionTipo,
		writes.map((write) => write.key),
	);
	if (scope === null || !(await machineNameComponentsDefined())) return;
	const before = await lockedColumns(target);
	const after = withKeyWrites(before, writes);
	await assertMachineNameTransition(target, scope, before, after, writesName(writes), mode);
}

/**
 * THE ATOMIC APPEND's check (persistAppendedKeyItems, inside its transaction,
 * before the append): the `after` is the stored value of the key plus the
 * inserted items — what the concatenation will store.
 */
export async function assertMachineNameAppend(
	target: MachineNameTarget,
	column: MatrixJsonbColumn,
	key: string,
	inserts: readonly unknown[],
	mode: MachineNameRuleMode,
): Promise<void> {
	const scope = machineNameScope(target.sectionTipo, [key]);
	if (scope === null || !(await machineNameComponentsDefined())) return;
	const before = await lockedColumns(target);
	const value = [...asItems(bagOf(before[column])?.[key]), ...inserts];
	const after = withKeyWrites(before, [{ column, key, value }]);
	await assertMachineNameTransition(
		target,
		scope,
		before,
		after,
		writesName([{ column, key, value: [...inserts] }]),
		mode,
	);
}

/**
 * The verdict over an explicit before/after pair (the key doors and the append
 * share it): throws a refused violation; returns the STAGED violations the write
 * introduced (registered for the post-commit notice — empty when strict, or
 * when the write left the record as consistent as it found it).
 */
export async function assertMachineNameTransition(
	target: MachineNameTarget,
	scope: Exclude<MachineNameScope, null>,
	before: Columns,
	after: Columns,
	nameWritten: boolean,
	mode: MachineNameRuleMode,
): Promise<MachineNameViolation[]> {
	if (scope === 'canonical') {
		return canonicalVerdict(target, before, after, nameWritten, effectiveMode(mode));
	}
	await assertOverrideTransition(target, before, after, nameWritten);
	return [];
}

/** A canonical record's verdict: refuse (throw), or commit — registering a staged write. */
async function canonicalVerdict(
	target: MachineNameTarget,
	before: Columns,
	after: Columns,
	nameWritten: boolean,
	mode: MachineNameRuleMode,
): Promise<MachineNameViolation[]> {
	const state = await canonicalState(target, after);
	const verdict = canonicalTransitionVerdict(
		await canonicalState(target, before),
		state,
		nameWritten,
		mode,
	);
	if (verdict.refuse !== null) {
		const tld = requiredOntologyTld(target.sectionTipo) as string;
		throw machineNameRefusal(verdict.refuse, target, buildTipo(tld, target.sectionId), {
			flag: state.flag,
			nameClass: state.nameClass,
		});
	}
	if (verdict.staged.length > 0) await registerStaged(target);
	return verdict.staged;
}

/**
 * Hand a staged write to the notice module (inside the write's transaction: it
 * counts + logs at COMMIT and recomputes before any notice). CONVENTIONS §2
 * rationale 1 — CYCLE-BREAKING at a chokepoint seam: staged_config_notices.ts
 * reads the config state back through this module (configStateOf), so a static
 * edge here would close an import cycle.
 */
async function registerStaged(target: MachineNameTarget): Promise<void> {
	const { registerStagedConfigRecord } = await import('./staged_config_notices.ts');
	registerStagedConfigRecord(target);
}

/** An override record's verdict (D6): every introduced kind is HARD, whatever the mode. */
async function assertOverrideTransition(
	target: MachineNameTarget,
	before: Columns,
	after: Columns,
	nameWritten: boolean,
): Promise<void> {
	const afterState = await overrideState(after);
	const violation = introducedViolation(
		overrideNameViolations(await overrideState(before)),
		overrideNameViolations(afterState),
		nameWritten,
	);
	if (violation === null) return;
	const node = (await overriddenNodeTipo(after)) ?? `${target.sectionTipo}/${target.sectionId}`;
	throw machineNameRefusal(violation, target, node, {
		flag: afterState.nodeFlag,
		nameClass: null,
	});
}

// --- The config state (live builder) -------------------------------------------

/** One record's live machine-name state, by rule family (module header). */
export type NodeConfigState =
	| { scope: 'canonical'; state: CanonicalNameState }
	| { scope: 'override'; state: OverrideNameState };

/**
 * THE LIVE STATE BUILDER (module header): the record as stored now — NO row
 * lock (a reader, never a verdict), the model from its live dd_ontology row.
 * null when the section is outside the rules, the rules are not armed, or the
 * record does not exist.
 */
export async function readNodeConfigState(
	target: MachineNameTarget,
): Promise<NodeConfigState | null> {
	const live = await readLiveColumns(target);
	if (live === null) return null;
	if (live.scope === 'canonical') {
		return { scope: live.scope, state: await canonicalState(target, live.columns) };
	}
	return { scope: live.scope, state: await overrideState(live.columns) };
}

/** The record's stored columns and rule family, or null (not armed / out of scope / no record). */
async function readLiveColumns(
	target: MachineNameTarget,
): Promise<{ scope: NodeConfigState['scope']; columns: Columns } | null> {
	const scope = machineNameSectionScope(target.sectionTipo);
	if (scope === null || !(await machineNameComponentsDefined())) return null;
	const record = await readMatrixRecord(target.table, target.sectionTipo, target.sectionId);
	if (record === null) return null;
	return { scope, columns: (record.columns ?? {}) as Columns };
}

/**
 * A record's `config_state` (module header): every defect the ONE predicate
 * finds, with the components to fix — `{ defects: [] }` = complete. A canonical
 * record also reports the `model_unresolved` the projection would HOLD it for
 * (its own ontology6 names a model that resolves to nothing in an INSTALLED tld —
 * the hold rule of ontology_projection.ts nodeHoldDefects), so `[]` never
 * answers a record the projection will hold for its model. null = not armed /
 * out of scope / no record (the wire omits the key then).
 */
export async function configStateOf(
	target: MachineNameTarget,
): Promise<{ defects: NodeConfigDefectEntry[] } | null> {
	const live = await liveConfigDefects(target);
	return live === null ? null : { defects: live.defects };
}

/** The live defects of a record plus its rule family and the dd_ontology node it projects to. */
interface LiveConfigDefects {
	scope: NodeConfigState['scope'];
	/** The node the record projects to (canonical: `<tld><id>`; override: its ontology42), null = none. */
	nodeTipo: string | null;
	defects: NodeConfigDefectEntry[];
}

/** configStateOf's body, keeping the scope + node tipo the stamps need (one read of the record). */
async function liveConfigDefects(target: MachineNameTarget): Promise<LiveConfigDefects | null> {
	const live = await readLiveColumns(target);
	if (live === null) return null;
	if (live.scope === 'override') {
		const defects = overrideNameViolations(await overrideState(live.columns));
		return {
			scope: 'override',
			nodeTipo: await overriddenNodeTipo(live.columns),
			defects: nodeConfigDefectEntries('override', defects),
		};
	}
	const model = await canonicalModel(live.columns);
	const state = await canonicalStateWith(target, live.columns, model);
	const tld = requiredOntologyTld(target.sectionTipo) as string;
	return {
		scope: 'canonical',
		nodeTipo: buildTipo(tld, target.sectionId),
		defects: [
			...nodeConfigDefectEntries('canonical', nodeConfigDefects(state)),
			...modelUnresolvedEntries(await heldModelDefects(model, target)),
		],
	};
}

// --- The config stamps (staged machine-name config plan P4) --------------------

/**
 * THE WIRE STAMP of a record's machine-name configuration (staged machine-name
 * config plan P4, WC-2026-11-04-ontology-machine-names addendum S2): configStateOf's
 * `defects` plus `held` — the defects are non-empty AND the node already has a
 * dd_ontology row (the projection keeps that last good row; with no row the node is
 * simply not written, D3). ONE builder for every stamp — the save answer, the
 * `sections` entry of an edit read, the tree node (config_defects / config_held), the
 * record info — so they can never disagree with each other nor with configStateOf.
 */
export interface NodeConfigStamp {
	defects: NodeConfigDefectEntry[];
	held: boolean;
}

/** A record's stamp plus what a stamp consumer may need beside it (never on the wire). */
export interface RecordConfigStamp {
	scope: NodeConfigState['scope'];
	nodeTipo: string | null;
	stamp: NodeConfigStamp;
}

/**
 * The components whose VALUES a stamp states facts about, by rule family: DERIVED
 * from every component a defect entry can name (machine_name_rules.ts
 * defectComponentsOf — so a table change can never leave a named component
 * un-ACL-checked) plus what the verdict reads beside them (the override's ontology42
 * locator — `held`).
 */
const STAMP_COMPONENTS: Readonly<Record<NodeConfigState['scope'], readonly string[]>> = {
	canonical: defectComponentsOf('canonical'),
	override: [...defectComponentsOf('override'), ONTOLOGY_OVERWRITE],
};

/**
 * Whether a principal may receive a record's stamp (read-door component ACL,
 * WC-2026-09-03-read-door-component-acl): a stamp is DERIVED from component values,
 * so it is served only to a principal holding a read grant (>=1) on EVERY component
 * it states facts about (STAMP_COMPONENTS) — the section grant + record scope the
 * door already checked are not enough. All-or-nothing: a defect kind is a fact about
 * all of its components at once, and `held` / `applied` about the whole set. An
 * undefined principal (no request scope — internal callers) applies no filter, as
 * ddoIsAuthorized does.
 */
async function principalReadsStamp(
	principal: Principal | undefined,
	sectionTipo: string,
	scope: NodeConfigState['scope'],
): Promise<boolean> {
	for (const tipo of STAMP_COMPONENTS[scope]) {
		if (!(await ddoIsAuthorized(principal, sectionTipo, tipo))) return false;
	}
	return true;
}

/**
 * The stamp of one record BY ADDRESS, as `principal` may see it: null (every stamp
 * omits its key) when the section is outside the machine-name scope (decided without
 * a read — every other section pays one string test), has no matrix table, the rules
 * are not armed, the record does not exist, or the principal lacks a read grant on a
 * component the stamp states facts about (principalReadsStamp).
 */
export async function recordConfigStamp(
	sectionTipo: string,
	sectionId: number,
	principal: Principal | undefined,
): Promise<RecordConfigStamp | null> {
	const scope = machineNameSectionScope(sectionTipo);
	if (scope === null || !(await principalReadsStamp(principal, sectionTipo, scope))) return null;
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) return null;
	const live = await liveConfigDefects({ table, sectionTipo, sectionId });
	if (live === null) return null;
	return {
		scope: live.scope,
		nodeTipo: live.nodeTipo,
		stamp: { defects: live.defects, held: await isHeld(live) },
	};
}

/** held = defects non-empty AND the node's dd_ontology row exists (the row the projection keeps). */
async function isHeld(live: LiveConfigDefects): Promise<boolean> {
	if (live.defects.length === 0 || live.nodeTipo === null) return false;
	return (await readDdOntologyRow(live.nodeTipo)) !== null;
}

/** The tree node's form of a stamp (TsNodeData): the defect KINDS, and the held flag. */
export function treeConfigKeys(stamp: NodeConfigStamp | null): {
	config_defects?: string[];
	config_held?: true;
} {
	if (stamp === null || stamp.defects.length === 0) return {};
	return {
		config_defects: stamp.defects.map((defect) => defect.kind),
		...(stamp.held ? { config_held: true as const } : {}),
	};
}

/** The record's `model_unresolved`, kept only when it HOLDS the node (its model tld installed). */
async function heldModelDefects(
	model: ProjectionModel,
	target: MachineNameTarget,
): Promise<ProjectionDefect[]> {
	const defects = modelUnresolvedDefects(model);
	if (defects.length === 0 || model.modelTipo === null) return defects;
	const holds = await isModelTldInstalled(model.modelTipo, requiredOntologyTld(target.sectionTipo));
	return holds ? defects : [];
}

/**
 * Whether a node's model tipo belongs to an INSTALLED tld (OWNER RULING 2026-12-07): the
 * node's own tld (the one being projected), or one dd_ontology holds rows of (tldHoldsNodes,
 * read live — never the getActiveTlds cache, so a tld written earlier in the same
 * transaction counts). Every model is defined in the mandatory `dd` tld, so a model in a tld
 * that is NOT installed is an anomaly (a fixture, broken data) — never an editor's staged
 * state: it does not hold the node, which projects with model NULL as before, and the
 * installer's dangling-reference census (ontology_install.ts danglingDependencies) warns.
 * ONE rule for the projection's hold verdict (ontology_projection.ts nodeHoldDefects) and
 * the live config_state (configStateOf).
 */
export async function isModelTldInstalled(
	modelTipo: string,
	ownTld: string | null,
): Promise<boolean> {
	const tld = getTldFromTipo(modelTipo);
	if (tld === null) return false;
	return tld === ownTld || (await tldHoldsNodes(tld));
}

/** The ontology44 guidance a refusal names (an operator fixes the data with it). */
const FLAG = ONTOLOGY_USE_MACHINE_NAME;
const NAME = ONTOLOGY_MACHINE_NAME;

/** Per violation kind: its registered code and the operator sentence naming the fix. */
const REFUSALS: Record<
	MachineNameViolation['kind'],
	{
		code: ConstructorParameters<typeof DedaloError>[0];
		message: (node: string, rule: string) => string;
	}
> = {
	invalid: {
		code: 'ontology.machine_name_invalid',
		message: (node, rule) =>
			`machine name of ${node} refused: ${rule} (${NAME} is one value, no surrounding whitespace, no control character)`,
	},
	without_flag: {
		code: 'ontology.machine_name_without_flag',
		message: (node) =>
			`machine name of ${node} refused: ${FLAG} is No — set ${FLAG} to Yes first, or leave ${NAME} empty`,
	},
	required: {
		code: 'ontology.machine_name_required',
		message: (node) =>
			`write on ${node} refused: ${FLAG} is Yes and the node would have no machine name — fill ${NAME} (one value) first`,
	},
	flag_mismatch: {
		code: 'ontology.machine_name_flag_mismatch',
		message: (node) =>
			`write on ${node} refused: its model is named by a machine name but ${FLAG} is No — set ${FLAG} to Yes (and ${NAME}) first (D12)`,
	},
	override_flag: {
		code: 'ontology.machine_name_override_flag',
		message: (node) =>
			`override of ${node} refused: ${FLAG} is canonical-only — an override may not change it (leave ${FLAG} empty on the override)`,
	},
};

/** The typed refusal for one violation (registry: ontology.machine_name_*, 400 caller). */
function machineNameRefusal(
	violation: MachineNameViolation,
	target: MachineNameTarget,
	node: string,
	context: { flag: boolean | null; nameClass: boolean | null },
): DedaloError {
	const refusal = REFUSALS[violation.kind];
	const rule = violation.rule ?? violation.kind;
	return new DedaloError(refusal.code, {
		message: refusal.message(node, rule),
		details: violation.kind === 'invalid' ? { node, rule } : { node },
		coordinates: {
			table: target.table,
			section_tipo: target.sectionTipo,
			section_id: target.sectionId,
			tipo: node,
			reason: violation.kind,
			flag: String(context.flag),
			name_class: String(context.nameClass),
		},
	});
}

// --- The restore doors --------------------------------------------------------

/** Count + log one restore conversion that changed something (never silent). */
function reportConversion(
	target: MachineNameTarget,
	conversion: RestoreConversion,
	door: string,
): void {
	if (conversion.outcome === 'as_is' && conversion.flag === undefined) return;
	incrementCounter(`ontology_machine_name_restore_${conversion.outcome}`);
	if (conversion.outcome === 'ambiguous' || conversion.renamed) {
		console.warn(
			`[machine_name_save] ${door} ${target.sectionTipo}/${target.sectionId}: restore conversion ` +
				`${conversion.outcome}${conversion.renamed ? ' (the restore RENAMED the node — its published name changes)' : ''}; ` +
				`check ${NAME}/${FLAG}/${ONTOLOGY_TERM} with the ontology inspect`,
		);
	}
}

/** The key writes a conversion adds over `after` (ontology5 / ontology43 / ontology44). */
async function conversionWrites(
	conversion: RestoreConversion,
	after: Columns,
): Promise<MachineNameKeyWrite[]> {
	const writes: MachineNameKeyWrite[] = [];
	const push = async (key: string, value: unknown): Promise<void> => {
		const column = await columnOf(key);
		if (column !== null) writes.push({ column, key, value });
	};
	if (conversion.termItems !== undefined) {
		await push(ONTOLOGY_TERM, conversion.termItems.length > 0 ? conversion.termItems : null);
	}
	if (conversion.machineName !== undefined) {
		const existing = (await itemsOf(after, NAME))?.[0] as { id?: unknown } | undefined;
		const id = typeof existing?.id === 'number' ? existing.id : 1;
		await push(NAME, machineNameItems(conversion.machineName, id));
	}
	if (conversion.flag !== undefined) await push(FLAG, machineNameFlagItems(conversion.flag));
	return writes;
}

/** The conversion of a canonical `after` state against the node's `current` one. */
async function convertState(
	target: MachineNameTarget,
	current: Columns,
	after: Columns,
): Promise<RestoreConversion> {
	const state = await canonicalState(target, after);
	return convertRestoredMachineName({
		restored: {
			termItems: ((await itemsOf(after, ONTOLOGY_TERM)) ?? []) as StoredLiteralItem[],
			nameValues: state.nameValues,
			flag: state.flag,
		},
		current: {
			nameValues: literalStrings(await itemsOf(current, NAME)),
			flag: flagFromItems(await itemsOf(current, FLAG)),
		},
		nameClass: state.nameClass,
	});
}

/**
 * THE COMPONENT-RESTORE CONVERSION (persistRestoredKeys): the restored key
 * writes, plus whatever the conversion kernel adds or replaces. Call inside the
 * write's transaction. Out of scope / unarmed → the writes as given.
 */
export async function convertRestoredKeys<T extends MachineNameKeyWrite>(
	target: MachineNameTarget,
	writes: readonly T[],
	door: string,
): Promise<readonly T[]> {
	const scope = machineNameScope(
		target.sectionTipo,
		writes.map((write) => write.key),
	);
	if (scope !== 'canonical' || !(await machineNameComponentsDefined())) return writes;
	const current = await lockedColumns(target);
	const after = withKeyWrites(current, writes);
	const conversion = await convertState(target, current, after);
	reportConversion(target, conversion, door);
	const added = await conversionWrites(conversion, after);
	if (added.length === 0) return writes;
	const replaced = new Set(added.map((write) => write.key));
	return [...writes.filter((write) => !replaced.has(write.key)), ...(added as T[])];
}

/**
 * THE WHOLE-RECORD / BIRTH CONVERSION (persistRecordColumns, writeBirth): the
 * restored columns are rewritten IN PLACE (fresh column bags, the caller's are
 * never mutated). `live` = the row before the restore (null for a birth: the
 * snapshot is its own reference — see the module header).
 */
export async function convertRestoredColumns(
	target: MachineNameTarget,
	values: MatrixWriteValues,
	live: Columns | null,
	door: string,
): Promise<void> {
	if (machineNameScope(target.sectionTipo, columnKeysOf(values)) !== 'canonical') return;
	if (!(await machineNameComponentsDefined())) return;
	const after: Columns = { ...(live ?? {}), ...(values as Columns) };
	const conversion = await convertState(target, live ?? after, after);
	reportConversion(target, conversion, door);
	const writes = await conversionWrites(conversion, after);
	const converted = withKeyWrites(after, writes);
	for (const write of writes) {
		(values as Columns)[write.column] = converted[write.column];
	}
}

/** Every component key a whole-record payload carries, across its column bags. */
function columnKeysOf(values: MatrixWriteValues): string[] {
	return Object.values(values).flatMap((bag) => Object.keys(bagOf(bag) ?? {}));
}
