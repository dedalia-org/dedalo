/**
 * ONTOLOGY MACHINE-NAME SAVE RULES + THE RESTORE CONVERSION KERNEL (plan §4/§6,
 * WC-2026-11-04-ontology-machine-names). PURE: no database, no ontology reads —
 * the record-write chokepoint (section_record/machine_name_save.ts) reads the
 * record under its row lock, builds the states below and acts on the verdicts.
 *
 * THE RULES of an ontology node record (`<tld>0/<id>`) — which a save REFUSES
 * and which it STAGES is THE VERDICT below (D4–D7):
 *  - `invalid`        write an ontology43 value with leading/trailing whitespace
 *                     or a control character, or several distinct values (the
 *                     generic rule until the model typology brings per-model
 *                     grammars, plan §4/§7);
 *  - `without_flag`   leave a machine name on a LABEL-class node whose
 *                     effective flag is No (flag No → the name must be empty);
 *                     a name-class node at flag No may stage its name (below);
 *  - `required`       leave a flag-Yes node without a DERIVABLE machine name —
 *                     the question is "will the parser derive a non-NULL
 *                     `machine_name`?", so it is answered by the parser's own
 *                     kernel (machine_name.ts projectMachineName), bridge rungs
 *                     included: an empty ontology43 with the name in ontology5
 *                     lg-spa is NOT missing it (single_value counts only while
 *                     ontology44 is unset). AND, write-scoped, EMPTY a stated
 *                     ontology43 on a flag-Yes node, whatever else would derive:
 *                     a leftover label must never silently become the name
 *                     (canonicalTransitionVerdict, D5 — HARD). A NULL machine_name on a
 *                     matrix_table / table node sends data to the wrong table
 *                     (plan §11.1) — this is the S0 guard;
 *  - `flag_mismatch`  (owner decision D12) state flag No on a node the
 *                     classification names (a model definition, or a node whose
 *                     model is in NAME_MODELS) — never auto-converted: a
 *                     user save stages it (flagged until ontology44 is Yes), a
 *                     strict door refuses it with that guidance.
 * And on a localontology0 OVERRIDE record:
 *  - `override_flag`  state an ontology44 different from the node's flag — the
 *                     flag is canonical-only (a flip would silently rename or
 *                     translate a published name);
 *  - `invalid` / `without_flag` as above, against the NODE's flag.
 *
 * THE VERDICT ("a write may not INTRODUCE a violation" — staged config plan,
 * rewrite-internal ONTOLOGY_NODE_STAGED_CONFIG, owner decisions D4–D7): a verdict
 * is computed on the record before and after the write; only a violation the
 * write INTRODUCED matters — an unrelated label edit on a node that already
 * carries a defect is never blocked (the defect stays an inspect finding,
 * ontology_state machineNameDefects). Write-scoped exceptions: an ontology43
 * write is always checked against `invalid` and `without_flag` (a write that
 * restates a bad name is still a bad write). What an introduced violation DOES
 * depends on its kind and on the door's MODE (`canonicalTransitionVerdict`):
 *  - STAGED kinds (D4: `without_flag`, `required`, `flag_mismatch` — the
 *    multi-field state rules, `isStagedKind`): in `stage` mode (a user's
 *    component save) the write COMMITS and the record is reported as staged —
 *    the record is the editing surface and may be transiently inconsistent;
 *    the projection (dd_ontology) is what refuses it, holding the node at its
 *    last good row until the record is consistent again (`nodeConfigDefects*`);
 *  - HARD kinds (`invalid`, format / several values) and the write-scoped
 *    D5 rule (EMPTY a stated ontology43 while the node stays flag Yes — a stated
 *    flag does NOT disable the lg-spa rung, so emptying would publish a leftover
 *    label as the name) are refused in every mode;
 *  - in `strict` mode (D7: the automated converter doors, the removal and
 *    observer doors — a record delete's inverse strip of ontology6 included)
 *    EVERY introduced violation is refused and the transaction rolls back: no
 *    automation may leave an ontology record defective. Pre-existing defects
 *    still never block a strict door (a record delete must not be hostage to
 *    an unrelated staged edit);
 *  - every override kind (D6: `invalid`, `without_flag`, `override_flag`) is
 *    HARD in both modes — each is fixable by one field (empty the override's
 *    ontology43 / ontology44), so refusing it can never deadlock an editor.
 *
 * THE EDITOR ORDER: the edit form saves ONE component per request, so a
 * multi-field change passes through intermediate states. With the staged kinds
 * every order commits; the record is flagged until the last field lands. Two
 * orders stay refused: emptying a stated ontology43 while the flag is Yes (D5 —
 * set the flag No first, then empty the name) and any malformed name.
 *
 * THE NODE CONFIGURATION PREDICATE (`nodeConfigDefects`): ONE pure predicate
 * over a node's state, with two state builders — the live one at the chokepoint
 * (machine_name_save.ts readNodeConfigState: save notices, config_state) and the
 * projection one over the parser's own input (`nodeConfigDefectsFromInput`:
 * override-merged, model resolved against the parse being written, plus the
 * `model_unresolved`, which no save refuses). The live `config_state` adds the same
 * `model_unresolved` when it would HOLD the node (configStateOf: the record's own
 * model, its tld installed), so `defects: []` means "will project" for a canonical
 * record. The two may still disagree on an overridden node (the projection judges
 * the merged model); the projection verdict is the authoritative one for a held node.
 *
 * THE RESTORE CONVERSION (`convertRestoredMachineName`) — the Time Machine
 * doors (component restore, whole-record restore, undelete, bulk revert) are
 * NEVER refused: a restore puts back bytes the record once held. When the node
 * is already in the machine-name shape (it states ontology44 or holds an
 * ontology43 value) and the restored state carries a legacy name — ontology5
 * lg-spa on a flag-Yes node, the shape before the conversion — the kernel MOVES
 * it into ontology43, exactly as the v6 upgrade step and the converter do
 * (D16: lg-spa leaves ontology5; other langs stay as labels, D3). A node still
 * in the legacy shape is restored as is: a restore lands in the shape the node
 * has now, so no single node is converted ahead of its tld (P4). The kernel
 * never picks between several lg-spa values (class C): it leaves them and
 * reports. P3's converter reuses `legacyNameMove` for its L class.
 */

