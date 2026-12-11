/**
 * STAGED MACHINE-NAME CONFIG — SAVE ALWAYS, PROJECT ONLY WHEN VALID (2026-12-07,
 * owner decisions D1–D7; WC-2026-11-04-ontology-machine-names addendum 2026-12-07,
 * WC-2026-10-21-ontology-projection-guard / -record-lifecycle / -update-rebuild addenda).
 *
 * THE DEFECT THIS GATE PINS. The machine-name invariant of an ontology node spans
 * several components — ontology43 (name), ontology44 (flag), ontology6 / ontology30
 * (model → name class), ontology5 lg-spa (legacy rung) — but every door writes ONE
 * component per call. Before 2026-12-07 a save that INTRODUCED any violation was
 * refused, so a wrong configuration could not be reverted from any user door:
 * Yes→No on a label node was refused in both orders (flag No first → `without_flag`;
 * name empty first → `required`), and a name-class node could not leave its class.
 * And the save refusal was the ONLY write-time guard: every dd_ontology writer
 * projected whatever parsed.
 *
 * WHAT IS ASSERTED (outcomes only, each through the real door):
 *   G1  Yes→No on a label-class node, one component per call, through THREE doors —
 *       the dd_core_api save handler (dispatchRqo, the envelope the client reads),
 *       MCP fields_write (setField), a CSV import row (tool_import_dedalo_csv):
 *       flag No first → ok, the record stored, the dd_ontology row BYTE-IDENTICAL
 *       (held, kept), and what THAT door delivers: ONE `ontology.machine_name_staged`
 *       notice naming the node on a dispatched envelope (the save handler; a
 *       foreground import inside the collector), the counter +1 on the MCP STDIO
 *       shape (no collector — the stated limit); then empty ontology43 → ok, NO
 *       notice, `config_state.defects = []`; the node projects again only now (a
 *       new row: no name, flag No). The APPEND door (an `insert` →
 *       persistAppendedKeyItems) stages too: a name inserted on a flag-No node
 *       commits, noticed, the row kept.
 *   G2  a NAME-class node (model `table`) leaves its class in two orders — every
 *       save lands, the node is held until the record is consistent.
 *   G3  the HARD kinds stay refused in stage mode: `invalid` (format, several
 *       values — by set_data AND by an `insert` appending a second value), D5
 *       (empty a stated ontology43 while the flag stays Yes), and every override
 *       kind (D6: `invalid`, `without_flag`, `override_flag`); the record is
 *       byte-identical after each.
 *   G4  the projection guard on the doors this gate owns: a held node's row is
 *       kept by the single-record door and by the rebuild (no orphan delete,
 *       `held` reported, `inSync` true), a defective BIRTH writes no row, a held
 *       row whose machine-name pair is NULL is filled and the boot derive is
 *       idempotent over it, the identifier-grammar repair keeps a held row
 *       (`kept_held`, never deleted), and a held row that is BOTH underived and a
 *       legacy grammar violator is left (named), never re-upserted — the tld's
 *       rebuild, the boot derive's re-rebuild and the repair's rebuild stay ok (rolled-back planting, the
 *       parent CHECK dropped inside it). THE RELEASE DOORS (D2): the export refuses
 *       a held tld before any io AND at its re-check after the dumps (the
 *       manifest is then NOT written), the seed compiler's release check
 *       (ontology_state.ts releaseSyncLines, AND the compiler's own
 *       scripts/seed_build_child.ts requireInSync driven over the same tld — the
 *       wiring) answers an error naming the node and no "in sync" line, and the
 *       test-TLD materializer refuses a held node.
 *       (setRecords / lifecycle / update / activation / model fixpoint legs live
 *       in their own single-writer gates — ontology_projection_guard_native,
 *       ontology_record_lifecycle_native, ontology_update_shell_native,
 *       ontology_derive_packages_native, ontology_state_native.)
 *   G5  the notice rides the COMMIT: a rolled-back staged save counts, logs and
 *       notifies nothing; G5b a stage-then-fix in ONE transaction counts once and
 *       notifies nothing (the drain recomputes); the STRICT doors (D7) still
 *       refuse, each through its REAL entry: the converter's applyClass
 *       (runReconcile ontology_machine_names) and its package import rewrite
 *       (convertImportedMachineNames) — a conversion save redirected by a spy
 *       into a staged-kind write must roll back, which only their strict scope
 *       does —, the observer mirror / resave doors, a relation removal
 *       (portal delete_locator → persistRelationRemovalKeys). G5c a staged write
 *       rolled back TO A SAVEPOINT then staged again and committed: counted once,
 *       noticed (the dedupe follows the commit queue). G5g TWO staged writes of
 *       the same record committed in one transaction: counted once, noticed once
 *       (the per-transaction dedupe at COMMIT). G5d a FAILURE envelope —
 *       thrown after the commit, or an ok:false body a handler returns — carries
 *       no notices (ERRORS_SPEC §3), the commit still counted. G5e the generic
 *       dispatch drain through a NON-save action (a foreground tool_request CSV
 *       import, the real dispatchRqo). G5f a staged write below a read floor
 *       (read_floor.ts asCaller's derived context) is still noticed.
 *   G7  `model_unresolved` holds ONLY a model whose tld IS installed (owner ruling
 *       2026-12-07: every model is defined in the mandatory `dd` tld, so a model in a tld
 *       that is not installed is an anomaly, not an editor's staged state): a node whose
 *       model names an UNINSTALLED zz tld projects (model NULL, not held) at the record
 *       door and in the rebuild — the installer's dangling census then warns
 *       (install_ontology_door_native (b)); a node whose model names a tipo absent from
 *       an INSTALLED tld (`dd`) after the fixpoint is held (no row). Each leg also pins
 *       the save answer's `config_state` (`[]` / `model_unresolved` → ontology6: the
 *       wire never says "complete" for a node the projection holds). Mutants
 *       (machine_name_save.ts isModelTldInstalled): always installed → the first leg
 *       red; never installed → the second; configStateOf's model entries dropped → the
 *       second.
 *   G6  `config_state` on the save answer: present for ANY in-scope key (a save
 *       of a component the rules do not read still reports the record's state),
 *       `[]` when complete — never omitted while armed; a FAILING post-commit
 *       read omits the key and the committed save still answers ok:true.
 *   G6 (S2) THE SAME STAMP ON EVERY READ DOOR (plan P4; machine_name_save.ts
 *       recordConfigStamp, one builder): the EDIT read's `sections` entry
 *       `config_state` {defects, held} (a list read never), the tree node
 *       (get_node_data AND get_children_data) `config_defects` (kinds, only when
 *       non-empty) + `config_held` (only when also a row), `record_info.config_state`
 *       {defects, held, applied}; the save answer's `held`. Legs: complete (`[]`, the
 *       tree silent, applied true), staged with a row (held everywhere), defective
 *       birth (held false, no config_held), applied=false (complete, row still the
 *       previous configuration) → true after projection, out of scope (dd153/1)
 *       and NOT ARMED (machineNameComponentsDefined spied false) carry nothing.
 *       READ-DOOR COMPONENT ACL (WC-2026-09-03-read-door-component-acl): a caller
 *       holding the section but 0 on ANY ONE stamp component (ontology43/44/6/30, the
 *       set pinned literally; ddoIsAuthorized spied for that one pair per pass) gets
 *       NO stamp at any door nor in its save answer — all-or-nothing
 *       (machine_name_save.ts principalReadsStamp); an override record likewise with
 *       0 on ontology43/44/42 (edit entry + record_info). A record_info read with no
 *       principal at all (outside a request scope) omits config_state (fail closed). An OVERRIDE
 *       record (localontology0, built raw — D6 refuses the kind at every save door):
 *       `without_flag` held against the node its ontology42 names (edit entry +
 *       record_info), a complete one `[]` with `applied` null (canonical only). A
 *       Time Machine edit read (sqo.mode 'tm') stamps no entry — its rows are dd15
 *       snapshots, outside the machine-name scope; the live record beside it is.
 *       Mutants red: isHeld always false, applied always true, the edit-entry stamp
 *       dropped, the component-grant check dropped / narrowed to one tipo / checked
 *       on the first tipo only / ontology42 dropped from the override set (denied
 *       legs), record_info's no-principal fail-closed dropped, the override's
 *       nodeTipo null, applied computed for an override (override leg — the record_info
 *       `scope === 'canonical'` guard and nodeConfigApplied's own localontology0 return
 *       are TWO guards of one outcome: dropping either alone is an equivalent mutant,
 *       dropping both reds). The out-of-scope leg's LOAD row on the SHARED dd153 is
 *       swept by id above this file's high-water mark (countLoadRows / sweepLoadRows).
 *
 * MUTATION PROOF (the plan's list; each reddens the leg named): the predicate a
 * no-op (G1 held-row / G4), a door guard dropped (G4), the orphan exclusion
 * dropped (G4 rebuild), the inSync exclusion dropped (G4 rebuild), the collector
 * drain dropped (G1 notice), the per-transaction recompute dropped (G5b), strict
 * mode dropped (G5 strict), `config_state` omitted when empty (G1/G6), each
 * withStrictMachineNameRules call of the converter dropped / an observer door
 * flipped to `stage` (G5 real-door legs), the export re-check dropped, the
 * release check's held branch dropped, the compiler's requireInSync reverted to a
 * bare inSync loop / its errors dropped, the materializer's refusal dropped, the
 * repair's held exclusion dropped (G4 release legs), the reclaim's under-lock held
 * filter dropped (ontology_state.ts reclaimRows — G4 reclaim + race legs), applyRepair's
 * merge of the rebuild's keptHeld dropped (G4 race), the child's answerOk reporting ok
 * over errors (G4 seed refusal), the held-row fill's grammar
 * skip dropped (G4 held violator), the append's mode flipped to strict (G1 append)
 * or a hard kind staged there (G3 append), the config_state try/catch dropped (G6
 * fail-soft), the dedupe moved back to registration (G5c), the dedupe dropped
 * (firstAtCommit always true — G5g), the dispatch drain
 * run on a failure envelope (G5d returned), the dispatch drain dropped (G5e),
 * asCaller's stagedConfig forward dropped (G5f).
 *
 * THE SITUATION IS BUILT: raw `matrix_ontology` records of the `zzsg` scratch
 * section (test/helpers/machine_name_scratch.ts) plus allocator-minted
 * `localontology0` overrides, projected through the engine's own rebuild. Needs
 * the suite DB with ontology43/44 defined (the vendored release arms the rules —
 * asserted, never assumed). Swept before and after; zero residue asserted
 * (dd_ontology, matrix_ontology, TM, counters, the tld's registry row, activity
 * rows of both sections, the dd800 bulk-run notes + their TM rows, the import
 * staging dir — every fs write under the MARKED suite media root, the root user's
 * import dir only file by file). A leg OWNS its record and stages what it needs itself, so any
 * leg runs alone (`-t`) or in any order; the legs that write the whole tld
 * (the converter's census, the materializer) seed and delete their record
 * inside the leg, or run last.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { answerOk, requireInSync } from '../../scripts/seed_build_child.ts';
import { setField } from '../../src/ai/mcp/tools/fields_write.ts';
import { config } from '../../src/config/config.ts';
import { getCounters } from '../../src/core/api/counters.ts';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { tldHoldsNodes } from '../../src/core/db/dd_ontology.ts';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { toErrorEnvelope } from '../../src/core/errors/convert.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { requireTestMediaRoot } from '../../src/core/media/test_media_root.ts';
import * as aliasModule from '../../src/core/ontology/alias.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { applyRepair } from '../../src/core/ontology/identifier_grammar.ts';
import {
	convertImportedMachineNames,
	ONTOLOGY_MACHINE_NAMES,
} from '../../src/core/ontology/machine_name_reconcile.ts';
import {
	defectComponentsOf,
	machineNameFlagItems,
} from '../../src/core/ontology/machine_name_rules.ts';
import * as ontologyStateModule from '../../src/core/ontology/ontology_state.ts';
import {
	deriveUnderivedMachineNames,
	inspectOntology,
	type OntologyState,
	rebuildOntology,
	releaseSyncLines,
	releaseSyncVerdict,
} from '../../src/core/ontology/ontology_state.ts';
import { getModelByTipo } from '../../src/core/ontology/resolver.ts';
import { registerAllReconciles } from '../../src/core/reconcile/catalog.ts';
import { runReconcile } from '../../src/core/reconcile/registry.ts';
import * as componentDataModule from '../../src/core/resolve/component_data.ts';
import { getRecordInfo } from '../../src/core/section/record/record_info.ts';
import * as saveComponentModule from '../../src/core/section/record/save_component.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import * as machineNameSave from '../../src/core/section_record/machine_name_save.ts';
import { withStrictMachineNameRules } from '../../src/core/section_record/machine_name_save.ts';
import {
	OntologyNodeConfigHeld,
	ontologyNodeAddress,
	projectOntologyNode,
} from '../../src/core/section_record/ontology_projection.ts';
import * as recordWrite from '../../src/core/section_record/record_write.ts';
import {
	drainStagedConfigNotices,
	withStagedConfigCollector,
} from '../../src/core/section_record/staged_config_notices.ts';
import * as permissionsModule from '../../src/core/security/permissions.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { searchHopFloor } from '../../src/core/security/read_floor.ts';
import {
	currentRequestContext,
	runWithRequestContext,
} from '../../src/core/security/request_context.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { materializeTestTldOntology } from '../../src/core/test_data/test_tld_materialize.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import { runExportOntologies } from '../../tools/tool_ontology_parser/server/tool_ontology_parser.ts';
import { countActivityRows, sweepActivityRows } from '../helpers/activity_rows.ts';
import { mustGet } from '../helpers/assert.ts';
import {
	deleteMachineNameScratch,
	modelTipoNamed,
	type ScratchRecord,
	scratchRecordBytes,
	seedMachineNameScratch,
	sweepMachineNameScratch,
} from '../helpers/machine_name_scratch.ts';
import { refusalOf } from '../helpers/refusal.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const TLD = 'zzsg';
const SECTION = `${TLD}0`;
const LOCAL = 'localontology0';
const NAME = 'ontology43';
const FLAG = 'ontology44';
const MODEL = 'ontology6';
/** A component of the node record the machine-name rules do NOT read (ontology8: translatable). */
const UNRULED = 'ontology8';
const NOTICE = 'ontology.machine_name_staged';
const STAGED_COUNTER = 'ontology_machine_name_staged';
/** The superuser developer: this gate is about the rules, not the ACL. */
const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
/** This gate's own CSV staging directory (an import user id no other gate uses). */
const IMPORT_USER = 987_697;

