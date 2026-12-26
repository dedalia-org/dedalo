/**
 * GATE — A HUMAN-PRESSED MAINTENANCE DOOR WRITES AS THE PERSON WHO PRESSED IT
 * (RCY-070, RCY-071; the RCX-276 authoring rule on every maintenance write).
 *
 * The class: a maintenance widget action or a reconcile apply — started by an
 * operator — wrote records as the superuser (userId -1). The Time Machine row
 * and the modified stamp named root; the RCX-111 grant checks that judge the
 * ACTING principal were bypassed (resolvePrincipal(-1) passes everything).
 *
 *   A. export_hierarchy.sync_hierarchy_active_status — every deactivation save
 *      carries the pressing admin's id; no principal → internal.invariant, no
 *      save (driven through the injected registry read + save door).
 *  A2. the same handler on scratch hierarchy1 rows, REAL read + REAL save door:
 *      deactivated as the operator (TM row), People target exempt, in sync kept.
 *   B. database_info.rebuild_user_stats — the rebuild receives the pressing
 *      admin as the aggregate's author; no principal → refused, nothing rebuilt.
 *   C. reconcile apply with no actor → refused before any write, for every
 *      registered definition a non-root operator may apply, DERIVED from the
 *      registry (RDA-926: a hand list missed observer_mirrors); one that writes no
 *      curated record, or that the system applies too, is NAMED with its reason.
 *   D. CENSUS (the class, not the instance): no widget module and no
 *      ReconcileDefinition body names the superuser as a write ACTOR
 *      (`userId: -1|SUPERUSER_ID`, a trailing `-1|SUPERUSER_ID` call argument,
 *      `actorUserId: -1`) — nor through a module constant equal to -1, whatever
 *      its name and argument position (RDA-926: `SYSTEM_USER_ID`). A comparison (`userId === SUPERUSER_ID`, the root-only
 *      door checks) is not an actor. Exemptions are exact and must still match
 *      (a stale one is red too).
 *
 *   E. CENSUS of the CALLERS (review DE3): every definition whose apply refuses
 *      without an actor (its run calls requireReconcileActor) is called with
 *      one at every site — `<DEF>.run({…})` and `runReconcile('<name>', {…})`
 *      carry `actorUserId` (or a literal `apply: false`); a runReconcile with a
 *      computed name carries `actorUserId` or is a named exemption whose own
 *      invariant is asserted here (the scheduler applies only autoApply
 *      definitions; the post-restore plan holds these names dry). A caller that
 *      forgot the actor (ontology_recover's rebuild phase did) is red here, not
 *      at the operator's first --apply.
 *
 * The DB outcome of the reconcile door (the hierarchy apply judged and authored
 * as the operator) is gated in hierarchy_root_name_grant_native.test.ts (leg C).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	databaseInfoRebuildUserStats,
	type UserStatsDeps,
} from '../../src/core/area_maintenance/widgets/database_info.ts';
import type { ActiveHierarchyRow } from '../../src/core/area_maintenance/widgets/export_hierarchy.ts';
import {
	exportHierarchySyncActiveStatus,
	realSyncActiveStatusDeps,
} from '../../src/core/area_maintenance/widgets/export_hierarchy.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { registerAllReconciles } from '../../src/core/reconcile/catalog.ts';
import { POST_RESTORE_PLAN } from '../../src/core/reconcile/post_restore.ts';
import { applyPolicyOf } from '../../src/core/reconcile/registry.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const REPO = join(import.meta.dir, '..', '..');
/** A non-root global admin (the dd88 maintenance persona) — never the superuser. */
const OPERATOR: Principal = { userId: 938101, isGlobalAdmin: true, isDeveloper: false };

async function refusal(run: () => Promise<unknown>): Promise<DedaloError> {
	try {
		await run();
	} catch (error) {
		expect(error).toBeInstanceOf(DedaloError);
		return error as DedaloError;
	}
	throw new Error('expected a refusal, the call returned');
}

