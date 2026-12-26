/**
 * RCD-24 — DURABLE OBSERVER OBLIGATIONS: the post-COMMIT observer recompute of a
 * record write survives the process (WC-2026-11-28-durable-observer-obligations).
 *
 * THE FINDING. The obligation ledger (section_record/obligation_ledger.ts) queued
 * each write's observer drain on the commit-only lane IN MEMORY: a restart, an
 * OOM or a SIGTERM past grace between COMMIT and drain lost the recompute, and
 * every mirror it owed stayed stale with no trace (observer_reconcile is
 * operator-scheduled). Now every entry that owes propagation is ALSO a dd1604
 * Pending task (matrix_pending_task, migration 0016), written INSIDE the save
 * transaction, deleted by the drain that settles it, replayed by the next boot.
 *
 * WHAT IS ASSERTED — outcomes on the marked suite DB, never spellings:
 *   A  CRASH between COMMIT and drain, in a REAL child process (it exits from a
 *      commit action queued ahead of the ledger's): the write is committed, the
 *      mirror is stale, a pending row names the write; the boot replay
 *      recomputes the mirror and deletes the row.
 *   B  a ROLLED-BACK save leaves no row; a SAVEPOINT rollback drops exactly its
 *      own row; the row is written INSIDE the save transaction (visible there);
 *      a committed save's drain leaves no row behind.
 *   C  a drain that FAILS keeps its row: attempts + 1 and the last error per
 *      replay, state `failed` at PENDING_TASK_MAX_ATTEMPTS, never replayed after;
 *      a clean replay of a recompute task repairs a planted drift.
 *   D  graceful shutdown WAITS for a drain in flight (awaitObligationDrains):
 *      0 left with a generous deadline, the one left reported at a tight one.
 *   E  no dd1604 id through matrix_counter (owner condition 2): every counter /
 *      explicit-id door refuses matrix_pending_task, every user door refuses
 *      dd1604 (consultation-only), and no matrix_counter row exists for it.
 *   F  a database LACKING the table (pre-0016: a seed restore with 0016 undone)
 *      is migrated by the REAL boot runner (runBootSchema, a child on that
 *      database), and the store works there: the same shape as the suite DB's,
 *      a committed row readable, a rolled-back one absent, a delete settles.
 *
 * SITUATION: the `zzot` observer term fixture (test/helpers/observer_term_seed.ts)
 * — referencers created at runtime, the fixture dropped whole in afterAll, its
 * residue asserted 0; every pending row this file plants or leaves is deleted;
 * the scratch database of F is dropped.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parse } from '@babel/parser';
import { config } from '../../src/config/config.ts';
import { getCounters } from '../../src/core/api/counter_store.ts';
import { BULK_WRITABLE_MATRIX_TABLES, MATRIX_TABLE_ALLOWLIST } from '../../src/core/db/matrix.ts';
import {
	absorbComponentItemIds,
	allocateComponentItemId,
	allocateComponentItemIds,
	appendMatrixKeyItems,
	deleteMatrixRecord,
	insertMatrixRecordIfAbsent,
	insertMatrixRecordWithCounter,
	insertMatrixRecordWithExplicitId,
	insertMatrixRowSequenceId,
	insertMatrixRowsSequenceId,
	lockMatrixRowsForKeyShare,
	lockMatrixRowsForUpdate,
	pruneMatrixEventRowsByAge,
	raiseSectionCounterTo,
	readMatrixKeyForShare,
	readMatrixKeyForUpdate,
	registerTableWriteCapability,
	updateMatrixKeyData,
	updateMatrixKeysData,
	updateMatrixRecord,
} from '../../src/core/db/matrix_write.ts';
import {
	holdProcessLiveness,
	isProcessAlive,
	PROCESS_LIVENESS_LOCK_CLASS,
	processBootId,
	reverifyProcessLiveness,
	sql,
	withTransaction,
} from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { SEED_DUMP_PATH } from '../../src/core/install/paths.ts';
import type { DbConnDescriptor } from '../../src/core/install/pg_exec.ts';
import { recordMediaMoves } from '../../src/core/media/address_moves.ts';
import { requireMediaRoot } from '../../src/core/media/path.ts';
import { currentApplicationLang, currentDataLang } from '../../src/core/resolve/request_lang.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { duplicateSectionRecord } from '../../src/core/section/record/duplicate_record.ts';
import * as observers from '../../src/core/section/record/observers.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	adoptOrphanedObligations,
	awaitObligationDrains,
	enqueueObservedChange,
	OBSERVER_OBLIGATION_KIND,
	type ObligationReplayOutcome,
	REPLAY_PAGE,
	replayPendingObligations,
	storedChangeOf,
} from '../../src/core/section_record/obligation_ledger.ts';
import * as store from '../../src/core/section_record/pending_task_store.ts';
import {
	carryPendingTaskAddresses,
	claimPendingTask,
	deletePendingTask,
	insertPendingTask,
	listReplayableTasks,
	markPendingTaskRunning,
	PENDING_TASK_MAX_ATTEMPTS,
	PENDING_TASK_OWNER_KEY,
	PENDING_TASK_TABLE,
	type PendingTaskAddressMove,
	pendingTaskHighWater,
} from '../../src/core/section_record/pending_task_store.ts';
import { currentPrincipal } from '../../src/core/security/request_context.ts';
import { executeMoveLang as executeMoveLangUnscoped } from '../../src/core/update/transform/lang.ts';
import { executeChangesInLocators as executeChangesInLocatorsUnscoped } from '../../src/core/update/transform/locators.ts';
import { asTransformOperator } from '../helpers/transform_operator.ts';

/** The executors as their job door runs them: under the operator's principal. */
const executeMoveLang = (...args: Parameters<typeof executeMoveLangUnscoped>) =>
	asTransformOperator(() => executeMoveLangUnscoped(...args));
const executeChangesInLocators = (...args: Parameters<typeof executeChangesInLocatorsUnscoped>) =>
	asTransformOperator(() => executeChangesInLocatorsUnscoped(...args));

import { TransformRecorder } from '../../src/core/update/transform/report.ts';
import { executeMoveToTable } from '../../src/core/update/transform/tables.ts';
import { executeChangesInTipos as executeChangesInTiposUnscoped } from '../../src/core/update/transform/tipos.ts';
import { childDriver, driverResult, repoModule } from '../helpers/child_driver.ts';
import { holdRows, waitUntilBlockedBy } from '../helpers/lock_wait.ts';
import { moduleRuntimeExports } from '../helpers/module_exports.ts';
import {
	dropObserverTerm,
	ensureObserverTerm,
	INDEXER,
	MIRROR,
	REF_SECTION,
	TERM_SECTION,
	TERM_SECTION_B,
} from '../helpers/observer_term_seed.ts';
import { sweepOrphanScratchDatabases } from '../helpers/scratch_database.ts';
import { column, restoreSeedRaw } from '../helpers/seed_raw_restore.ts';
import { markProcessesDir } from '../helpers/test_media_root.ts';

/** move_tld executes as an operator (RCZ-128: its writes are attributed record writes). */
const executeChangesInTipos = (...args: Parameters<typeof executeChangesInTiposUnscoped>) =>
	asTransformOperator(() => executeChangesInTiposUnscoped(...args));

const TABLE = 'matrix_test';
const USER_ID = -1;
const T58 = 58;
const driver = childDriver('durable_obligation');

/**
 * The store's REAL refusal on a database 0016 has not reached: the real
 * insertPendingTask, run inside a transaction that first renames the table
 * away — then rolled back, the table back under its name. Captured once
 * (beforeAll); the caller-side legs' stubs throw THIS error, never a copy.
 */
let realMissingTable: unknown;

async function captureMissingTableRefusal(): Promise<unknown> {
	let caught: unknown;
	await withTransaction(async () => {
		await sql.unsafe(
			`ALTER TABLE "${PENDING_TASK_TABLE}" RENAME TO "${PENDING_TASK_TABLE}_gate_hidden"`,
		);
		caught = await insertPendingTask({
			kind: OBSERVER_OBLIGATION_KIND,
			target: { sectionTipo: TERM_SECTION, sectionId: T58 },
			payload: { v: 2 },
			actor: USER_ID,
			now: new Date(),
		}).then(
			(id) => new Error(`durable_obligation: the store wrote row ${id} into a missing table`),
			(error: unknown) => error,
		);
		throw new Error('durable_obligation: rollback the rename');
	}).catch((error: Error) => {
		if (error.message !== 'durable_obligation: rollback the rename') throw error;
	});
	return caught;
}

/** A stubbed insert that refuses as the real store does on a pre-0016 database. */
async function missingTable(): Promise<number> {
	throw realMissingTable;
}

/** Every pending row id this file planted (deleted in afterAll whatever happened). */
const planted: number[] = [];

const indexerLocator = (term: number) => ({
	type: 'dd96',
	section_tipo: TERM_SECTION,
	section_id: term,
	from_component_tipo: INDEXER,
});

async function newRef(): Promise<number> {
	return createSectionRecord(REF_SECTION, USER_ID);
}

async function saveIndexer(sectionId: number, terms: number[]): Promise<void> {
	const result = await saveComponentData({
		componentTipo: INDEXER,
		sectionTipo: REF_SECTION,
		sectionId,
		lang: 'lg-nolan',
		userId: USER_ID,
		changedData: [{ action: 'set_data', id: null, value: terms.map(indexerLocator) }] as never,
	});
	expect(result.ok, result.message).toBe(true);
}

/** The referencer ids the term's MIRROR lists. */
async function mirrorOf(term: number): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT relation->$3 AS value FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[TERM_SECTION, term, MIRROR],
	)) as { value: unknown }[];
	const bag = rows[0]?.value;
	return (Array.isArray(bag) ? bag : [])
		.filter((entry) => (entry as { section_tipo?: unknown }).section_tipo === REF_SECTION)
		.map((entry) => Number((entry as { section_id: unknown }).section_id))
		.sort((a, b) => a - b);
}

/** Remove one referencer from the term's mirror WITHOUT propagating (raw, suite DB). */
async function plantMirrorDrift(term: number, referencer: number): Promise<void> {
	await sql.unsafe(
		`UPDATE "${TABLE}" SET relation = jsonb_set(relation, ARRAY[$3::text],
		   COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(relation->$3) e
		              WHERE NOT (e->>'section_tipo' = $4 AND (e->>'section_id')::int = $5)), '[]'::jsonb))
		  WHERE section_tipo = $1 AND section_id = $2`,
		[TERM_SECTION, term, MIRROR, REF_SECTION, referencer],
	);
}

/** One pending row as stored (the dd1604 slots this file reads). */
interface StoredTask {
	section_id: number;
	state: string;
	attempts: number;
	last_error: string | null;
}

/** The pending rows naming one record (dd1609 / dd1610). */
async function tasksFor(sectionTipo: string, sectionId: number): Promise<StoredTask[]> {
	return (await sql.unsafe(
		`SELECT section_id,
		        string->'dd1608'->0->>'value' AS state,
		        (number->'dd1612'->0->>'value')::int AS attempts,
		        string->'dd1616'->0->>'value' AS last_error
		   FROM "${PENDING_TASK_TABLE}"
		  WHERE section_tipo = 'dd1604'
		    AND string->'dd1609'->0->>'value' = $1
		    AND (number->'dd1610'->0->>'value')::int = $2
		  ORDER BY section_id`,
		[sectionTipo, sectionId],
	)) as StoredTask[];
}

/** One pending row by id (undefined = gone). */
async function taskById(id: number): Promise<StoredTask | undefined> {
	const rows = (await sql.unsafe(
		`SELECT section_id,
		        string->'dd1608'->0->>'value' AS state,
		        (number->'dd1612'->0->>'value')::int AS attempts,
		        string->'dd1616'->0->>'value' AS last_error
		   FROM "${PENDING_TASK_TABLE}" WHERE section_tipo = 'dd1604' AND section_id = $1`,
		[id],
	)) as StoredTask[];
	return rows[0];
}