import { compareLocators, type Locator } from '../concepts/locator.ts';
import { canonicalizeStoredSectionId } from '../concepts/section_id.ts';
import {
	LEGACY_NAME_LANG,
	type MachineNameInput,
	projectMachineName,
	type TermItem,
} from './machine_name.ts';
import {
	DATA_NOLAN,
	ONTOLOGY_IS_MODEL,
	ONTOLOGY_MACHINE_NAME,
	ONTOLOGY_MODEL,
	ONTOLOGY_OVERWRITE,
	ONTOLOGY_TERM,
	ONTOLOGY_USE_MACHINE_NAME,
	RELATION_TYPE_LINK,
	SI_NO_NO,
	SI_NO_YES,
	YES_NO_SECTION,
} from './ontology_tipos.ts';
import { LOCAL_ONTOLOGY_SECTION, requiredOntologyTld } from './tld.ts';

// --- Scope: which writes the rules read ------------------------------------

/** The keys a canonical record's verdict depends on (name, flag, label, model, is_model). */
const TRIGGER_KEYS: ReadonlySet<string> = new Set([
	ONTOLOGY_MACHINE_NAME,
	ONTOLOGY_USE_MACHINE_NAME,
	ONTOLOGY_TERM,
	ONTOLOGY_MODEL,
	ONTOLOGY_IS_MODEL,
]);

/**
 * The keys an override's verdict depends on (its name, its flag, the node it
 * overrides — and its Term: on an override of a flag-Yes node that states no
 * ontology43, the lg-spa Term IS the rename, the kernel's first rung; RCY-334).
 */
const OVERRIDE_TRIGGER_KEYS: ReadonlySet<string> = new Set([
	ONTOLOGY_MACHINE_NAME,
	ONTOLOGY_USE_MACHINE_NAME,
	ONTOLOGY_OVERWRITE,
	ONTOLOGY_TERM,
]);

export type MachineNameScope = 'canonical' | 'override' | null;

/** Which rules a write onto `sectionTipo` touching `keys` is under (pure; no database). */
export function machineNameScope(sectionTipo: string, keys: Iterable<string>): MachineNameScope {
	const scope = machineNameSectionScope(sectionTipo);
	if (scope === null) return null;
	const triggers = scope === 'override' ? OVERRIDE_TRIGGER_KEYS : TRIGGER_KEYS;
	return [...keys].some((key) => triggers.has(key)) ? scope : null;
}