describe('A. export_hierarchy.sync_hierarchy_active_status is authored by the pressing admin', () => {
	const rows = [
		{ section_id: 7001, active_ts: '0', target: 'tst1' }, // out of sync → deactivated
		{ section_id: 7002, active_ts: '1', target: 'tst2' }, // in sync → untouched
	] as unknown as ActiveHierarchyRow[];
	function spy() {
		const saves: { sectionId: number; userId: number }[] = [];
		return {
			saves,
			deps: {
				rows: async () => rows,
				save: async (request: { sectionId: number; userId: number }) => {
					saves.push({ sectionId: request.sectionId, userId: request.userId });
					return { ok: true };
				},
			} as never,
		};
	}

	test('every save names the operator, never -1', async () => {
		const { saves, deps } = spy();
		const response = await exportHierarchySyncActiveStatus({}, OPERATOR, deps);
		expect(response.data).toBe(true);
		expect(saves).toEqual([{ sectionId: 7001, userId: OPERATOR.userId }]);
	});

	test('no principal → internal.invariant, nothing saved', async () => {
		const { saves, deps } = spy();
		const error = await refusal(() => exportHierarchySyncActiveStatus({}, undefined, deps));
		expect(error.code).toBe('internal.invariant');
		expect(saves).toEqual([]);
	});
});

/**
 * A2 — the DB OUTCOME (review c6f39883a2: the People row left A and the exemption
 * became pure-unit plus a spelling pin). The REAL registry read
 * and the REAL save door — the handler's own production binding
 * (realSyncActiveStatusDeps), its read narrowed to this leg's scratch rows, the
 * handler being whole-registry by design — on three
 * scratch hierarchy1 rows of the suite database: out of sync on a generic `zz`
 * target → DEACTIVATED, its TM row naming the operator; out of sync on the People
 * target → EXEMPT, byte-identical, no TM row; in sync → untouched. The People
 * target is the engine's own compiled constant (export_hierarchy.ts
 * shouldDeactivate), spelled through `seed()` so the install-TLD census does not
 * read it as a record this gate reads — no rsc record is read or written.
 */