/** The row's owner stamp (pending_task_store PENDING_TASK_OWNER_KEY), null = none. */
async function ownerOf(id: number): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT data->>'${PENDING_TASK_OWNER_KEY}' AS owner FROM "${PENDING_TASK_TABLE}"
		  WHERE section_tipo = 'dd1604' AND section_id = $1`,
		[id],
	)) as { owner: string | null }[];
	return rows[0]?.owner ?? null;
}

/** Re-stamp a row's owner (raw, suite DB) — a row another process wrote. */
async function stampOwner(id: number, owner: string): Promise<void> {
	await sql.unsafe(
		`UPDATE "${PENDING_TASK_TABLE}"
		    SET data = jsonb_set(COALESCE(data, '{}'::jsonb), ARRAY[$2::text], to_jsonb($3::text))
		  WHERE section_tipo = 'dd1604' AND section_id = $1`,
		[id, PENDING_TASK_OWNER_KEY, owner],
	);
}

/** Plant a `recompute` obligation of the term's MIRROR (a covered-slot recompute entry). */
async function plantRecomputeTask(
	term: number,
	extra: Record<string, unknown> = {},
): Promise<number> {
	const now = new Date();
	const id = await insertPendingTask({
		kind: OBSERVER_OBLIGATION_KIND,
		target: { sectionTipo: TERM_SECTION, sectionId: term },
		payload: {
			v: 2,
			group: `gate:${crypto.randomUUID()}`,
			target: { table: TABLE, sectionTipo: TERM_SECTION, sectionId: term },
			changes: [],
			selfRecompute: [MIRROR],
			verbatim: false,
			origin: 'recompute',
			written: [],
			actor: USER_ID,
			now: now.toISOString(),
			langs: { applicationLang: 'lg-eng', dataLang: 'lg-eng' },
			...extra,
		},
		actor: USER_ID,
		now,
	});
	planted.push(id);
	return id;
}

beforeAll(async () => {
	await ensureObserverTerm();
	realMissingTable = await captureMissingTableRefusal();
	// Drain whatever an earlier run left (rows are this suite DB's own), so the
	// failure legs below only touch the rows they plant.
	await replayPendingObligations(await pendingTaskHighWater());
}, 120_000);

/** Delete every pending row naming this file's fixture records (planted or left by a drain). */
async function sweepFixtureTasks(): Promise<void> {
	for (const id of planted.splice(0)) await deletePendingTask(id);
	for (const id of (await sql.unsafe(
		`SELECT section_id FROM "${PENDING_TASK_TABLE}"
		  WHERE section_tipo = 'dd1604' AND string->'dd1609'->0->>'value' IN ($1, $2, $3)`,
		[REF_SECTION, TERM_SECTION, TERM_SECTION_B],
	)) as { section_id: number }[]) {
		await deletePendingTask(Number(id.section_id));
	}
}

afterAll(async () => {
	await sweepFixtureTasks();
	expect(await dropObserverTerm(), 'zzot residue after drop').toBe(0);
	driver.dispose();
}, 120_000);

/** What one runtime export of a module IS (see {@link classifyExports}). */
interface ExportClass {
	/** door: reaches the table gate; sql: issues SQL without it; pure: neither; data: a value; reexport: another module's. */
	kind: 'door' | 'sql' | 'pure' | 'data' | 'reexport';
	/** It declares an optional parameter TYPED `symbol` (the capability) — by type, never by name. */
	capable: boolean;
}

/** The record-address pairs the store's carry moves (pending_task_store.ts moveAddressPair). */
const ADDRESS_PAIRS = [
	['section_tipo', 'section_id'],
	['sectionTipo', 'sectionId'],
] as const;

/**
 * Payload fields that hold COMPONENT tipos by design (the tipo kind of the carry
 * rewrites them as values) — never a record address. Named, with the reason,
 * so a new field is a decision, not an accident.
 */
const TIPO_VALUED_PATHS: readonly RegExp[] = [
	/^\.changes\[\d+\]\.tipo$/, // the observed component
	/^\.selfRecompute\[\d+\]$/, // covered slots to recompute
	/^\.written\[\d+\]$/, // slots the write declared
];

/**
 * THE ADDRESS LAW's census: walk every leaf of a payload; a value equal to a
 * planted record's section tipo or id must sit in an {@link ADDRESS_PAIRS} node
 * (under one of the pair's keys, both present) or on a {@link TIPO_VALUED_PATHS}
 * field. Anything else is a record address the carry would leave behind.
 */
function addressCensus(
	payload: unknown,
	planted: { tipos: ReadonlySet<string>; ids: ReadonlySet<number> },
): { seen: number; violations: string[] } {
	const out = { seen: 0, violations: [] as string[] };
	const isPlanted = (value: unknown) =>
		(typeof value === 'string' && (planted.tipos.has(value) || planted.ids.has(Number(value)))) ||
		(typeof value === 'number' && planted.ids.has(value));
	const inPair = (parent: Record<string, unknown>, key: string) =>
		ADDRESS_PAIRS.some(
			([tipoKey, idKey]) =>
				(key === tipoKey || key === idKey) && tipoKey in parent && idKey in parent,
		);
	const walk = (
		node: unknown,
		path: string,
		parent: Record<string, unknown> | null,
		key: string,
	) => {
		if (Array.isArray(node)) {
			for (const [index, item] of node.entries()) walk(item, `${path}[${index}]`, null, '');
			return;
		}
		if (node !== null && typeof node === 'object') {
			for (const [childKey, child] of Object.entries(node))
				walk(child, `${path}.${childKey}`, node as Record<string, unknown>, childKey);
			return;
		}
		if (!isPlanted(node)) return;
		out.seen += 1;
		const allowed =
			(parent !== null && inPair(parent, key)) || TIPO_VALUED_PATHS.some((re) => re.test(path));
		if (!allowed) out.violations.push(path);
	};
	walk(payload, '', null, '');
	return out;
}

/** The table gate a door reaches (matrix_write.ts). */
const TABLE_GATE = 'assertWritableTable';

/**
 * Classify EVERY runtime export of a module from its parsed source (Babel) — and
 * FAIL CLOSED: an export form it cannot classify (`export default`, `export *`,
 * a destructured export, a const whose initializer is neither a literal nor a
 * function literal — `wrap(async (t) => …)` may be a door in disguise) throws.
 * A function is a DOOR when its body reaches {@link TABLE_GATE} through the
 * module's own call graph (any depth: a door through a private helper counts),
 * whatever its parameters are called; `sql` when it reaches the `sql` client
 * without the gate; `pure` otherwise.
 */
function classifyExports(source: string): Map<string, ExportClass> {
	type Node = { type: string; [key: string]: unknown };
	const isNode = (value: unknown): value is Node =>
		typeof value === 'object' && value !== null && typeof (value as Node).type === 'string';
	const program = (
		parse(source, { sourceType: 'module', plugins: ['typescript'] }) as unknown as {
			program: { body: Node[] };
		}
	).program;
	const isFunctionNode = (node: unknown): node is Node =>
		isNode(node) &&
		['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type);
	/** Every top-level function (exported or not), by name. */
	const functions = new Map<string, Node>();
	/** Every top-level const that is NOT a function literal, by name → its initializer. */
	const values = new Map<string, Node | null>();
	const imported = new Set<string>();
	const declarationOf = (statement: Node): Node | null =>
		statement.type === 'ExportNamedDeclaration'
			? (statement.declaration as Node | null)
			: statement;
	for (const statement of program.body) {
		if (statement.type === 'ImportDeclaration') {
			for (const specifier of statement.specifiers as Node[])
				imported.add((specifier.local as { name: string }).name);
			continue;
		}
		const declaration = declarationOf(statement);
		if (declaration?.type === 'FunctionDeclaration')
			functions.set((declaration.id as { name: string }).name, declaration);
		if (declaration?.type === 'VariableDeclaration') {
			for (const declarator of declaration.declarations as Node[]) {
				const id = declarator.id as Node;
				if (id.type !== 'Identifier') continue;
				if (isFunctionNode(declarator.init))
					functions.set(id.name as string, declarator.init as Node);
				else values.set(id.name as string, (declarator.init as Node | null) ?? null);
			}
		}
	}
	/** The identifiers a function's body calls, and whether it names `sql`. */
	const facts = new Map<string, { calls: Set<string>; sql: boolean }>();
	for (const [name, fn] of functions) {
		const calls = new Set<string>();
		let usesSql = false;
		const stack: unknown[] = [fn.body, fn.params];
		while (stack.length > 0) {
			const node = stack.pop();
			if (Array.isArray(node)) {
				stack.push(...node);
				continue;
			}
			if (!isNode(node)) continue;
			if (
				node.type === 'CallExpression' &&
				isNode(node.callee) &&
				node.callee.type === 'Identifier'
			)
				calls.add(node.callee.name as string);
			if (node.type === 'Identifier' && node.name === 'sql') usesSql = true;
			for (const [key, child] of Object.entries(node)) {
				if (key === 'loc' || key === 'start' || key === 'end') continue;
				if (typeof child === 'object' && child !== null) stack.push(child);
			}
		}
		facts.set(name, { calls, sql: usesSql });
	}
	const reaches = (start: string, hit: (fact: { calls: Set<string>; sql: boolean }) => boolean) => {
		const seen = new Set<string>();
		const queue = [start];
		while (queue.length > 0) {
			const name = queue.pop() as string;
			if (seen.has(name)) continue;
			seen.add(name);
			const fact = facts.get(name);
			if (fact === undefined) continue;
			if (hit(fact)) return true;
			queue.push(...fact.calls);
		}
		return false;
	};
	const classOf = (name: string): ExportClass => {
		const fn = functions.get(name) as Node;
		const capable = (fn.params as Node[]).some((raw) => {
			const param = (raw.type === 'AssignmentPattern' ? raw.left : raw) as Node;
			const annotation = (param.typeAnnotation as Node | undefined)?.typeAnnotation as
				| Node
				| undefined;
			return param.optional === true && annotation?.type === 'TSSymbolKeyword';
		});
		if (reaches(name, (fact) => fact.calls.has(TABLE_GATE))) return { kind: 'door', capable };
		if (reaches(name, (fact) => fact.sql)) return { kind: 'sql', capable };
		return { kind: 'pure', capable };
	};
	const out = new Map<string, ExportClass>();
	const refuse = (what: string): never => {
		throw new Error(`classifyExports: cannot classify ${what} — export it by name`);
	};
	/** A plain literal (array / object / scalar, through `as` / `satisfies`): data. Anything else may BE a door. */
	const isLiteral = (node: Node | null): boolean => {
		if (node === null) return true;
		if (['TSAsExpression', 'TSSatisfiesExpression', 'TSTypeAssertion'].includes(node.type))
			return isLiteral(node.expression as Node);
		if (node.type === 'ArrayExpression')
			return (node.elements as (Node | null)[]).every((element) => isLiteral(element));
		if (node.type === 'ObjectExpression')
			return (node.properties as Node[]).every(
				(property) => property.type === 'ObjectProperty' && isLiteral(property.value as Node),
			);
		if (node.type === 'TemplateLiteral') return (node.expressions as Node[]).length === 0;
		return ['StringLiteral', 'NumericLiteral', 'BooleanLiteral', 'NullLiteral'].includes(node.type);
	};
	/** A non-function const: data when its initializer is a literal, else unreadable (a wrapped function is a door in disguise). */
	const valueClass = (name: string): ExportClass => {
		if (!isLiteral(values.get(name) ?? null))
			refuse(`\`${name}\` (a const whose initializer is neither a literal nor a function literal)`);
		return { kind: 'data', capable: false };
	};
	for (const statement of program.body) {
		if (statement.type === 'ExportDefaultDeclaration') refuse('`export default`');
		if (statement.type === 'ExportAllDeclaration') refuse('`export *`');
		if (statement.type !== 'ExportNamedDeclaration' || statement.exportKind === 'type') continue;
		const declaration = statement.declaration as Node | null;
		if (declaration === null) {
			for (const specifier of statement.specifiers as Node[]) {
				if (specifier.exportKind === 'type') continue;
				const local = (specifier.local as { name: string }).name;
				const exported = (specifier.exported as { name: string }).name;
				if (statement.source !== null || imported.has(local))
					out.set(exported, { kind: 'reexport', capable: false });
				else if (functions.has(local)) out.set(exported, classOf(local));
				else out.set(exported, valueClass(local));
			}
			continue;
		}
		if (declaration.type === 'FunctionDeclaration') {
			const name = (declaration.id as { name: string }).name;
			out.set(name, classOf(name));
			continue;
		}
		if (declaration.type === 'VariableDeclaration') {
			for (const declarator of declaration.declarations as Node[]) {
				const id = declarator.id as Node;
				if (id.type !== 'Identifier') refuse('a destructured export');
				const name = id.name as string;
				out.set(name, functions.has(name) ? classOf(name) : valueClass(name));
			}
			continue;
		}
		if (declaration.type.startsWith('TS')) continue; // a type / interface / enum declaration
		refuse(`an export of kind ${declaration.type}`);
	}
	return out;
}

describe('A: a crash between COMMIT and drain is replayed by the next boot', () => {
	test('the child dies after COMMIT, before the drain; the replay recomputes the mirror and deletes the row', async () => {
		const r = await newRef();
		expect(await mirrorOf(T58)).not.toContain(r); // FLOOR
		const child = await driver.run(
			'crash_after_commit.ts',
			`
await import(${repoModule('src/core/components/registry.ts')});
const { registerCommitAction, withTransaction } = await import(${repoModule('src/core/db/postgres.ts')});
const { saveComponentData } = await import(${repoModule('src/core/section/record/save_component.ts')});
await withTransaction(async () => {
	// queued AHEAD of the ledger's drain: the process dies right after COMMIT
	registerCommitAction(() => {
		console.log('RESULT ' + JSON.stringify({ died: 'after-commit' }));
		process.exit(0);
	});
	const result = await saveComponentData({
		componentTipo: ${JSON.stringify(INDEXER)},
		sectionTipo: ${JSON.stringify(REF_SECTION)},
		sectionId: ${r},
		lang: 'lg-nolan',
		userId: ${USER_ID},
		changedData: [{ action: 'set_data', id: null, value: [${JSON.stringify(indexerLocator(T58))}] }],
	});
	if (!result.ok) throw new Error('save refused: ' + result.message);
});
console.log('RESULT ' + JSON.stringify({ died: 'never' }));
`,
			{},
		);
		expect(driverResult<{ died: string }>(child.stdout, child.stderr), child.stderr).toEqual({
			died: 'after-commit',
		});
		// The write is committed; its observer drain never ran.
		expect(
			await mirrorOf(T58),
			'the child drained after all — the crash leg is vacuous',
		).not.toContain(r);
		const left = await tasksFor(REF_SECTION, r);
		expect(
			left.map((task) => task.state),
			'the committed write left NO durable obligation: a restart in the gap loses the recompute',
		).toEqual(['pending']);
		// The next boot: high water read pre-listen, replay post-listen.
		const outcome = await replayPendingObligations(await pendingTaskHighWater());
		expect(outcome.replayed).toBeGreaterThanOrEqual(1);
		expect(await mirrorOf(T58), 'the replay did not recompute the stale mirror').toContain(r);
		expect(await tasksFor(REF_SECTION, r), 'the settled task was not deleted').toEqual([]);
	}, 120_000);
});

describe('B: the row rides the save transaction', () => {
	test('a ROLLED-BACK save leaves no row', async () => {
		const r = await newRef();
		await expect(
			withTransaction(async () => {
				await saveIndexer(r, [T58]);
				expect(
					(await tasksFor(REF_SECTION, r)).length,
					'no row INSIDE the save transaction — it is not written with the obligation',
				).toBe(1);
				const [row] = (await sql.unsafe(
					`SELECT relation->'dd1615'->0 AS who, misc->'dd1611'->0->'value' AS payload
					   FROM "${PENDING_TASK_TABLE}"
					  WHERE section_tipo = 'dd1604' AND string->'dd1609'->0->>'value' = $1
					    AND (number->'dd1610'->0->>'value')::int = $2`,
					[REF_SECTION, r],
				)) as { who: { section_id: unknown }; payload: { changes: Record<string, unknown>[] } }[];
				// the int-canonical locator law (WC-2026-08-10-section-id-int-canonical)
				expect(typeof row?.who.section_id, 'dd1615 section_id is not an int').toBe('number');
				// ADDRESSES only: the saved locators projected, the verdict, no before-image
				expect(row?.payload.changes).toEqual([
					{
						tipo: INDEXER,
						saved: [indexerLocator(T58)],
						removed: [],
						unchanged: false,
					},
				]);
				throw new Error('durable_obligation: injected rollback');
			}),
		).rejects.toThrow('injected rollback');
		expect(await tasksFor(REF_SECTION, r)).toEqual([]);
	}, 60_000);

	test('a SAVEPOINT rollback drops exactly its own row; the committed one is settled', async () => {
		const kept = await newRef();
		const undone = await newRef();
		await withTransaction(async () => {
			await saveIndexer(kept, [T58]);
			await sql.unsafe('SAVEPOINT durable_obligation_sp');
			await saveIndexer(undone, [T58]);
			expect((await tasksFor(REF_SECTION, undone)).length).toBe(1);
			await sql.unsafe('ROLLBACK TO SAVEPOINT durable_obligation_sp');
		});
		expect(await tasksFor(REF_SECTION, undone)).toEqual([]);
		expect(await tasksFor(REF_SECTION, kept), 'the drained obligation left its row').toEqual([]);
		expect(await mirrorOf(T58)).toContain(kept);
	}, 60_000);

	test('a committed save (its own transaction) leaves no row once its drain settled', async () => {
		const r = await newRef();
		await saveIndexer(r, [T58]);
		expect(await mirrorOf(T58)).toContain(r);
		expect(await tasksFor(REF_SECTION, r)).toEqual([]);
	}, 60_000);
});

describe('C: a failed drain keeps its row, bounded', () => {
	test('attempts + 1 and the last error per replay; failed at the bound, never replayed after', async () => {
		const id = await plantRecomputeTask(T58);
		const spy = spyOn(observers, 'recomputeMirrorAndHop').mockImplementation(async () => {
			throw new Error('durable_obligation: injected recompute failure');
		});
		try {
			for (let attempt = 1; attempt <= PENDING_TASK_MAX_ATTEMPTS; attempt += 1) {
				const before = getCounters();
				await replayPendingObligations(id);
				const after = getCounters();
				const delta = (name: string) => (after[name] ?? 0) - (before[name] ?? 0);
				expect(delta('observers_obligation_failed'), `attempt ${attempt}: failed`).toBe(1);
				expect(delta('observers_obligation_abandoned'), `attempt ${attempt}: abandoned`).toBe(
					attempt === PENDING_TASK_MAX_ATTEMPTS ? 1 : 0,
				);
				const task = await taskById(id);
				expect(task?.attempts, `attempt ${attempt}`).toBe(attempt);
				// the step and the code — never the raw exception text (SEC-18; it is in the log)
				expect(task?.last_error ?? '').toContain(
					"recompute of 'zzot4' failed (internal.unexpected)",
				);
				expect(task?.last_error ?? '').not.toContain('injected recompute failure');
				expect(task?.state).toBe(attempt < PENDING_TASK_MAX_ATTEMPTS ? 'pending' : 'failed');
			}
			const calls = spy.mock.calls.length;
			await replayPendingObligations(id);
			expect(spy.mock.calls.length, 'a FAILED task was replayed again').toBe(calls);
			expect((await taskById(id))?.attempts).toBe(PENDING_TASK_MAX_ATTEMPTS);
		} finally {
			spy.mockRestore();
		}
	}, 60_000);

	test('the CLAIM spends the attempt before the drain runs (a drain that kills its process still counts); a row at the bound is abandoned undrained', async () => {
		const id = await plantRecomputeTask(T58);
		let seenDuringDrain: StoredTask | undefined;
		const spy = spyOn(observers, 'recomputeMirrorAndHop').mockImplementation(async () => {
			seenDuringDrain = await taskById(id);
			throw new Error('durable_obligation: injected recompute failure');
		});
		try {
			await replayPendingObligations(id);
			expect(seenDuringDrain?.state, 'claimed before the drain').toBe('running');
			expect(seenDuringDrain?.attempts, 'the attempt counted BEFORE the drain').toBe(1);
			expect((await taskById(id))?.attempts, 'the failure does not count it twice').toBe(1);
			// a process that died DURING its last allowed attempt: the claim counted it
			await markPendingTaskRunning(id, PENDING_TASK_MAX_ATTEMPTS, new Date());
			const calls = spy.mock.calls.length;
			const outcome = await replayPendingObligations(id);
			expect(spy.mock.calls.length, 'a spent row was drained again').toBe(calls);
			expect(outcome.failed).toBeGreaterThanOrEqual(1);
			const task = await taskById(id);
			expect(task?.state).toBe('failed');
			expect(task?.last_error ?? '').toContain('died during drain attempt');
		} finally {
			spy.mockRestore();
		}
	}, 60_000);

	test("a row ABOVE the high-water mark (this process's own) is left alone by the replay", async () => {
		const id = await plantRecomputeTask(T58);
		await replayPendingObligations(id - 1);
		const task = await taskById(id);
		expect(task?.state, 'a live row was claimed by the replay').toBe('pending');
		expect(task?.attempts).toBe(0);
		await replayPendingObligations(id); // FLOOR: at the mark it IS replayed (and settles)
		expect(await taskById(id)).toBeUndefined();
	}, 60_000);

	test("the replay drains under the WRITER's snapshotted identity (principal + langs), not the boot's empty scope", async () => {
		const id = await plantRecomputeTask(T58, {
			principal: { userId: -1, isGlobalAdmin: true, isDeveloper: false },
			langs: { applicationLang: 'lg-spa', dataLang: 'lg-cat' },
		});
		let seen: { principal: unknown; dataLang: string; applicationLang: string } | undefined;
		const spy = spyOn(observers, 'recomputeMirrorAndHop').mockImplementation(async () => {
			seen = {
				principal: currentPrincipal(),
				dataLang: currentDataLang(),
				applicationLang: currentApplicationLang(),
			};
		});
		try {
			expect(currentPrincipal(), 'FLOOR: the gate itself runs with no principal').toBeUndefined();
			await replayPendingObligations(id);
			expect(seen).toEqual({
				principal: { userId: -1, isGlobalAdmin: true, isDeveloper: false },
				dataLang: 'lg-cat',
				applicationLang: 'lg-spa',
			});
		} finally {
			spy.mockRestore();
		}
	}, 60_000);

	test('a clean replay of a recompute task repairs a planted drift and deletes the row', async () => {
		const r = await newRef();
		await saveIndexer(r, [T58]);
		await plantMirrorDrift(T58, r);
		expect(await mirrorOf(T58)).not.toContain(r); // FLOOR
		const id = await plantRecomputeTask(T58);
		await replayPendingObligations(id);
		expect(await mirrorOf(T58)).toContain(r);
		expect(await taskById(id)).toBeUndefined();
	}, 60_000);
});