/**
 * The rule family of a section whatever key is written: a canonical node section,
 * the override section, or none (the config-state readers judge a whole record).
 */
export function machineNameSectionScope(sectionTipo: string): MachineNameScope {
	if (sectionTipo === LOCAL_ONTOLOGY_SECTION) return 'override';
	return requiredOntologyTld(sectionTipo) === null ? null : 'canonical';
}

// --- The generic name grammar -------------------------------------------------

/** Why one machine-name value is not a valid name (null = valid). */
export type MachineNameFormatRule = 'surrounding_whitespace' | 'control_character';

/** True when `value` holds a C0, DEL or C1 control character (a name is one printable line). */
function hasControlCharacter(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
	}
	return false;
}

/**
 * The ONE generic machine-name grammar until the model typology (C3) brings a
 * per-model one (SQL identifier, QName, domain token): no leading/trailing
 * whitespace, no control character. `''` is "no name", never a format fault.
 */
export function machineNameFormatViolation(value: string): MachineNameFormatRule | null {
	if (value === '') return null;
	if (hasControlCharacter(value)) return 'control_character';
	if (value.trim() !== value) return 'surrounding_whitespace';
	return null;
}

// --- The states the chokepoint builds ----------------------------------------

/** A canonical node record's machine-name state (after or before a write). */
export interface CanonicalNameState {
	/** ontology43 values (strings; `''` kept, read as absent). */
	nameValues: readonly string[];
	/** ontology44: true (dd64/1), false (any other locator), null (unset). */
	flag: boolean | null;
	/** ontology5 items (several per lang possible). */
	termItems: readonly TermItem[];
	/** The classification (machine_name.ts isNameClassNode) of the node in this state. */
	nameClass: boolean;
	/**
	 * The projection builder only: an unconverted override's legacy lg-spa rename
	 * (machine_name.ts MachineNameInput.overrideLegacyName) — the kernel's first
	 * rung, so it satisfies `required`. Absent on the live (record) builder.
	 */
	overrideLegacyName?: readonly string[] | null;
}

/** A localontology0 override record's machine-name state. */
export interface OverrideNameState {
	nameValues: readonly string[];
	/** The override's own ontology44 (null = not stated). */
	overrideFlag: boolean | null;
	/** The overridden node's effective flag; null when the override names no node. */
	nodeFlag: boolean | null;
	/**
	 * The override's lg-spa Term values (machine_name.ts overrideLegacyName): while
	 * it states no ontology43 they RENAME a flag-Yes node (RCY-334). Absent = none.
	 */
	legacyName?: readonly string[];
}

export type MachineNameViolationKind =
	| 'invalid'
	| 'without_flag'
	| 'required'
	| 'flag_mismatch'
	| 'override_flag';

export interface MachineNameViolation {
	kind: MachineNameViolationKind;
	/** For `invalid`: which rule (a format rule, or `single_value`). */
	rule?: MachineNameFormatRule | 'single_value';
}

/** Distinct non-empty values, first-seen order. */
function distinctNames(values: readonly string[]): string[] {
	return [...new Set(values.filter((value) => value !== ''))];
}

/** `invalid` for the first value breaking the grammar, or several distinct names. */
function formatViolation(values: readonly string[]): MachineNameViolation | null {
	const names = distinctNames(values);
	const grammar = grammarViolation(names);
	if (grammar !== null) return grammar;
	return names.length > 1 ? { kind: 'invalid', rule: 'single_value' } : null;
}

/** `invalid` for the first value breaking the name grammar (no single-value rule). */
function grammarViolation(values: readonly string[]): MachineNameViolation | null {
	for (const name of values) {
		const rule = machineNameFormatViolation(name);
		if (rule !== null) return { kind: 'invalid', rule };
	}
	return null;
}

/**
 * RCY-334 — the grammar over the name the parser would DERIVE, not only over
 * ontology43: on a flag-Yes node an empty ontology43 lets the lg-spa rung (or an
 * unconverted override's lg-spa rename) become the published machine_name, and a
 * Term typed as a label ('Título ') must not become a malformed identifier.
 */
function derivedNameViolation(
	state: CanonicalNameState,
	flag: boolean,
): MachineNameViolation | null {
	if (!flag) return null;
	const name = derivedName(state);
	return name === null ? null : grammarViolation([name]);
}