describe('A2. sync_hierarchy_active_status on scratch registry rows (real read, real save door)', () => {
	const seed = (tld: string, id: number): string => `${tld}${id}`;
	const PEOPLE_TARGET = seed('rsc', 197);
	const ROWS = {
		outOfSync: { id: 944090, target: 'zzswa1', thesaurusActive: 2 },
		people: { id: 944091, target: PEOPLE_TARGET, thesaurusActive: 2 },
		inSync: { id: 944092, target: 'zzswb1', thesaurusActive: 1 },
	} as const;
	const IDS: number[] = Object.values(ROWS).map((row) => row.id);
	const radio = (tipo: string, value: number) => [
		{ id: 1, type: 'dd151', section_id: value, section_tipo: 'dd64', from_component_tipo: tipo },
	];
	let activitySince = 0;
	/** Set once the ids were found FREE: the sweep never removes rows this leg did not plant. */
	let planted = false;

	async function sweep(): Promise<void> {
		if (!planted) return;
		await assertTestDatabase('maintenance_write_actor_native: A2 sweep');
		const ids = IDS.join(',');
		await sql.unsafe(
			`DELETE FROM matrix_hierarchy_main WHERE section_tipo = 'hierarchy1'
			   AND section_id = ANY(string_to_array($1, ',')::int[])`,
			[ids],
		);
		await sql.unsafe(
			`DELETE FROM matrix_time_machine WHERE section_tipo = 'hierarchy1'
			   AND section_id = ANY(string_to_array($1, ',')::int[])`,
			[ids],
		);
		await sql.unsafe(
			`DELETE FROM matrix_activity WHERE section_tipo = 'dd542' AND section_id > $1
			   AND string->'dd546'->0->>'value' = 'hierarchy1'`,
			[activitySince],
		);
	}

	async function state(id: number): Promise<{ hierarchy4: string | null; tmRows: string[] }> {
		const row = (await sql.unsafe(
			`SELECT relation->'hierarchy4' AS h4 FROM matrix_hierarchy_main
			  WHERE section_tipo = 'hierarchy1' AND section_id = $1`,
			[id],
		)) as { h4: unknown }[];
		const tm = (await sql.unsafe(
			`SELECT user_id, tm_role FROM matrix_time_machine
			  WHERE section_tipo = 'hierarchy1' AND section_id = $1 AND tipo = 'hierarchy4'
			  ORDER BY id`,
			[id],
		)) as { user_id: string; tm_role: number | null }[];
		return {
			hierarchy4: row[0]?.h4 === undefined ? null : JSON.stringify(row[0].h4),
			// every TM row of the save (the hidden before-row, tm_role 1, included): author/role
			tmRows: tm.map((r) => `${r.user_id}/${r.tm_role ?? 'visible'}`),
		};
	}

	beforeAll(async () => {
		await assertTestDatabase('maintenance_write_actor_native: A2 seed');
		activitySince =
			(
				(await sql`SELECT COALESCE(MAX(section_id), 0)::int AS max FROM matrix_activity`) as {
					max: number;
				}[]
			)[0]?.max ?? 0;
		const taken = (await sql.unsafe(
			`SELECT section_id FROM matrix_hierarchy_main WHERE section_tipo = 'hierarchy1'
			   AND section_id = ANY(string_to_array($1, ',')::int[])`,
			[IDS.join(',')],
		)) as unknown[];
		// never overwrite a registry row this leg did not plant
		if (taken.length > 0) throw new Error(`A2: hierarchy1 ${IDS.join('/')} already hold records`);
		planted = true;
		for (const row of Object.values(ROWS)) {
			await sql.unsafe(
				`INSERT INTO matrix_hierarchy_main (section_id, section_tipo, string, relation)
				 VALUES ($1, 'hierarchy1', $2::text::jsonb, $3::text::jsonb)`,
				[
					row.id,
					encodeForJsonb({ hierarchy53: [{ id: 1, lang: 'lg-nolan', value: row.target }] }),
					encodeForJsonb({
						hierarchy4: radio('hierarchy4', 1),
						hierarchy125: radio('hierarchy125', row.thesaurusActive),
					}),
				],
			);
		}
	}, 30000);

	afterAll(sweep, 30000);

	test('out of sync → deactivated AS the operator; People → exempt, untouched; in sync → untouched', async () => {
		const before = {
			people: await state(ROWS.people.id),
			inSync: await state(ROWS.inSync.id),
		};
		// the handler's OWN production binding (read + save door), narrowed to the planted
		// rows only — the planted rows ARE read by it, with the shapes the decision sees
		const real = await realSyncActiveStatusDeps();
		const read = (await real.rows()).filter((row) => IDS.includes(Number(row.section_id)));
		expect(read.map((row) => [Number(row.section_id), row.active_ts, row.target])).toEqual([
			[ROWS.outOfSync.id, '2', ROWS.outOfSync.target],
			[ROWS.people.id, '2', PEOPLE_TARGET],
			[ROWS.inSync.id, '1', ROWS.inSync.target],
		]);
		const response = await exportHierarchySyncActiveStatus({}, OPERATOR, {
			rows: async () => read,
			save: real.save,
		});
		expect(response.data).toBe(true);
		const deactivated = await state(ROWS.outOfSync.id);
		expect(deactivated.hierarchy4).toBe(JSON.stringify(radio('hierarchy4', 2)));
		// the VISIBLE history row names the operator; no TM row of the save names anyone else
		expect(deactivated.tmRows).toContain(`${OPERATOR.userId}/visible`);
		expect(deactivated.tmRows.filter((r) => !r.startsWith(`${OPERATOR.userId}/`))).toEqual([]);
		expect(await state(ROWS.people.id)).toEqual({ ...before.people, tmRows: [] });
		expect(await state(ROWS.inSync.id)).toEqual({ ...before.inSync, tmRows: [] });
	}, 60000);
});

describe('B. database_info.rebuild_user_stats is authored by the pressing admin', () => {
	function spy() {
		const calls: { userId: number; actor: number }[] = [];
		const deps = {
			rebuildUserActivityStats: async (userId: number, actor: number) => {
				calls.push({ userId, actor });
				return { ok: true, value: [], msg: 'OK', errors: [] };
			},
		} as unknown as UserStatsDeps;
		return { calls, deps };
	}

	test('the rebuild receives the operator as the author', async () => {
		const { calls, deps } = spy();
		await databaseInfoRebuildUserStats({ users: [938001] }, OPERATOR, deps);
		expect(calls).toEqual([{ userId: 938001, actor: OPERATOR.userId }]);
	});

	test('no principal → internal.invariant, nothing rebuilt', async () => {
		const { calls, deps } = spy();
		const error = await refusal(() =>
			databaseInfoRebuildUserStats({ users: [938001] }, undefined, deps),
		);
		expect(error.code).toBe('internal.invariant');
		expect(calls).toEqual([]);
	});
});

/**
 * Operator-applicable definitions (policy 'admin') that need no actor, each with why.
 * Everything else a non-root operator may apply must refuse an apply without one.
 */