/**
 * The suite media root, or a LOUD refusal: the CSV legs create, write and remove files
 * with plain fs calls, so the root must have DECLARED itself a disposable test root —
 * the `.dedalo_test_media` marker (requireTestMediaRoot, the unconditional door; `bun
 * test` builds and marks it) — never a mere non-empty path. Called at EVERY fs write
 * site, so a root that lost its marker meanwhile refuses before anything is touched.
 */
function suiteMediaRoot(): string {
	const root = config.media.rootPath;
	if (root === null || root === undefined || root === '') {
		throw new Error('ontology_node_staged_config_native: config.media.rootPath is unset');
	}
	return requireTestMediaRoot(root, 'ontology_node_staged_config_native');
}
/** This gate's import dir (its own user), its marker re-asserted on each use. */
const importDir = (): string => resolve(suiteMediaRoot(), 'import/files', String(IMPORT_USER));
/**
 * The ROOT user's import dir — the one a DISPATCHED tool_request writes to (the tool rebuilds
 * it from the session's user id, -1). Shared with any other root-run import, so this gate
 * removes only the files it wrote (`dispatchedCsvFiles`), never the directory.
 */
const rootImportDir = (): string => resolve(suiteMediaRoot(), 'import/files', '-1');
const dispatchedCsvFiles: string[] = [];

/**
 * The records, one per leg (a leg owns its record; nothing is shared between legs).
 * `label` = component_input_text (a LABEL-class model), `table` = a NAME-class model.
 * g5Apply / g5Import / g4Materialize are NOT seeded in beforeAll: their legs create and
 * delete them (a converter census and the materializer read the whole tld).
 */
const ID = {
	g1Save: 1,
	g1Mcp: 2,
	g1Csv: 3,
	g2FlagFirst: 4,
	g2ModelFirst: 5,
	g3Hard: 6,
	g3OverrideTarget: 7,
	g4Single: 8,
	g4Rebuild: 9,
	g4Birth: 10,
	g4NullPair: 11,
	g5Rollback: 12,
	g5Fix: 13,
	g5Strict: 14,
	g5Removal: 15,
	g6: 16,
	g4Export: 17,
	g4Seed: 18,
	g4Repair: 19,
	g5Control: 20,
	g5Apply: 21,
	g5Import: 22,
	g5Mirror: 23,
	g5Resave: 24,
	g6Soft: 25,
	g4Materialize: 26,
	g1Append: 27,
	g3Append: 28,
	g4HeldViolator: 29,
	g4HeldViolatorPeer: 30,
	g5Savepoint: 31,
	g5FailEnvelope: 32,
	g5Dispatched: 33,
	g5AsCaller: 34,
	g5FailReturned: 35,
	g4ReclaimHeld: 36,
	g4ReclaimRace: 37,
	g4SeedSecond: 38,
	g7UninstalledModel: 39,
	g7InstalledUnresolved: 40,
	g5Dedupe: 41,
	g6Stamps: 42,
	g6Applied: 43,
	g6Birth: 44,
	g6Denied: 45,
	g6OverrideTarget: 46,
	g6Tm: 47,
	g4ToolHeld: 48,
	g4ToolComplete: 49,
} as const;
/** The localontology0 ids this run minted (allocator-issued) — the only ones swept by id. */
const LOCAL_IDS: number[] = [];
/** dd800 bulk-run records the CSV legs mint (swept with their notes and TM rows). */
const bulkProcessIds: number[] = [];
/**
 * The matrix_activity id high-water mark taken when this file starts (null before). An
 * EDIT read logs a 'LOAD EDIT' row whose record id rides `misc.dd551.value.id` — not the
 * `section_id` key sweepActivityRows narrows by — so the reads of a SHARED section (the
 * out-of-scope dd153/1) and of the allocator-minted overrides are swept by section tipo
 * + that id + `id > mark`: only rows THIS run wrote, never another gate's.
 */
let activityHighWater: number | null = null;

/** The LOAD rows this run's edit reads wrote for `sectionTipo` / `ids` (above the mark). */
const LOAD_ROWS = `section_tipo = 'dd542' AND id > $1
	AND string->'dd546'->0->>'value' = $2
	AND (misc->'dd551'->0->'value'->>'id') = ANY(string_to_array($3, ','))`;

/** The (section, ids) pairs whose LOAD rows this file sweeps by the high-water mark. */
const loadRowTargets = (): [string, number[]][] => [
	['dd153', [1]],
	[LOCAL, LOCAL_IDS],
];

async function countLoadRows(): Promise<number> {
	if (activityHighWater === null) return 0;
	let total = 0;
	for (const [tipo, ids] of loadRowTargets()) {
		if (ids.length === 0) continue;
		const rows = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM matrix_activity WHERE ${LOAD_ROWS}`,
			[activityHighWater, tipo, ids.join(',')],
		)) as { n: number }[];
		total += rows[0]?.n ?? 0;
	}
	return total;
}

async function sweepLoadRows(): Promise<void> {
	if (activityHighWater === null) return;
	await assertTestDatabase('ontology_node_staged_config_native sweepLoadRows');
	for (const [tipo, ids] of loadRowTargets()) {
		if (ids.length === 0) continue;
		await sql.unsafe(`DELETE FROM matrix_activity WHERE ${LOAD_ROWS}`, [
			activityHighWater,
			tipo,
			ids.join(','),
		]);
	}
}

let apiContext: unknown;
let labelModel = '';
let tableModel = '';

const tipoOf = (sectionId: number): string => `${TLD}${sectionId}`;

const flagLocator = (yes: boolean, from = FLAG) => ({
	type: 'dd151',
	section_id: yes ? '1' : '2',
	section_tipo: 'dd64',
	from_component_tipo: from,
});

/** The `dd<N>` model tipo as the dd0/N ontology6 locator. */
function modelLocator(modelTipo: string) {
	const id = modelTipo.replace(/^dd/, '');
	return { type: 'dd151', section_id: id, section_tipo: 'dd0', from_component_tipo: MODEL };
}

/**
 * A LEGACY name-class record (model `table`, the name only in its lg-spa term, no
 * ontology43/44): the converter's class L (`move`) — what applyClass and the package
 * import rewrite convert.
 */
function legacyNameRecord(sectionId: number): ScratchRecord {
	return {
		sectionId,
		modelTipo: tableModel,
		term: [{ id: 1, lang: 'lg-spa', value: `zzsg_legacy_${sectionId}` }],
	};
}

// --- the doors ---------------------------------------------------------------

interface Answer {
	ok: boolean;
	notices: { code: string; details?: { node?: string } }[];
	configState: { defects: { kind: string; components: string[] }[]; held: boolean } | undefined;
	errorCode: string | undefined;
	/** The refusal's message (assertion context only). */
	errorMessage: string;
}

/**
 * A save of one component through the dd_core_api save handler (the client's door).
 * `set_data` (the default) replaces the value — persistRecordKeys; `insert` appends ONE
 * item (`value` is then the item) — the pure-insert branch, persistAppendedKeyItems.
 */
async function save(
	sectionId: number,
	tipo: string,
	value: unknown,
	sectionTipo = SECTION,
	action: 'set_data' | 'insert' = 'set_data',
	lang = 'lg-nolan',
): Promise<Answer> {
	const model = (await getModelByTipo(tipo)) ?? '';
	const rqo = {
		action: 'save',
		dd_api: 'dd_core_api',
		prevent_lock: true,
		source: {
			typo: 'source',
			type: 'component',
			model,
			tipo,
			section_tipo: sectionTipo,
			section_id: sectionId,
			mode: 'edit',
			lang,
			action: null,
		},
		data: {
			section_id: sectionId,
			section_tipo: sectionTipo,
			tipo,
			lang,
			changed_data: [{ action, id: null, value }],
		},
	} as unknown as Rqo;
	const body = (await dispatchRqo(rqo, apiContext as never)).body as {
		ok?: boolean;
		notices?: Answer['notices'];
		data?: { config_state?: Answer['configState'] };
		error?: { code?: string; message?: string };
	};
	return {
		ok: body.ok === true,
		notices: body.notices ?? [],
		configState: body.data?.config_state,
		errorCode: body.error?.code,
		errorMessage: JSON.stringify(body.error ?? null),
	};
}

/**
 * The staged notices of a write run under ONE collector — the shape of a DISPATCHED door that
 * reaches the write path without the save handler: the HTTP MCP bridge (dd_mcp_api
 * mcp_proxy / agent_apply) and a FOREGROUND tools_request run inside dispatchRqo's eager
 * collector, which withStagedConfigCollector joins. The MCP STDIO server and a BACKGROUND
 * job have no collector at all — their legs assert the counter instead (WC-2026-11-04
 * addendum 2026-12-07, "Where the notice does NOT reach").
 */
async function collected(run: () => Promise<unknown>): Promise<Answer['notices']> {
	return withStagedConfigCollector(async () => {
		await run();
		return drainStagedConfigNotices();
	});
}

/** One CSV file imported through tool_import_dedalo_csv (one row, one mapped column). */
async function importCsvRow(sectionId: number, tipo: string, cell: string): Promise<string[]> {
	const file = `staged_${sectionId}_${tipo}_${Date.now()}.csv`;
	const quoted = `"${cell.replace(/"/g, '""')}"`;
	writeFileSync(resolve(importDir(), file), `section_id;${tipo}\n${sectionId};${quoted}\n`);
	const model = (await getModelByTipo(tipo)) ?? '';
	const loaded = await getLoadedTool('tool_import_dedalo_csv');
	const response = await mustGet(loaded?.module.apiActions.import_files, 'import_files').handler({
		principal: ROOT,
		userId: IMPORT_USER,
		background: false,
		options: {
			files: [
				{
					file,
					section_tipo: SECTION,
					bulk_process_label: file,
					ar_columns_map: [
						{ model: 'component_section_id', tipo: 'section_id' },
						{ checked: true, tipo, map_to: tipo, model },
					],
				},
			],
		},
	});
	const report = (
		response.data as { files: { errors?: string[]; bulk_process_id?: number | null }[] }
	).files[0];
	if (typeof report?.bulk_process_id === 'number') bulkProcessIds.push(report.bulk_process_id);
	return report?.errors ?? ['no report'];
}

// --- probes ------------------------------------------------------------------

/** The whole stored dd_ontology row (id included) — "byte-identical" means this. */
async function rowOf(tipo: string): Promise<Record<string, unknown> | null> {
	const rows = (await sql.unsafe('SELECT to_jsonb(d) AS row FROM dd_ontology d WHERE tipo = $1', [
		tipo,
	])) as { row: Record<string, unknown> }[];
	return rows[0]?.row ?? null;
}