/** The effective flag of a canonical state: stated, else the classification (bridge rung). */
export function effectiveFlag(state: CanonicalNameState): boolean {
	return state.flag ?? state.nameClass;
}

/** Every rule a canonical node record breaks in this state (empty = valid). */
export function canonicalNameViolations(state: CanonicalNameState): MachineNameViolation[] {
	const flag = effectiveFlag(state);
	const invalid = formatViolation(state.nameValues) ?? derivedNameViolation(state, flag);
	const rules: [boolean, MachineNameViolationKind][] = [
		// A name-class node standing at flag No (its own flag_mismatch) may STAGE its
		// name first: with no lg-spa left (D16) flag Yes before a name is `required`,
		// so refusing the name too would leave no way out.
		[!flag && !state.nameClass && hasName(state.nameValues), 'without_flag'],
		[requiresName(state, flag, invalid), 'required'],
		[state.flag === false && state.nameClass, 'flag_mismatch'],
	];
	return [...(invalid === null ? [] : [invalid]), ...firedRules(rules)];
}

/** `required`: flag Yes and nothing derives a name. A malformed name is `invalid` alone. */
function requiresName(
	state: CanonicalNameState,
	flag: boolean,
	invalid: MachineNameViolation | null,
): boolean {
	return flag && invalid === null && derivedName(state) === null;
}

/** True when the values hold at least one non-empty name. */
function hasName(values: readonly string[]): boolean {
	return distinctNames(values).length > 0;
}

/** The kinds of the rules whose condition holds, as violations. */
function firedRules(rules: readonly [boolean, MachineNameViolationKind][]): MachineNameViolation[] {
	return rules.filter(([fired]) => fired).map(([, kind]) => ({ kind }));
}

/** The machine_name the parser would derive from this state (the parser's own kernel). */
function derivedName(state: CanonicalNameState): string | null {
	return projectMachineName({
		componentValues: state.nameValues,
		canonicalFlag: state.flag,
		overrideFlag: null,
		termItems: state.termItems,
		nameClass: state.nameClass,
		overrideLegacyName: state.overrideLegacyName ?? null,
	}).machine_name;
}

/** Every rule an override record breaks in this state. */
export function overrideNameViolations(state: OverrideNameState): MachineNameViolation[] {
	const invalid = formatViolation(state.nameValues) ?? legacyRenameViolation(state);
	const grammar = invalid === null ? [] : [invalid];
	const nodeFlag = state.nodeFlag;
	if (nodeFlag === null) return grammar; // names no node: only the grammar applies
	return [
		...grammar,
		...firedRules([
			[!nodeFlag && hasName(state.nameValues), 'without_flag'],
			[state.overrideFlag !== null && state.overrideFlag !== nodeFlag, 'override_flag'],
		]),
	];
}

/** RCY-334: an override's lg-spa rename of a flag-Yes node (no ontology43 stated) obeys the grammar. */
function legacyRenameViolation(state: OverrideNameState): MachineNameViolation | null {
	if (state.nodeFlag !== true || hasName(state.nameValues)) return null;
	return grammarViolation(distinctNames(state.legacyName ?? []));
}

/**
 * Every violation of `after` the write INTRODUCED (module header, THE VERDICT):
 * a kind `before` did not have, or a write-scoped kind the write restates.
 * `nameWritten` = the write touched ontology43 with at least one non-empty value.
 */
export function introducedViolations(
	before: readonly MachineNameViolation[],
	after: readonly MachineNameViolation[],
	nameWritten: boolean,
): MachineNameViolation[] {
	const had = new Set(before.map((violation) => violation.kind));
	return after.filter((violation) => {
		const writeScoped =
			nameWritten && (violation.kind === 'invalid' || violation.kind === 'without_flag');
		return writeScoped || !had.has(violation.kind);
	});
}

/** The first introduced violation, or null when the write may proceed (strict semantics). */
export function introducedViolation(
	before: readonly MachineNameViolation[],
	after: readonly MachineNameViolation[],
	nameWritten: boolean,
): MachineNameViolation | null {
	return introducedViolations(before, after, nameWritten)[0] ?? null;
}

/** How a door applies the verdict (module header): a user save stages, automation is strict. */
export type MachineNameRuleMode = 'stage' | 'strict';

/** The canonical kinds a user save may commit while the record is incomplete (D4). */
const STAGED_KINDS: ReadonlySet<MachineNameViolationKind> = new Set<MachineNameViolationKind>([
	'without_flag',
	'required',
	'flag_mismatch',
]);