const NO_ACTOR_NEEDED: Readonly<Record<string, string>> = {
	counters_media: 'raises section counters; writes no record',
	files_info: 'rewrites the files_info index of a media item; no history row, no modified stamp',
	media_index: 'rebuilds the pub/ marker files; writes no record',
	rag_index: 'queues vector index events; writes no record',
	public_tier: 'the publication copy, not the curated record',
	publication_probe: 'records the last verdict of a host probe; writes no record',
	ontology_identifiers: 'the system applies it too: applyActorOrSystem names the person or -1',
	ontology_machine_names:
		'boot autoApply: the system converts, an operator is named (ontology_reconcile_actor_native M/S)',
};

const OPERATOR_APPLICABLE = (await registerAllReconciles()).filter(
	(definition) => applyPolicyOf(definition) === 'admin',
);
const OPERATOR_WRITERS = OPERATOR_APPLICABLE.filter(
	(definition) => NO_ACTOR_NEEDED[definition.name] === undefined,
);

describe('C. an operator-only writing reconcile refuses an apply with no actor', () => {
	test('the writers are derived: every operator-applicable definition is one, or is named', () => {
		const names = OPERATOR_APPLICABLE.map((definition) => definition.name);
		expect(OPERATOR_WRITERS.map((definition) => definition.name).sort()).toEqual([
			'hierarchy',
			'observer_mirrors',
			'ontology',
			'portal_declared_order',
			'wiped_filter_projects',
		]);
		expect(Object.keys(NO_ACTOR_NEEDED).filter((name) => !names.includes(name))).toEqual([]);
	});

	for (const definition of OPERATOR_WRITERS) {
		test(`${definition.name}: apply without actorUserId → internal.invariant`, async () => {
			// An unresolvable scope: a refusal that came AFTER the work would still be a
			// write as the superuser — the refusal must come first, so no row is read.
			const error = await refusal(() =>
				definition.run({ apply: true, scope: ['zz_no_such_scope_9'] }),
			);
			expect(error.code).toBe('internal.invariant');
			expect(error.message).toContain('without an actor');
		});
	}
});

/* ------------------------------------------------------------------ census */

/** A literal superuser used as a write ACTOR (not compared against). */
const ACTOR_PATTERNS: readonly RegExp[] = [
	/\b(?:userId|actorUserId|actor)\s*:\s*(?:-1|SUPERUSER_ID)\b/,
];

/** A literal superuser as a call's LAST argument — `-1` or SUPERUSER_ID before `)`. */
const SUPERUSER_ARGUMENT = /,\s*(-1|SUPERUSER_ID)\s*\)/g;

/**
 * Callees whose `-1` argument is an OFFSET, never an actor: pure arithmetic that
 * returns a value and writes nothing. The census asks whether the superuser reaches a
 * write, so `addDays(today, -1)` is no hit — counting it reads the spelling, not the
 * outcome. Named, a reason each; SUPERUSER_ID is an actor whatever the callee.
 */
const OFFSET_CALLEES: Readonly<Record<string, string>> = {
	addDays:
		'user_stats.ts calendar arithmetic: a `YYYY-MM-DD` day key shifted by whole days — returns a string, writes nothing',
};

/** The name called by the call whose closing `)` is at `close` in `line`, or null. */
function calleeAt(line: string, close: number): string | null {
	let depth = 0;
	for (let index = close; index >= 0; index--) {
		if (line[index] === ')') depth += 1;
		else if (line[index] === '(' && --depth === 0) {
			return /([A-Za-z_$][\w$]*)\s*$/.exec(line.slice(0, index))?.[1] ?? null;
		}
	}
	return null;
}

/** Whether a line hands a literal superuser to a call as an ACTOR (an offset callee's `-1` is not one). */
function passesSuperuserArgument(line: string): boolean {
	for (const match of line.matchAll(SUPERUSER_ARGUMENT)) {
		if (match[1] === 'SUPERUSER_ID') return true;
		const callee = calleeAt(line, match.index + match[0].length - 1);
		if (callee === null || OFFSET_CALLEES[callee] === undefined) return true;
	}
	return false;
}

/** Module constants of a file equal to the superuser id, whatever they are called. */
function superuserAliases(text: string): string[] {
	const declared = /^(?:export )?const (\w+)(?:: \w+)? = (?:-1|SUPERUSER_ID);/gm;
	return [...text.matchAll(declared)].map((match) => match[1] as string);
}

/**
 * Whether a line hands one of `names` on as a WHOLE value: a call argument in any
 * position (alone on its line included) or a property. A comparison is neither.
 */
function handsOn(line: string, names: readonly string[]): boolean {
	return names.some((name) => new RegExp(`(?:^|[(,:]\\s*)${name}\\s*(?:[,)}]|$)`).test(line));
}