/** The record's ontology43 values / whether ontology44 is No, as stored. */
async function stored(sectionId: number): Promise<{ names: string[]; flag: string | null }> {
	const rows = (await sql.unsafe(
		`SELECT string->$3 AS names, relation->$4 AS flag FROM matrix_ontology
		  WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, NAME, FLAG],
	)) as { names: { value?: unknown }[] | null; flag: { section_id?: unknown }[] | null }[];
	const row = rows[0];
	return {
		names: (row?.names ?? []).map((item) => String(item.value ?? '')).filter((v) => v !== ''),
		flag: row?.flag?.[0] === undefined ? null : String(row.flag[0].section_id),
	};
}

const stagedNotices = (notices: Answer['notices']) =>
	notices.filter((notice) => notice.code === NOTICE).map((notice) => notice.details?.node);

const defectKinds = (answer: Answer) => (answer.configState?.defects ?? []).map((d) => d.kind);

async function heldOf(tipo: string) {
	return (await inspectOntology(TLD)).held.find((item) => item.tipo === tipo);
}

/** Re-project one record as a developer (the content projection is developer-only). */
function project(sectionId: number) {
	const address = ontologyNodeAddress(SECTION, sectionId);
	if (address === null) throw new Error('no address');
	return runWithRequestContext(
		{ principal: ROOT, session: null, requestId: 'staged_config', clientIp: '' },
		() => projectOntologyNode(address),
	);
}

/** Whether THIS file planted the `localontology0` root (an ambient one is never touched). */
let plantedLocalRoot = false;

/**
 * The `localontology0` root (the virtual of ontology1 an install holding overrides
 * projects) — the save doors judge a component's membership through it. Planted ONLY when
 * the suite DB lacks it (the projection row of an existing core section, not a new
 * definition), removed by the sweep only when this file planted it (the same rule as
 * ontology_record_lifecycle_native's plantLocalRoot).
 */
async function plantLocalRoot(): Promise<void> {
	if ((await rowOf(LOCAL)) !== null) return;
	await assertTestDatabase('ontology_node_staged_config_native plantLocalRoot');
	plantedLocalRoot = true;
	await sql.unsafe(
		`INSERT INTO dd_ontology (tipo, tld, model, model_tipo, is_main, relations, term)
		 VALUES ($1, 'localontology', 'section', 'dd6', true, $2::text::jsonb, $3::text::jsonb)`,
		[
			LOCAL,
			JSON.stringify([{ tipo: 'ontology1' }, { tipo: 'dd1201' }]),
			JSON.stringify({ 'lg-spa': 'localontology' }),
		],
	);
	await clearOntologyDerivedCaches();
}

/** A localontology0 override of `zzsg0/<target>`, at an allocator-minted id. */
async function seedOverride(target: number): Promise<number> {
	await assertTestDatabase('ontology_node_staged_config_native seedOverride');
	const localId = await insertMatrixRecordWithCounter('matrix_ontology', LOCAL, {
		data: { section_tipo: LOCAL },
		relation: {
			ontology42: [
				{
					id: 1,
					type: 'dd151',
					section_id: String(target),
					section_tipo: SECTION,
					from_component_tipo: 'ontology42',
				},
			],
		},
		string: { ontology7: [{ id: 1, lang: 'lg-nolan', value: 'localontology' }] },
	});
	LOCAL_IDS.push(localId);
	await clearOntologyDerivedCaches();
	return localId;
}

/** Delete every localontology0 override of `zzsg0/<target>` and its TM rows (suite DB only). */
async function sweepOverridesOf(target: number): Promise<void> {
	await assertTestDatabase('ontology_node_staged_config_native sweepOverridesOf');
	const gone = (await sql.unsafe(
		`DELETE FROM matrix_ontology WHERE section_tipo = $1
		   AND (relation->'ontology42' @> $2::text::jsonb OR relation->'ontology42' @> $3::text::jsonb)
		 RETURNING section_id`,
		[
			LOCAL,
			JSON.stringify([{ section_tipo: SECTION, section_id: String(target) }]),
			JSON.stringify([{ section_tipo: SECTION, section_id: target }]),
		],
	)) as { section_id: number }[];
	if (gone.length > 0) {
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = ANY($2::int[])',
			[LOCAL, `{${gone.map((row) => row.section_id).join(',')}}`],
		);
	}
	await clearOntologyDerivedCaches();
}

async function sweep(): Promise<void> {
	await assertTestDatabase('ontology_node_staged_config_native sweep');
	if (plantedLocalRoot) {
		await sql.unsafe('DELETE FROM dd_ontology WHERE tipo = $1', [LOCAL]);
		plantedLocalRoot = false;
	}
	await sql.unsafe(
		`DELETE FROM matrix_ontology WHERE section_tipo = $1
		   AND (section_id = ANY($2::int[]) OR relation->'ontology42' @> $3::text::jsonb)`,
		[LOCAL, `{${LOCAL_IDS.join(',')}}`, JSON.stringify([{ section_tipo: SECTION }])],
	);
	await sql.unsafe(
		'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = ANY($2::int[])',
		[LOCAL, `{${LOCAL_IDS.join(',')}}`],
	);
	for (const run of bulkProcessIds) {
		await sql.unsafe(`DELETE FROM matrix_notes WHERE section_tipo = 'dd800' AND section_id = $1`, [
			run,
		]);
		await sql.unsafe(
			`DELETE FROM matrix_time_machine WHERE section_tipo = 'dd800' AND section_id = $1`,
			[run],
		);
	}
	await sweepActivityRows(SECTION);
	await sweepActivityRows(LOCAL, LOCAL_IDS);
	await sweepLoadRows();
	await sweepMachineNameScratch(TLD);
	rmSync(importDir(), { recursive: true, force: true });
	for (const file of dispatchedCsvFiles) {
		rmSync(resolve(rootImportDir(), file), { force: true });
	}
}

beforeAll(async () => {
	await sweep();
	const mark = (await sql.unsafe(
		'SELECT coalesce(max(id), 0)::int AS id FROM matrix_activity',
	)) as {
		id: number;
	}[];
	activityHighWater = mark[0]?.id ?? 0;
	// The rules are ARMED on the suite release (ontology43/44 defined) — asserted, never assumed.
	expect(await getModelByTipo(NAME)).toBe('component_input_text');
	expect(await getModelByTipo(FLAG)).toBe('component_radio_button');
	labelModel = await modelTipoNamed('component_input_text');
	tableModel = await modelTipoNamed('table');
	const labelYes = (sectionId: number): ScratchRecord => ({
		sectionId,
		modelTipo: labelModel,
		machineName: `zzsg_name_${sectionId}`,
		flag: true,
	});
	const labelNo = (sectionId: number): ScratchRecord => ({
		sectionId,
		modelTipo: labelModel,
		flag: false,
	});
	const tableYes = (sectionId: number): ScratchRecord => ({
		sectionId,
		modelTipo: tableModel,
		machineName: `zzsg_table_${sectionId}`,
		flag: true,
	});
	await seedMachineNameScratch(TLD, [
		labelYes(ID.g1Save),
		labelYes(ID.g1Mcp),
		labelYes(ID.g1Csv),
		tableYes(ID.g2FlagFirst),
		tableYes(ID.g2ModelFirst),
		labelYes(ID.g3Hard),
		labelNo(ID.g3OverrideTarget),
		labelYes(ID.g4Single),
		labelYes(ID.g4ToolHeld),
		labelYes(ID.g4ToolComplete),
		labelYes(ID.g4Rebuild),
		labelYes(ID.g4NullPair),
		labelYes(ID.g5Rollback),
		labelYes(ID.g5Fix),
		labelYes(ID.g5Strict),
		labelYes(ID.g5Removal),
		labelYes(ID.g6),
		labelYes(ID.g4Export),
		labelYes(ID.g4Seed),
		labelYes(ID.g4Repair),
		labelYes(ID.g5Control),
		labelYes(ID.g5Mirror),
		labelYes(ID.g5Resave),
		labelYes(ID.g6Soft),
		labelNo(ID.g1Append),
		labelYes(ID.g3Append),
		labelYes(ID.g4HeldViolator),
		labelYes(ID.g4HeldViolatorPeer),
		labelYes(ID.g5Savepoint),
		labelYes(ID.g5FailEnvelope),
		labelYes(ID.g5Dispatched),
		labelYes(ID.g5AsCaller),
		labelYes(ID.g5FailReturned),
		labelYes(ID.g5Dedupe),
		labelYes(ID.g6Stamps),
		labelYes(ID.g6Applied),
		labelYes(ID.g6Denied),
		labelNo(ID.g6OverrideTarget),
		labelYes(ID.g6Tm),
	]);
	const first = await rebuildOntology(TLD, -1, { mainNode: 'existing' });
	expect(first.errors).toEqual([]);
	expect(first.state.held).toEqual([]);
	mkdirSync(importDir(), { recursive: true });
	const token = createSession(-1, 'root', true);
	const session = getSession(token);
	apiContext = {
		requestId: 'ontology_node_staged_config_native',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal: await resolvePrincipal(-1),
	};
}, 120_000);

afterAll(async () => {
	await sweep();
	const left = (await sql.unsafe(
		`SELECT (SELECT count(*)::int FROM dd_ontology WHERE tld = $1)
		      + (SELECT count(*)::int FROM matrix_ontology WHERE section_tipo = $2)
		      + (SELECT count(*)::int FROM matrix_time_machine WHERE section_tipo = $2)
		      + (SELECT count(*)::int FROM matrix_counter WHERE tipo = $2)
		      + (SELECT count(*)::int FROM matrix_ontology WHERE section_tipo = $3
		           AND section_id = ANY($4::int[]))
		      + (SELECT count(*)::int FROM matrix_time_machine WHERE section_tipo = $3
		           AND section_id = ANY($4::int[]))
		      + (SELECT count(*)::int FROM matrix_ontology_main WHERE section_tipo = 'ontology35'
		           AND string @> $5::text::jsonb)
		      + (SELECT count(*)::int FROM matrix_notes WHERE section_tipo = 'dd800'
		           AND section_id = ANY($6::int[]))
		      + (SELECT count(*)::int FROM matrix_time_machine WHERE section_tipo = 'dd800'
		           AND section_id = ANY($6::int[])) AS n`,
		[
			TLD,
			SECTION,
			LOCAL,
			`{${LOCAL_IDS.join(',')}}`,
			JSON.stringify({ hierarchy6: [{ value: TLD }] }),
			`{${bulkProcessIds.join(',')}}`,
		],
	)) as { n: number }[];
	expect(left[0]?.n).toBe(0);
	expect(await countActivityRows(SECTION)).toBe(0);
	expect(await countActivityRows(LOCAL, LOCAL_IDS)).toBe(0);
	expect(await countLoadRows()).toBe(0);
	expect(existsSync(importDir())).toBe(false);
	for (const file of dispatchedCsvFiles)
		expect(existsSync(resolve(rootImportDir(), file))).toBe(false);
}, 120_000);

// ---------------------------------------------------------------------------
// G1 — Yes→No on a label-class node, one component per call, through three doors
// ---------------------------------------------------------------------------

describe('G1: a label node goes Yes→No one component per call, at every user door', () => {
	test('the save handler: flag No stages (notice, row kept), empty name completes (no notice, [])', async () => {
		const tipo = tipoOf(ID.g1Save);
		const row = await rowOf(tipo);
		expect(row).toMatchObject({ use_machine_name: true, machine_name: `zzsg_name_${ID.g1Save}` });

		const flagNo = await save(ID.g1Save, FLAG, [flagLocator(false)]);
		expect(flagNo.ok).toBe(true);
		expect(stagedNotices(flagNo.notices)).toEqual([tipo]);
		expect(defectKinds(flagNo)).toEqual(['without_flag']);
		expect(flagNo.configState?.defects[0]?.components).toEqual([NAME, FLAG]);
		expect(await stored(ID.g1Save)).toEqual({ names: [`zzsg_name_${ID.g1Save}`], flag: '2' });
		expect(await rowOf(tipo)).toEqual(row);
		// The projection agrees: the node is HELD at its last good row.
		expect(await heldOf(tipo)).toMatchObject({ hasRow: true, source: `${SECTION}/${ID.g1Save}` });

		const emptied = await save(ID.g1Save, NAME, []);
		expect(emptied.ok).toBe(true);
		expect(stagedNotices(emptied.notices)).toEqual([]);
		expect(emptied.configState).toEqual({ defects: [], held: false });
		expect(await stored(ID.g1Save)).toEqual({ names: [], flag: '2' });
		// A plain save never re-projects: the row is still the last good one …
		expect(await rowOf(tipo)).toEqual(row);
		expect(await heldOf(tipo)).toBeUndefined();
		// … and the complete record projects now: a new row, no name, flag No.
		expect(await project(ID.g1Save)).toEqual({ kind: 'projected', tipo });
		expect(await rowOf(tipo)).toMatchObject({
			id: row?.id,
			use_machine_name: false,
			machine_name: null,
		});
	}, 60_000);

	test('MCP fields_write (setField), the STDIO shape: no collector — the staged commit is COUNTED, the row held', async () => {
		const tipo = tipoOf(ID.g1Mcp);
		const row = await rowOf(tipo);
		expect(row).not.toBeNull();

		// The stdio server's context (src/ai/mcp/server.ts runToolCall): a principal, no
		// `stagedConfig`. What it delivers is the counter + log line, never a notice.
		const counted = getCounters()[STAGED_COUNTER] ?? 0;
		await runWithRequestContext(
			{ principal: ROOT, session: null, requestId: 'mcp-stdio-staged', clientIp: '' },
			() =>
				setField(ROOT, {
					section_tipo: SECTION,
					section_id: ID.g1Mcp,
					field: FLAG,
					value: { section_tipo: 'dd64', section_id: 2 },
					mode: 'replace',
				}),
		);
		expect((getCounters()[STAGED_COUNTER] ?? 0) - counted).toBe(1);
		expect((await stored(ID.g1Mcp)).flag).toBe('2');
		expect(await rowOf(tipo)).toEqual(row);
		expect(await heldOf(tipo)).toMatchObject({ hasRow: true });

		const emptied = await collected(() =>
			setField(ROOT, {
				section_tipo: SECTION,
				section_id: ID.g1Mcp,
				field: NAME,
				value: '',
				mode: 'replace',
			}),
		);
		expect(stagedNotices(emptied)).toEqual([]);
		expect(await stored(ID.g1Mcp)).toEqual({ names: [], flag: '2' });
		expect(await heldOf(tipo)).toBeUndefined();
		expect(await project(ID.g1Mcp)).toEqual({ kind: 'projected', tipo });
		expect(await rowOf(tipo)).toMatchObject({ use_machine_name: false, machine_name: null });
	}, 60_000);

	test('a FOREGROUND CSV import row per step (inside a dispatched collector): the same order lands, counted, the row kept meanwhile', async () => {
		const tipo = tipoOf(ID.g1Csv);
		const row = await rowOf(tipo);
		expect(row).not.toBeNull();

		let errors: string[] = [];
		const counted = getCounters()[STAGED_COUNTER] ?? 0;
		const flagNo = await collected(async () => {
			errors = await importCsvRow(
				ID.g1Csv,
				FLAG,
				JSON.stringify([{ section_tipo: 'dd64', section_id: '2' }]),
			);
		});
		expect(errors).toEqual([]);
		// The counter is what EVERY import delivers (a background job's commit lands after
		// its request's collector was drained); the notice is the foreground shape's.
		expect((getCounters()[STAGED_COUNTER] ?? 0) - counted).toBe(1);
		expect(stagedNotices(flagNo)).toEqual([tipo]);
		expect((await stored(ID.g1Csv)).flag).toBe('2');
		expect(await rowOf(tipo)).toEqual(row);

		const emptied = await collected(async () => {
			errors = await importCsvRow(ID.g1Csv, NAME, '');
		});
		expect(errors).toEqual([]);
		expect(stagedNotices(emptied)).toEqual([]);
		expect(await stored(ID.g1Csv)).toEqual({ names: [], flag: '2' });
		expect(await heldOf(tipo)).toBeUndefined();
	}, 60_000);

	test('the APPEND door (an `insert` → persistAppendedKeyItems) STAGES too: a name on a flag-No node commits, noticed, row kept', async () => {
		const tipo = tipoOf(ID.g1Append);
		const row = await rowOf(tipo);
		expect(row).toMatchObject({ use_machine_name: false, machine_name: null });

		const named = await save(
			ID.g1Append,
			NAME,
			{ lang: 'lg-nolan', value: 'zzsg_appended' },
			SECTION,
			'insert',
		);
		expect(named.ok, named.errorMessage).toBe(true);
		expect(stagedNotices(named.notices)).toEqual([tipo]);
		expect(defectKinds(named)).toEqual(['without_flag']);
		expect(await stored(ID.g1Append)).toEqual({ names: ['zzsg_appended'], flag: '2' });
		expect(await rowOf(tipo)).toEqual(row);
		expect((await heldOf(tipo))?.defects.map((d) => d.kind)).toEqual(['without_flag']);
	}, 60_000);
});

// ---------------------------------------------------------------------------
// G2 — a NAME-class node leaves its class, in any order
// ---------------------------------------------------------------------------

describe('G2: a name-class node (model table) becomes a label node, in either order', () => {
	test('flag first: flag_mismatch is staged (held), the model change completes it', async () => {
		const tipo = tipoOf(ID.g2FlagFirst);
		const row = await rowOf(tipo);
		expect(row).toMatchObject({ use_machine_name: true, model: 'table' });

		const flagNo = await save(ID.g2FlagFirst, FLAG, [flagLocator(false)]);
		expect(flagNo.ok).toBe(true);
		expect(stagedNotices(flagNo.notices)).toEqual([tipo]);
		expect(defectKinds(flagNo)).toContain('flag_mismatch');

		const emptied = await save(ID.g2FlagFirst, NAME, []);
		expect(emptied.ok).toBe(true);
		expect(defectKinds(emptied)).toEqual(['flag_mismatch']);
		expect(await rowOf(tipo)).toEqual(row);
		expect((await heldOf(tipo))?.defects.map((d) => d.kind)).toContain('flag_mismatch');

		const model = await save(ID.g2FlagFirst, MODEL, [modelLocator(labelModel)]);
		expect(model.ok).toBe(true);
		expect(stagedNotices(model.notices)).toEqual([]);
		expect(model.configState).toEqual({ defects: [], held: false });
		expect(await heldOf(tipo)).toBeUndefined();
		expect(await project(ID.g2FlagFirst)).toEqual({ kind: 'projected', tipo });
		expect(await rowOf(tipo)).toMatchObject({
			model: 'component_input_text',
			use_machine_name: false,
			machine_name: null,
		});
	}, 60_000);

	test('model first: the reclassified node stays valid, then flag No stages, empty name completes', async () => {
		const tipo = tipoOf(ID.g2ModelFirst);
		const row = await rowOf(tipo);

		const model = await save(ID.g2ModelFirst, MODEL, [modelLocator(labelModel)]);
		expect(model.ok).toBe(true);
		expect(model.configState).toEqual({ defects: [], held: false });

		const flagNo = await save(ID.g2ModelFirst, FLAG, [flagLocator(false)]);
		expect(flagNo.ok).toBe(true);
		expect(stagedNotices(flagNo.notices)).toEqual([tipo]);
		expect(defectKinds(flagNo)).toEqual(['without_flag']);
		expect(await rowOf(tipo)).toEqual(row);

		const emptied = await save(ID.g2ModelFirst, NAME, []);
		expect(emptied.ok).toBe(true);
		expect(emptied.configState).toEqual({ defects: [], held: false });
		expect(await project(ID.g2ModelFirst)).toEqual({ kind: 'projected', tipo });
		expect(await rowOf(tipo)).toMatchObject({ model: 'component_input_text', machine_name: null });
	}, 60_000);
});

// ---------------------------------------------------------------------------
// G3 — the HARD kinds stay refused in stage mode
// ---------------------------------------------------------------------------

describe('G3: the hard kinds are refused at the user door, the record byte-identical', () => {
	async function refused(sectionId: number, tipo: string, value: unknown[], code: string) {
		const before = await scratchRecordBytes(TLD, sectionId);
		const answer = await save(sectionId, tipo, value);
		expect(answer.ok).toBe(false);
		expect(answer.errorCode).toBe(code);
		expect(stagedNotices(answer.notices)).toEqual([]);
		expect(await scratchRecordBytes(TLD, sectionId)).toBe(before);
	}

	test('invalid: surrounding whitespace, and several values', async () => {
		await refused(
			ID.g3Hard,
			NAME,
			[{ lang: 'lg-nolan', value: ' zzsg_bad' }],
			'ontology.machine_name_invalid',
		);
		await refused(
			ID.g3Hard,
			NAME,
			[
				{ lang: 'lg-nolan', value: 'zzsg_a' },
				{ lang: 'lg-nolan', value: 'zzsg_b' },
			],
			'ontology.machine_name_invalid',
		);
	});

	test('D5: emptying a stated ontology43 while the flag stays Yes is refused (set the flag No first)', async () => {
		await refused(ID.g3Hard, NAME, [], 'ontology.machine_name_required');
		expect(await stored(ID.g3Hard)).toEqual({ names: [`zzsg_name_${ID.g3Hard}`], flag: '1' });
	});

	test('the APPEND door keeps the hard kinds hard: a SECOND ontology43 value (`insert`) is refused as invalid', async () => {
		const before = await scratchRecordBytes(TLD, ID.g3Append);
		const row = await rowOf(tipoOf(ID.g3Append));
		const answer = await save(
			ID.g3Append,
			NAME,
			{ lang: 'lg-nolan', value: 'zzsg_second' },
			SECTION,
			'insert',
		);
		expect(answer.ok).toBe(false);
		expect(answer.errorCode, answer.errorMessage).toBe('ontology.machine_name_invalid');
		expect(stagedNotices(answer.notices)).toEqual([]);
		expect(await scratchRecordBytes(TLD, ID.g3Append)).toBe(before);
		expect(await rowOf(tipoOf(ID.g3Append))).toEqual(row);
	});

	test('D6: every override kind is hard — without_flag, invalid, override_flag', async () => {
		await plantLocalRoot();
		const localId = await seedOverride(ID.g3OverrideTarget);
		const overrideRefused = async (tipo: string, value: unknown[], code: string) => {
			const before = await sql.unsafe(
				'SELECT string::text s, relation::text r FROM matrix_ontology WHERE section_tipo = $1 AND section_id = $2',
				[LOCAL, localId],
			);
			const answer = await save(localId, tipo, value, LOCAL);
			expect(answer.ok).toBe(false);
			expect(answer.errorCode, answer.errorMessage).toBe(code);
			expect(
				await sql.unsafe(
					'SELECT string::text s, relation::text r FROM matrix_ontology WHERE section_tipo = $1 AND section_id = $2',
					[LOCAL, localId],
				),
			).toEqual(before);
		};
		// The overridden node is a label node at flag No: a name on its override is without_flag.
		await overrideRefused(
			NAME,
			[{ lang: 'lg-nolan', value: 'zzsg_override' }],
			'ontology.machine_name_without_flag',
		);
		await overrideRefused(
			NAME,
			[{ lang: 'lg-nolan', value: ' zzsg_override' }],
			'ontology.machine_name_invalid',
		);
		await overrideRefused(FLAG, [flagLocator(true)], 'ontology.machine_name_override_flag');
	});

	test('RCY-334 (review DE12): an override lg-spa Term of a flag-Yes node, no ontology43 — the derived name obeys the grammar', async () => {
		await plantLocalRoot();
		// Pre-sweep (review R2-9): a crashed earlier run's override of the same node would
		// otherwise ride into this leg and into G5's converter census.
		await sweepOverridesOf(ID.g3Hard);
		// g3Hard is a flag-Yes node; its override states no ontology43, so its lg-spa Term
		// is the rename rung the kernel would publish (machine_name_save overrideState).
		const localId = await seedOverride(ID.g3Hard);
		try {
			const term = 'ontology5';
			const bytes = () =>
				sql.unsafe(
					'SELECT string::text s, relation::text r FROM matrix_ontology WHERE section_tipo = $1 AND section_id = $2',
					[LOCAL, localId],
				);
			const before = await bytes();
			const refused = await save(
				localId,
				term,
				[{ lang: 'lg-spa', value: 'Título ' }],
				LOCAL,
				'set_data',
				'lg-spa',
			);
			expect(refused.ok).toBe(false);
			expect(refused.errorCode, refused.errorMessage).toBe('ontology.machine_name_invalid');
			expect(await bytes()).toEqual(before);
			// the control: a Term that is a valid name is accepted through the same door
			const accepted = await save(
				localId,
				term,
				[{ lang: 'lg-spa', value: 'zzsg_renamed' }],
				LOCAL,
				'set_data',
				'lg-spa',
			);
			expect(accepted.ok, accepted.errorMessage).toBe(true);
		} finally {
			// Leave no override behind, red or green: a legacy-shaped lg-spa rename is
			// converter work (G5's applyClass census would count it).
			await sweepOverridesOf(ID.g3Hard);
		}
	});
});

// ---------------------------------------------------------------------------
// G4 — the projection guard on this gate's doors
// ---------------------------------------------------------------------------

describe('G4: a defective record is held — its node keeps its last good row, or gets none', () => {
	test('single-record door: OntologyNodeConfigHeld (ontology.invalid_node), the row byte-identical', async () => {
		const tipo = tipoOf(ID.g4Single);
		const row = await rowOf(tipo);
		expect((await save(ID.g4Single, FLAG, [flagLocator(false)])).ok).toBe(true);

		const refusal = await project(ID.g4Single).catch((error: unknown) => error);
		expect(refusal).toBeInstanceOf(OntologyNodeConfigHeld);
		expect((refusal as DedaloError).code).toBe('ontology.invalid_node');
		expect((refusal as OntologyNodeConfigHeld).hasRow).toBe(true);
		expect((refusal as OntologyNodeConfigHeld).defects.map((d) => d.kind)).toEqual([
			'without_flag',
		]);
		expect(await rowOf(tipo)).toEqual(row);
	});

	test('tool_ontology set_records answers the held record STRUCTURED; the summary names only the count', async () => {
		const loaded = await getLoadedTool('tool_ontology');
		const spec = mustGet(
			loaded?.module.apiActions.set_records_in_dd_ontology,
			'set_records_in_dd_ontology',
		);
		type SetRecordsAnswer = {
			ok: boolean;
			data: { summary: string; errors: string[]; held: unknown[] };
		};
		const setRecords = async (sectionId: number) =>
			(await spec.handler({
				principal: ROOT,
				userId: ROOT.userId,
				options: { section_tipo: SECTION, section_id: sectionId },
				background: false,
			})) as SetRecordsAnswer;

		// A complete record: `held` is ALWAYS present, [] — and the summary says nothing held.
		const complete = await setRecords(ID.g4ToolComplete);
		expect(complete.ok).toBe(true);
		expect(complete.data.held).toEqual([]);
		expect(complete.data.summary).not.toContain('held');

		// Its own record, made defective here (flag No under a stated name): held.
		expect((await save(ID.g4ToolHeld, FLAG, [flagLocator(false)])).ok).toBe(true);
		const answer = await setRecords(ID.g4ToolHeld);
		expect(answer.ok).toBe(true);
		expect(answer.data.errors).toEqual([]);
		expect(answer.data.held).toEqual([
			{
				section_tipo: SECTION,
				section_id: ID.g4ToolHeld,
				node: tipoOf(ID.g4ToolHeld),
				detail: expect.stringContaining(
					'held — machine-name configuration incomplete (without_flag)',
				),
			},
		]);
		// The client links held records from these fields — the prose carries no address.
		expect(answer.data.summary).toContain('1 node(s) held');
		expect(answer.data.summary).not.toContain(`${SECTION}/${ID.g4ToolHeld}`);
	});

	test('the rebuild keeps the held row (no orphan delete), reports it, and is in sync', async () => {
		const tipo = tipoOf(ID.g4Rebuild);
		expect((await save(ID.g4Rebuild, FLAG, [flagLocator(false)])).ok).toBe(true);
		const row = await rowOf(tipo);
		expect(row).not.toBeNull();

		const outcome = await rebuildOntology(TLD, -1, { mainNode: 'existing' });
		expect(outcome.errors).toEqual([]);
		const held = outcome.state.held.find((item) => item.tipo === tipo);
		expect(held).toMatchObject({ hasRow: true, source: `${SECTION}/${ID.g4Rebuild}` });
		expect(outcome.msg).toContain('held');
		expect(await rowOf(tipo)).toEqual(row);
		const state = await inspectOntology(TLD);
		expect(state.drift.filter((item) => item.tipo === tipo)).toEqual([]);
		expect(state.inSync).toBe(true);
	}, 60_000);

	test('a defective BIRTH writes no row: held (no row) at the record door and in the rebuild', async () => {
		const tipo = tipoOf(ID.g4Birth);
		// A new record, born defective: a name on a label node at flag No.
		await seedMachineNameScratch(TLD, [
			{ sectionId: ID.g4Birth, modelTipo: labelModel, machineName: 'zzsg_birth', flag: false },
		]);
		const refusal = await project(ID.g4Birth).catch((error: unknown) => error);
		expect(refusal).toBeInstanceOf(OntologyNodeConfigHeld);
		expect((refusal as OntologyNodeConfigHeld).hasRow).toBe(false);
		expect(await rowOf(tipo)).toBeNull();

		await rebuildOntology(TLD, -1, { mainNode: 'existing' });
		expect(await rowOf(tipo)).toBeNull();
		expect(await heldOf(tipo)).toMatchObject({ hasRow: false });
		expect((await inspectOntology(TLD)).drift.filter((item) => item.tipo === tipo)).toEqual([]);
	}, 60_000);

	test('a held row with a NULL machine-name pair is filled; the boot derive is then a no-op', async () => {
		const tipo = tipoOf(ID.g4NullPair);
		expect((await save(ID.g4NullPair, FLAG, [flagLocator(false)])).ok).toBe(true);
		// The scratch helper plants the `zzsg0` root with an UNDERIVED pair; an installation's
		// root carries a derived one (a section is label-class) — so the only underived row of
		// the tld below is the held one this leg is about.
		await sql.unsafe(
			'UPDATE dd_ontology SET use_machine_name = false WHERE tipo = $1 AND use_machine_name IS NULL',
			[SECTION],
		);
		// The pre-0015 shape (normal right after a v6 upgrade): the pair is underived.
		await sql.unsafe(
			'UPDATE dd_ontology SET machine_name = NULL, use_machine_name = NULL WHERE tipo = $1',
			[tipo],
		);
		await clearOntologyDerivedCaches();

		const first = await deriveUnderivedMachineNames(-1);
		expect(first.rebuilt[TLD]?.held.map((item) => item.tipo)).toContain(tipo);
		// Filled by the rows-only door from the ROW itself (db/dd_ontology.ts
		// withMachineNameColumns — the held record is never read): a label model, no term.
		const filled = await rowOf(tipo);
		expect(filled).toMatchObject({ use_machine_name: false, machine_name: null });

		const second = await deriveUnderivedMachineNames(-1);
		expect(Object.keys(second.rebuilt)).not.toContain(TLD);
		expect(await rowOf(tipo)).toEqual(filled);
	}, 120_000);

	test('the export door refuses a tld holding a held node, BEFORE any io step', async () => {
		const tipo = tipoOf(ID.g4Export);
		expect((await save(ID.g4Export, FLAG, [flagLocator(false)])).ok).toBe(true);
		expect(await heldOf(tipo)).toMatchObject({ hasRow: true });
		const { io, calls } = exportIo();
		const refusal = await refusalOf(runExportOntologies(exportContext(), io));
		expect(refusal.code).toBe('tool.action_failed');
		expect(JSON.stringify(refusal)).toContain(tipo);
		expect(refusal.message).toContain('Export refused (before any step)');
		expect(calls).toEqual([]);
	});

	test('the export door RE-CHECKS after the dumps: a node held meanwhile refuses, ontology.json NOT written', async () => {
		// The first check sees nothing held; an editor stages a record while the dumps run
		// (the stub answers held from its second call on, per tld).
		const asked = new Map<string, number>();
		const { io, calls } = exportIo(async (tld) => {
			const n = (asked.get(tld) ?? 0) + 1;
			asked.set(tld, n);
			return n === 1 ? [] : [`${tld}: node ${tipoOf(ID.g4Export)} held — without_flag`];
		});
		const refusal = await refusalOf(runExportOntologies(exportContext(), io));
		expect(refusal.code).toBe('tool.action_failed');
		expect(refusal.message).toContain('Export refused (after the dumps)');
		expect(refusal.message).toContain('ontology.json NOT written');
		// The dumps ran; the manifest that would publish their digests did NOT.
		expect(calls).toEqual(['updateOntologyInfo', 'exportToFile', 'exportPrivateListsToFile']);
		expect(asked.get(TLD)).toBe(2);
	});

	test('the seed compiler release check (releaseSyncLines): a held node is an ERROR naming it, never "in sync"', async () => {
		const tipo = tipoOf(ID.g4Seed);
		expect((await save(ID.g4Seed, FLAG, [flagLocator(false)])).ok).toBe(true);
		// The precondition the release check exists for: inSync IGNORES held nodes (D1).
		const state = await inspectOntology(TLD);
		expect(state.held.map((item) => item.tipo)).toContain(tipo);
		const lines = await releaseSyncLines([TLD]);
		expect(lines.checks).toEqual([]);
		expect(lines.errors).toHaveLength(1);
		expect(lines.errors[0]).toContain(`ontology ${TLD} holds`);
		expect(lines.errors[0]).toContain(`${tipo} (${SECTION}/${ID.g4Seed}: without_flag)`);
		// THE WIRING: the compiler's OWN check (scripts/seed_build_child.ts requireInSync, run
		// on compile and verify) fills its answer with that error — a revert of the script to a
		// bare `inSync` loop, or dropping its errors, reports "in sync" here and goes red.
		const answer = { ok: false, checks: [] as string[], errors: [] as string[] };
		await requireInSync([TLD], answer);
		expect(answer.errors).toEqual(lines.errors);
		expect(answer.checks.filter((line) => line.includes('in sync'))).toEqual([]);
	});

	test('the identifier-grammar repair keeps a HELD node’s row (kept_held) — never pre-deleted', async () => {
		const tipo = tipoOf(ID.g4Repair);
		expect((await save(ID.g4Repair, FLAG, [flagLocator(false)])).ok).toBe(true);
		const row = await rowOf(tipo);
		expect(row).not.toBeNull();
		expect(await heldOf(tipo)).toMatchObject({ hasRow: true });
		// A planned REBUILD of the held node's row (as if it broke the identifier grammar): a
		// node with a source record always plans `rebuild` (its tld re-derives it), and the
		// rebuild RECLAIMS the row id first — the deletion D1 forbids for a held node.
		const outcome = await applyRepair([
			{
				id: Number(row?.id),
				tipo,
				tld: TLD,
				violations: ['parent:grammar'],
				action: 'rebuild',
				rebuildTld: TLD,
			},
		]);
		expect(outcome.keptHeld).toEqual([tipo]);
		expect(outcome.deleted).toEqual([]);
		expect(outcome.rebuilt).toEqual({});
		expect(await rowOf(tipo)).toEqual(row);
	}, 60_000);

	/** Seed one label record (flag Yes, named), project it, then stage it held (flag No). */
	async function heldWithRow(sectionId: number): Promise<Record<string, unknown>> {
		await seedMachineNameScratch(TLD, [
			{ sectionId, modelTipo: labelModel, machineName: `zzsg_name_${sectionId}`, flag: true },
		]);
		expect((await rebuildOntology(TLD, -1, { mainNode: 'existing' })).errors).toEqual([]);
		expect(await rowOf(tipoOf(sectionId))).not.toBeNull();
		expect((await save(sectionId, FLAG, [flagLocator(false)])).ok).toBe(true);
		expect(await heldOf(tipoOf(sectionId))).toMatchObject({ hasRow: true });
		return mustGet(await rowOf(tipoOf(sectionId)), 'held row');
	}

	test('the RECLAIM decides held UNDER the projection lock: a held row named in reclaimIds is kept, reported keptHeld', async () => {
		const tipo = tipoOf(ID.g4ReclaimHeld);
		const row = await heldWithRow(ID.g4ReclaimHeld);
		// No pre-read at all: the rebuild is asked to reclaim the held node's row by id.
		const outcome = await rebuildOntology(TLD, -1, {
			mainNode: 'existing',
			reclaimIds: [Number(row.id)],
		});
		expect(outcome.errors).toEqual([]);
		expect(outcome.keptHeld).toEqual([tipo]);
		expect(outcome.applied.filter((line) => line.startsWith('reclaimed'))).toEqual([]);
		expect(outcome.applied.find((line) => line.startsWith('kept '))).toContain(tipo);
		expect(await rowOf(tipo)).toEqual(row);
	}, 60_000);

	test('the repair RACE: staged after applyRepair’s advisory pre-read, the row is still kept (kept_held from the rebuild)', async () => {
		const tipo = tipoOf(ID.g4ReclaimRace);
		const row = await heldWithRow(ID.g4ReclaimRace);
		// The pre-read (heldTiposOf → inspectOntology, OUTSIDE the lock) answers as it would
		// have BEFORE the staged save committed: nothing held. Only the first call is stubbed.
		const real = inspectOntology;
		const spy = spyOn(ontologyStateModule, 'inspectOntology').mockImplementationOnce(
			async (tld: string) => ({ ...(await real(tld)), held: [] }) as OntologyState,
		);
		let outcome: Awaited<ReturnType<typeof applyRepair>>;
		let stubCalls = 0;
		try {
			outcome = await applyRepair([
				{
					id: Number(row.id),
					tipo,
					tld: TLD,
					violations: ['parent:grammar'],
					action: 'rebuild',
					rebuildTld: TLD,
				},
			]);
		} finally {
			stubCalls = spy.mock.calls.length;
			spy.mockRestore();
		}
		// The stub WAS reached (else the advisory exclusion, not the lock, kept the row).
		expect(stubCalls).toBeGreaterThanOrEqual(1);
		expect(outcome.rebuilt[TLD]).toMatchObject({ errors: [] });
		expect(outcome.keptHeld).toEqual([tipo]);
		expect(outcome.deleted).toEqual([]);
		expect(await rowOf(tipo)).toEqual(row);
	}, 60_000);

	test('the seed compiler REFUSES over any held node: compile/verify answer ok:false, every held node listed', async () => {
		const second = tipoOf(ID.g4SeedSecond);
		await heldWithRow(ID.g4SeedSecond);
		// EVERY node the tld holds (this leg's own, plus any an earlier leg staged) is named.
		const heldTipos = (await inspectOntology(TLD)).held.map((item) => item.tipo);
		expect(heldTipos).toContain(second);
		const answer = { ok: false, checks: [] as string[], errors: [] as string[] };
		await requireInSync([TLD], answer);
		// The child's own verdict (main: answer.ok = answerOk(answer) → exit 1).
		expect(answerOk(answer)).toBe(false);
		expect(answer.errors).toHaveLength(1);
		expect(answer.errors[0]).toContain('refusing to ship');
		for (const tipo of heldTipos) expect(answer.errors[0]).toContain(tipo);
		// The control: a clean answer is ok.
		expect(answerOk({ ok: false, checks: ['x'], errors: [] })).toBe(true);
		// The pure verdict: held wins over an inSync state (D1 excludes held from inSync).
		const state = await inspectOntology(TLD);
		const verdict = releaseSyncVerdict(TLD, { ...state, inSync: true, storedNodes: 1 });
		expect('error' in verdict && verdict.error).toContain(second);
	}, 60_000);

	test('a held row that is UNDERIVED and breaks the identifier grammar never blocks its tld (rebuild + repair stay ok)', async () => {
		const tipo = tipoOf(ID.g4HeldViolator);
		const peer = tipoOf(ID.g4HeldViolatorPeer);
		expect((await save(ID.g4HeldViolator, FLAG, [flagLocator(false)])).ok).toBe(true);
		expect(await heldOf(tipo)).toMatchObject({ hasRow: true });
		const peerRow = await rowOf(peer);
		expect(peerRow).not.toBeNull();
		// A LEGACY install (0013 CHECKs NOT VALID over old rows): the held row's parent breaks the
		// grammar and its machine-name pair is pre-0015 NULL. Planted in ONE transaction that
		// never commits — the parent CHECK dropped inside it, so the table never loses it.
		const parentCheck = () =>
			sql.unsafe(
				`SELECT conname, convalidated FROM pg_constraint
				  WHERE conrelid = 'dd_ontology'::regclass AND conname = 'dd_ontology_parent_grammar'`,
			);
		const checkBefore = await parentCheck();
		const sentinel = new Error('held violator sentinel rollback');
		const seen: {
			rebuild?: Awaited<ReturnType<typeof rebuildOntology>>;
			repair?: unknown;
			derive?: { ok: boolean; errors: unknown[] };
		} = {};
		await assertTestDatabase('ontology_node_staged_config_native held violator');
		await clearOntologyDerivedCaches();
		try {
			await withTransaction(async () => {
				await sql.unsafe(
					'ALTER TABLE dd_ontology DROP CONSTRAINT IF EXISTS "dd_ontology_parent_grammar"',
				);
				await sql.unsafe(
					`UPDATE dd_ontology SET parent = $2, machine_name = NULL, use_machine_name = NULL
					  WHERE tipo = $1`,
					[tipo, `${SECTION}'`],
				);
				const rebuild = await rebuildOntology(TLD, -1, { mainNode: 'existing' });
				seen.rebuild = rebuild;
				// The violator is left where it stands, underived — named, never re-upserted.
				const left = (await sql.unsafe(
					'SELECT parent, use_machine_name FROM dd_ontology WHERE tipo = $1',
					[tipo],
				)) as { parent: string; use_machine_name: boolean | null }[];
				expect(left).toEqual([{ parent: `${SECTION}'`, use_machine_name: null }]);
				// The boot derive over it (the stated exception, deriveUnderivedMachineNames): its tld
				// is rebuilt AGAIN — ok, never blocked — and the violator is left as it stands.
				const derive = await deriveUnderivedMachineNames(-1);
				seen.derive = derive.rebuilt[TLD];
				expect(
					(await sql.unsafe('SELECT parent, use_machine_name FROM dd_ontology WHERE tipo = $1', [
						tipo,
					])) as unknown[],
				).toEqual(left);
				// The identifier repair: the held violator is kept, its tld's rebuild (driven by a
				// runnable peer row of the same tld) is NOT rolled back by it.
				const repair = await applyRepair([
					{
						id: Number((await rowOf(tipo))?.id),
						tipo,
						tld: TLD,
						violations: ['parent:grammar'],
						action: 'rebuild',
						rebuildTld: TLD,
					},
					{
						id: Number(peerRow?.id),
						tipo: peer,
						tld: TLD,
						violations: ['parent:grammar'],
						action: 'rebuild',
						rebuildTld: TLD,
					},
				]);
				seen.repair = repair;
				expect(await rowOf(peer)).not.toBeNull();
				throw sentinel;
			});
		} catch (error) {
			if (error !== sentinel) throw error;
		} finally {
			await clearOntologyDerivedCaches();
		}
		const rebuild = mustGet(seen.rebuild, 'rebuild outcome');
		expect(rebuild.ok, rebuild.msg).toBe(true);
		expect(rebuild.errors).toEqual([]);
		expect(rebuild.applied.some((line) => line.startsWith('rebuilt '))).toBe(true);
		expect(rebuild.applied.find((line) => line.includes('underived'))).toContain(tipo);
		expect(seen.derive).toMatchObject({ ok: true, errors: [] });
		const repair = mustGet(seen.repair, 'repair outcome') as Awaited<
			ReturnType<typeof applyRepair>
		>;
		expect(repair.keptHeld).toEqual([tipo]);
		expect(repair.rebuilt[TLD]).toMatchObject({ ok: true, errors: [] });
		// Rolled back: the constraint and the row are as they were.
		expect(await parentCheck()).toEqual(checkBefore);
		expect((await rowOf(tipo))?.parent).not.toBe(`${SECTION}'`);
	}, 120_000);
});