describe('D: graceful shutdown waits for the drains in flight', () => {
	test('a slow drain is awaited inside the deadline; a tight deadline reports it', async () => {
		const original = observers.recomputeMirrorAndHop;
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const spy = spyOn(observers, 'recomputeMirrorAndHop').mockImplementation(
			async (...args: Parameters<typeof original>) => {
				started.resolve();
				await release.promise;
				return original(...args);
			},
		);
		try {
			const tight = await plantRecomputeTask(T58);
			const slowA = replayPendingObligations(tight);
			await started.promise; // the drain is in flight NOW — no wall-clock guess
			setTimeout(() => release.resolve(), 300);
			expect(
				await awaitObligationDrains(Date.now() + 10),
				'the drain in flight was not counted (the replay unit + its row drain)',
			).toBe(2);
			expect(await awaitObligationDrains(Date.now() + 10_000)).toBe(0);
			await slowA;
			expect(await taskById(tight), 'the awaited drain did not settle').toBeUndefined();
		} finally {
			release.resolve();
			spy.mockRestore();
		}
	}, 60_000);

	test('a REPLAY is tracked as one unit and stops claiming once stopping: the unclaimed row keeps its state', async () => {
		// ONE original transaction: the stop is asked between rows of a group, not only between groups
		const group = `gate:${crypto.randomUUID()}`;
		const first = await plantRecomputeTask(T58, { group });
		const second = await plantRecomputeTask(T58, { group });
		let stopping = false;
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const original = observers.recomputeMirrorAndHop;
		const spy = spyOn(observers, 'recomputeMirrorAndHop').mockImplementation(
			async (...args: Parameters<typeof original>) => {
				started.resolve();
				await release.promise;
				return original(...args);
			},
		);
		try {
			const replay = replayPendingObligations(second, () => stopping);
			await started.promise;
			stopping = true; // SIGTERM while the first row drains
			setTimeout(() => release.resolve(), 200);
			expect(
				await awaitObligationDrains(Date.now() + 30_000),
				'shutdown returned while the replay still ran',
			).toBe(0);
			const outcome = await replay;
			expect(outcome.stopped).toBeGreaterThanOrEqual(1);
			expect(await taskById(first), 'the row in flight did not settle').toBeUndefined();
			const left = await taskById(second);
			expect(left?.state, 'a stopping replay claimed a new row').toBe('pending');
			expect(left?.attempts).toBe(0);
		} finally {
			release.resolve();
			spy.mockRestore();
		}
		await replayPendingObligations(second); // the next boot drains it
		expect(await taskById(second)).toBeUndefined();
	}, 60_000);

	test('between two rows (no drain in flight) shutdown still waits: the replay itself is tracked', async () => {
		const first = await plantRecomputeTask(T58);
		const second = await plantRecomputeTask(T58);
		// the SECOND row's claim waits on its own dd1604 row: the first has settled, nothing drains
		const holder = await holdRows([
			{ table: PENDING_TASK_TABLE, sectionTipo: 'dd1604', sectionId: second },
		]);
		let released = false;
		try {
			const replay = replayPendingObligations(second);
			expect(await waitUntilBlockedBy(holder.pid, 1, 30_000), 'the claim never waited').toBe(true);
			expect(await taskById(first), 'FLOOR: the first row settled').toBeUndefined();
			expect(
				await awaitObligationDrains(Date.now() + 200),
				'shutdown saw nothing in flight between two rows of a replay',
			).toBe(1);
			await holder.release();
			released = true;
			expect((await replay).replayed).toBeGreaterThanOrEqual(2);
			expect(await awaitObligationDrains(Date.now() + 10_000)).toBe(0);
		} finally {
			if (!released) await holder.release();
		}
		expect(await taskById(second)).toBeUndefined();
	}, 60_000);

	test('a stop that begins inside a group loads NO further page of it (the flag is asked between pages)', async () => {
		// INDEPENDENT of ambient rows (fourth review #5): another file's leftover
		// obligation below these ids may replay first — the stop is keyed on THIS
		// group's first page, and only this group's loads are judged
		const group = `gate:stop-page:${crypto.randomUUID()}`;
		const ids: number[] = [];
		for (let index = 0; index <= REPLAY_PAGE; index += 1) {
			ids.push(await plantRecomputeTask(T58, { group, selfRecompute: [] }));
		}
		const own = new Set(ids);
		const spy = spyOn(store, 'loadPendingTasks');
		const ownLoads = (): (readonly number[])[] =>
			spy.mock.calls.map((call) => call[0]).filter((page) => page.some((id) => own.has(id)));
		let loads: (readonly number[])[] = [];
		let outcome: ObligationReplayOutcome | undefined;
		try {
			// the stop begins once THIS group's first page has been loaded
			outcome = await replayPendingObligations(ids.at(-1) as number, () => ownLoads().length >= 1);
			loads = ownLoads().map((page) => [...page]);
		} finally {
			spy.mockRestore();
		}
		// exactly one load of this group, its FIRST page: the stop fell BETWEEN its pages
		expect(loads, 'a page of the group was loaded after the stop began').toEqual([
			ids.slice(0, REPLAY_PAGE),
		]);
		expect(outcome?.stopped).toBeGreaterThanOrEqual(REPLAY_PAGE + 1);
		const left = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${PENDING_TASK_TABLE}"
			  WHERE section_tipo = 'dd1604' AND section_id = ANY($1::int[])
			    AND string->'dd1608'->0->>'value' = 'pending'
			    AND (number->'dd1612'->0->>'value')::int = 0`,
			[ids],
		)) as { n: number }[];
		expect(left[0]?.n, 'a row of the stopped group was claimed or drained').toBe(ids.length);
		for (const id of ids) await deletePendingTask(id);
	}, 120_000);
});

describe("K: ONE writer, at run time — every matrix_write door refuses matrix_pending_task without the store's capability", () => {
	/** The whole row (or undefined) + the table's row count: "nothing written" is measured. */
	async function snapshot(id: number): Promise<{ row: unknown; count: number }> {
		const rows = (await sql.unsafe(
			`SELECT to_jsonb(t) AS row FROM "${PENDING_TASK_TABLE}" t WHERE section_tipo = 'dd1604' AND section_id = $1`,
			[id],
		)) as { row: unknown }[];
		const counted = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${PENDING_TASK_TABLE}"`,
		)) as { n: number }[];
		return { row: rows[0]?.row, count: counted[0]?.n ?? -1 };
	}

	const T = PENDING_TASK_TABLE;
	const OWNER = 'src/core/section_record/pending_task_store.ts';
	/** Every door of matrix_write that takes a table — called as a module that is NOT the store. */
	const doors = (id: number, token?: symbol): [string, () => Promise<unknown>][] => [
		['updateMatrixRecord', () => updateMatrixRecord(T, 'dd1604', id, { misc: {} })],
		[
			'updateMatrixKeyData',
			() => updateMatrixKeyData(T, 'dd1604', id, 'string', 'dd1608', [{ value: 'failed' }]),
		],
		[
			'updateMatrixKeysData',
			() =>
				updateMatrixKeysData(
					T,
					'dd1604',
					id,
					[{ column: 'string', key: 'dd1608', value: [{ value: 'failed' }] }],
					token,
				),
		],
		['readMatrixKeyForUpdate', () => readMatrixKeyForUpdate(T, 'dd1604', id, 'string', 'dd1608')],
		['readMatrixKeyForShare', () => readMatrixKeyForShare(T, 'dd1604', id, 'string', 'dd1608')],
		[
			'lockMatrixRowsForUpdate',
			() => lockMatrixRowsForUpdate([{ table: T, sectionTipo: 'dd1604', sectionId: id }]),
		],
		[
			'lockMatrixRowsForKeyShare',
			() => lockMatrixRowsForKeyShare([{ table: T, sectionTipo: 'dd1604', sectionId: id }]),
		],
		['allocateComponentItemId', () => allocateComponentItemId(T, 'dd1604', id, 'dd1608')],
		['allocateComponentItemIds', () => allocateComponentItemIds(T, 'dd1604', id, 'dd1608', 2)],
		[
			'absorbComponentItemIds',
			() => absorbComponentItemIds(T, 'dd1604', id, 'dd1608', [{ id: 99 }]),
		],
		['insertMatrixRecordWithCounter', () => insertMatrixRecordWithCounter(T, 'dd1604', {})],
		[
			'insertMatrixRecordWithExplicitId',
			() => insertMatrixRecordWithExplicitId(T, 'dd1604', id + 1_000_000, {}),
		],
		[
			'insertMatrixRecordIfAbsent',
			() => insertMatrixRecordIfAbsent(T, 'dd1604', id + 1_000_001, {}),
		],
		['raiseSectionCounterTo', () => raiseSectionCounterTo(T, 'dd1604', id + 1_000_002)],
		[
			'appendMatrixKeyItems',
			() => appendMatrixKeyItems(T, 'dd1604', id, 'string', 'dd1608', [{ value: 'x' }]),
		],
		[
			'insertMatrixRowSequenceId',
			() => insertMatrixRowSequenceId(T, 'dd1604', { string: { dd1608: [] } }, token),
		],
		[
			'insertMatrixRowsSequenceId',
			() => insertMatrixRowsSequenceId(T, 'dd1604', [{ string: { dd1608: [] } }], token),
		],
		[
			'pruneMatrixEventRowsByAge',
			() => pruneMatrixEventRowsByAge(T, '2999-01-01T00:00:00Z', { apply: true } as never),
		],
		['deleteMatrixRecord', () => deleteMatrixRecord(T, 'dd1604', id, token)],
	];
	/** The doors whose signature carries a capability (the store's four). */
	const CAPABLE = [
		'updateMatrixKeysData',
		'insertMatrixRowSequenceId',
		'insertMatrixRowsSequenceId',
		'deleteMatrixRecord',
	];

	test('the door census is DERIVED and fails closed: every export classified off the parsed source (call graph to the table gate), hand lists equal', () => {
		const source = readFileSync(
			join(import.meta.dir, '..', '..', 'src', 'core', 'db', 'matrix_write.ts'),
			'utf8',
		);
		/** Every export that is NOT a door — each reasoned; equal to what the reader derives, both ways. */
		const NOT_A_TABLE_DOOR: Readonly<Record<string, ExportClass['kind']>> = {
			MATRIX_COPY_COLUMNS: 'data', // a frozen column list
			SEQUENCE_ID_MATRIX_TABLES: 'data', // the id-lane allowlist
			AGE_PRUNABLE_MATRIX_TABLES: 'data', // the prune allowlist
			counterTableFor: 'pure', // a name derivation
			counterFloorExpression: 'pure', // an SQL fragment builder (no statement)
			carryCounterHighWaterMark: 'sql', // SEC7-224: matrix_counter / matrix_counter_dd only (no matrix row write)
			registerTableWriteCapability: 'pure', // the registration, judged by its own legs
			appendMatrixUpdateRow: 'sql', // its ONE fixed table, matrix_updates — takes none
			asRawJsonText: 'reexport', // json_codec's marker
		};
		const classes = classifyExports(source);
		const listed = doors(1).map(([name]) => name);
		// two readers agree on WHAT is exported (the closure helper's, and this one)
		expect(new Set(classes.keys())).toEqual(new Set(moduleRuntimeExports(source)));
		const derivedDoors = [...classes].filter(([, c]) => c.kind === 'door').map(([n]) => n);
		expect(
			new Set(derivedDoors),
			'the doors reaching the table gate ≠ the doors this gate calls',
		).toEqual(new Set(listed));
		expect(
			Object.fromEntries(
				[...classes].filter(([, c]) => c.kind !== 'door').map(([n, c]) => [n, c.kind]),
			),
			'the non-door exports ≠ NOT_A_TABLE_DOOR (stale, missing, or reclassified)',
		).toEqual(NOT_A_TABLE_DOOR);
		expect(
			new Set([...classes].filter(([, c]) => c.capable).map(([n]) => n)),
			'the exports declaring an optional symbol parameter ≠ CAPABLE',
		).toEqual(new Set(CAPABLE));
		expect(listed.length).toBeGreaterThanOrEqual(16);
		// the reader is not blind, and not fooled by spelling
		const synthetic = classifyExports(
			[
				"import { sql } from './postgres.ts';",
				'function guard(t: string): void { assertWritableTable(t, "x"); }',
				'export const zzArrow = async (matrixTable: string, token?: symbol) => { guard(matrixTable); };',
				'export async function zzNamedOddly(table: string): Promise<void> { assertWritableTable(table, "y"); }',
				'export async function zzUnguarded(tableName: string): Promise<void> { await sql.unsafe(`DELETE FROM "${tableName}"`); }',
				'export function zzPure(tableName: string): string { return tableName; }',
				"export const zzData = ['a'];",
			].join('\n'),
		);
		expect(Object.fromEntries(synthetic)).toEqual({
			zzArrow: { kind: 'door', capable: true },
			zzNamedOddly: { kind: 'door', capable: false },
			zzUnguarded: { kind: 'sql', capable: false },
			zzPure: { kind: 'pure', capable: false },
			zzData: { kind: 'data', capable: false },
		});
		for (const unreadable of [
			'export default async function (t: string) {}',
			"export * from './x.ts';",
			'export const { a, b } = { a: 1, b: 2 };',
			'export const zzWrapped = wrap(async (t: string) => {});',
			'const zzHidden = wrap(async (t: string) => {});\nexport { zzHidden };',
		]) {
			expect(() => classifyExports(unreadable), unreadable).toThrow('cannot classify');
		}
	});

	test('BEFORE the store loads (a child that imports ONLY matrix_write): every capable door refuses — no token, explicit undefined — nothing registered, nothing written', async () => {
		const id = await plantRecomputeTask(T58);
		const before = await snapshot(id);
		expect(before.row, 'FLOOR: the planted row').toBeDefined();
		const child = await driver.run(
			'pre_store_doors.ts',
			`
const mw = await import(${repoModule('src/core/db/matrix_write.ts')});
const { withTransaction } = await import(${repoModule('src/core/db/postgres.ts')});
const T = ${JSON.stringify(T)};
const id = ${id};
const calls = {
	updateMatrixKeysData: (...extra) => mw.updateMatrixKeysData(T, 'dd1604', id, [{ column: 'string', key: 'dd1608', value: [{ value: 'failed' }] }], ...extra),
	insertMatrixRowSequenceId: (...extra) => mw.insertMatrixRowSequenceId(T, 'dd1604', { string: { dd1608: [] } }, ...extra),
	insertMatrixRowsSequenceId: (...extra) => mw.insertMatrixRowsSequenceId(T, 'dd1604', [{ string: { dd1608: [] } }], ...extra),
	deleteMatrixRecord: (...extra) => mw.deleteMatrixRecord(T, 'dd1604', id, ...extra),
};
const refusals = [];
for (const [door, run] of Object.entries(calls)) {
	for (const [mode, extra] of [['omitted', []], ['explicit undefined', [undefined]]]) {
		try {
			await withTransaction(() => run(...extra));
			refusals.push({ door, mode, landed: true });
		} catch (error) {
			refusals.push({ door, mode, code: error?.code, message: String(error?.message), coordinates: error?.coordinates });
		}
	}
}
// nothing was registered in this process: the store never loaded
let registrable = false;
try { mw.registerTableWriteCapability(T, Symbol('probe')); registrable = true; } catch {}
console.log('RESULT ' + JSON.stringify({ refusals, registrable }));
process.exit(0);
`,
			{},
		);
		const result = driverResult<{
			refusals: {
				door: string;
				mode: string;
				landed?: boolean;
				code?: string;
				message?: string;
				coordinates?: Record<string, unknown>;
			}[];
			registrable: boolean;
		}>(child.stdout, child.stderr);
		expect(result.registrable, 'FLOOR: the child had no capability registered').toBe(true);
		expect(result.refusals).toHaveLength(CAPABLE.length * 2);
		for (const refusal of result.refusals) {
			const label = `${refusal.door} (${refusal.mode})`;
			expect(refusal.landed, `${label} landed before the store loaded`).toBeUndefined();
			expect(refusal.code, label).toBe('internal.invariant');
			expect(refusal.message, label).toContain(OWNER);
			expect(refusal.coordinates, label).toMatchObject({
				table: T,
				door: refusal.door,
				owner: OWNER,
			});
		}
		expect(await snapshot(id), 'a pre-load door call wrote').toEqual(before);
		await deletePendingTask(id);
	}, 60_000);

	test('an IMPOSTOR that registers first makes the store fail to load — loudly', async () => {
		const child = await driver.run(
			'impostor_first.ts',
			`
const mw = await import(${repoModule('src/core/db/matrix_write.ts')});
mw.registerTableWriteCapability(${JSON.stringify(T)}, Symbol());
let outcome;
try {
	await import(${repoModule('src/core/section_record/pending_task_store.ts')});
	outcome = { loaded: true };
} catch (error) {
	outcome = { loaded: false, code: error?.code, message: String(error?.message) };
}
console.log('RESULT ' + JSON.stringify(outcome));
process.exit(0);
`,
			{},
		);
		const outcome = driverResult<{ loaded: boolean; code?: string; message?: string }>(
			child.stdout,
			child.stderr,
		);
		expect(outcome.loaded, 'the store loaded under an impostor capability').toBe(false);
		expect(outcome.code).toBe('internal.invariant');
		expect(outcome.message).toContain('already has its capability');
	}, 60_000);

	test('move_lang leaves a pending row byte-identical (a payload holds no lang-keyed data); move_to_table refuses the table as source and target', async () => {
		// WHY byte-identical is RIGHT here (unlike move_tld / a section move — leg L): a
		// lang move relabels the `lang` of `<column> -> <tipo>` items (RCX-149); a dd1604
		// row's slots are lg-nolan items and its payload stores the writer's request
		// langs as VALUES, never a component's items — there is nothing to carry. The
		// SAME v7 item is planted on both rows: the ordinary one moves (floor), the
		// dd1604 one must not (the walk skips the guarded table)
		const id = await plantRecomputeTask(T58);
		const r = await newRef();
		const KEY = 'zzdurob9';
		const plant = `UPDATE "%s" SET misc = COALESCE(misc, '{}'::jsonb) || jsonb_build_object('${KEY}', jsonb_build_array(jsonb_build_object('id', 1, 'lang', 'lg-zzf', 'value', 'probe'))) WHERE section_tipo = $1 AND section_id = $2`;
		await sql.unsafe(plant.replace('%s', T), ['dd1604', id]);
		await sql.unsafe(plant.replace('%s', TABLE), [REF_SECTION, r]);
		const before = await snapshot(id);
		const keysOf = async (table: string, tipo: string, sectionId: number) =>
			(
				(await sql.unsafe(
					`SELECT misc->'${KEY}' AS v FROM "${table}" WHERE section_tipo = $1 AND section_id = $2`,
					[tipo, sectionId],
				)) as { v: unknown }[]
			)[0]?.v;
		try {
			const recorder = new TransformRecorder(false);
			await executeMoveLang(
				[{ component_tipo: KEY, from_lang: 'lg-zzf', to_lang: 'lg-zzt' }],
				recorder,
			);
			// FLOOR: the transform ran — the ordinary record was re-keyed
			// (v7 items `[{id, lang, value}]` — RCX-149: move_lang relabels the item's `lang`)
			expect(await keysOf(TABLE, REF_SECTION, r)).toEqual([
				{ id: 1, lang: 'lg-zzt', value: 'probe' },
			]);
			expect(await snapshot(id), 'move_lang rewrote a dd1604 row').toEqual(before);
			// DRY RUN: the refusal path is the same, and a regression only records an op
			const moves = new TransformRecorder(true);
			for (const item of [
				{ source_section: 'dd1604', source_table: T, target_table: TABLE },
				{ source_section: REF_SECTION, source_table: TABLE, target_table: T },
			]) {
				await executeMoveToTable([item], moves);
			}
			expect(moves.errors, 'move_to_table took the guarded table').toEqual([
				`move_to_table: invalid item dd1604 ${T}→${TABLE}`,
				`move_to_table: invalid item ${REF_SECTION} ${TABLE}→${T}`,
			]);
			expect(moves.sample, 'a refused item recorded an op').toEqual([]);
			expect(await snapshot(id)).toEqual(before);
		} finally {
			await sql.unsafe(
				`UPDATE "${TABLE}" SET misc = misc - '${KEY}' WHERE section_tipo = $1 AND section_id = $2`,
				[REF_SECTION, r],
			);
			await deletePendingTask(id);
		}
		expect(BULK_WRITABLE_MATRIX_TABLES).not.toContain(T);
		expect(
			MATRIX_TABLE_ALLOWLIST,
			'FLOOR: the table is still an addressable matrix table',
		).toContain(T);
	}, 60_000);

	test('no token, or a FORGED Symbol of the same description: refused, typed, naming the store — nothing written', async () => {
		const id = await plantRecomputeTask(T58);
		const before = await snapshot(id);
		expect(before.row, 'FLOOR: the planted row').toBeDefined();
		const forged = Symbol('matrix_pending_task write capability');
		for (const [label, token] of [
			['no token', undefined],
			['forged', forged],
		] as [string, symbol | undefined][]) {
			for (const [door, run] of doors(id, token)) {
				if (label === 'forged' && !CAPABLE.includes(door)) continue;
				let refusal: unknown;
				await withTransaction(run).catch((error: unknown) => {
					refusal = error;
				});
				expect(refusal, `${label}: ${door} was not refused`).toBeInstanceOf(DedaloError);
				expect((refusal as DedaloError).code, `${label}: ${door}`).toBe('internal.invariant');
				const counterLane =
					door.startsWith('insertMatrixRecord') || door === 'raiseSectionCounterTo';
				const allowlisted = door === 'pruneMatrixEventRowsByAge';
				if (!counterLane && !allowlisted) {
					expect((refusal as DedaloError).message, `${label}: ${door}`).toContain(OWNER);
					expect((refusal as DedaloError).coordinates, `${label}: ${door}`).toMatchObject({
						table: T,
						door: door === 'updateMatrixKeyData' ? 'updateMatrixKeysData' : expect.any(String),
						owner: OWNER,
					});
				}
				expect(await snapshot(id), `${label}: ${door} wrote`).toEqual(before);
			}
		}
		await deletePendingTask(id);
	}, 60_000);

	test('a second registration is refused (a module that is not the store can never install its own)', () => {
		const attempt = (): void =>
			registerTableWriteCapability(T, Symbol('matrix_pending_task write capability'));
		expect(attempt).toThrow('already has its capability');
		expect(() => registerTableWriteCapability('matrix_test', Symbol('x'))).toThrow(
			'is not a capability-guarded table',
		);
	});

	test('through the STORE every write lands: insert, claim, failure, delete', async () => {
		const id = await plantRecomputeTask(T58);
		expect((await taskById(id))?.state).toBe('pending');
		await markPendingTaskRunning(id, 1, new Date());
		expect(await taskById(id)).toMatchObject({ state: 'running', attempts: 1 });
		expect(await deletePendingTask(id)).toBe(true);
		expect(await taskById(id)).toBeUndefined();
	}, 60_000);
});