/**
 * Exact exemptions: `file` + the trimmed line. Each must still match (shrink-only).
 * make_backup's `userId: -1` stamps a backup FILE NAME (backupFileName), it writes
 * no record.
 */
const EXEMPT: readonly { file: string; line: string; reason: string }[] = [
	{
		file: 'src/core/area_maintenance/widgets/make_backup.ts',
		line: 'userId: -1,',
		reason: 'the backup FILE NAME stamp of backupFileName — no record is written with it',
	},
	{
		file: 'src/core/ontology/machine_name_reconcile.ts',
		line: 'userId: SUPERUSER_ID,',
		reason:
			'CONVERTER_PRINCIPAL — the SYSTEM run (boot autoApply, no person pressed it); an operator apply resolves its own actor (gated by ontology_reconcile_actor_native M/S)',
	},
	{
		file: 'src/core/ontology/machine_name_reconcile.ts',
		line: '{ actor: SUPERUSER_ID },',
		reason:
			'the package IMPORT rewrite (persistImportedUnit) — the import door, no reconcile apply',
	},
	{
		file: 'src/core/media/rich_text_image_reconcile.ts',
		line: 'userId: RECONCILE_USER_ID,',
		reason: 'applyRootOnly: the superuser is the only principal that may apply it',
	},
	{
		file: 'src/core/relations/declared_order_reconcile.ts',
		line: 'actorUserId: SUPERUSER_ID,',
		reason:
			'runScopedSweep — the ontology-change SYSTEM sweep (a consequence of a committed ontology write no operator pressed); the operator apply names its own actor (RCZ-061, gated in portal_order_native)',
	},
	{
		file: 'src/core/area_maintenance/user_stats.ts',
		line: "await saveUserActivity(totals, userId, 'day', year, month, dayNum, SUPERUSER_ID);",
		reason: 'the incremental fill (saveDayUnlessPresent) — no human door presses it',
	},
];

/**
 * The helpers a reconcile apply / a widget write flows THROUGH (review DE0/DE7): the
 * census reads their whole text, so a helper reverted to a literal superuser actor, or a
 * rebuild called without its actor (`rebuildOntology(tld)` = the -1 default), is red.
 */
const APPLY_HELPERS: readonly string[] = [
	'src/core/ontology/identifier_grammar.ts',
	'src/core/ontology/machine_name_reconcile.ts',
	'src/core/area_maintenance/user_stats.ts',
];

/**
 * A rebuild as the superuser: without its actor argument (its default is -1), or with a
 * literal superuser actor before more arguments (`rebuildOntology(tld, -1, {…})`).
 */
const ACTORLESS_REBUILD = /\brebuildOntology\(\s*\w+\s*(?:\)|,\s*(?:-1|SUPERUSER_ID)\b)/;

function actorLines(file: string, text: string): { file: string; line: string }[] {
	const aliases = superuserAliases(text);
	return text
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => !line.startsWith('//') && !line.startsWith('*'))
		.filter(
			(line) =>
				ACTOR_PATTERNS.some((pattern) => pattern.test(line)) ||
				handsOn(line, aliases) ||
				passesSuperuserArgument(line) ||
				ACTORLESS_REBUILD.test(line),
		)
		.map((line) => ({ file, line }));
}

/** The text of every `…: ReconcileDefinition = { … };` object literal in a file. */
function reconcileBodies(text: string): string[] {
	const bodies: string[] = [];
	for (const match of text.matchAll(/ReconcileDefinition = \{/g)) {
		const end = text.indexOf('\n};', match.index);
		bodies.push(text.slice(match.index, end === -1 ? undefined : end));
	}
	return bodies;
}

function walk(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return walk(path);
		return entry.name.endsWith('.ts') ? [path] : [];
	});
}

/**
 * Every file a ReconcileDefinition declares in its `sources` (RCZ-061): a definition
 * whose run DELEGATES to an in-file helper (wiped_filter_projects, portal_declared_order
 * wrote as -1 there, unseen by a body-only scan) is read whole — the helpers are DERIVED
 * from the definitions, not a hand list a new one can miss.
 */
function definitionSources(): string[] {
	const files = new Set<string>();
	for (const path of walk(join(REPO, 'src'))) {
		for (const body of reconcileBodies(readFileSync(path, 'utf8'))) {
			const list = /\bsources:\s*\[([^\]]*)\]/.exec(body)?.[1] ?? '';
			for (const entry of list.matchAll(/'([^']+\.ts)'/g)) files.add(entry[1] as string);
		}
	}
	return [...files].sort();
}