/** A stub of the five export io calls, recording what ran (heldNodes optional). */
function exportIo(heldNodes?: (tld: string) => Promise<string[]>) {
	const calls: string[] = [];
	const step = (name: string) => async () => {
		calls.push(name);
		return { result: true, msg: '', errors: [] } as never;
	};
	const io = {
		updateOntologyInfo: async () => {
			calls.push('updateOntologyInfo');
			return true;
		},
		exportOntologyInfo: step('exportOntologyInfo'),
		exportToFile: step('exportToFile'),
		exportPrivateListsToFile: step('exportPrivateListsToFile'),
		exportLlmMap: step('exportLlmMap'),
		...(heldNodes === undefined ? {} : { heldNodes }),
	};
	return { io, calls };
}

const exportContext = () =>
	({ principal: ROOT, userId: -1, options: { selected_ontologies: [TLD] } }) as never;

// ---------------------------------------------------------------------------
// G5 — the notice rides the commit; the strict doors still refuse
// ---------------------------------------------------------------------------

describe('G5: the notice rides the COMMIT; the strict doors (D7) still refuse', () => {
	const flagNoRequest = (sectionId: number) => ({
		componentTipo: FLAG,
		sectionTipo: SECTION,
		sectionId,
		lang: 'lg-nolan',
		changedData: [{ action: 'set_data', id: null, value: [flagLocator(false)] }],
		userId: -1,
		principal: ROOT,
	});
	const emptyNameRequest = (sectionId: number) => ({
		componentTipo: NAME,
		sectionTipo: SECTION,
		sectionId,
		lang: 'lg-nolan',
		changedData: [{ action: 'set_data', id: null, value: [] }],
		userId: -1,
		principal: ROOT,
	});

	test('G5 a staged save rolled back by its outer transaction: no notice, no count, record intact', async () => {
		const before = await scratchRecordBytes(TLD, ID.g5Rollback);
		const counted = getCounters()[STAGED_COUNTER] ?? 0;
		const probe = new Error('G5 rollback probe');
		const notices = await withStagedConfigCollector(async () => {
			await expect(
				withTransaction(async () => {
					const outcome = await saveComponentData(flagNoRequest(ID.g5Rollback) as never);
					expect(outcome.ok).toBe(true);
					throw probe;
				}),
			).rejects.toBe(probe);
			return drainStagedConfigNotices();
		});
		expect(notices).toEqual([]);
		expect(getCounters()[STAGED_COUNTER] ?? 0).toBe(counted);
		expect(await scratchRecordBytes(TLD, ID.g5Rollback)).toBe(before);
	});

	test('G5b stage then fix in ONE transaction: counted once, NO notice (the drain recomputes)', async () => {
		const counted = getCounters()[STAGED_COUNTER] ?? 0;
		const notices = await withStagedConfigCollector(async () => {
			await withTransaction(async () => {
				expect((await saveComponentData(flagNoRequest(ID.g5Fix) as never)).ok).toBe(true);
				expect((await saveComponentData(emptyNameRequest(ID.g5Fix) as never)).ok).toBe(true);
			});
			return drainStagedConfigNotices();
		});
		expect(notices).toEqual([]);
		expect((getCounters()[STAGED_COUNTER] ?? 0) - counted).toBe(1);
		expect(await stored(ID.g5Fix)).toEqual({ names: [], flag: '2' });
	});

	test('the control: the same staged save committed alone IS counted and noticed', async () => {
		const counted = getCounters()[STAGED_COUNTER] ?? 0;
		const notices = await withStagedConfigCollector(async () => {
			expect((await saveComponentData(flagNoRequest(ID.g5Control) as never)).ok).toBe(true);
			return drainStagedConfigNotices();
		});
		expect(notices.map((notice) => notice.code)).toEqual([NOTICE]);
		expect(notices[0]?.details).toEqual({ node: tipoOf(ID.g5Control) });
		expect((getCounters()[STAGED_COUNTER] ?? 0) - counted).toBe(1);
	});

	test('G5c a staged write rolled back TO A SAVEPOINT, then staged again and COMMITTED: counted once and noticed', async () => {
		// The dedupe must follow the commit queue: ROLLBACK TO SAVEPOINT truncates the first
		// write's commit action (postgres.ts rollbackToSavepoint), so the SECOND write of the
		// same record is the one that commits — it must not be swallowed as a "duplicate".
		const counted = getCounters()[STAGED_COUNTER] ?? 0;
		const notices = await withStagedConfigCollector(async () => {
			await withTransaction(async () => {
				await sql.unsafe('SAVEPOINT staged_g5c', []);
				expect((await saveComponentData(flagNoRequest(ID.g5Savepoint) as never)).ok).toBe(true);
				await sql.unsafe('ROLLBACK TO SAVEPOINT staged_g5c', []);
				expect((await stored(ID.g5Savepoint)).flag).toBe('1');
				expect((await saveComponentData(flagNoRequest(ID.g5Savepoint) as never)).ok).toBe(true);
			});
			return drainStagedConfigNotices();
		});
		expect((getCounters()[STAGED_COUNTER] ?? 0) - counted).toBe(1);
		expect(stagedNotices(notices)).toEqual([tipoOf(ID.g5Savepoint)]);
		expect((await stored(ID.g5Savepoint)).flag).toBe('2');
	});

	test('G5g TWO staged writes of the same record COMMITTED in one transaction: counted once, noticed once', async () => {
		// Flag No stages `without_flag`; restating the name on the flag-No node stages it AGAIN
		// (write-scoped: every name write re-reports it), so BOTH writes register a commit
		// action. Only the per-transaction dedupe at COMMIT (staged_config_notices.ts
		// firstAtCommit) keeps the counter and the log line at one per record.
		const name = `zzsg_name_${ID.g5Dedupe}`;
		const restateName = {
			...flagNoRequest(ID.g5Dedupe),
			componentTipo: NAME,
			changedData: [{ action: 'set_data', id: null, value: [{ lang: 'lg-nolan', value: name }] }],
		};
		const counted = getCounters()[STAGED_COUNTER] ?? 0;
		const notices = await withStagedConfigCollector(async () => {
			await withTransaction(async () => {
				expect((await saveComponentData(flagNoRequest(ID.g5Dedupe) as never)).ok).toBe(true);
				const second = (await saveComponentData(restateName as never)) as { ok: boolean };
				expect(second.ok).toBe(true);
			});
			return drainStagedConfigNotices();
		});
		expect((getCounters()[STAGED_COUNTER] ?? 0) - counted).toBe(1);
		expect(stagedNotices(notices)).toEqual([tipoOf(ID.g5Dedupe)]);
		expect(await stored(ID.g5Dedupe)).toEqual({ names: [name], flag: '2' });
	});

	test('G5d a FAILURE envelope after a committed staged write: ok:false carries NO notices (ERRORS_SPEC §3), the commit is counted', async () => {
		// The save commits (flag No, staged), then the handler's post-commit echo build fails:
		// the request answers ok:false. The failure shape has no `notices` channel, so the
		// staged fact reaches the operator through the counter + log line only (the stated
		// limit, WC-2026-11-04 addendum 2026-12-07).
		const original = componentDataModule.buildDataItem;
		const spy = spyOn(componentDataModule, 'buildDataItem').mockImplementation(
			(componentTipo, sectionTipo, sectionId, ...rest) => {
				if (
					componentTipo === FLAG &&
					sectionTipo === SECTION &&
					Number(sectionId) === ID.g5FailEnvelope
				) {
					throw new Error('G5d probe: the post-commit echo fails');
				}
				return original(componentTipo, sectionTipo, sectionId, ...rest);
			},
		);
		const counted = getCounters()[STAGED_COUNTER] ?? 0;
		let answer: Answer;
		let probed = 0;
		try {
			answer = await save(ID.g5FailEnvelope, FLAG, [flagLocator(false)]);
			probed = spy.mock.calls.length;
		} finally {
			spy.mockRestore();
		}
		expect(probed).toBeGreaterThan(0);
		expect(answer.ok).toBe(false);
		expect(answer.errorCode).toBeDefined();
		expect(answer.notices).toEqual([]);
		// The write is durable and the commit was counted.
		expect((await stored(ID.g5FailEnvelope)).flag).toBe('2');
		expect((getCounters()[STAGED_COUNTER] ?? 0) - counted).toBe(1);
	});

	/**
	 * One CSV row (flag No on `sectionId`) imported through the REAL dispatch: a FOREGROUND
	 * `dd_tools_api` tool_request → tool_import_dedalo_csv import_files → saveComponentData.
	 * The file lands in the root user's import dir (the tool rebuilds it from the session).
	 */
	async function dispatchedFlagNoImport(sectionId: number) {
		const file = `staged_dispatch_${sectionId}_${Date.now()}.csv`;
		const cell = JSON.stringify([{ section_tipo: 'dd64', section_id: '2' }]).replace(/"/g, '""');
		mkdirSync(rootImportDir(), { recursive: true });
		dispatchedCsvFiles.push(file);
		writeFileSync(resolve(rootImportDir(), file), `section_id;${FLAG}\n${sectionId};"${cell}"\n`);
		const rqo = {
			action: 'tool_request',
			dd_api: 'dd_tools_api',
			source: { model: 'tool_import_dedalo_csv', action: 'import_files' },
			options: {
				files: [
					{
						file,
						section_tipo: SECTION,
						bulk_process_label: file,
						ar_columns_map: [
							{ model: 'component_section_id', tipo: 'section_id' },
							{ checked: true, tipo: FLAG, map_to: FLAG, model: 'component_radio_button' },
						],
					},
				],
			},
		} as unknown as Rqo;
		const body = (await dispatchRqo(rqo, apiContext as never)).body as {
			ok?: boolean;
			notices?: Answer['notices'];
			data?: { files?: { errors?: string[]; bulk_process_id?: number | null }[] };
			error?: { code?: string };
		};
		const report = body.data?.files?.[0];
		if (typeof report?.bulk_process_id === 'number') bulkProcessIds.push(report.bulk_process_id);
		return { body, errors: report?.errors ?? [] };
	}

	test('G5e the generic drain through a NON-save action: a FOREGROUND tool_request CSV import via dispatchRqo carries the notice', async () => {
		const tipo = tipoOf(ID.g5Dispatched);
		const row = await rowOf(tipo);
		expect(row).not.toBeNull();
		const counted = getCounters()[STAGED_COUNTER] ?? 0;
		const { body, errors } = await dispatchedFlagNoImport(ID.g5Dispatched);
		expect(body.ok, JSON.stringify(body.error ?? null)).toBe(true);
		expect(errors).toEqual([]);
		expect((getCounters()[STAGED_COUNTER] ?? 0) - counted).toBe(1);
		expect(stagedNotices(body.notices ?? [])).toEqual([tipo]);
		expect((await stored(ID.g5Dispatched)).flag).toBe('2');
		expect(await rowOf(tipo)).toEqual(row);
	}, 60_000);

	test('G5d (returned) a handler that RETURNS an ok:false envelope after its real staged commit: no notices either', async () => {
		// The thrown path never reaches the drain; this is the other failure shape — a handler
		// that answers ok:false (built by the ONE converter) after the CSV import committed.
		// The dispatch drain must leave it untouched: `notices` is not a failure-shape key.
		const loaded = mustGet(await getLoadedTool('tool_import_dedalo_csv'), 'tool_import_dedalo_csv');
		const spec = mustGet(loaded.module.apiActions.import_files, 'import_files');
		const original = spec.handler;
		const spy = spyOn(spec, 'handler').mockImplementation(async (context) => {
			await original(context);
			return toErrorEnvelope(new DedaloError('record.save_failed', { message: 'G5d probe' }), {
				requestId: 'G5d',
			}).body as never;
		});
		const counted = getCounters()[STAGED_COUNTER] ?? 0;
		let answer: Awaited<ReturnType<typeof dispatchedFlagNoImport>>;
		try {
			answer = await dispatchedFlagNoImport(ID.g5FailReturned);
		} finally {
			spy.mockRestore();
		}
		expect(answer.body.ok).toBe(false);
		expect(answer.body.error?.code).toBe('record.save_failed');
		expect(answer.body.notices).toBeUndefined();
		expect((await stored(ID.g5FailReturned)).flag).toBe('2');
		expect((getCounters()[STAGED_COUNTER] ?? 0) - counted).toBe(1);
	}, 60_000);

	test('G5f a staged write BELOW A READ FLOOR (read_floor.ts asCaller): the derived context forwards the collector — noticed', async () => {
		// searchHopFloor runs its body under asCaller with a principal the ambient context
		// does not carry, so asCaller builds a FRESH literal context. A write reached from
		// inside it (here: injected at the floor's first ontology read) must still reach the
		// request's collector — the forward is the only thing that carries it.
		const caller: Principal = { ...ROOT };
		const original = aliasModule.getEffectivePropertiesByTipo;
		let belowFloor: boolean | undefined;
		const spy = spyOn(aliasModule, 'getEffectivePropertiesByTipo').mockImplementation(
			async (...args: Parameters<typeof original>) => {
				if (args[0] === FLAG && belowFloor === undefined) {
					belowFloor = currentRequestContext()?.principal === caller;
					expect((await saveComponentData(flagNoRequest(ID.g5AsCaller) as never)).ok).toBe(true);
				}
				return original(...args);
			},
		);
		const counted = getCounters()[STAGED_COUNTER] ?? 0;
		let notices: Answer['notices'] = [];
		try {
			notices = await withStagedConfigCollector(async () => {
				expect(currentRequestContext()?.principal).not.toBe(caller);
				await searchHopFloor(caller, FLAG, [SECTION]);
				return drainStagedConfigNotices();
			});
		} finally {
			spy.mockRestore();
		}
		// The write really ran inside asCaller's derived context.
		expect(belowFloor).toBe(true);
		expect((getCounters()[STAGED_COUNTER] ?? 0) - counted).toBe(1);
		expect(stagedNotices(notices)).toEqual([tipoOf(ID.g5AsCaller)]);
		expect((await stored(ID.g5AsCaller)).flag).toBe('2');
	});

	test('the strict scope itself (withStrictMachineNameRules): the staged kind is REFUSED, nothing written', async () => {
		const before = await scratchRecordBytes(TLD, ID.g5Strict);
		const refusal = await refusalOf(
			withStrictMachineNameRules(() => saveComponentData(flagNoRequest(ID.g5Strict) as never)),
		);
		expect(refusal.code).toBe('ontology.machine_name_without_flag');
		expect(await scratchRecordBytes(TLD, ID.g5Strict)).toBe(before);
	});

	test('the converter applyClass (runReconcile ontology_machine_names, D7): a staged-kind save ROLLS BACK, reported failed', async () => {
		const id = ID.g5Apply;
		await seedMachineNameScratch(TLD, [legacyNameRecord(id)]);
		const original = saveComponentModule.saveComponentData;
		// Every conversion save of THIS record becomes "flag No" — on a name-class node that
		// introduces flag_mismatch (a STAGED kind): only the apply's strict scope refuses it.
		const spy = spyOn(saveComponentModule, 'saveComponentData').mockImplementation((request) =>
			request.sectionTipo === SECTION && Number(request.sectionId) === id
				? original(flagNoRequest(id) as never)
				: original(request),
		);
		try {
			await registerAllReconciles();
			const before = await scratchRecordBytes(TLD, id);
			const { report } = await runReconcile(ONTOLOGY_MACHINE_NAMES, {
				apply: true,
				scope: [TLD],
			});
			expect(report.refused).toBeUndefined();
			expect(spy).toHaveBeenCalled();
			expect(report.applied).toBe(0);
			expect(report.detail?.failed_count).toBe(1);
			expect(JSON.stringify(report.detail?.failed)).toContain(`${SECTION}/${id}`);
			expect(await scratchRecordBytes(TLD, id)).toBe(before);
		} finally {
			spy.mockRestore();
			await deleteMachineNameScratch(TLD, [id]);
		}
	}, 60_000);

	test('the package import rewrite (convertImportedMachineNames, D7): a staged-kind write ROLLS BACK and refuses', async () => {
		const id = ID.g5Import;
		await seedMachineNameScratch(TLD, [legacyNameRecord(id)]);
		const original = recordWrite.persistRecordKeys;
		// The rewrite's one write of THIS record becomes "flag No" (flag_mismatch, staged).
		const spy = spyOn(recordWrite, 'persistRecordKeys').mockImplementation(
			(target, savePath, audit, derived) =>
				target.sectionTipo === SECTION && Number(target.sectionId) === id
					? original(
							target,
							[{ column: 'relation', key: FLAG, value: machineNameFlagItems(false) }],
							audit,
							derived,
						)
					: original(target, savePath, audit, derived),
		);
		try {
			const before = await scratchRecordBytes(TLD, id);
			const refusal = await refusalOf(convertImportedMachineNames(SECTION, false));
			expect(spy).toHaveBeenCalled();
			expect(refusal.code).toBe('ontology.machine_name_flag_mismatch');
			expect(await scratchRecordBytes(TLD, id)).toBe(before);
		} finally {
			spy.mockRestore();
			await deleteMachineNameScratch(TLD, [id]);
		}
	}, 60_000);

	test('the observer mirror and resave doors (D7): a staged-kind write is REFUSED, nothing written', async () => {
		const doors = [
			[ID.g5Mirror, recordWrite.persistObserverMirrorKeys],
			[ID.g5Resave, recordWrite.persistObserverResaveKeys],
		] as const;
		for (const [id, door] of doors) {
			const before = await scratchRecordBytes(TLD, id);
			const refusal = await refusalOf(
				door(
					{ table: 'matrix_ontology', sectionTipo: SECTION, sectionId: id },
					[{ column: 'relation', key: FLAG, value: machineNameFlagItems(false) }],
					false,
					{ actor: -1 },
				),
			);
			expect(refusal.code, door.name).toBe('ontology.machine_name_without_flag');
			expect(await scratchRecordBytes(TLD, id)).toBe(before);
		}
	});

	test('relation removal (portal delete_locator, D7): stripping the flag is REFUSED, nothing written', async () => {
		const before = await scratchRecordBytes(TLD, ID.g5Removal);
		const { portalUnlink } = await import('../../src/ai/mcp/tools/fields_write.ts');
		const refusal = await refusalOf(
			portalUnlink(ROOT, {
				section_tipo: SECTION,
				section_id: ID.g5Removal,
				field: FLAG,
				target: { section_tipo: 'dd64', section_id: 1 },
			}),
		);
		expect(refusal.code).toBe('ontology.machine_name_without_flag');
		expect(await scratchRecordBytes(TLD, ID.g5Removal)).toBe(before);
	});
});

// ---------------------------------------------------------------------------
// G6 — config_state on the save answer
// ---------------------------------------------------------------------------

describe('G6: the save answer carries the record’s config_state, whatever key was written', () => {
	test('a complete record answers defects [] on a save of an un-ruled component', async () => {
		const answer = await save(ID.g6, UNRULED, [flagLocator(true, UNRULED)]);
		expect(answer.ok).toBe(true);
		expect(answer.configState).toEqual({ defects: [], held: false });
	});

	test('a defective record answers its defects on a save the rules do not read (no notice)', async () => {
		expect((await save(ID.g6, FLAG, [flagLocator(false)])).ok).toBe(true);
		const answer = await save(ID.g6, UNRULED, [flagLocator(false, UNRULED)]);
		expect(answer.ok).toBe(true);
		expect(stagedNotices(answer.notices)).toEqual([]);
		expect(answer.configState?.defects).toEqual([
			{ kind: 'without_flag', components: [NAME, FLAG] },
		]);
		// The node has its last good row (projected in beforeAll): `held`.
		expect(answer.configState?.held).toBe(true);
	});

	test('a FAILING post-commit config_state read: the committed save still answers ok:true, key omitted', async () => {
		const spy = spyOn(machineNameSave, 'recordConfigStamp').mockImplementation(async () => {
			throw new Error('G6 probe: the config_state read fails');
		});
		let answer: Answer;
		let reads = 0;
		try {
			answer = await save(ID.g6Soft, UNRULED, [flagLocator(false, UNRULED)]);
			reads = spy.mock.calls.length;
		} finally {
			spy.mockRestore();
		}
		// The probe really failed the read (mockRestore clears the call log, so counted first).
		expect(reads).toBeGreaterThan(0);
		expect(answer.ok, answer.errorMessage).toBe(true);
		expect(answer.configState).toBeUndefined();
		// The write is durable: the un-ruled component stored what was sent.
		const rows = (await sql.unsafe(
			`SELECT relation->$3 AS v FROM matrix_ontology WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, ID.g6Soft, UNRULED],
		)) as { v: { section_id?: unknown }[] | null }[];
		expect(String(rows[0]?.v?.[0]?.section_id)).toBe('2');
	});
});

// ---------------------------------------------------------------------------
// G6 (S2) — the same stamp on every READ door (staged config plan P4)
// ---------------------------------------------------------------------------

/** The stamp shape every door carries (machine_name_save.ts NodeConfigStamp). */
interface Stamp {
	defects: { kind: string; components: string[] }[];
	held: boolean;
}

/** One dispatched request as root; the body (an ok:false body fails the caller's leg). */
async function dispatched(rqo: Record<string, unknown>): Promise<Record<string, unknown>> {
	const body = (await dispatchRqo(structuredClone(rqo) as unknown as Rqo, apiContext as never))
		.body as Record<string, unknown>;
	expect(body.ok, JSON.stringify(body.error ?? null)).not.toBe(false);
	return body;
}

/** The `sections` envelope entry of an EDIT read of one record (the edit form's read). */
async function editEntry(
	sectionTipo: string,
	sectionId: number,
	mode: 'edit' | 'list' = 'edit',
): Promise<Record<string, unknown> & { config_state?: Stamp }> {
	const body = await dispatched({
		action: 'read',
		dd_api: 'dd_core_api',
		prevent_lock: true,
		options: {},
		source: {
			typo: 'source',
			model: 'section',
			tipo: sectionTipo,
			section_tipo: sectionTipo,
			action: 'search',
			mode,
			lang: 'lg-nolan',
			session_save: false,
		},
		sqo: {
			section_tipo: [sectionTipo],
			limit: 1,
			offset: 0,
			filter_by_locators: [{ section_tipo: sectionTipo, section_id: String(sectionId) }],
		},
	});
	const items = ((body.data as { data?: unknown[] } | undefined)?.data ?? []) as {
		typo?: string;
		entries?: (Record<string, unknown> & { section_id?: unknown })[];
	}[];
	const envelope = items.find((item) => item.typo === 'sections');
	const entry = envelope?.entries?.find((item) => Number(item.section_id) === sectionId);
	return mustGet(entry, `sections entry of ${sectionTipo}/${sectionId}`);
}

interface TreeNode {
	section_tipo: string;
	section_id: number;
	config_defects?: string[];
	config_held?: true;
}

/** get_node_data of one record (the tree's node door). */
async function treeNode(sectionTipo: string, sectionId: number): Promise<TreeNode> {
	const body = await dispatched({
		action: 'get_node_data',
		dd_api: 'dd_ts_api',
		source: { section_tipo: sectionTipo, section_id: sectionId, area_model: 'area_ontology' },
		options: {},
	});
	return mustGet(body.result ?? body.data, 'get_node_data node') as TreeNode;
}

/** get_children_data with a client children list (mode B) — the same builder per child. */
async function childNodes(locators: { section_tipo: string; section_id: number }[]) {
	const body = await dispatched({
		action: 'get_children_data',
		dd_api: 'dd_ts_api',
		source: { model: 'area_ontology', children: locators },
		options: {},
	});
	const data = (body.result ?? body.data) as { ar_children_data?: TreeNode[] };
	return mustGet(data?.ar_children_data, 'ar_children_data');
}

/** get_record_info's record_info (the inspector's Information panel). */
async function recordInfo(
	sectionTipo: string,
	sectionId: number,
): Promise<Record<string, unknown> & { config_state?: Stamp & { applied: boolean | null } }> {
	const body = await dispatched({
		action: 'get_record_info',
		dd_api: 'dd_utils_api',
		options: { section_tipo: sectionTipo, section_id: sectionId },
	});
	return mustGet(body.record_info, 'record_info') as Record<string, unknown> & {
		config_state?: Stamp & { applied: boolean | null };
	};
}

/** Every read door's stamp of one record, in one object (the doors must agree). */
async function readStamps(sectionTipo: string, sectionId: number) {
	const [child] = await childNodes([{ section_tipo: sectionTipo, section_id: sectionId }]);
	const node = await treeNode(sectionTipo, sectionId);
	const info = await recordInfo(sectionTipo, sectionId);
	return {
		entry: (await editEntry(sectionTipo, sectionId)).config_state,
		node: { config_defects: node.config_defects, config_held: node.config_held },
		child: { config_defects: child?.config_defects, config_held: child?.config_held },
		info: info.config_state,
	};
}

/**
 * A record OUT of the machine-name scope: the core seed's project dd153/1 (every install
 * holds it — never ambient data; asserted). Not test3: its section is an external-record
 * section, whose read would reach a remote service.
 */
const OUT_OF_SCOPE = { sectionTipo: 'dd153', sectionId: 1 } as const;

describe('G6 (S2): every read door carries the SAME config stamp, by its presence rule', () => {
	test('a complete record: entry + record_info carry defects [] (never omitted), the tree carries nothing', async () => {
		const id = ID.g6Stamps;
		// Complete first (beforeAll seeded flag Yes + a name, projected): applied too.
		expect(await readStamps(SECTION, id)).toEqual({
			entry: { defects: [], held: false },
			node: { config_defects: undefined, config_held: undefined },
			child: { config_defects: undefined, config_held: undefined },
			info: { defects: [], held: false, applied: true },
		});
		// A LIST read never stamps (edit only).
		expect((await editEntry(SECTION, id, 'list')).config_state).toBeUndefined();
	}, 60_000);

	test('a staged defect on a node WITH a row: held everywhere, the save answer agrees', async () => {
		const id = ID.g6Stamps;
		const saved = await save(id, FLAG, [flagLocator(false)]);
		expect(saved.ok, saved.errorMessage).toBe(true);
		const defects = [{ kind: 'without_flag', components: [NAME, FLAG] }];
		expect(saved.configState).toEqual({ defects, held: true });
		expect(await readStamps(SECTION, id)).toEqual({
			entry: { defects, held: true },
			node: { config_defects: ['without_flag'], config_held: true },
			child: { config_defects: ['without_flag'], config_held: true },
			// applied is only computed for a COMPLETE configuration.
			info: { defects, held: true, applied: null },
		});
		// The projection agrees on held (its verdict is authoritative).
		expect(await heldOf(tipoOf(id))).toMatchObject({ hasRow: true });
	}, 60_000);

	test('a defective BIRTH (no row): defects everywhere, held false, the tree carries no config_held', async () => {
		const id = ID.g6Birth;
		await seedMachineNameScratch(TLD, [
			{ sectionId: id, modelTipo: labelModel, machineName: `zzsg_birth_${id}`, flag: false },
		]);
		try {
			expect(await rowOf(tipoOf(id))).toBeNull();
			const defects = [{ kind: 'without_flag', components: [NAME, FLAG] }];
			expect(await readStamps(SECTION, id)).toEqual({
				entry: { defects, held: false },
				node: { config_defects: ['without_flag'], config_held: undefined },
				child: { config_defects: ['without_flag'], config_held: undefined },
				info: { defects, held: false, applied: null },
			});
		} finally {
			await deleteMachineNameScratch(TLD, [id]);
		}
	}, 60_000);

	test('applied=false: complete but the row still holds the previous configuration; true once projected', async () => {
		const id = ID.g6Applied;
		const tipo = tipoOf(id);
		expect((await recordInfo(SECTION, id)).config_state).toEqual({
			defects: [],
			held: false,
			applied: true,
		});
		expect((await save(id, FLAG, [flagLocator(false)])).ok).toBe(true);
		const emptied = await save(id, NAME, []);
		expect(emptied.configState).toEqual({ defects: [], held: false });
		// Complete, but a plain save never re-projects: the row still says Yes + the name.
		expect(await rowOf(tipo)).toMatchObject({ use_machine_name: true });
		expect((await recordInfo(SECTION, id)).config_state).toEqual({
			defects: [],
			held: false,
			applied: false,
		});
		expect(await project(id)).toEqual({ kind: 'projected', tipo });
		expect((await recordInfo(SECTION, id)).config_state).toEqual({
			defects: [],
			held: false,
			applied: true,
		});
	}, 60_000);

	test('applied is decided by EXACTLY the configuration columns: each alone flips it, others never', async () => {
		// One column at a time (the leg above moves two at once, so it cannot tell a dropped
		// column from a kept one). The row is perturbed in place and restored byte-identical.
		const id = ID.g6Applied;
		const tipo = tipoOf(id);
		const applied = async () => (await recordInfo(SECTION, id)).config_state?.applied;
		expect(await applied()).toBe(true);
		const original = mustGet(await rowOf(tipo), 'g6Applied row');
		const restore = () =>
			sql.unsafe(
				`UPDATE dd_ontology SET model = $2, model_tipo = $3, is_model = $4, machine_name = $5,
				 use_machine_name = $6, order_number = $7, is_translatable = $8 WHERE tipo = $1`,
				[
					tipo,
					original.model,
					original.model_tipo,
					original.is_model,
					original.machine_name,
					original.use_machine_name,
					original.order_number,
					original.is_translatable,
				],
			);
		const perturb: Record<string, string> = {
			model: "model = 'qqo'",
			model_tipo: "model_tipo = 'dd99999'",
			is_model: 'is_model = NOT COALESCE(is_model, false)',
			machine_name: "machine_name = 'qqo'",
			use_machine_name: 'use_machine_name = NOT COALESCE(use_machine_name, false)',
			order_number: 'order_number = COALESCE(order_number, 0) + 1000',
			is_translatable: 'is_translatable = NOT COALESCE(is_translatable, false)',
		};
		const CONFIG = ['model', 'model_tipo', 'is_model', 'machine_name', 'use_machine_name'];
		try {
			for (const [column, assignment] of Object.entries(perturb)) {
				await sql.unsafe(`UPDATE dd_ontology SET ${assignment} WHERE tipo = $1`, [tipo]);
				expect({ column, applied: await applied() }).toEqual({
					column,
					applied: !CONFIG.includes(column),
				});
				await restore();
			}
		} finally {
			await restore();
		}
		expect(await rowOf(tipo)).toEqual(original);
		expect(await applied()).toBe(true);
	}, 60_000);

	test('a record OUTSIDE the machine-name scope carries nothing at any door', async () => {
		const { sectionTipo, sectionId } = OUT_OF_SCOPE;
		expect(await recordInfo(sectionTipo, sectionId)).toMatchObject({ created: expect.anything() });
		expect(await readStamps(sectionTipo, sectionId)).toEqual({
			entry: undefined,
			node: { config_defects: undefined, config_held: undefined },
			child: { config_defects: undefined, config_held: undefined },
			info: undefined,
		});
		// The edit read of the SHARED dd153 logged a LOAD row: matched by this file's
		// sweep (non-vacuity of the zero-residue check in afterAll), then swept now.
		expect(await countLoadRows()).toBeGreaterThanOrEqual(1);
		await sweepLoadRows();
		expect(await countLoadRows()).toBe(0);
	}, 60_000);

	test('NOT ARMED (no ontology43/44): a defective in-scope record carries nothing at any door', async () => {
		const id = ID.g6Birth;
		await seedMachineNameScratch(TLD, [
			{ sectionId: id, modelTipo: labelModel, machineName: `zzsg_birth_${id}`, flag: false },
		]);
		const spy = spyOn(machineNameSave, 'machineNameComponentsDefined').mockImplementation(
			async () => false,
		);
		let stamps: Awaited<ReturnType<typeof readStamps>>;
		let answer: Answer;
		try {
			stamps = await readStamps(SECTION, id);
			answer = await save(id, UNRULED, [flagLocator(true, UNRULED)]);
		} finally {
			spy.mockRestore();
			await deleteMachineNameScratch(TLD, [id]);
		}
		expect(stamps).toEqual({
			entry: undefined,
			node: { config_defects: undefined, config_held: undefined },
			child: { config_defects: undefined, config_held: undefined },
			info: undefined,
		});
		expect(answer.ok, answer.errorMessage).toBe(true);
		expect(answer.configState).toBeUndefined();
	}, 60_000);

	/**
	 * Every component a canonical stamp states facts about — EVERY component a config
	 * entry can name (machine_name_rules.ts defectComponentsOf, itself pinned literally in
	 * machine_name_save_rules.test.ts), never machine_name_save.ts STAMP_COMPONENTS: a
	 * narrowed production set, or a check of only its first element, leaves one of these
	 * denied tipos stamped — red; a component added to a defect table is probed here
	 * without editing this gate.
	 */
	const CANONICAL_STAMP_COMPONENTS = defectComponentsOf('canonical');

	/** Runs `body` as a caller holding 0 on `componentTipo` of `sectionTipo` only (every other grant unchanged). */
	async function denying<T>(
		sectionTipo: string,
		componentTipo: string,
		body: () => Promise<T>,
	): Promise<T> {
		const original = permissionsModule.ddoIsAuthorized;
		const spy = spyOn(permissionsModule, 'ddoIsAuthorized').mockImplementation(
			async (principal, section, component) =>
				principal !== undefined && section === sectionTipo && component === componentTipo
					? false
					: original(principal, section, component),
		);
		try {
			return await body();
		} finally {
			spy.mockRestore();
		}
	}

	test('a principal granted the section but NOT a config component gets no stamp at any door (read-door component ACL, EVERY stamp component)', async () => {
		const id = ID.g6Denied;
		const staged = await save(id, FLAG, [flagLocator(false)]);
		expect(staged.ok, staged.errorMessage).toBe(true);
		const defects = [{ kind: 'without_flag', components: [NAME, FLAG] }];
		// Control: with every grant the stamp is there (the denied passes below are not vacuous).
		expect((await readStamps(SECTION, id)).info).toEqual({ defects, held: true, applied: null });
		// All-or-nothing: 0 on ANY ONE of them (the section grant included unchanged)
		// withholds the whole stamp — a stamp is a fact about every one of those values.
		for (const denied of CANONICAL_STAMP_COMPONENTS) {
			const { stamps, answer } = await denying(SECTION, denied, async () => ({
				stamps: await readStamps(SECTION, id),
				answer: await save(id, UNRULED, [flagLocator(true, UNRULED)]),
			}));
			expect({ denied, stamps }).toEqual({
				denied,
				stamps: {
					entry: undefined,
					node: { config_defects: undefined, config_held: undefined },
					child: { config_defects: undefined, config_held: undefined },
					info: undefined,
				},
			});
			expect(answer.ok, `${denied}: ${answer.errorMessage}`).toBe(true);
			expect({ denied, configState: answer.configState }).toEqual({
				denied,
				configState: undefined,
			});
		}
		// No principal threaded: record_info FAILS CLOSED — never principalReadsStamp's
		// "undefined = internal, no filter" branch, and never the AMBIENT request scope (a ROOT
		// scope around the call does not stamp it: the filter is the door's own principal).
		// The threaded principal on the same direct call is stamped (the omission is not vacuous).
		const infoDeps = {
			resolveName: async () => null,
			canReadAudit: async () => true,
			principal: undefined,
		};
		const unscoped = mustGet(await getRecordInfo(SECTION, id, infoDeps), 'record_info');
		expect(unscoped.config_state).toBeUndefined();
		const ambient = await runWithRequestContext(
			{ principal: ROOT, session: null, requestId: 'staged_config_ambient', clientIp: '' },
			() => getRecordInfo(SECTION, id, infoDeps),
		);
		expect(mustGet(ambient, 'record_info').config_state).toBeUndefined();
		const threaded = await getRecordInfo(SECTION, id, { ...infoDeps, principal: ROOT });
		expect(mustGet(threaded, 'record_info').config_state).toEqual({
			defects,
			held: true,
			applied: null,
		});
	}, 120_000);

	test('an OVERRIDE record: held against the node its ontology42 names; applied never computed', async () => {
		await plantLocalRoot();
		await assertTestDatabase('ontology_node_staged_config_native override stamp');
		const target = ID.g6OverrideTarget;
		// The overridden node is a label node at flag No WITH a row; its override carries a
		// name: `without_flag` (built raw — every override save door refuses that kind, D6).
		expect(await rowOf(tipoOf(target))).toMatchObject({ use_machine_name: false });
		const overrideOf = async (string: Record<string, unknown>) => {
			const localId = await insertMatrixRecordWithCounter('matrix_ontology', LOCAL, {
				data: { section_tipo: LOCAL },
				relation: {
					ontology42: [
						{
							id: 1,
							type: 'dd151',
							section_id: String(target),
							section_tipo: SECTION,
							from_component_tipo: 'ontology42',
						},
					],
				},
				string: { ontology7: [{ id: 1, lang: 'lg-nolan', value: 'localontology' }], ...string },
			});
			LOCAL_IDS.push(localId);
			await clearOntologyDerivedCaches();
			return localId;
		};
		const named = await overrideOf({
			[NAME]: [{ id: 1, lang: 'lg-nolan', value: `zzsg_override_${target}` }],
		});
		const defects = [{ kind: 'without_flag', components: [NAME] }];
		expect((await editEntry(LOCAL, named)).config_state).toEqual({ defects, held: true });
		expect((await recordInfo(LOCAL, named)).config_state).toEqual({
			defects,
			held: true,
			applied: null,
		});
		// A complete override: defects [] — and `applied` stays null (canonical only).
		const plain = await overrideOf({});
		expect((await editEntry(LOCAL, plain)).config_state).toEqual({ defects: [], held: false });
		expect((await recordInfo(LOCAL, plain)).config_state).toEqual({
			defects: [],
			held: false,
			applied: null,
		});
		// Override-scope ACL: the stamp states facts about the ontology42 locator too —
		// 0 on it (or on the name / flag) withholds the stamp at both doors.
		for (const denied of [NAME, FLAG, 'ontology42']) {
			const seen = await denying(LOCAL, denied, async () => ({
				entry: (await editEntry(LOCAL, named)).config_state,
				info: (await recordInfo(LOCAL, named)).config_state,
			}));
			expect({ denied, seen }).toEqual({ denied, seen: { entry: undefined, info: undefined } });
		}
	}, 60_000);

	test('a Time Machine edit read carries no stamp (its rows are dd15 snapshots)', async () => {
		const id = ID.g6Tm;
		// A save writes the Time Machine row the read returns (the record itself is complete).
		const saved = await save(id, FLAG, [flagLocator(false)]);
		expect(saved.ok, saved.errorMessage).toBe(true);
		const body = await dispatched({
			action: 'read',
			dd_api: 'dd_core_api',
			prevent_lock: true,
			options: {},
			source: {
				typo: 'source',
				model: 'section',
				tipo: SECTION,
				section_tipo: SECTION,
				action: 'search',
				mode: 'edit',
				lang: 'lg-nolan',
				session_save: false,
			},
			sqo: {
				mode: 'tm',
				section_tipo: [SECTION],
				limit: 10,
				offset: 0,
				filter_by_locators: [{ section_tipo: SECTION, section_id: String(id) }],
			},
		});
		const items = ((body.data as { data?: unknown[] } | undefined)?.data ?? []) as {
			typo?: string;
			entries?: Record<string, unknown>[];
		}[];
		const entries = items.find((item) => item.typo === 'sections')?.entries ?? [];
		expect(entries.length).toBeGreaterThanOrEqual(1);
		for (const entry of entries) expect(entry.config_state).toBeUndefined();
		// …while the live record, read in edit mode, IS stamped (the leg is not vacuous).
		expect((await editEntry(SECTION, id)).config_state).toEqual({
			defects: [{ kind: 'without_flag', components: [NAME, FLAG] }],
			held: true,
		});
	}, 60_000);
});

describe('G7: model_unresolved holds only a model of an INSTALLED tld (owner ruling 2026-12-07)', () => {
	/** A scratch tld this suite never installs (asserted): the anomaly's model tld. */
	const UNINSTALLED_MODEL = 'zzsn7';
	/** A model tipo absent from the installed core tld `dd` (asserted; <= 8 chars, the model_tipo column — a longer one is dropped as a grammar defect, never judged). */
	const ABSENT_DD_MODEL = 'dd999999';

	/** A complete label-class configuration whose only possible defect is its model. */
	const record = (sectionId: number, modelTipo: string): ScratchRecord => ({
		sectionId,
		modelTipo,
		machineName: `zzsg_model_${sectionId}`,
		flag: true,
	});

	test('a model in an UNINSTALLED tld: projected with model NULL, never held', async () => {
		const id = ID.g7UninstalledModel;
		const tipo = tipoOf(id);
		expect(await tldHoldsNodes('zzsn')).toBe(false);
		await seedMachineNameScratch(TLD, [record(id, UNINSTALLED_MODEL)]);
		try {
			expect(await project(id)).toEqual({ kind: 'projected', tipo });
			expect(await rowOf(tipo)).toMatchObject({ model_tipo: UNINSTALLED_MODEL, model: null });
			// The save answer agrees: not held ⇒ `config_state` complete.
			const answer = await save(id, UNRULED, [flagLocator(true, UNRULED)]);
			expect(answer.ok, answer.errorMessage).toBe(true);
			expect(answer.configState).toEqual({ defects: [], held: false });

			const outcome = await rebuildOntology(TLD, -1, { mainNode: 'existing' });
			expect(outcome.errors).toEqual([]);
			expect(outcome.state.held.filter((item) => item.tipo === tipo)).toEqual([]);
			expect(await rowOf(tipo)).toMatchObject({ model_tipo: UNINSTALLED_MODEL, model: null });
		} finally {
			await deleteMachineNameScratch(TLD, [id]);
			await rebuildOntology(TLD, -1, { mainNode: 'existing' });
		}
		expect(await rowOf(tipo)).toBeNull();
	}, 120_000);

	test('an unresolvable model in an INSTALLED tld after the fixpoint: held (no row)', async () => {
		const id = ID.g7InstalledUnresolved;
		const tipo = tipoOf(id);
		expect(await tldHoldsNodes('dd')).toBe(true);
		expect(await rowOf(ABSENT_DD_MODEL)).toBeNull();
		await seedMachineNameScratch(TLD, [record(id, ABSENT_DD_MODEL)]);
		try {
			const refusal = await project(id).catch((error: unknown) => error);
			expect(refusal).toBeInstanceOf(OntologyNodeConfigHeld);
			expect((refusal as OntologyNodeConfigHeld).hasRow).toBe(false);
			expect((refusal as OntologyNodeConfigHeld).defects).toEqual([
				{ kind: 'model_unresolved', values: [ABSENT_DD_MODEL] },
			]);
			expect(await rowOf(tipo)).toBeNull();
			// The save answer names the hold (never `[]` for a node the projection holds), and
			// a dangling model locator still SAVES (no refusal, no staged notice).
			const answer = await save(id, UNRULED, [flagLocator(true, UNRULED)]);
			expect(answer.ok, answer.errorMessage).toBe(true);
			expect(stagedNotices(answer.notices)).toEqual([]);
			expect(answer.configState).toEqual({
				defects: [{ kind: 'model_unresolved', components: [MODEL] }],
				// No row to keep: the node is simply not written (D3) — not `held`.
				held: false,
			});

			const outcome = await rebuildOntology(TLD, -1, { mainNode: 'existing' });
			expect(outcome.errors).toEqual([]);
			expect(outcome.state.held.find((item) => item.tipo === tipo)).toEqual({
				tipo,
				source: `${SECTION}/${id}`,
				defects: [{ kind: 'model_unresolved', values: [ABSENT_DD_MODEL] }],
				hasRow: false,
			});
			expect(await rowOf(tipo)).toBeNull();
		} finally {
			await deleteMachineNameScratch(TLD, [id]);
			await rebuildOntology(TLD, -1, { mainNode: 'existing' });
		}
		expect(await heldOf(tipo)).toBeUndefined();
	}, 120_000);
});

// ---------------------------------------------------------------------------
// The test-TLD materializer (LAST: it re-derives the whole tld)
// ---------------------------------------------------------------------------

describe('the test-TLD materializer refuses a held node (never a silent survivor)', () => {
	test('a JSON node whose machine-name configuration is incomplete: refused, naming it', async () => {
		const id = ID.g4Materialize;
		const tipo = tipoOf(id);
		const [live] = (await sql.unsafe('SELECT current_database() AS name', [])) as {
			name: string;
		}[];
		// A label node stating a machine name with the flag No: `without_flag` (class C —
		// the import rewrite never touches it), so the materializer's rebuild holds it.
		const doc = {
			tld: TLD,
			nodes: [
				{
					tipo,
					parent: SECTION,
					term: { 'lg-eng': 'Zzsg materialized' },
					model: 'component_input_text',
					model_tipo: labelModel,
					order_number: null,
					relations: null,
					tld: TLD,
					properties: null,
					is_model: false,
					is_translatable: false,
					is_main: false,
					propiedades: null,
					machine_name: 'zzsg_materialized',
					use_machine_name: false,
				},
			],
		};
		try {
			const refusal = await materializeTestTldOntology({
				expectDatabase: live?.name ?? '',
				doc: doc as never,
			}).catch((error: unknown) => error);
			expect(refusal).toBeInstanceOf(Error);
			const message = (refusal as Error).message;
			expect(message).toContain('machine-name configuration incomplete');
			expect(message).toContain(`${tipo} (${SECTION}/${id}:`);
		} finally {
			await deleteMachineNameScratch(TLD, [id]);
		}
	}, 120_000);
});