describe('E: no dd1604 id through matrix_counter (consultation-only, sequence-only)', () => {
	test('every counter / explicit-id door refuses the sequence table', async () => {
		for (const [door, run] of [
			[
				'insertMatrixRecordWithCounter',
				() => insertMatrixRecordWithCounter(PENDING_TASK_TABLE, 'dd1604', {}),
			],
			[
				'insertMatrixRecordWithExplicitId',
				() => insertMatrixRecordWithExplicitId(PENDING_TASK_TABLE, 'dd1604', 900_001, {}),
			],
			[
				'insertMatrixRecordIfAbsent',
				() => insertMatrixRecordIfAbsent(PENDING_TASK_TABLE, 'dd1604', 900_002, {}),
			],
			['raiseSectionCounterTo', () => raiseSectionCounterTo(PENDING_TASK_TABLE, 'dd1604', 900_003)],
		] as [string, () => Promise<unknown>][]) {
			await expect(withTransaction(run), door).rejects.toThrow(
				'allocates its section_id from its own sequence',
			);
		}
	});

	test('every user door refuses dd1604; no matrix_counter row exists for it', async () => {
		const id = await plantRecomputeTask(T58);
		const before = await taskById(id);
		expect(before?.state, 'FLOOR: the planted row').toBe('pending');
		await expect(createSectionRecord('dd1604', USER_ID)).rejects.toThrow('consultation-only');
		await expect(duplicateSectionRecord('dd1604', id, USER_ID)).rejects.toThrow(
			'consultation-only',
		);
		await expect(deleteSectionRecord('dd1604', id, USER_ID)).rejects.toThrow('consultation-only');
		const saved = await saveComponentData({
			componentTipo: 'dd1608',
			sectionTipo: 'dd1604',
			sectionId: id,
			lang: 'lg-nolan',
			userId: USER_ID,
			changedData: [{ action: 'set_data', id: null, value: [{ value: 'failed' }] }] as never,
		}).catch((error: unknown) => ({ ok: false, message: String(error) }));
		expect(saved.ok).toBe(false);
		// the save door's read-only-section refusal (consultation-only sections), not a shape / permission one
		expect(saved.message ?? '', 'the save refused for another reason').toContain(
			"Illegal save to read-only section 'dd1604'",
		);
		expect(await taskById(id), 'a refused door changed the row').toEqual(before);
		const counters = (await sql.unsafe(
			"SELECT count(*)::int AS n FROM matrix_counter WHERE tipo = 'dd1604'",
		)) as { n: number }[];
		expect(counters[0]?.n, 'a dd1604 id was allocated through matrix_counter').toBe(0);
	}, 60_000);
});