/**
 * True for a STAGED kind (D4): a multi-field state rule a user save may leave
 * broken for a while (the projection holds the node meanwhile). False for the
 * HARD kinds — `invalid` (a malformed or multi-valued name) and `override_flag`
 * (D6) — refused at every door.
 */
export function isStagedKind(kind: MachineNameViolationKind): boolean {
	return STAGED_KINDS.has(kind);
}

/** What the chokepoint does with one canonical write: refuse it, or commit it (staged or clean). */
export interface MachineNameVerdict {
	/** The violation to refuse the write with (null = the write commits). */
	refuse: MachineNameViolation | null;
	/** The staged violations a committing write introduced (empty in strict mode). */
	staged: MachineNameViolation[];
}

/**
 * D5, write-scoped: the write EMPTIES a stated ontology43 on a node that stays
 * flag Yes — refused in every mode even when a bridge rung (lg-spa) would still
 * derive a name. Renaming (a new value in the same write) is not emptying.
 */
function emptiesStatedName(before: CanonicalNameState, after: CanonicalNameState): boolean {
	return hasName(before.nameValues) && !hasName(after.nameValues) && effectiveFlag(after);
}

/**
 * THE CANONICAL VERDICT the chokepoint applies (module header, THE VERDICT):
 * strict refuses the first introduced violation; stage refuses only a HARD
 * introduced kind and reports the STAGED ones; D5 is refused in both.
 */
export function canonicalTransitionVerdict(
	before: CanonicalNameState,
	after: CanonicalNameState,
	nameWritten: boolean,
	mode: MachineNameRuleMode,
): MachineNameVerdict {
	const introduced = introducedViolations(
		canonicalNameViolations(before),
		canonicalNameViolations(after),
		nameWritten,
	);
	const refusable =
		mode === 'strict'
			? introduced
			: introduced.filter((violation) => !isStagedKind(violation.kind));
	const d5: MachineNameViolation | null = emptiesStatedName(before, after)
		? { kind: 'required' }
		: null;
	const refuse = refusable[0] ?? d5;
	if (refuse !== null || mode === 'strict') return { refuse, staged: [] };
	return { refuse: null, staged: introduced.filter((violation) => isStagedKind(violation.kind)) };
}

/** The strict verdict's refusal alone (the converter's order checks, the pure gates). */
export function canonicalTransitionViolation(
	before: CanonicalNameState,
	after: CanonicalNameState,
	nameWritten: boolean,
): MachineNameViolation | null {
	return canonicalTransitionVerdict(before, after, nameWritten, 'strict').refuse;
}

// --- The node configuration predicate (module header) ------------------------

/**
 * THE PREDICATE: every rule a canonical node's state breaks — staged and hard
 * kinds alike (empty = the node's configuration is complete and projectable).
 */
export function nodeConfigDefects(state: CanonicalNameState): MachineNameViolation[] {
	return canonicalNameViolations(state);
}

/**
 * A defect the PROJECTION judges: every save kind plus `model_unresolved` (the
 * node names a model whose name resolves to nothing in the parse being written).
 * Deliberately NOT a MachineNameViolationKind: no save refuses it (the model is
 * another record), so the save's exhaustive refusal table never sees it.
 */
export type ProjectionDefectKind = MachineNameViolationKind | 'model_unresolved';

export interface ProjectionDefect {
	kind: ProjectionDefectKind;
	/** For `invalid`: which rule. */
	rule?: MachineNameViolation['rule'];
	/** For `model_unresolved`: the model tipo that resolves to nothing. */
	values?: unknown[];
}

/** The model the parse resolved for the node (parser: model_tipo + its machine-name model). */
export interface ProjectionModel {
	modelTipo: string | null;
	model: string | null;
}

/**
 * THE PROJECTION BUILDER (module header): the predicate over the parser's own
 * machine-name input — ontology43 override-resolved, the canonical flag, the
 * effective ontology5 items, the classification by the MERGED model, an
 * unconverted override's lg-spa rename — plus the override's flag (an override
 * may not state another flag than the node's: `override_flag`). With `model`
 * given, a model_tipo whose model resolves to nothing adds `model_unresolved`;
 * call it only AFTER any cross-package model fixpoint, or a model the same run
 * derives later reads as unresolved. Pure.
 */