function censusHits(): { file: string; line: string }[] {
	const hits: { file: string; line: string }[] = [];
	const widgets = join(REPO, 'src/core/area_maintenance/widgets');
	for (const path of walk(widgets)) {
		hits.push(...actorLines(path.slice(REPO.length + 1), readFileSync(path, 'utf8')));
	}
	for (const file of new Set([...APPLY_HELPERS, ...definitionSources()])) {
		hits.push(...actorLines(file, readFileSync(join(REPO, file), 'utf8')));
	}
	for (const path of walk(join(REPO, 'src'))) {
		const text = readFileSync(path, 'utf8');
		for (const body of reconcileBodies(text)) {
			hits.push(...actorLines(path.slice(REPO.length + 1), body));
		}
	}
	return hits;
}

describe('D. census — no human-pressed maintenance door names the superuser as an actor', () => {
	const hits = censusHits();
	const isExempt = (hit: { file: string; line: string }) =>
		EXEMPT.some((entry) => entry.file === hit.file && entry.line === hit.line);

	test('the census reads the doors (non-vacuous)', () => {
		expect(walk(join(REPO, 'src/core/area_maintenance/widgets')).length).toBeGreaterThan(20);
		// the definitions' own sources are read whole — the two RCZ-061 writers among them
		const sources = definitionSources();
		expect(sources.length).toBeGreaterThan(10);
		expect(sources).toContain('src/core/section/record/wiped_filter_reconcile.ts');
		expect(sources).toContain('src/core/relations/declared_order_reconcile.ts');
		const definitions = walk(join(REPO, 'src')).filter(
			(path) => reconcileBodies(readFileSync(path, 'utf8')).length > 0,
		);
		expect(definitions.length).toBeGreaterThan(10);
	});

	test('no unexempted superuser actor', () => {
		expect(hits.filter((hit) => !isExempt(hit))).toEqual([]);
	});

	test("the argument matcher: an offset callee's -1 is no actor; every other literal superuser argument is", () => {
		// planted controls — the matcher decides by the CALL, not by the spelling `, -1)`
		expect(passesSuperuserArgument('if (lastDay >= addDays(today, -1)) return null;')).toBe(false);
		expect(passesSuperuserArgument('await saveDay(totals, userId, -1);')).toBe(true);
		expect(passesSuperuserArgument('await saveDay(addDays(day, -1), -1);')).toBe(true);
		expect(passesSuperuserArgument('await saveDay(addDays(day, -1), SUPERUSER_ID);')).toBe(true);
		expect(passesSuperuserArgument('const day = addDays(today, SUPERUSER_ID);')).toBe(true);
		// every offset callee is a real function of src/ — a stale name waives nothing
		const sources = walk(join(REPO, 'src')).map((path) => readFileSync(path, 'utf8'));
		for (const callee of Object.keys(OFFSET_CALLEES)) {
			expect(sources.some((text) => new RegExp(`function ${callee}\\(`).test(text))).toBe(true);
		}
	});

	test('the alias matcher: a constant equal to -1 is an actor in any argument position, compared it is not', () => {
		const planted =
			'const SYSTEM_USER_ID = -1;\nconst LIMIT = 10;\nexport const ROOT: number = SUPERUSER_ID;';
		const aliases = superuserAliases(planted);
		expect(aliases).toEqual(['SYSTEM_USER_ID', 'ROOT']);
		for (const line of [
			'SYSTEM_USER_ID,',
			'await run(tipo, ROOT, now);',
			'userId: ROOT,',
			'f(ROOT)',
		])
			expect(handsOn(line, aliases), line).toBe(true);
		for (const line of ['if (userId === ROOT) return;', 'f(LIMIT, NOT_ROOT)', 'ROOT !== id'])
			expect(handsOn(line, aliases), line).toBe(false);
	});

	test('every exemption still matches (shrink-only)', () => {
		for (const entry of EXEMPT) {
			expect(hits.some((hit) => hit.file === entry.file && hit.line === entry.line)).toBe(true);
		}
	});
});

/* ------------------------------------------------------- census of callers */

/** The argument text of the call whose `(` is at `open` (balanced parens). */
function callArguments(text: string, open: number): string {
	let depth = 0;
	for (let index = open; index < text.length; index++) {
		if (text[index] === '(') depth++;
		else if (text[index] === ')' && --depth === 0) return text.slice(open + 1, index);
	}
	return text.slice(open + 1);
}