describe('G: what a row stores, and the settle / inline edges', () => {
	test('a stored change holds ADDRESSES and the verdict — never a value (a dd1604 reader sees no content)', async () => {
		const locator = {
			type: 'dd151',
			section_tipo: 'zzdurob1',
			section_id: 7,
			from_component_tipo: 'zzdurob2',
			tag_id: '3',
			label: 'durable_obligation secret label',
		};
		const changed = await storedChangeOf({
			tipo: 'zzdurob3',
			saved: [{ id: 1, lang: 'lg-spa', value: 'durable_obligation secret after' }, locator],
			removed: [],
			before: [{ id: 1, lang: 'lg-spa', value: 'durable_obligation secret before' }],
		});
		expect(changed).toEqual({
			tipo: 'zzdurob3',
			saved: [
				{ type: 'dd151', section_tipo: 'zzdurob1', section_id: 7, from_component_tipo: 'zzdurob2' },
			],
			removed: [],
			unchanged: false,
		});
		expect(JSON.stringify(changed)).not.toContain('secret');
		const same = [{ id: 1, lang: 'lg-spa', value: 'durable_obligation secret' }];
		expect(
			(await storedChangeOf({ tipo: 'zzdurob3', saved: same, removed: [], before: same }))
				.unchanged,
			'an unchanged literal re-save lost its verdict',
		).toBe(true);
	});

	test('a clean drain whose row cannot be deleted counts UNSETTLED, not replayed; the row stays', async () => {
		const id = await plantRecomputeTask(T58);
		const spy = spyOn(store, 'settlePendingTask').mockImplementation(async () => {
			throw new Error('durable_obligation: injected delete failure');
		});
		let outcome: Awaited<ReturnType<typeof replayPendingObligations>>;
		let deletes = 0;
		try {
			outcome = await replayPendingObligations(id);
			deletes = spy.mock.calls.length;
		} finally {
			spy.mockRestore();
		}
		expect(deletes, 'FLOOR: the delete was attempted').toBeGreaterThanOrEqual(1);
		expect(outcome.unsettled).toBeGreaterThanOrEqual(1);
		expect(outcome.replayed, 'an unsettled row was counted replayed').toBe(0);
		expect((await taskById(id))?.state).toBe('running');
	}, 60_000);

	test('an INLINE write (no transaction) whose row cannot be written still drains in memory, counted, never thrown', async () => {
		const r = await newRef();
		await saveIndexer(r, [T58]);
		await plantMirrorDrift(T58, r);
		expect(await mirrorOf(T58)).not.toContain(r); // FLOOR
		const unrecorded = getCounters().observers_obligation_unrecorded ?? 0;
		const spy = spyOn(store, 'insertPendingTask').mockImplementation(missingTable);
		let inserts = 0;
		try {
			await enqueueObservedChange(
				{ table: TABLE, sectionTipo: TERM_SECTION, sectionId: T58 },
				{ kind: 'recompute', slots: [MIRROR], actor: USER_ID },
			);
			inserts = spy.mock.calls.length;
		} finally {
			spy.mockRestore();
		}
		expect(inserts, 'FLOOR: the insert was attempted').toBe(1);
		expect(await mirrorOf(T58), 'the committed write lost its propagation').toContain(r);
		expect((getCounters().observers_obligation_unrecorded ?? 0) - unrecorded).toBe(1);
	}, 60_000);

	test('a TRANSACTIONAL save whose row cannot be written (0016 missing) REFUSES: no value, no row, nothing counted unrecorded', async () => {
		const r = await newRef();
		const unrecorded = getCounters().observers_obligation_unrecorded ?? 0;
		const spy = spyOn(store, 'insertPendingTask').mockImplementation(missingTable);
		let inserts = 0;
		let refusal = '';
		try {
			const result = await saveComponentData({
				componentTipo: INDEXER,
				sectionTipo: REF_SECTION,
				sectionId: r,
				lang: 'lg-nolan',
				userId: USER_ID,
				changedData: [{ action: 'set_data', id: null, value: [indexerLocator(T58)] }] as never,
			}).catch((error: Error) => ({ ok: false, message: error.message }));
			refusal = result.ok ? '' : String(result.message);
			inserts = spy.mock.calls.length;
		} finally {
			spy.mockRestore();
		}
		expect(inserts, 'FLOOR: the insert was attempted').toBe(1);
		expect(refusal, 'the save committed a write whose obligation was never recorded').toContain(
			'0016',
		);
		const [row] = (await sql.unsafe(
			`SELECT relation->$3 AS value FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
			[REF_SECTION, r, INDEXER],
		)) as { value: unknown }[];
		expect(row?.value ?? null, 'the refused save left its value').toBeNull();
		expect(await mirrorOf(T58)).not.toContain(r);
		expect((getCounters().observers_obligation_unrecorded ?? 0) - unrecorded).toBe(0);
	}, 60_000);
});

describe('J: the store REFUSES a database 0016 has not reached (the real insert, no stub)', () => {
	test('insertPendingTask on a missing table throws internal.invariant naming the table + 0016; the rename rolled back', async () => {
		const refusal = realMissingTable as DedaloError;
		expect(refusal, `not a DedaloError: ${String(refusal)}`).toBeInstanceOf(DedaloError);
		expect(refusal.code).toBe('internal.invariant');
		expect(refusal.coordinates).toEqual({
			table: PENDING_TASK_TABLE,
			migration: '0016_matrix_pending_task.sql',
		});
		expect(refusal.message).toContain('0016_matrix_pending_task.sql');
		// FLOOR: the table is back under its name, and the same insert now writes
		const id = await plantRecomputeTask(T58);
		expect(await taskById(id)).toMatchObject({ state: 'pending', attempts: 0 });
		await deletePendingTask(id);
	}, 60_000);
});

describe('I: a replay marks the WHOLE group before its first drain (paging never splits the marks)', () => {
	/** The term's modified date (dd201) as stored. */
	async function modifiedOf(term: number): Promise<unknown> {
		const rows = (await sql.unsafe(
			`SELECT date->'dd201' AS stamp FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
			[TERM_SECTION, term],
		)) as { stamp: unknown }[];
		return rows[0]?.stamp ?? null;
	}

	const OLD_STAMP = [
		{
			id: 1,
			start: { day: 1, hour: 0, time: 64_281_600_000, year: 2000, month: 1, minute: 0, second: 0 },
		},
	];

	/**
	 * One group of REPLAY_PAGE + 1 rows: row 1 recomputes the term's drifted
	 * MIRROR (a covered-slot write), rows 2..REPLAY_PAGE are no-op entries, the
	 * LAST row (page 2) is the term's verbatim birth. `lastGroup` names the last
	 * row's group: the shared one, another one, or none at all (a payload with
	 * no `group` is not v2: listed under its own `task:<id>` key, then counted
	 * unreadable and left — it must neither mark nor break its neighbours).
	 */
	async function replayScene(lastGroup: 'shared' | 'other' | null): Promise<{
		stamp: unknown;
		repaired: boolean;
		left: number[];
		outcome: ObligationReplayOutcome;
		last: number;
	}> {
		// the earlier legs' rows on these records (an unsettled `running` one among them) would
		// replay FIRST, in their own groups, and stamp the term
		await sweepFixtureTasks();
		const r = await newRef();
		await saveIndexer(r, [T58]);
		await plantMirrorDrift(T58, r);
		await sql.unsafe(
			`UPDATE "${TABLE}" SET date = jsonb_set(COALESCE(date, '{}'::jsonb), '{dd201}', $3::text::jsonb)
			  WHERE section_tipo = $1 AND section_id = $2`,
			[TERM_SECTION, T58, JSON.stringify(OLD_STAMP)],
		);
		const group = `gate:paged:${crypto.randomUUID()}`;
		const ids = [await plantRecomputeTask(T58, { group })];
		for (let index = 1; index < REPLAY_PAGE; index += 1) {
			ids.push(await plantRecomputeTask(T58, { group, selfRecompute: [] }));
		}
		const last = await plantRecomputeTask(T58, {
			selfRecompute: [],
			verbatim: true,
			group: lastGroup === 'other' ? `${group}:other` : group,
		});
		if (lastGroup === null) {
			await sql.unsafe(
				`UPDATE "${PENDING_TASK_TABLE}" SET misc = misc #- '{dd1611,0,value,group}'
				  WHERE section_tipo = 'dd1604' AND section_id = $1`,
				[last],
			);
		}
		ids.push(last);
		expect(ids.length).toBe(REPLAY_PAGE + 1);
		const outcome = await replayPendingObligations(last);
		const left: number[] = [];
		for (const id of ids) if ((await taskById(id)) !== undefined) left.push(id);
		return {
			stamp: await modifiedOf(T58),
			repaired: (await mirrorOf(T58)).includes(r),
			left,
			outcome,
			last,
		};
	}

	test('a verbatim birth on the LAST page keeps a first-page covered-slot recompute unstamped', async () => {
		const scene = await replayScene('shared');
		expect(scene.left, 'rows of the group were not replayed').toEqual([]);
		expect(scene.repaired, 'the first-page recompute did not write — the leg is vacuous').toBe(
			true,
		);
		expect(
			scene.stamp,
			'page 1 drained before page 2 marked the verbatim birth: the recompute stamped a verbatim undelete',
		).toEqual(OLD_STAMP);
	}, 180_000);

	test('FLOOR: the verbatim birth in ANOTHER group does not cover the recompute — it stamps', async () => {
		const scene = await replayScene('other');
		expect(scene.left).toEqual([]);
		expect(scene.repaired).toBe(true);
		expect(scene.stamp, 'the floor is vacuous: the recompute never stamps').not.toEqual(OLD_STAMP);
	}, 180_000);

	test('no-group fallback: a row naming no group is left unreadable, marks nothing, its neighbours replay', async () => {
		const scene = await replayScene(null);
		expect(scene.outcome).toMatchObject({
			replayed: REPLAY_PAGE,
			unreadable: 1,
			failed: 0,
			unsettled: 0,
		});
		expect(scene.left, 'only the ungrouped row stays').toEqual([scene.last]);
		expect(await taskById(scene.last)).toMatchObject({ state: 'pending', attempts: 0 });
		expect(scene.repaired).toBe(true);
		expect(scene.stamp, 'an unreadable row marked the group').not.toEqual(OLD_STAMP);
		await deletePendingTask(scene.last);
	}, 180_000);
});

describe('H: THROUGH THE REAL SERVER (server.ts boot + graceful shutdown)', () => {
	const ROOT = resolve(import.meta.dir, '../..');

	async function healthy(socket: string): Promise<boolean> {
		try {
			return (await fetch('http://localhost/health', { unix: socket })).status === 200;
		} catch {
			return false;
		}
	}

	/** Read a child's pipe to the end into `sink.text` (never left full: a full pipe blocks the child). */
	async function drainPipe(
		stream: ReadableStream<Uint8Array>,
		sink: { text: string },
	): Promise<void> {
		const decoder = new TextDecoder();
		for await (const chunk of stream) sink.text += decoder.decode(chunk, { stream: true });
	}

	async function waitFor(done: () => Promise<boolean>, timeoutMs: number): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline && !(await done())) await Bun.sleep(100);
	}

	/** One file of a moved record under its OLD name, its rename waiting in a dead process's task. */
	async function plantMediaMove() {
		const folder = `${requireMediaRoot()}/zzdomv_${process.pid}`;
		const relative = (name: string) => `/${basename(folder)}/${name}`;
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, 'old.txt'), 'zz media');
		const target = { sectionTipo: TERM_SECTION, sectionId: T58 };
		await recordMediaMoves([{ from: relative('old.txt'), to: relative('new.txt') }], target, -1);
		const task = await pendingTaskHighWater();
		await stampOwner(task, crypto.randomUUID());
		const found = () => ({
			old: existsSync(join(folder, 'old.txt')),
			moved: existsSync(join(folder, 'new.txt'))
				? readFileSync(join(folder, 'new.txt'), 'utf8')
				: null,
		});
		const drop = async () => {
			if ((await taskById(task)) !== undefined) await deletePendingTask(task);
			rmSync(folder, { recursive: true, force: true });
		};
		return { task, found, drop };
	}

	test('the boot replays an orphan AFTER listen; a row written after the high-water read is left alone; SIGTERM waits for the drain in flight', async () => {
		// the earlier legs' rows (a `running` unsettled one among them) would be replayed FIRST
		for (const id of planted.splice(0)) await deletePendingTask(id);
		// the orphan: a committed write whose mirror is stale, its obligation pending
		const r = await newRef();
		await saveIndexer(r, [T58]);
		await plantMirrorDrift(T58, r);
		expect(await mirrorOf(T58)).not.toContain(r); // FLOOR
		// RCY-144: a LIVE PEER's row sits below the mark, FIRST in replay order (the
		// replay is sequential and the orphan's drain blocks on the held term row, so
		// a later row would never be judged): this gate's own process wrote it, holds
		// its liveness lease, and is "draining" it — the booting server must leave it.
		const peer = await plantRecomputeTask(T58);
		expect(await ownerOf(peer), 'the insert stamps the writing process').toBe(processBootId());
		// … and the orphan is a DEAD process's (a boot id nobody's lease holds)
		const orphan = await plantRecomputeTask(T58);
		await stampOwner(orphan, crypto.randomUUID());
		// the same store, another kind: a dead process's media renames (server.ts finishMediaMoves)
		const media = await plantMediaMove();
		// the mark the boot must take: the high water BEFORE it listens (nothing else writes dd1604 here)
		const expectedMark = await pendingTaskHighWater();
		expect(expectedMark).toBeGreaterThanOrEqual(orphan);
		// the drain will WAIT on the term row: shutdown has something in flight to wait for
		const holder = await holdRows([{ table: TABLE, sectionTipo: TERM_SECTION, sectionId: T58 }]);
		const scratch = mkdtempSync(join(tmpdir(), 'zzdo_')); // short: macOS caps socket paths at 104 bytes
		chmodSync(scratch, 0o700);
		const socket = join(scratch, 's.sock');
		const server = Bun.spawn([process.execPath, 'run', 'src/server.ts'], {
			cwd: ROOT,
			env: {
				...(process.env as Record<string, string>),
				SERVER_UNIX_SOCKET: socket,
				SERVER_TCP_PORT: '',
				SERVER_TCP_TLS_CERT_FILE: '',
				SERVER_TCP_TLS_KEY_FILE: '',
				SERVER_SHUTDOWN_GRACE_MS: '30000',
				DEDALO_SUPERVISED: 'true',
				DEDALO_DIFFUSION_SCHEDULER_ENABLED: 'false',
				DEDALO_MEDIA_PROCESSES_DIR: markProcessesDir(join(scratch, 'processes')),
			},
			stdout: 'pipe',
			stderr: 'pipe',
		});
		const out = { text: '' };
		const err = { text: '' };
		const pipes = Promise.all([drainPipe(server.stdout, out), drainPipe(server.stderr, err)]);
		/** The server's own output, for every failure message of this leg. */
		const tails = () =>
			`\n--- server stdout (tail) ---\n${out.text.slice(-3000)}\n--- server stderr (tail) ---\n${err.text.slice(-3000)}`;
		let released = false;
		let late = 0;
		try {
			const deadline = Date.now() + 90_000;
			while (Date.now() < deadline && !(await healthy(socket))) {
				if (server.exitCode !== null) throw new Error(`server exited ${server.exitCode}${tails()}`);
				await Bun.sleep(100);
			}
			expect(await healthy(socket), `the server never answered /health${tails()}`).toBe(true);
			// written AFTER listen: above the mark this boot read — never this boot's orphan
			late = await plantRecomputeTask(T58);
			// the boot replay claimed the orphan and its drain waits on the held row
			expect(
				await waitUntilBlockedBy(holder.pid, 1, 60_000),
				`no replay drain waited${tails()}`,
			).toBe(true);
			expect((await taskById(orphan))?.state, tails()).toBe('running');
			// the boot renames the files a dead process's address move left waiting, and settles the task
			await waitFor(async () => (await taskById(media.task)) === undefined, 30_000);
			expect(await taskById(media.task), `the boot left the media task${tails()}`).toBeUndefined();
			expect(media.found(), `the boot did not rename the file${tails()}`).toEqual({
				old: false,
				moved: 'zz media',
			});
			// the live peer's row: below the mark, never claimed (no state, attempt or owner change)
			expect(await taskById(peer), `the boot claimed a LIVE peer's row${tails()}`).toMatchObject({
				state: 'pending',
				attempts: 0,
			});
			expect(await ownerOf(peer), tails()).toBe(processBootId());
			// the boot's mark, as it logged it: exactly the pre-listen high water (not 0, not
			// "everything", not one read after listen)
			const logged = /observer obligation replay: dd1604 rows up to id (\d+)/.exec(out.text);
			expect(Number(logged?.[1]), `the boot logged no / another high-water mark${tails()}`).toBe(
				expectedMark,
			);
			expect(late, 'the late row is not above the mark — the leg proves nothing').toBeGreaterThan(
				expectedMark,
			);
			server.kill('SIGTERM');
			await Bun.sleep(1500); // the server is now shutting down WITH the drain in flight
			expect(server.exitCode, `shutdown did not wait for the drain in flight${tails()}`).toBeNull();
			await holder.release();
			released = true;
			const killer = setTimeout(() => server.kill('SIGKILL'), 60_000);
			const code = await server.exited;
			clearTimeout(killer);
			await pipes;
			expect(code, tails()).toBe(0);
		} finally {
			if (!released) await holder.release();
			if (server.exitCode === null) {
				server.kill('SIGKILL');
				await server.exited;
			}
			rmSync(scratch, { recursive: true, force: true });
			await media.drop();
		}
		await pipes;
		expect(
			await taskById(orphan),
			`the drain did not settle before the pool closed${tails()}`,
		).toBeUndefined();
		expect(await mirrorOf(T58), `the boot replay did not recompute the mirror${tails()}`).toContain(
			r,
		);
		const left = await taskById(late);
		expect(left?.state, 'the boot replayed a row written after its high-water read').toBe(
			'pending',
		);
		expect(left?.attempts).toBe(0);
		expect(await taskById(peer), "the live peer's row after the whole boot").toMatchObject({
			state: 'pending',
			attempts: 0,
		});
		await deletePendingTask(peer);
	}, 240_000);
});