export function nodeConfigDefectsFromInput(
	input: MachineNameInput,
	model?: ProjectionModel,
): ProjectionDefect[] {
	const state = projectionState(input);
	return [
		...nodeConfigDefects(state),
		...overrideFlagDefects(input.overrideFlag, effectiveFlag(state)),
		...modelUnresolvedDefects(model),
	];
}

/** The canonical state the parser's input stands for (override-resolved name, merged model). */
function projectionState(input: MachineNameInput): CanonicalNameState {
	return {
		nameValues: input.componentValues ?? [],
		flag: input.canonicalFlag,
		termItems: input.termItems ?? [],
		nameClass: input.nameClass,
		overrideLegacyName: input.overrideLegacyName ?? null,
	};
}

/** `override_flag` when an override states another flag than the node's effective one. */
function overrideFlagDefects(overrideFlag: boolean | null, nodeFlag: boolean): ProjectionDefect[] {
	return overrideFlag !== null && overrideFlag !== nodeFlag ? [{ kind: 'override_flag' }] : [];
}

/**
 * `model_unresolved` when the node names a model whose name resolves to nothing (the
 * parse's model, or the live record's — machine_name_save.ts configStateOf). Whether
 * it HOLDS the node is the caller's second question (the model's tld installed).
 */
export function modelUnresolvedDefects(model: ProjectionModel | undefined): ProjectionDefect[] {
	if (model === undefined || model.modelTipo === null || model.model !== null) return [];
	return [{ kind: 'model_unresolved', values: [model.modelTipo] }];
}

/** One defect kind as the config_state wire carries it: the kind and the components to fix. */
export interface NodeConfigDefectEntry {
	kind: string;
	components: string[];
}

/**
 * The components an operator edits to clear each kind (canonical record:
 * name/flag/classification; override record: its own name/flag). The UI marks
 * them; the order is the order to read them in.
 */
const CANONICAL_DEFECT_COMPONENTS: Readonly<Record<MachineNameViolationKind, readonly string[]>> = {
	invalid: [ONTOLOGY_MACHINE_NAME],
	without_flag: [ONTOLOGY_MACHINE_NAME, ONTOLOGY_USE_MACHINE_NAME],
	required: [ONTOLOGY_MACHINE_NAME, ONTOLOGY_USE_MACHINE_NAME],
	flag_mismatch: [ONTOLOGY_USE_MACHINE_NAME, ONTOLOGY_MODEL, ONTOLOGY_IS_MODEL],
	override_flag: [ONTOLOGY_USE_MACHINE_NAME],
};

const OVERRIDE_DEFECT_COMPONENTS: Readonly<Record<MachineNameViolationKind, readonly string[]>> = {
	invalid: [ONTOLOGY_MACHINE_NAME],
	without_flag: [ONTOLOGY_MACHINE_NAME],
	required: [ONTOLOGY_MACHINE_NAME],
	flag_mismatch: [ONTOLOGY_USE_MACHINE_NAME],
	override_flag: [ONTOLOGY_USE_MACHINE_NAME],
};

/**
 * EVERY defect kind a config_state entry can carry (the save kinds of the per-kind
 * tables + `model_unresolved`), derived from the tables. The client's per-kind
 * sentences (section/js/ontology_config_banner.js KIND_LABELS) and the
 * `ontology_config_kind_<kind>` labels are gated equal to it.
 */
export const CONFIG_DEFECT_KINDS: readonly ProjectionDefectKind[] = Object.freeze([
	...(Object.keys(CANONICAL_DEFECT_COMPONENTS) as MachineNameViolationKind[]),
	'model_unresolved',
]);

/** The component a held `model_unresolved` (canonical records only) is fixed on. */
const MODEL_UNRESOLVED_COMPONENTS: readonly string[] = [ONTOLOGY_MODEL];

/**
 * EVERY component a config_state entry of `scope` can name — the union of the
 * per-kind tables (+ `model_unresolved` on a canonical record), first-seen order.
 * The stamp's read-grant set is DERIVED from it (machine_name_save.ts
 * STAMP_COMPONENTS), so a component added to a table is ACL-checked automatically.
 * Pure.
 */
export function defectComponentsOf(scope: Exclude<MachineNameScope, null>): string[] {
	const table = scope === 'override' ? OVERRIDE_DEFECT_COMPONENTS : CANONICAL_DEFECT_COMPONENTS;
	const extra = scope === 'canonical' ? MODEL_UNRESOLVED_COMPONENTS : [];
	return [...new Set([...Object.values(table).flat(), ...extra])];
}