/**
 * The text of the function a definition's `run:` NAMES (`run: runX,` → `function runX(…) {…}`
 * in the same file), or '' for an inline run (its text is in the body already).
 */
function namedRunText(text: string, body: string): string {
	const named = /\brun:\s*(\w+)\s*,/.exec(body)?.[1];
	if (named === undefined) return '';
	const start = text.search(new RegExp(`function ${named}\\(`));
	if (start === -1) return '';
	const end = text.indexOf('\n}', start);
	return text.slice(start, end === -1 ? undefined : end);
}

/**
 * Every operator-only definition: `{ constName, name }` of the definitions whose run —
 * inline in the body, or the function `run:` names (RCZ-061: wiped_filter_projects,
 * portal_declared_order) — calls requireReconcileActor. The name is a literal or a
 * constant resolved to its value.
 */
function actorRequiringDefinitions(): { constName: string; name: string }[] {
	const found: { constName: string; name: string }[] = [];
	for (const path of walk(join(REPO, 'src'))) {
		const text = readFileSync(path, 'utf8');
		for (const match of text.matchAll(/export const (\w+): ReconcileDefinition = \{/g)) {
			const end = text.indexOf('\n};', match.index);
			const body = text.slice(match.index, end === -1 ? undefined : end);
			if (!`${body}\n${namedRunText(text, body)}`.includes('requireReconcileActor(')) continue;
			const literal = /\bname:\s*'([^']+)'/.exec(body)?.[1];
			const constant = /\bname:\s*([A-Z][A-Z0-9_]*)\s*,/.exec(body)?.[1];
			const name = literal ?? (constant === undefined ? null : constantValue(constant));
			if (name !== null && name !== undefined) found.push({ constName: match[1] as string, name });
		}
	}
	return found;
}

/** runReconcile sites with a COMPUTED name, each exempt for a reason asserted below. */
const COMPUTED_NAME_EXEMPT: Record<string, string> = {
	'src/core/reconcile/scheduler.ts':
		'applies only a definition with autoApply — no actor-requiring definition has one (asserted)',
	'src/core/reconcile/post_restore.ts':
		'the plan holds every actor-requiring definition dry (apply: false, asserted)',
};

/** `args` with its comments blanked (a commented-out actor is no actor). */
function withoutComments(args: string): string {
	return args.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

/**
 * Does a call's option literal NAME an actor — `actorUserId: <expr>` with an expression
 * that is not `undefined`? A bare spelling (a comment, `actorUserId: undefined`, a
 * shorthand that may be undefined) is not one (review R2-5).
 */
function namesActor(args: string): boolean {
	return /\bactorUserId\s*:\s*(?!undefined\b)[\w.(]/.test(withoutComments(args));
}

interface RunReconcileSite {
	file: string;
	args: string;
}

/**
 * Every call of the REGISTRY's runReconcile in `sources`: a file binds it by a static
 * import (any shape, multi-line) or a dynamic `import('…/registry.ts')` destructure of
 * the reconcile registry. files_info_persist's own local runReconcile binds neither.
 */
function registryRunReconcileSites(sources: readonly string[]): RunReconcileSite[] {
	const binds =
		/import\s*\{[^}]*\brunReconcile\b[^}]*\}\s*from\s*'[^']*reconcile\/registry\.ts'|import\s*\{[^}]*\brunReconcile\b[^}]*\}\s*from\s*'\.\/registry\.ts'|\{[^}]*\brunReconcile\b[^}]*\}\s*=\s*await\s+import\(\s*'[^']*registry\.ts'\s*\)/;
	const sites: RunReconcileSite[] = [];
	for (const path of sources) {
		const text = readFileSync(path, 'utf8');
		if (!binds.test(text)) continue;
		const file = path.slice(REPO.length + 1);
		for (const match of text.matchAll(/(?<![\w.])runReconcile\(/g)) {
			const before = text.slice(Math.max(0, (match.index as number) - 16), match.index);
			if (/function\s+$/.test(before)) continue;
			sites.push({
				file,
				args: callArguments(text, (match.index as number) + match[0].length - 1),
			});
		}
	}
	return sites;
}

/** The string a `const NAME = '<value>'` declares anywhere under src/ (null when none). */
function constantValue(name: string): string | null {
	for (const path of walk(join(REPO, 'src'))) {
		const found = new RegExp(`\\bconst ${name}\\s*(?::[^=]+)?=\\s*'([^']+)'`).exec(
			readFileSync(path, 'utf8'),
		);
		if (found !== null) return found[1] as string;
	}
	return null;
}