describe("M: a LIVE peer owns its rows — the replay lists, claims and drains only a DEAD owner's (RCY-144)", () => {
	/** A peer process's liveness lease, held on a reserved connection of THIS gate. */
	async function holdPeerLease(bootId: string): Promise<{ release: () => Promise<void> }> {
		const reserved = await sql.reserve();
		const [row] = (await reserved.unsafe(
			'SELECT pg_try_advisory_lock($1::int, hashtext($2)) AS got',
			[PROCESS_LIVENESS_LOCK_CLASS, bootId],
		)) as { got: boolean }[];
		expect(row?.got, 'the peer lease could not be taken — the leg proves nothing').toBe(true);
		return {
			release: async () => {
				await reserved.unsafe('SELECT pg_advisory_unlock($1::int, hashtext($2))', [
					PROCESS_LIVENESS_LOCK_CLASS,
					bootId,
				]);
				reserved.release();
			},
		};
	}

	const listedIds = async (): Promise<number[]> =>
		(await listReplayableTasks(OBSERVER_OBLIGATION_KIND, await pendingTaskHighWater(), [])).map(
			(row) => row.sectionId,
		);

	test('the liveness probe: this process alive, an unheld boot id dead, a held one alive; the insert holds THIS lease', async () => {
		const id = await plantRecomputeTask(T58);
		expect(await ownerOf(id)).toBe(processBootId());
		// the lease the insert took is held by a session of this process (not the probe's)
		const [held] = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM pg_locks
			  WHERE locktype = 'advisory' AND classid = $1 AND objid = hashtext($2)::oid AND granted`,
			[PROCESS_LIVENESS_LOCK_CLASS, processBootId()],
		)) as { n: number }[];
		expect(held?.n, 'no session holds this process’s liveness lease').toBe(1);
		expect(await isProcessAlive(processBootId())).toBe(true);
		const peer = crypto.randomUUID();
		expect(await isProcessAlive(peer)).toBe(false);
		const lease = await holdPeerLease(peer);
		try {
			expect(await isProcessAlive(peer)).toBe(true);
		} finally {
			await lease.release();
		}
		expect(await isProcessAlive(peer), 'the probe kept the lock it tested').toBe(false);
		await deletePendingTask(id);
	});

	/** The backend holding THIS process's lease: its pid and application_name. */
	async function leaseHolder(): Promise<{ pid: number; app: string } | undefined> {
		const [row] = (await sql.unsafe(
			`SELECT l.pid, a.application_name AS app FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
			  WHERE l.locktype = 'advisory' AND l.classid = $1 AND l.objid = hashtext($2)::oid AND l.granted`,
			[PROCESS_LIVENESS_LOCK_CLASS, processBootId()],
		)) as { pid: number; app: string }[];
		return row;
	}

	// Review fold of RCY-144: the lease sat on a pool.reserve() connection — one Bun
	// connection outside the slot gate's count — and a lost lease was never noticed.
	test('the lease is held OFF the request pool (its own client), and a LOST lease is re-taken', async () => {
		expect(await holdProcessLiveness()).toBe(true);
		const first = await leaseHolder();
		expect(first?.app).toBe(`dedalo_liveness:${process.pid}`);
		// the session ends under a live process (a restart, a terminated backend)
		await sql.unsafe('SELECT pg_terminate_backend($1)', [first?.pid]);
		expect(await isProcessAlive(processBootId())).toBe(true); // own account: always
		expect(await reverifyProcessLiveness()).toBe(true);
		const second = await leaseHolder();
		expect(second?.app).toBe(`dedalo_liveness:${process.pid}`);
		expect(second?.pid).not.toBe(first?.pid);
	});

	test('a SERVING process whose lease was lost re-takes it at its own sweep, with no pending-task write (RDA-631)', async () => {
		expect(await holdProcessLiveness()).toBe(true);
		const first = await leaseHolder();
		await sql.unsafe('SELECT pg_terminate_backend($1)', [first?.pid]);
		const now = Date.now();
		const clock = spyOn(Date, 'now').mockImplementation(() => now + 60_000);
		try {
			await adoptOrphanedObligations();
		} finally {
			clock.mockRestore();
		}
		const second = await leaseHolder();
		expect(second, 'a peer’s sweep would read this live process as dead').toBeDefined();
		expect(second?.pid).not.toBe(first?.pid);
	});

	test('a LIVE peer’s row is neither listed nor claimed nor drained; once the peer is dead it is', async () => {
		const id = await plantRecomputeTask(T58);
		const peer = crypto.randomUUID();
		await stampOwner(id, peer);
		const lease = await holdPeerLease(peer);
		try {
			expect(await listedIds(), 'a live peer’s row was listed').not.toContain(id);
			expect(await claimPendingTask(id, 0, new Date())).toBe('lost');
			expect(await taskById(id)).toMatchObject({ state: 'pending', attempts: 0 });
			expect(await ownerOf(id)).toBe(peer);
			// the abandon path is fenced the same way
			expect(await claimPendingTask(id, 0, new Date(), 'abandoned: probe')).toBe('lost');
			expect(await taskById(id)).toMatchObject({ state: 'pending', attempts: 0 });
			// a whole replay (other legs' rows may be drained by it): THIS row untouched
			await replayPendingObligations(await pendingTaskHighWater());
			expect(await taskById(id)).toMatchObject({ state: 'pending', attempts: 0 });
			expect(await ownerOf(id)).toBe(peer);
		} finally {
			await lease.release();
		}
		// the peer died: its row is an orphan now — listed, claimed by THIS process
		expect(await listedIds()).toContain(id);
		expect(await claimPendingTask(id, 0, new Date())).toBe('claimed');
		expect(await taskById(id)).toMatchObject({ state: 'running', attempts: 1 });
		expect(await ownerOf(id), 'the claim stamps its claimer').toBe(processBootId());
		await deletePendingTask(id);
	});

	// RDA-174: the CARRIED leg of a settle ends a drain too.
	test('a task CARRIED during its drain releases the owner stamp: a live writer’s carried row is listed and claimable by a peer', async () => {
		for (const outcome of [
			{ kind: 'done' as const },
			{ kind: 'failed' as const, lastError: 'gate failure', now: new Date() },
		]) {
			const id = await plantRecomputeTask(T58);
			const writer = crypto.randomUUID();
			await stampOwner(id, writer);
			const lease = await holdPeerLease(writer);
			try {
				expect(await listedIds(), 'in flight: the live writer owns it').not.toContain(id);
				// the payload it started from is not the stored one any more: a transform moved it
				expect(await store.settlePendingTask(id, { moved: true }, 1, outcome)).toEqual({
					result: 'carried',
				});
				expect(await ownerOf(id), 'an ended drain owns nothing').toBeNull();
				expect(await listedIds()).toContain(id);
				expect(await claimPendingTask(id, 0, new Date())).toBe('claimed');
			} finally {
				await lease.release();
			}
			await deletePendingTask(id);
		}
	});

	// RCZ-082 (RCY-142): a FAILED drain is not in flight — its stamp must not bar
	// a peer's replay for as long as the writer lives.
	test('a recorded FAILURE releases the owner stamp: a live writer’s failed row is listed and claimable by a peer', async () => {
		const id = await plantRecomputeTask(T58);
		const writer = crypto.randomUUID();
		await stampOwner(id, writer);
		const lease = await holdPeerLease(writer);
		try {
			expect(await listedIds(), 'in flight: the live writer owns it').not.toContain(id);
			// the writer's drain failed (attempt 1 of the bound): back to pending
			expect(await store.recordPendingTaskFailure(id, 1, 'gate failure', new Date())).toBe(
				'pending',
			);
			expect(await ownerOf(id), 'an ended drain owns nothing').toBeNull();
			// the writer is STILL alive, and its failed row is replayable all the same
			expect(await listedIds()).toContain(id);
			expect(await claimPendingTask(id, 1, new Date())).toBe('claimed');
			expect(await taskById(id)).toMatchObject({ state: 'running', attempts: 2 });
		} finally {
			await lease.release();
		}
		await deletePendingTask(id);
	});

	test('the claim is COMPARE-AND-SET: a row whose attempts or state moved since the listing is lost, untouched', async () => {
		const id = await plantRecomputeTask(T58);
		await stampOwner(id, crypto.randomUUID()); // a dead owner: only the CAS can refuse
		// listed at attempts 0, then another claimer counted one
		expect(await claimPendingTask(id, 0, new Date())).toBe('claimed');
		expect(await claimPendingTask(id, 0, new Date()), 'the second claim of one listing').toBe(
			'lost',
		);
		expect(await taskById(id)).toMatchObject({ state: 'running', attempts: 1 });
		// a `failed` row is never claimed (the operator's)
		await store.recordPendingTaskFailure(id, PENDING_TASK_MAX_ATTEMPTS, 'gate', new Date());
		expect(await claimPendingTask(id, PENDING_TASK_MAX_ATTEMPTS, new Date())).toBe('lost');
		expect(await taskById(id)).toMatchObject({ state: 'failed' });
		// two concurrent claims of one listing: exactly one wins
		const twin = await plantRecomputeTask(T58);
		await stampOwner(twin, crypto.randomUUID());
		const both = await Promise.all([
			claimPendingTask(twin, 0, new Date()),
			claimPendingTask(twin, 0, new Date()),
		]);
		expect(both.filter((claim) => claim === 'claimed')).toHaveLength(1);
		expect(await taskById(twin)).toMatchObject({ state: 'running', attempts: 1 });
		await deletePendingTask(id);
		await deletePendingTask(twin);
	});
});

describe('F: a database lacking the table (pre-0016) migrates and works', () => {
	const PREFIX = 'dedalo_pending0016_';
	const SCRATCH = `${PREFIX}${process.pid}`;
	const admin: DbConnDescriptor = {
		database: 'postgres',
		host: config.db.host,
		port: config.db.port,
		user: config.db.user,
		password: config.db.password,
		socket: config.db.socket,
	};
	const scratch: DbConnDescriptor = { ...admin, database: SCRATCH };

	afterAll(async () => {
		await column(admin, `DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`);
	});

	/** The table's column shape (name, type, default, nullability) on a database. */
	const SHAPE_SQL = `SELECT string_agg(column_name || ':' || data_type || ':' || COALESCE(column_default, '') || ':' || is_nullable, ',' ORDER BY ordinal_position)
		FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${PENDING_TASK_TABLE}'`;
	const CONSTRAINTS_SQL = `SELECT string_agg(conname || ':' || pg_get_constraintdef(oid), ',' ORDER BY conname)
		FROM pg_constraint WHERE conrelid = 'public.${PENDING_TASK_TABLE}'::regclass`;

	test('the boot runner creates the seed shape; the store round-trips there', async () => {
		await sweepOrphanScratchDatabases(admin, PREFIX);
		await column(admin, `DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`);
		await column(admin, `CREATE DATABASE "${SCRATCH}" TEMPLATE template0 ENCODING 'UTF8'`);
		await restoreSeedRaw(scratch, SEED_DUMP_PATH);
		// PRE-0016: whatever the seed carries of the table goes, and the runner forgets the file.
		await column(scratch, `DROP TABLE IF EXISTS public.${PENDING_TASK_TABLE}`);
		await column(
			scratch,
			'DROP SEQUENCE IF EXISTS public.matrix_pending_task_id_seq, public.matrix_pending_task_section_id_seq',
		);
		// (a seed restore carries no version table: the boot runner then records every file)
		await column(
			scratch,
			"DO $pre$ BEGIN IF to_regclass('public.dedalo_ts_schema_migrations') IS NOT NULL THEN DELETE FROM dedalo_ts_schema_migrations WHERE version = '0016_matrix_pending_task.sql'; END IF; END $pre$",
		);
		expect(
			await column(scratch, `SELECT to_regclass('public.${PENDING_TASK_TABLE}') IS NULL`),
		).toEqual(['t']);

		const child = await driver.run(
			'pre_0016_boot.ts',
			`
const { runBootSchema } = await import(${repoModule('install/db/migrate.ts')});
const { sql, withTransaction } = await import(${repoModule('src/core/db/postgres.ts')});
const store = await import(${repoModule('src/core/section_record/pending_task_store.ts')});
const verdict = await runBootSchema();
const task = (now) => ({ kind: 'observer_obligation', target: { sectionTipo: 'zzdurob8', sectionId: 1 }, payload: { v: 1 }, actor: -1, now });
const committed = await withTransaction(() => store.insertPendingTask(task(new Date())));
let undone = null;
await withTransaction(async () => {
	undone = await store.insertPendingTask(task(new Date()));
	throw new Error('rollback');
}).catch(() => undefined);
const high = await store.pendingTaskHighWater();
const listed = [...(await store.listReplayableTasks('observer_obligation', high, [])).map((row) => row.sectionId)];
const deleted = await store.deletePendingTask(committed);
const after = [...(await store.listReplayableTasks('observer_obligation', high, [])).map((row) => row.sectionId)];
console.log('RESULT ' + JSON.stringify({ state: verdict.state, applied: verdict.applied, committed, undone, listed, deleted, after: after.length }));
await sql.close?.();
process.exit(0);
`,
			{ DB_NAME: SCRATCH, DEDALO_DATABASE_CONN: SCRATCH },
		);
		const result = driverResult<{
			state: string;
			applied: string[];
			committed: number;
			undone: number;
			listed: number[];
			deleted: boolean;
			after: number;
		}>(child.stdout, child.stderr);
		expect(result.state, child.stderr).toBe('ok');
		expect(result.applied).toContain('0016_matrix_pending_task.sql');
		expect(result.listed).toEqual([result.committed]);
		expect(result.listed).not.toContain(result.undone);
		expect(result.deleted).toBe(true);
		expect(result.after).toBe(0);
		// The migrated table IS the suite database's (which the seed / 0016 built).
		const suite: DbConnDescriptor = { ...admin, database: config.db.database };
		expect(await column(scratch, SHAPE_SQL)).toEqual(await column(suite, SHAPE_SQL));
		expect(await column(scratch, CONSTRAINTS_SQL)).toEqual(await column(suite, CONSTRAINTS_SQL));
	}, 300_000);
});

/*
 * L — the store CARRIES its tasks through an update transform's address move.
 * The moved section is zzot7 (it declares no MIRROR slot) and the destination is
 * zzot1 (it does): a task left on the OLD address recomputes nothing, one carried
 * to the new address rebuilds the mirror there — the replay is the outcome. Each
 * leg plants its own zzot7 record at an id zzot1 does not hold, and removes what
 * it moved; afterAll drops both tipos with the residue asserted.
 */
describe('L: a section move carries its Pending tasks — the store rebases them, the replay recomputes the NEW address', () => {
	const MOVED = TERM_SECTION_B;
	const DESTINATION = TERM_SECTION;

	/** The referencer ids the MIRROR of one term record lists. */
	async function mirrorAt(sectionTipo: string, sectionId: number): Promise<number[]> {
		const rows = (await sql.unsafe(
			`SELECT relation->$3 AS value FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
			[sectionTipo, sectionId, MIRROR],
		)) as { value: unknown }[];
		const bag = rows[0]?.value;
		return (Array.isArray(bag) ? bag : [])
			.filter((entry) => (entry as { section_tipo?: unknown }).section_tipo === REF_SECTION)
			.map((entry) => Number((entry as { section_id: unknown }).section_id));
	}

	/** One task's stored address + payload. */
	async function taskAddress(id: number) {
		const rows = (await sql.unsafe(
			`SELECT section_tipo, string->'dd1609'->0->>'value' AS tipo,
			        (number->'dd1610'->0->>'value')::int AS sid, misc->'dd1611'->0->'value' AS payload
			   FROM "${PENDING_TASK_TABLE}" WHERE section_tipo = 'dd1604' AND section_id = $1`,
			[id],
		)) as { section_tipo: string; tipo: string; sid: number; payload: Record<string, unknown> }[];
		return rows[0];
	}

	const recordCount = async (sectionTipo: string, sectionId: number) =>
		(
			(await sql.unsafe(
				`SELECT count(*)::int AS n FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
				[sectionTipo, sectionId],
			)) as { n: number }[]
		)[0]?.n;

	const TO_NOTES = { source_section: MOVED, source_table: TABLE, target_table: 'matrix_notes' };
	const FROM_NOTES = { source_section: MOVED, source_table: 'matrix_notes', target_table: TABLE };

	/** A task's payload target (its table, after a table move). */
	const tableIn = async (id: number) =>
		(await taskAddress(id))?.payload.target as
			| { table?: string; sectionTipo?: string; sectionId?: number }
			| undefined;

	/** The zzot7 rows in matrix_notes (dropSituation sweeps only zzot7's own table). */
	const notesRows = async () =>
		(
			(await sql.unsafe('SELECT count(*)::int AS n FROM matrix_notes WHERE section_tipo = $1', [
				MOVED,
			])) as { n: number }[]
		)[0]?.n;

	/** Both tasks' stored addresses + payloads. */
	const addressesOf = async (situation: { self: number; pointer: number }) => ({
		self: await taskAddress(situation.self),
		pointer: await taskAddress(situation.pointer),
	});

	/** The dry run's carry report lines. */
	const carriedReport = (recorder: TransformRecorder) =>
		recorder.sample
			.filter((delta) => delta.table === PENDING_TASK_TABLE)
			.map((delta) => delta.detail);

	/** Remove a record left in zzot7 (either table) + its TM tail, and the fixture tasks. */
	async function removeLeftInMoved(id: number): Promise<void> {
		for (const table of [TABLE, 'matrix_notes'])
			await sql.unsafe(`DELETE FROM "${table}" WHERE section_tipo = $1 AND section_id = $2`, [
				MOVED,
				id,
			]);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[MOVED, id],
		);
		await sweepFixtureTasks();
	}

	/** The backend waiting on a lock `pid` holds (0 = none by the deadline). */
	async function blockedBy(pid: number, timeoutMs: number): Promise<number> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const rows = (await sql.unsafe(
				`SELECT pid FROM pg_stat_activity
				  WHERE wait_event_type = 'Lock' AND $1::int = ANY(pg_blocking_pids(pid))`,
				[String(pid)],
			)) as { pid: number }[];
			if (rows.length > 0) return Number(rows[0]?.pid);
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		return 0;
	}

	/**
	 * Replay up to `highWater` with `carry` run between task `at`'s drain and its
	 * settle (the real settle follows): the interleave of a maintenance move with
	 * a drain in flight — `at` drained the OLD address. True when the carry ran.
	 */
	async function carryDuringSettle(
		carry: () => Promise<unknown>,
		highWater: number,
		at: number,
	): Promise<{ carried: boolean; outcome: ObligationReplayOutcome; counted: number }> {
		const real = store.settlePendingTask;
		let carried = false;
		const spy = spyOn(store, 'settlePendingTask').mockImplementation(
			async (id, startedFrom, attempts, drained) => {
				if (id === at && !carried) {
					carried = true;
					await carry();
				}
				return real(id, startedFrom, attempts, drained);
			},
		);
		const before = getCounters().observers_obligation_carried_in_flight ?? 0;
		let outcome: ObligationReplayOutcome;
		try {
			outcome = await replayPendingObligations(highWater);
		} finally {
			spy.mockRestore();
		}
		const counted = (getCounters().observers_obligation_carried_in_flight ?? 0) - before;
		return { carried, outcome, counted };
	}

	/** The fenced settle's own report: the drain answered `unsettled`, counted exactly once. */
	function expectFencedReport(run: { outcome: ObligationReplayOutcome; counted: number }): void {
		expect(
			run.outcome.unsettled,
			'the carried drain was not reported unsettled',
		).toBeGreaterThanOrEqual(1);
		expect(run.counted, 'observers_obligation_carried_in_flight').toBe(1);
	}

	/**
	 * The situation: a zzot7 term record (id above anything zzot1 holds), a
	 * referencer whose INDEXER points at it, and two replayable obligations — a
	 * covered-slot recompute OF the term (its address is the task's dd1609/dd1610 +
	 * payload.target) and the referencer's INDEXER save whose saved locator POINTS
	 * at it (the address lives in the payload's changes only).
	 */
	async function situationOnMoved(): Promise<{
		term: number;
		r: number;
		self: number;
		pointer: number;
	}> {
		await sweepFixtureTasks();
		await sql.unsafe(
			`INSERT INTO matrix_counter (tipo, value) VALUES ($1, $2)
			 ON CONFLICT (tipo) DO UPDATE SET value = GREATEST(matrix_counter.value, EXCLUDED.value)`,
			[MOVED, 7000],
		);
		const term = await createSectionRecord(MOVED, USER_ID);
		expect(await recordCount(DESTINATION, term), 'FLOOR: the id is free at the destination').toBe(
			0,
		);
		const r = await newRef();
		const locator = {
			type: 'dd96',
			section_tipo: MOVED,
			section_id: term,
			from_component_tipo: INDEXER,
		};
		const saved = await saveComponentData({
			componentTipo: INDEXER,
			sectionTipo: REF_SECTION,
			sectionId: r,
			lang: 'lg-nolan',
			userId: USER_ID,
			changedData: [{ action: 'set_data', id: null, value: [locator] }] as never,
		});
		expect(saved.ok, saved.message).toBe(true);
		const now = new Date();
		const common = {
			v: 2,
			verbatim: false,
			actor: USER_ID,
			now: now.toISOString(),
			langs: { applicationLang: 'lg-eng', dataLang: 'lg-eng' },
		};
		const self = await insertPendingTask({
			kind: OBSERVER_OBLIGATION_KIND,
			target: { sectionTipo: MOVED, sectionId: term },
			payload: {
				...common,
				group: `gate:${crypto.randomUUID()}`,
				target: { table: TABLE, sectionTipo: MOVED, sectionId: term },
				changes: [],
				selfRecompute: [MIRROR],
				origin: 'recompute',
				written: [],
			},
			actor: USER_ID,
			now,
		});
		const pointer = await insertPendingTask({
			kind: OBSERVER_OBLIGATION_KIND,
			target: { sectionTipo: REF_SECTION, sectionId: r },
			payload: {
				...common,
				group: `gate:${crypto.randomUUID()}`,
				target: { table: TABLE, sectionTipo: REF_SECTION, sectionId: r },
				changes: [{ tipo: INDEXER, saved: [locator], removed: [], unchanged: false }],
				selfRecompute: [],
				origin: 'keys',
				written: [INDEXER],
			},
			actor: USER_ID,
			now,
		});
		planted.push(self, pointer);
		return { term, r, self, pointer };
	}

	/** The moved section's tasks, as the store must leave them at `id` of the destination. */
	async function expectCarried(
		situation: { r: number; self: number; pointer: number },
		id: number,
	): Promise<void> {
		const moved = await taskAddress(situation.self);
		expect(moved?.section_tipo, 'the task left its own section').toBe('dd1604');
		expect([moved?.tipo, moved?.sid], 'the task about the moved record').toEqual([DESTINATION, id]);
		expect(moved?.payload.target).toEqual({
			table: TABLE,
			sectionTipo: DESTINATION,
			sectionId: id,
		});
		expect(moved?.payload.selfRecompute).toEqual([MIRROR]);
		const pointer = await taskAddress(situation.pointer);
		expect([pointer?.tipo, pointer?.sid], 'a task about ANOTHER record was retargeted').toEqual([
			REF_SECTION,
			situation.r,
		]);
		expect(pointer?.payload.changes).toEqual([
			{
				tipo: INDEXER,
				saved: [
					{ type: 'dd96', section_tipo: DESTINATION, section_id: id, from_component_tipo: INDEXER },
				],
				removed: [],
				unchanged: false,
			},
		]);
	}

	/** The replay recomputes the NEW address: the destination record's mirror lists the referencer. */
	async function expectReplayedAt(
		situation: { r: number; self: number; pointer: number },
		id: number,
	) {
		// The move itself now discharges its rebase (W9 review3 S2-1), so the
		// destination's mirror may already list the referencer: PLANT the state a
		// lost drain leaves (the mirror emptied, raw) — only the CARRIED task's
		// replay can then recompute it.
		await sql.unsafe(
			`UPDATE "${TABLE}" SET relation = relation - $3::text WHERE section_tipo = $1 AND section_id = $2`,
			[DESTINATION, id, MIRROR],
		);
		expect(await mirrorAt(DESTINATION, id), 'FLOOR: nothing mirrored before the replay').toEqual(
			[],
		);
		await replayPendingObligations(Math.max(situation.self, situation.pointer));
		expect(
			await mirrorAt(DESTINATION, id),
			'the replay did not recompute the moved record',
		).toContain(situation.r);
		expect(await taskById(situation.self)).toBeUndefined();
		expect(await taskById(situation.pointer)).toBeUndefined();
	}

	/**
	 * The in-flight fence's outcome: the pointer task drained the OLD address
	 * (nothing to recompute there), the carry moved it meanwhile — its settle
	 * left it, carried; the next replay recomputes the moved record. (The
	 * recompute task settled BEFORE the carry: its row is rightly gone.)
	 */
	async function expectFencedPointer(
		situation: { r: number; self: number; pointer: number },
		id: number,
	): Promise<void> {
		const pointer = await taskAddress(situation.pointer);
		expect(pointer, 'the in-flight settle deleted the carried task').toBeDefined();
		expect([pointer?.section_tipo, pointer?.tipo, pointer?.sid]).toEqual([
			'dd1604',
			REF_SECTION,
			situation.r,
		]);
		expect(
			(pointer?.payload.changes as { saved: { section_tipo: string; section_id: number }[] }[])[0]
				?.saved[0],
			'the task left in flight was not carried',
		).toMatchObject({ section_tipo: DESTINATION, section_id: id });
		expect(
			await taskById(situation.self),
			'FLOOR: the task settled before the carry',
		).toBeUndefined();
		// The move itself now discharges its rebase (W9 review3 S2-1), so the
		// destination's mirror may already list the referencer: PLANT the state a
		// lost drain leaves (the mirror emptied, raw) — only the CARRIED task's
		// replay can then recompute it.
		await sql.unsafe(
			`UPDATE "${TABLE}" SET relation = relation - $3::text WHERE section_tipo = $1 AND section_id = $2`,
			[DESTINATION, id, MIRROR],
		);
		expect(await mirrorAt(DESTINATION, id), 'FLOOR: nothing mirrored before the replay').toEqual(
			[],
		);
		await replayPendingObligations(situation.pointer);
		expect(
			await mirrorAt(DESTINATION, id),
			'the replay did not recompute the moved record',
		).toContain(situation.r);
		expect(await taskById(situation.pointer)).toBeUndefined();
	}

	/** Remove what a leg moved into the destination (records + TM tail). */
	async function removeMoved(id: number): Promise<void> {
		await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
			DESTINATION,
			id,
		]);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[DESTINATION, id],
		);
		await sweepFixtureTasks();
	}

	test('the store refuses a move of its own tipos', async () => {
		for (const move of [
			{ kind: 'tipo', oldTipo: 'dd1604', newTipo: 'zzot99' },
			{ kind: 'tipo', oldTipo: 'zzot98', newTipo: 'dd1609' },
			{ kind: 'section', oldTipo: 'dd1618', newTipo: 'zzot99', idOffset: 1 },
			{ kind: 'table', sectionTipo: 'dd1604', fromTable: PENDING_TASK_TABLE, toTable: TABLE },
		] as PendingTaskAddressMove[]) {
			await expect(carryPendingTaskAddresses(move, false), JSON.stringify(move)).rejects.toThrow(
				"the Pending tasks section's own tipos",
			);
		}
	});

	// C8 review round 2: the carry's id offset read `Number(id)` — a task or payload
	// address at null / '' / 0 became 0 + offset, i.e. the destination's newest live
	// record under the floored base. Only an id ≥ 1 is re-addressed; any other keeps its
	// WHOLE address (tipo included): the vacated old section, where it reaches nothing.
	test("a task or payload address whose id is not a record address ('', 0) is never carried; a null id follows the tipo unshifted", async () => {
		await sweepFixtureTasks();
		const r = await newRef();
		const now = new Date();
		const odd = ['', 0].map((id) => ({
			type: 'dd96',
			section_tipo: MOVED,
			section_id: id,
			from_component_tipo: INDEXER,
		}));
		const pointer = await insertPendingTask({
			kind: OBSERVER_OBLIGATION_KIND,
			target: { sectionTipo: REF_SECTION, sectionId: r },
			payload: {
				v: 2,
				verbatim: false,
				actor: USER_ID,
				now: now.toISOString(),
				langs: { applicationLang: 'lg-eng', dataLang: 'lg-eng' },
				group: `gate:${crypto.randomUUID()}`,
				target: { table: TABLE, sectionTipo: REF_SECTION, sectionId: r },
				changes: [{ tipo: INDEXER, saved: odd, removed: [], unchanged: false }],
				selfRecompute: [],
				origin: 'keys',
				written: [INDEXER],
			},
			actor: USER_ID,
			now,
		});
		planted.push(pointer);
		// …and a task whose OWN address (dd1609/dd1610) is the moved section at id 0
		const atZero = await insertPendingTask({
			kind: OBSERVER_OBLIGATION_KIND,
			target: { sectionTipo: MOVED, sectionId: 0 },
			payload: {
				v: 2,
				verbatim: false,
				actor: USER_ID,
				now: now.toISOString(),
				langs: { applicationLang: 'lg-eng', dataLang: 'lg-eng' },
				group: `gate:${crypto.randomUUID()}`,
				target: { table: TABLE, sectionTipo: REF_SECTION, sectionId: r },
				changes: [],
				selfRecompute: [MIRROR],
				origin: 'recompute',
				written: [],
			},
			actor: USER_ID,
			now,
		});
		planted.push(atZero);
		try {
			const before = [await taskAddress(pointer), await taskAddress(atZero)];
			expect(before[1]).toMatchObject({ tipo: MOVED, sid: 0 });
			const move = {
				kind: 'section',
				oldTipo: MOVED,
				newTipo: DESTINATION,
				idOffset: 5000,
			} as const;
			expect(await withTransaction(() => carryPendingTaskAddresses(move, true))).toBe(0);
			expect([await taskAddress(pointer), await taskAddress(atZero)]).toEqual(before);
			// the control: the same carry DOES re-address a movable id
			const moved = { ...odd[1], section_id: 7 };
			const nullId = { ...odd[1], section_id: null };
			const control = await insertPendingTask({
				kind: OBSERVER_OBLIGATION_KIND,
				target: { sectionTipo: REF_SECTION, sectionId: r },
				payload: {
					v: 2,
					verbatim: false,
					actor: USER_ID,
					now: now.toISOString(),
					langs: { applicationLang: 'lg-eng', dataLang: 'lg-eng' },
					group: `gate:${crypto.randomUUID()}`,
					target: { table: TABLE, sectionTipo: REF_SECTION, sectionId: r },
					changes: [{ tipo: INDEXER, saved: [moved, nullId], removed: [], unchanged: false }],
					selfRecompute: [],
					origin: 'keys',
					written: [INDEXER],
				},
				actor: USER_ID,
				now,
			});
			planted.push(control);
			// …and a task whose OWN id slot is null: the tipo follows, the slot is never written 0
			const atNull = await insertPendingTask({
				kind: OBSERVER_OBLIGATION_KIND,
				target: { sectionTipo: MOVED, sectionId: null as never },
				payload: {
					v: 2,
					verbatim: false,
					actor: USER_ID,
					now: now.toISOString(),
					langs: { applicationLang: 'lg-eng', dataLang: 'lg-eng' },
					group: `gate:${crypto.randomUUID()}`,
					target: { table: TABLE, sectionTipo: REF_SECTION, sectionId: r },
					changes: [],
					selfRecompute: [MIRROR],
					origin: 'recompute',
					written: [],
				},
				actor: USER_ID,
				now,
			});
			planted.push(atNull);
			expect(await taskAddress(atNull)).toMatchObject({ tipo: MOVED, sid: null });
			expect(await withTransaction(() => carryPendingTaskAddresses(move, true))).toBe(2);
			expect(await taskAddress(atNull)).toMatchObject({ tipo: DESTINATION, sid: null });
			const carried = (await taskAddress(control))?.payload.changes as {
				saved: { section_tipo: string; section_id: unknown }[];
			}[];
			expect(carried[0]?.saved[0]).toMatchObject({ section_tipo: DESTINATION, section_id: 5007 });
			// a null id names no record: the tipo follows, the id stays null (never 0 + offset)
			expect(carried[0]?.saved[1]).toMatchObject({ section_tipo: DESTINATION, section_id: null });
		} finally {
			await sweepFixtureTasks();
		}
	});

	test('the carry rides the transform transaction: a move that rolls back leaves every task where it was', async () => {
		const situation = await situationOnMoved();
		const before = {
			self: await taskAddress(situation.self),
			pointer: await taskAddress(situation.pointer),
		};
		const item = { old: MOVED, new: DESTINATION, type: 'section' };
		let carriedInside = false;
		try {
			await expect(
				withTransaction(async () => {
					await executeChangesInTipos([item], new TransformRecorder(false));
					carriedInside = (await taskAddress(situation.self))?.tipo === DESTINATION;
					throw new Error('zz: the transform failed after the carry');
				}),
			).rejects.toThrow('the transform failed after the carry');
			expect(carriedInside, 'FLOOR: the carry ran inside the transaction').toBe(true);
			expect(await recordCount(MOVED, situation.term), 'the record move rolled back').toBe(1);
			expect({
				self: await taskAddress(situation.self),
				pointer: await taskAddress(situation.pointer),
			}).toEqual(before);
		} finally {
			// the record stayed in zzot7: a later move_tld would carry it into the destination
			await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
				MOVED,
				situation.term,
			]);
			await sql.unsafe(
				'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
				[MOVED, situation.term],
			);
		}
	}, 120_000);

	test('move_tld zzot7 → zzot1: the record moved (floor), its tasks carried, the replay recomputes the new address', async () => {
		const situation = await situationOnMoved();
		const before = {
			self: await taskAddress(situation.self),
			pointer: await taskAddress(situation.pointer),
		};
		const item = { old: MOVED, new: DESTINATION, type: 'section' };
		// DRY RUN: the carry is reported, nothing is written
		const dry = new TransformRecorder(true);
		await executeChangesInTipos([item], dry);
		expect(
			dry.sample.some(
				(delta) =>
					delta.table === PENDING_TASK_TABLE &&
					/pending tasks carried \(\d+\)/.test(delta.detail ?? ''),
			),
			'the dry run did not report the carried tasks',
		).toBe(true);
		expect({
			self: await taskAddress(situation.self),
			pointer: await taskAddress(situation.pointer),
		}).toEqual(before);
		try {
			await withTransaction(() => executeChangesInTipos([item], new TransformRecorder(false)));
			expect(await recordCount(DESTINATION, situation.term), 'FLOOR: the record moved').toBe(1);
			expect(await recordCount(MOVED, situation.term)).toBe(0);
			await expectCarried(situation, situation.term);
			await expectReplayedAt(situation, situation.term);
		} finally {
			await removeMoved(situation.term);
		}
	}, 120_000);

	test('changes_in_locators zzot7 → zzot1 (id + base): its tasks carried to id + base, the replay recomputes that record', async () => {
		const situation = await situationOnMoved();
		const counter = (await sql.unsafe('SELECT value FROM matrix_counter WHERE tipo = $1', [
			DESTINATION,
		])) as {
			value: number;
		}[];
		const base = Number(counter[0]?.value ?? 0);
		expect(base, 'FLOOR: a real offset').toBeGreaterThan(0);
		const id = situation.term + base;
		const item = { old: MOVED, new: DESTINATION, type: 'section' };
		try {
			// DRY RUN: both tasks counted (the recompute OF it, the locator AT it), nothing written
			const before = await addressesOf(situation);
			const dry = new TransformRecorder(true);
			await executeChangesInLocators([item], dry);
			expect(carriedReport(dry), 'the dry run did not report the carried tasks').toEqual([
				'pending tasks carried (2)',
			]);
			expect(await addressesOf(situation), 'a DRY RUN wrote the tasks').toEqual(before);
			expect(await recordCount(MOVED, situation.term), 'a DRY RUN moved the record').toBe(1);
			await withTransaction(() =>
				executeChangesInLocators(
					[{ old: MOVED, new: DESTINATION, type: 'section' }],
					new TransformRecorder(false),
				),
			);
			expect(await recordCount(DESTINATION, id), 'FLOOR: the record moved, id + base').toBe(1);
			await expectCarried(situation, id);
			await expectReplayedAt(situation, id);
		} finally {
			await removeMoved(id);
		}
	}, 120_000);

	test("W9 review4 #2: changes_in_locators carries the Pending tasks FIRST — the move's own rebase obligation keeps removed=[OLD] (read before COMMIT)", async () => {
		const situation = await situationOnMoved();
		const counter = (await sql.unsafe('SELECT value FROM matrix_counter WHERE tipo = $1', [
			DESTINATION,
		])) as { value: number }[];
		const id = situation.term + Number(counter[0]?.value ?? 0);
		const oldLocator = {
			type: 'dd96',
			section_tipo: MOVED,
			section_id: situation.term,
			from_component_tipo: INDEXER,
		};
		// cleaned up on EVERY outcome (W9 review5 #5): a red assertion must not
		// leave the zzot7 record and its tasks for the next leg
		try {
			type Task = { tipo: string; sid: number; payload: Record<string, unknown> };
			let own: Task[] = [];
			const recorder = new TransformRecorder(false);
			await expect(
				withTransaction(async () => {
					await executeChangesInLocators(
						[{ old: MOVED, new: DESTINATION, type: 'section' }],
						recorder,
					);
					// the rows the move wrote ITSELF (not the two planted), inside its transaction
					own = (await sql.unsafe(
						`SELECT string->'dd1609'->0->>'value' AS tipo, (number->'dd1610'->0->>'value')::int AS sid,
						        misc->'dd1611'->0->'value' AS payload
						   FROM "${PENDING_TASK_TABLE}"
						  WHERE section_tipo = 'dd1604' AND NOT (section_id = ANY($1::int[]))
						    AND misc->'dd1611'->0->'value'->>'origin' = 'keys'
						    AND string->'dd1609'->0->>'value' IN ($2, $3)`,
						[[situation.self, situation.pointer], MOVED, REF_SECTION],
					)) as Task[];
					throw new Error('zz: rolled back — the leg only reads the uncommitted ledger');
				}),
			).rejects.toThrow('rolled back');
			// the real run carried exactly the two pre-existing tasks — never its own
			expect(carriedReport(recorder)).toEqual(['pending tasks carried (2)']);
			// (the death at the old address writes no row here — nothing observes the
			// term; the rebased referencer's keys row is what a late carry rewrites)
			const rebased = own.filter(
				(task) =>
					task.payload.origin === 'keys' && task.tipo === REF_SECTION && task.sid === situation.r,
			);
			expect(rebased, 'FLOOR: the rebased referencer wrote its obligation').toHaveLength(1);
			const change = (
				rebased[0]?.payload.changes as { tipo: string; removed: unknown[]; saved: unknown[] }[]
			).find((entry) => entry.tipo === INDEXER);
			expect(change?.removed, 'the rebase removal was re-addressed by the carry').toEqual([
				oldLocator,
			]);
			expect(change?.saved).toEqual([{ ...oldLocator, section_tipo: DESTINATION, section_id: id }]);
			// rolled back: the record and both planted tasks are where they were
			expect(await recordCount(MOVED, situation.term)).toBe(1);
		} finally {
			await removeLeftInMoved(situation.term);
		}
	}, 120_000);

	test('move_to_table zzot7 matrix_test → matrix_notes and back: the tasks about the section name the table it now lives in', async () => {
		const situation = await situationOnMoved();
		try {
			// DRY RUN: the task about the section counted, nothing written (the pointer's
			// locator names no table: a table move never touches it)
			const before = await addressesOf(situation);
			const dry = new TransformRecorder(true);
			await executeMoveToTable([TO_NOTES], dry);
			expect(dry.errors).toEqual([]);
			expect(carriedReport(dry), 'the dry run did not report the carried task').toEqual([
				'pending tasks carried (1)',
			]);
			expect(await addressesOf(situation), 'a DRY RUN wrote the tasks').toEqual(before);
			expect(await notesRows(), 'a DRY RUN moved the record').toBe(0);
			await withTransaction(() => executeMoveToTable([TO_NOTES], new TransformRecorder(false)));
			expect(await notesRows(), 'FLOOR: the record moved table').toBe(1);
			expect(await tableIn(situation.self)).toEqual({
				table: 'matrix_notes',
				sectionTipo: MOVED,
				sectionId: situation.term,
			});
			expect(await tableIn(situation.pointer), 'a task about a record of ANOTHER section').toEqual({
				table: TABLE,
				sectionTipo: REF_SECTION,
				sectionId: situation.r,
			});
			await withTransaction(() => executeMoveToTable([FROM_NOTES], new TransformRecorder(false)));
			expect(await recordCount(MOVED, situation.term), 'the record did not come back').toBe(1);
			expect((await tableIn(situation.self))?.table).toBe(TABLE);
		} finally {
			await removeLeftInMoved(situation.term);
		}
		expect(await notesRows(), 'a zzot7 row stranded in matrix_notes').toBe(0);
	}, 60_000);

	test('move_to_table is ONE transaction with its carry: a carry that fails rolls the record move back too', async () => {
		const situation = await situationOnMoved();
		// a second connection holds the task's row lock; the carry blocks on it and
		// is CANCELLED (pg_cancel_backend of the backend it blocks — identity, never
		// a sleep). Run BARE (no outer transaction): only the executor's own
		// transaction can keep the INSERT / DELETE and the carry together.
		let release: () => void = () => {};
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		let locked: () => void = () => {};
		const lockTaken = new Promise<void>((resolve) => {
			locked = resolve;
		});
		let holderPid = 0;
		const holder = withTransaction(async () => {
			const pid = (await sql.unsafe('SELECT pg_backend_pid() AS pid')) as { pid: number }[];
			holderPid = Number(pid[0]?.pid ?? 0);
			await sql.unsafe(
				`SELECT 1 FROM "${PENDING_TASK_TABLE}" WHERE section_tipo = 'dd1604' AND section_id = $1 FOR UPDATE`,
				[situation.self],
			);
			locked();
			await hold;
		});
		try {
			await lockTaken;
			const run = executeMoveToTable([TO_NOTES], new TransformRecorder(false));
			const settledRun = run.then(
				() => 'resolved',
				(error: unknown) => String(error),
			);
			const blocked = await blockedBy(holderPid, 15_000);
			expect(blocked, 'FLOOR: the carry never waited on the held task row').toBeGreaterThan(0);
			await sql.unsafe('SELECT pg_cancel_backend($1::int)', [String(blocked)]);
			expect(await settledRun).toContain('cancel');
			expect(await notesRows(), 'the record moved while its carry failed').toBe(0);
			expect(await recordCount(MOVED, situation.term), 'the record left its table').toBe(1);
			expect((await tableIn(situation.self))?.table, 'the task names a table').toBe(TABLE);
		} finally {
			release();
			await holder;
			await removeLeftInMoved(situation.term);
		}
	}, 60_000);

	test('a drain IN FLIGHT while move_tld carries its task: the settle is fenced — the task survives on the new address, the next replay recomputes it', async () => {
		const situation = await situationOnMoved();
		const item = { old: MOVED, new: DESTINATION, type: 'section' };
		try {
			const run = await carryDuringSettle(
				() => withTransaction(() => executeChangesInTipos([item], new TransformRecorder(false))),
				Math.max(situation.self, situation.pointer),
				situation.pointer,
			);
			expect(run.carried, 'FLOOR: the carry ran between the drain and its settle').toBe(true);
			expectFencedReport(run);
			expect(await recordCount(DESTINATION, situation.term), 'FLOOR: the record moved').toBe(1);
			await expectFencedPointer(situation, situation.term);
		} finally {
			await removeMoved(situation.term);
		}
	}, 120_000);

	test('a drain IN FLIGHT while changes_in_locators carries its task: fenced the same way (id + base)', async () => {
		const situation = await situationOnMoved();
		const counter = (await sql.unsafe('SELECT value FROM matrix_counter WHERE tipo = $1', [
			DESTINATION,
		])) as { value: number }[];
		const id = situation.term + Number(counter[0]?.value ?? 0);
		const item = { old: MOVED, new: DESTINATION, type: 'section' };
		try {
			const run = await carryDuringSettle(
				() => withTransaction(() => executeChangesInLocators([item], new TransformRecorder(false))),
				Math.max(situation.self, situation.pointer),
				situation.pointer,
			);
			expect(run.carried, 'FLOOR: the carry ran between the drain and its settle').toBe(true);
			expectFencedReport(run);
			expect(await recordCount(DESTINATION, id), 'FLOOR: the record moved, id + base').toBe(1);
			await expectFencedPointer(situation, id);
		} finally {
			await removeMoved(id);
		}
	}, 120_000);

	test('the settle WAITS for a carry in flight (FOR UPDATE): a carry still uncommitted on another connection is seen once it commits — never the stale payload with the delete queued behind its lock', async () => {
		await sweepFixtureTasks();
		const now = new Date();
		const id = await insertPendingTask({
			kind: OBSERVER_OBLIGATION_KIND,
			target: { sectionTipo: MOVED, sectionId: 424242 },
			payload: {
				v: 2,
				group: `gate:${crypto.randomUUID()}`,
				target: { table: TABLE, sectionTipo: MOVED, sectionId: 424242 },
				changes: [],
				selfRecompute: [MIRROR],
				verbatim: false,
				origin: 'recompute',
				written: [],
				actor: USER_ID,
				now: now.toISOString(),
				langs: { applicationLang: 'lg-eng', dataLang: 'lg-eng' },
			},
			actor: USER_ID,
			now,
		});
		planted.push(id);
		const startedFrom = (await taskAddress(id))?.payload;
		let release: () => void = () => {};
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		let carriedUncommitted: () => void = () => {};
		const carrying = new Promise<void>((resolve) => {
			carriedUncommitted = resolve;
		});
		let carrierPid = 0;
		const carrier = withTransaction(async () => {
			const pid = (await sql.unsafe('SELECT pg_backend_pid() AS pid')) as { pid: number }[];
			carrierPid = Number(pid[0]?.pid ?? 0);
			expect(
				await carryPendingTaskAddresses(
					{ kind: 'tipo', oldTipo: MOVED, newTipo: DESTINATION },
					true,
				),
				'FLOOR: the carry rewrote the task',
			).toBe(1);
			carriedUncommitted();
			await hold;
		});
		try {
			// the carrier's own failure (its FLOOR) ends the wait too — never a hang to the timeout
			await Promise.race([carrying, carrier]);
			const settle = store.settlePendingTask(id, startedFrom, 1, { kind: 'done' });
			const blocked = await blockedBy(carrierPid, 15_000);
			release();
			await carrier;
			expect(blocked, 'the settle did not wait on the carry holding the row').toBeGreaterThan(0);
			expect(await settle).toEqual({ result: 'carried' });
			const task = await taskAddress(id);
			expect([task?.section_tipo, task?.tipo], 'the carried task is gone').toEqual([
				'dd1604',
				DESTINATION,
			]);
		} finally {
			release();
			await carrier.catch(() => undefined);
			await sweepFixtureTasks();
		}
	}, 60_000);

	/**
	 * A REPLAY at its last attempt (attempts MAX - 1, claimed to MAX) carried in
	 * flight — its drain clean, or failing: either way the task is given its
	 * attempt back and left PENDING on the new address (never charged, never
	 * `failed`, never abandoned at the next boot); the next replay recomputes it.
	 */
	for (const failing of [false, true]) {
		test(`a replay at its LAST attempt carried in flight (${failing ? 'a FAILING drain' : 'a clean drain'}): attempt given back, pending on the new address, the next replay recomputes it`, async () => {
			const situation = await situationOnMoved();
			await deletePendingTask(situation.self);
			await markPendingTaskRunning(situation.pointer, PENDING_TASK_MAX_ATTEMPTS - 1, new Date());
			const item = { old: MOVED, new: DESTINATION, type: 'section' };
			// the failure is the REPLAYED task's drain only: the move's own obligations
			// (RCZ-128 — drained after its COMMIT, inside the carry) recompute for real
			let injecting = failing;
			const realRecompute = observers.recomputeMirrorAndHop;
			const spy = failing
				? spyOn(observers, 'recomputeMirrorAndHop').mockImplementation(async (...args) => {
						if (injecting) throw new Error('durable_obligation: injected recompute failure');
						return realRecompute(...args);
					})
				: null;
			try {
				let run: Awaited<ReturnType<typeof carryDuringSettle>>;
				const before = getCounters();
				try {
					run = await carryDuringSettle(
						() => {
							injecting = false;
							return withTransaction(() =>
								executeChangesInTipos([item], new TransformRecorder(false)),
							);
						},
						situation.pointer,
						situation.pointer,
					);
				} finally {
					spy?.mockRestore();
				}
				expect(run.carried, 'FLOOR: the carry ran between the drain and its settle').toBe(true);
				expectFencedReport(run);
				expect(run.outcome.failed, 'the stale drain was counted failed').toBe(0);
				const after = getCounters();
				for (const name of ['observers_obligation_failed', 'observers_obligation_abandoned'])
					expect((after[name] ?? 0) - (before[name] ?? 0), name).toBe(0);
				const task = await taskById(situation.pointer);
				expect(
					[task?.state, task?.attempts],
					'the carried task was charged for its old address',
				).toEqual(['pending', PENDING_TASK_MAX_ATTEMPTS - 1]);
				expect(
					(
						(await taskAddress(situation.pointer))?.payload.changes as {
							saved: { section_tipo: string }[];
						}[]
					)[0]?.saved[0]?.section_tipo,
				).toBe(DESTINATION);
				// The move itself now discharges its rename and rewrite (RCZ-128), so the
				// destination's mirror may already list the referencer: PLANT the state a
				// lost drain leaves (the mirror emptied, raw) — only the CARRIED task's
				// replay can then recompute it (the expectFencedPointer shape).
				await sql.unsafe(
					`UPDATE "${TABLE}" SET relation = relation - $3::text WHERE section_tipo = $1 AND section_id = $2`,
					[DESTINATION, situation.term, MIRROR],
				);
				expect(await mirrorAt(DESTINATION, situation.term), 'FLOOR: nothing mirrored yet').toEqual(
					[],
				);
				const next = await replayPendingObligations(situation.pointer);
				expect(next.failed, 'the carried task was abandoned').toBe(0);
				expect(await mirrorAt(DESTINATION, situation.term)).toContain(situation.r);
				expect(await taskById(situation.pointer)).toBeUndefined();
			} finally {
				await removeMoved(situation.term);
			}
		}, 120_000);
	}

	test('move_tld of a COMPONENT tipo: the payload VALUES naming it are rewritten, a KEY spelled like it is not (the raw walk never reached the table)', async () => {
		const OLD = 'zzot96';
		const NEW = 'zzot97';
		await sweepFixtureTasks();
		const record = await createSectionRecord(MOVED, USER_ID);
		// an ordinary record holding the component: the walk's floor
		await sql.unsafe(
			`UPDATE "${TABLE}" SET "string" = COALESCE("string", '{}'::jsonb) || $3::text::jsonb
			  WHERE section_tipo = $1 AND section_id = $2`,
			[
				MOVED,
				record,
				JSON.stringify({ [OLD]: [{ id: 1, lang: 'lg-nolan', value: 'a probe value' }] }),
			],
		);
		const now = new Date();
		const id = await insertPendingTask({
			kind: OBSERVER_OBLIGATION_KIND,
			target: { sectionTipo: MOVED, sectionId: record },
			payload: {
				v: 2,
				group: `gate:${crypto.randomUUID()}`,
				target: { table: TABLE, sectionTipo: MOVED, sectionId: record },
				changes: [{ tipo: OLD, saved: [], removed: [], unchanged: false }],
				selfRecompute: [OLD],
				verbatim: false,
				origin: 'keys',
				written: [OLD],
				actor: USER_ID,
				now: now.toISOString(),
				langs: { applicationLang: 'lg-eng', dataLang: 'lg-eng' },
				[OLD]: OLD,
			},
			actor: USER_ID,
			now,
		});
		planted.push(id);
		try {
			await withTransaction(() =>
				executeChangesInTipos(
					[{ old: OLD, new: NEW, type: 'component' }],
					new TransformRecorder(false),
				),
			);
			const keys = (await sql.unsafe(
				`SELECT "string" ? $3 AS old_key, "string" ? $4 AS new_key FROM "${TABLE}"
				  WHERE section_tipo = $1 AND section_id = $2`,
				[MOVED, record, OLD, NEW],
			)) as { old_key: boolean; new_key: boolean }[];
			expect(keys[0], 'FLOOR: the walk renamed the ordinary record').toEqual({
				old_key: false,
				new_key: true,
			});
			const task = await taskAddress(id);
			expect([task?.section_tipo, task?.tipo, task?.sid], 'the task left its address').toEqual([
				'dd1604',
				MOVED,
				record,
			]);
			const payload = task?.payload as Record<string, unknown>;
			expect(payload.written).toEqual([NEW]);
			expect(payload.selfRecompute).toEqual([NEW]);
			expect((payload.changes as { tipo: string }[])[0]?.tipo).toBe(NEW);
			// a KEY is never an address: the value under it moves, the key does not —
			// which a raw text walk over the table would have renamed too
			expect(payload[OLD], 'the value under the key').toBe(NEW);
			expect(payload[NEW], 'the KEY was renamed').toBeUndefined();
		} finally {
			await removeLeftInMoved(record);
			await sql.unsafe('DELETE FROM matrix_time_machine WHERE tipo = $1', [NEW]);
		}
	}, 60_000);

	test('THE ADDRESS LAW: every record address in a payload the ledger WRITES sits in a pair the carry moves', async () => {
		// a real payload, built by the ledger's own writer (a save, inside a
		// transaction that is rolled back — the row is read inside it)
		const r = await newRef();
		const payloads: unknown[] = [];
		const high = await pendingTaskHighWater();
		await expect(
			withTransaction(async () => {
				await saveIndexer(r, [T58]);
				const rows = (await sql.unsafe(
					`SELECT misc->'dd1611'->0->'value' AS payload FROM "${PENDING_TASK_TABLE}"
					  WHERE section_tipo = 'dd1604' AND section_id > $1`,
					[high],
				)) as { payload: unknown }[];
				payloads.push(...rows.map((row) => row.payload));
				throw new Error('zz: address census rollback');
			}),
		).rejects.toThrow('address census rollback');
		expect(payloads.length, 'FLOOR: the save wrote no task').toBeGreaterThan(0);
		const planted = { tipos: new Set([REF_SECTION, DESTINATION]), ids: new Set([r, T58]) };
		let seen = 0;
		for (const payload of payloads) {
			const census = addressCensus(payload, planted);
			seen += census.seen;
			expect(census.violations, 'an address outside the pairs the carry moves').toEqual([]);
		}
		expect(seen, 'FLOOR: the walk met the planted addresses').toBeGreaterThanOrEqual(4);
		// the checker is not vacuous: an address in another shape is named
		expect(
			addressCensus(
				{ target: { sectionTipo: REF_SECTION, sectionId: r }, other: { tipo: REF_SECTION, id: r } },
				planted,
			).violations,
		).toEqual(['.other.tipo', '.other.id']);
	}, 60_000);

	test('the locator sweep script refuses the guarded table (runtime), and still takes an ordinary one', async () => {
		const child = Bun.spawn(
			[
				process.execPath,
				join(import.meta.dir, '..', '..', 'scripts', 'migrate_section_id_locators.ts'),
				'--table',
				PENDING_TASK_TABLE,
				'--user',
				'1',
			],
			{ stdout: 'pipe', stderr: 'pipe', env: { ...process.env } },
		);
		const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
		expect(exitCode, stderr).toBe(1);
		expect(stderr).toContain(`table '${PENDING_TASK_TABLE}' is not in the sweep set`);
		const { parseArgs } = await import('../../scripts/migrate_section_id_locators.ts');
		expect(parseArgs(['--table', TABLE, '--user', '1']).tables, 'FLOOR').toEqual([TABLE]);
	}, 60_000);
});