/** The config_state entries of a record's defects (one per kind, first-seen order). Pure. */
export function nodeConfigDefectEntries(
	scope: Exclude<MachineNameScope, null>,
	defects: readonly MachineNameViolation[],
): NodeConfigDefectEntry[] {
	const table = scope === 'override' ? OVERRIDE_DEFECT_COMPONENTS : CANONICAL_DEFECT_COMPONENTS;
	const kinds = [...new Set(defects.map((defect) => defect.kind))];
	return kinds.map((kind) => ({ kind, components: [...table[kind]] }));
}

/**
 * The config_state entry of a HELD `model_unresolved` (the record's ontology6 names a
 * model that resolves to nothing in an installed tld): fixed on ontology6. Pure.
 */
export function modelUnresolvedEntries(
	defects: readonly ProjectionDefect[],
): NodeConfigDefectEntry[] {
	return defects.some((defect) => defect.kind === 'model_unresolved')
		? [{ kind: 'model_unresolved', components: [...MODEL_UNRESOLVED_COMPONENTS] }]
		: [];
}

// --- The restore conversion kernel -------------------------------------------

/** One stored ontology5 item, as the kernel moves it (id and any other keys kept). */
export interface StoredLiteralItem {
	lang?: unknown;
	value?: unknown;
	[key: string]: unknown;
}

/** What a restored canonical record holds for the three keys, and what the node holds now. */
export interface RestoreConversionInput {
	/** The restored state (the record as the restore would store it). */
	restored: {
		termItems: readonly StoredLiteralItem[];
		nameValues: readonly string[];
		flag: boolean | null;
	};
	/** The node as it stands before the restore. */
	current: { nameValues: readonly string[]; flag: boolean | null };
	/** The classification in the restored state. */
	nameClass: boolean;
}

/** How a restore was converted (reported; never a refusal). */
export type RestoreConversionOutcome =
	/** The node is in the legacy shape, or nothing legacy was restored: stored as is. */
	| 'as_is'
	/** The restored lg-spa equals the name: the duplicate leaves ontology5 (lossless). */
	| 'deduplicated'
	/** The restored lg-spa became the machine name (it is what the restore meant then). */
	| 'moved'
	/** The restored state had no name at all: the node keeps its current one. */
	| 'kept_current'
	/** Several lg-spa values, or lg-spa differing from a restored ontology43: left, reported. */
	| 'ambiguous';

export interface RestoreConversion {
	outcome: RestoreConversionOutcome;
	/** Replacement ontology5 items (undefined = unchanged). */
	termItems?: StoredLiteralItem[];
	/** Replacement ontology43 name (undefined = unchanged). */
	machineName?: string;
	/** Replacement ontology44 flag (undefined = unchanged). */
	flag?: boolean;
	/** True when the move changed the node's current name (a rename from history). */
	renamed: boolean;
}

/** True when the node already lives in the machine-name shape. */
export function isConvertedShape(current: RestoreConversionInput['current']): boolean {
	return current.flag !== null || distinctNames(current.nameValues).length > 0;
}

/** The distinct non-empty lg-spa values of ontology5 items. */
function legacyNames(items: readonly StoredLiteralItem[]): string[] {
	return distinctNames(
		items
			.filter((item) => item.lang === LEGACY_NAME_LANG)
			.map((item) => (typeof item.value === 'string' ? item.value : String(item.value ?? ''))),
	);
}

/** ontology5 items without their lg-spa items (the D16 move). */
export function withoutLegacyNameItems(items: readonly StoredLiteralItem[]): StoredLiteralItem[] {
	return items.filter((item) => item.lang !== LEGACY_NAME_LANG);
}

/**
 * The L-class move over one node's ontology5 items (shared with P3's converter):
 * the single lg-spa value becomes the name and leaves ontology5; null when there
 * is no single lg-spa value (none → nothing to move; several → class C).
 */
export function legacyNameMove(
	items: readonly StoredLiteralItem[],
): { name: string; termItems: StoredLiteralItem[] } | null {
	const names = legacyNames(items);
	if (names.length !== 1) return null;
	return { name: names[0] as string, termItems: withoutLegacyNameItems(items) };
}

/**
 * THE RESTORE KERNEL (module header). Pure: says what the restore must store
 * for ontology5 / ontology43 / ontology44; the chokepoint writes it.
 */