/**
 * One site's verdict: its first argument resolved (a literal, or a constant resolved to
 * its value); an actor-requiring name must name the actor; a computed name must name it
 * or be an exemption (COMPUTED_NAME_EXEMPT, invariants asserted below).
 */
function classifySite(
	site: RunReconcileSite,
	definitions: readonly { constName: string; name: string }[],
): string {
	const first = withoutComments(site.args).trim();
	const literal = /^'([^']+)'/.exec(first)?.[1];
	const constant = /^([A-Z][A-Z0-9_]*)\s*,/.exec(first)?.[1];
	const resolved = literal ?? (constant === undefined ? undefined : constantValue(constant));
	if (constant !== undefined && resolved === null) return `UNRESOLVED constant ${constant}`;
	if (resolved !== undefined && resolved !== null) {
		const requiring = definitions.some((definition) => definition.name === resolved);
		if (!requiring) return `other definition (${resolved})`;
		return namesActor(site.args) ? 'actor-requiring, actor named' : 'actor-requiring, NO ACTOR';
	}
	if (namesActor(site.args)) return 'computed name, actor named';
	return COMPUTED_NAME_EXEMPT[site.file] !== undefined
		? 'computed name, exempt'
		: 'computed name, NO ACTOR';
}

describe('E. census — every caller of an actor-requiring reconcile names the actor', () => {
	const definitions = actorRequiringDefinitions();
	const sources = [
		...walk(join(REPO, 'src')),
		...walk(join(REPO, 'scripts')),
		...walk(join(REPO, 'tools')),
	];

	test('the census sees the operator-only definitions (non-vacuous)', () => {
		expect(definitions.map((definition) => definition.name).sort()).toEqual([
			'hierarchy',
			'observer_mirrors',
			'ontology',
			'portal_declared_order',
			'wiped_filter_projects',
		]);
	});

	test('direct `.run(` and literal runReconcile calls carry actorUserId', () => {
		const missing: string[] = [];
		let seen = 0;
		for (const path of sources) {
			const text = readFileSync(path, 'utf8');
			const file = path.slice(REPO.length + 1);
			for (const { constName, name } of definitions) {
				const patterns = [
					new RegExp(`\\b${constName}\\.run\\(`, 'g'),
					new RegExp(`runReconcile\\(\\s*'${name}'`, 'g'),
				];
				for (const pattern of patterns) {
					for (const match of text.matchAll(pattern)) {
						seen++;
						const args = callArguments(text, (match.index as number) + match[0].indexOf('('));
						if (!namesActor(args) && !/apply:\s*false/.test(args))
							missing.push(`${file}: ${match[0]}`);
					}
				}
			}
		}
		expect(seen).toBeGreaterThan(0);
		expect(missing).toEqual([]);
	});

	test('every registry runReconcile site is classified, and the census sees exactly those sites', () => {
		const sites = registryRunReconcileSites(sources);
		const verdicts = sites.map((site) => `${site.file}: ${classifySite(site, definitions)}`);
		// FLOOR, EXACT (review R2-5): a dynamic import, a registry rename or a new door
		// changes this list — it never silently empties it.
		expect(verdicts.sort()).toEqual([
			'scripts/reconcile.ts: computed name, actor named',
			'src/core/area_maintenance/widgets/publication_hosts.ts: other definition (media_copy)',
			'src/core/area_maintenance/widgets/reconcile_status.ts: computed name, actor named',
			'src/core/reconcile/post_restore.ts: computed name, exempt',
			'src/core/reconcile/scheduler.ts: computed name, exempt',
			'src/core/relations/declared_order_reconcile.ts: actor-requiring, actor named',
		]);
	});

	test('the actor test is a real argument, not a spelling (planted controls)', () => {
		expect(namesActor('{ apply, actorUserId: principal.userId }')).toBe(true);
		expect(namesActor('{ apply, actorUserId: undefined }')).toBe(false);
		expect(namesActor('{ apply /* actorUserId: x */ }')).toBe(false);
		expect(namesActor('{ apply, // actorUserId: x\n }')).toBe(false);
		expect(namesActor('{ apply, actorUserId }')).toBe(false);
	});

	test("the exemptions' own invariants hold", () => {
		for (const definition of OPERATOR_WRITERS) {
			expect(definition.autoApply).toBeUndefined();
		}
		for (const { name } of definitions) {
			const step = POST_RESTORE_PLAN.find((entry) => entry.name === name);
			expect(step?.apply).toBe(false);
		}
	});
});
