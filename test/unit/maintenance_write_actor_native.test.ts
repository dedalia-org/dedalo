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
 *   B. database_info.rebuild_user_stats — the rebuild receives the pressing
 *      admin as the aggregate's author; no principal → refused, nothing rebuilt.
 *   C. reconcile apply with no actor → refused before any write, for every
 *      operator-only definition that writes (hierarchy, ontology).
 *   D. CENSUS (the class, not the instance): no widget module and no
 *      ReconcileDefinition body names the superuser as a write ACTOR
 *      (`userId: -1|SUPERUSER_ID`, a trailing `-1|SUPERUSER_ID` call argument,
 *      `actorUserId: -1`). A comparison (`userId === SUPERUSER_ID`, the root-only
 *      door checks) is not an actor. Exemptions are exact and must still match
 *      (a stale one is red too).
 *
 * The DB outcome of the reconcile door (the hierarchy apply judged and authored
 * as the operator) is gated in hierarchy_root_name_grant_native.test.ts (leg C).
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	databaseInfoRebuildUserStats,
	type UserStatsDeps,
} from '../../src/core/area_maintenance/widgets/database_info.ts';
import type { ActiveHierarchyRow } from '../../src/core/area_maintenance/widgets/export_hierarchy.ts';
import { exportHierarchySyncActiveStatus } from '../../src/core/area_maintenance/widgets/export_hierarchy.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { HIERARCHY_RECONCILE } from '../../src/core/ontology/hierarchy_state.ts';
import { ONTOLOGY_RECONCILE } from '../../src/core/ontology/ontology_state.ts';
import type { Principal } from '../../src/core/security/permissions.ts';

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
		{ section_id: 7001, active_ts: '0', target: 'zz1' }, // out of sync → deactivated
		{ section_id: 7002, active_ts: '1', target: 'zz2' }, // in sync → untouched
		{ section_id: 7003, active_ts: null, target: 'rsc197' }, // People → exempt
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

describe('C. an operator-only writing reconcile refuses an apply with no actor', () => {
	for (const definition of [HIERARCHY_RECONCILE, ONTOLOGY_RECONCILE]) {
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
	/,\s*(?:-1|SUPERUSER_ID)\s*\)/,
];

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
];

function actorLines(file: string, text: string): { file: string; line: string }[] {
	return text
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => !line.startsWith('//') && !line.startsWith('*'))
		.filter((line) => ACTOR_PATTERNS.some((pattern) => pattern.test(line)))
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

function censusHits(): { file: string; line: string }[] {
	const hits: { file: string; line: string }[] = [];
	const widgets = join(REPO, 'src/core/area_maintenance/widgets');
	for (const path of walk(widgets)) {
		hits.push(...actorLines(path.slice(REPO.length + 1), readFileSync(path, 'utf8')));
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
		const definitions = walk(join(REPO, 'src')).filter(
			(path) => reconcileBodies(readFileSync(path, 'utf8')).length > 0,
		);
		expect(definitions.length).toBeGreaterThan(10);
	});

	test('no unexempted superuser actor', () => {
		expect(hits.filter((hit) => !isExempt(hit))).toEqual([]);
	});

	test('every exemption still matches (shrink-only)', () => {
		for (const entry of EXEMPT) {
			expect(hits.some((hit) => hit.file === entry.file && hit.line === entry.line)).toBe(true);
		}
	});
});