export function convertRestoredMachineName(input: RestoreConversionInput): RestoreConversion {
	if (!isConvertedShape(input.current)) return { outcome: 'as_is', renamed: false };
	const restoredFlag = input.restored.flag;
	const flag = restoredFlag ?? input.current.flag ?? input.nameClass;
	// The node states its flag; a restored state that does not is given it back.
	const flagFix = restoredFlag === null ? { flag } : {};
	const name = flag ? convertRestoredName(input) : { outcome: 'as_is' as const, renamed: false };
	return { ...name, ...flagFix };
}

/** The name half of the restore kernel, for a flag-Yes node. */
function convertRestoredName(input: RestoreConversionInput): RestoreConversion {
	const spa = legacyNames(input.restored.termItems);
	const restoredName = distinctNames(input.restored.nameValues);
	// Several candidates on either side: never a pick (class C).
	if (Math.max(spa.length, restoredName.length) > 1)
		return { outcome: 'ambiguous', renamed: false };
	const currentName = distinctNames(input.current.nameValues)[0] ?? null;
	if (spa.length === 1) {
		return convertLegacyName(input, spa[0] as string, restoredName[0] ?? null, currentName);
	}
	return keepCurrentName(restoredName.length > 0, currentName);
}

/** No legacy name restored: a nameless restored state keeps the node's current name. */
function keepCurrentName(restoredHasName: boolean, currentName: string | null): RestoreConversion {
	if (restoredHasName || currentName === null) return { outcome: 'as_is', renamed: false };
	return { outcome: 'kept_current', machineName: currentName, renamed: false };
}

/** A restored state carrying ONE legacy lg-spa name: moved, deduplicated, or left (D3). */
function convertLegacyName(
	input: RestoreConversionInput,
	legacy: string,
	restoredName: string | null,
	currentName: string | null,
): RestoreConversion {
	const termItems = withoutLegacyNameItems(input.restored.termItems);
	if (restoredName === null) {
		const renamed = currentName !== null && currentName !== legacy;
		return { outcome: 'moved', termItems, machineName: legacy, renamed };
	}
	if (restoredName === legacy) return { outcome: 'deduplicated', termItems, renamed: false };
	// Both stated and different: the lg-spa stays a label (D3), reported.
	return { outcome: 'ambiguous', renamed: false };
}

// --- Stored shapes the conversion writes -------------------------------------

/** The ontology43 items a machine name is stored as (one lg-nolan literal). */
export function machineNameItems(name: string, id = 1): Record<string, unknown>[] {
	return [{ id, lang: DATA_NOLAN, value: name }];
}

/** The ontology44 items a flag is stored as (the dd64 yes/no locator). */
export function machineNameFlagItems(flag: boolean): Record<string, unknown>[] {
	return [
		{
			id: 1,
			type: RELATION_TYPE_LINK,
			section_id: canonicalizeStoredSectionId(flag ? SI_NO_YES : SI_NO_NO),
			section_tipo: YES_NO_SECTION,
			from_component_tipo: ONTOLOGY_USE_MACHINE_NAME,
		},
	];
}

/** A stored si/no flag off raw items: true (dd64/1), false (other locator), null (empty). */
export function flagFromItems(items: readonly unknown[] | null): boolean | null {
	const first = items?.[0] as Locator | undefined;
	if (first === undefined || first === null) return null;
	// the locator law (loose-numeric section_id), never an inline ===
	return compareLocators(first, { section_id: SI_NO_YES } as unknown as Locator, ['section_id']);
}

/** The string values of literal items (`''` kept; non-string scalars stringified). */
export function literalStrings(items: readonly unknown[] | null): string[] {
	const out: string[] = [];
	for (const item of items ?? []) {
		const value = (item as { value?: unknown } | null)?.value;
		if (typeof value === 'string' || typeof value === 'number') out.push(String(value));
	}
	return out;
}

/** ontology5 items as kernel TermItems (non-lang items skipped). */
export function termItemsFromStored(items: readonly unknown[] | null): TermItem[] {
	const out: TermItem[] = [];
	for (const item of items ?? []) {
		const literal = item as StoredLiteralItem | null;
		if (literal !== null && typeof literal.lang === 'string') {
			out.push({ lang: literal.lang, value: String(literal.value ?? '') });
		}
	}
	return out;
}
