/**
 * RCZ-083 (RC deep audit, carried RCY-137) — a law-(c) mirror FROZEN under the
 * lock is never reported clean.
 *
 * THE DEFECT. Since RCX-255 the locked search stops at the >2000-reference
 * freeze and the kernel refuses the write UNMATERIALIZED: `changed:false` +
 * `refusedBigResult`. The reconcile classifier took `!changed` as "agrees"
 * first, so `--apply`, the update run's heal and the registry run counted a
 * stale frozen mirror as clean — neither drifted nor bigResultRefused. The
 * pure gates stubbed the freeze with `changed:true`, a shape the kernel no
 * longer returns under apply.
 *
 * THIS GATE feeds the REAL kernel's over-freeze outcome: 2,001 scratch records
 * reference one target whose stored mirror is empty (stale).
 *
 * Environment: suite DB. Scratch tipos test99986/test99987, sections
 * test999860/test999861, ids 999986000-999988001.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { EXTERNAL_REFERENCES_FREEZE } from '../../src/core/section/record/external_laws/types.ts';
import {
	classifyReconcileOutcome,
	reconcileObserverMirrors,
} from '../../src/core/section/record/observer_reconcile.ts';
import { recomputeExternalRelation } from '../../src/core/section/record/observers.ts';

const SRC_SECTION = 'test999860';
const TERM_SECTION = 'test999861';
const SCRATCH_TABLE = 'matrix_test';
const MIRROR = 'test99986';
const POINTER = 'test99987';
const TARGET = 999986000;
const FIRST_REF = 999986001;
const REFERENCERS = EXTERNAL_REFERENCES_FREEZE + 1;
const TIPOS = [SRC_SECTION, TERM_SECTION, MIRROR, POINTER];

async function sweepScratch(): Promise<void> {
	await sql.unsafe(`DELETE FROM dd_ontology WHERE tipo = ANY($1::text[]) AND tld = 'test'`, [
		TIPOS,
	]);
	await sql.unsafe(
		`DELETE FROM ${SCRATCH_TABLE} WHERE section_tipo = ANY($1::text[]) AND section_id BETWEEN 999986000 AND 999988001`,
		[[SRC_SECTION, TERM_SECTION]],
	);
	await sql.unsafe(`DELETE FROM matrix_time_machine WHERE tipo = $1`, [MIRROR]);
}

async function clearResolverCaches(): Promise<void> {
	const { clearOntologyDerivedCaches } = await import(
		'../../src/core/ontology/cache_invalidation.ts'
	);
	await clearOntologyDerivedCaches();
}

beforeAll(async () => {
	await sweepScratch();
	for (const sectionTipo of [SRC_SECTION, TERM_SECTION]) {
		await sql.unsafe(
			`INSERT INTO dd_ontology (id, tipo, parent, model, tld, relations, term)
			 VALUES ((SELECT COALESCE(MAX(id), 0) + 1400 FROM dd_ontology), $1, 'test1', 'section', 'test', $2::text::jsonb, $3::text::jsonb)`,
			[
				sectionTipo,
				JSON.stringify([{ tipo: 'test24' }]),
				JSON.stringify({ 'lg-eng': `observer freeze scratch ${sectionTipo}` }),
			],
		);
	}
	const nodes = [
		{ tipo: POINTER, parent: SRC_SECTION, properties: {} },
		{
			tipo: MIRROR,
			parent: TERM_SECTION,
			properties: {
				observe: [
					{
						component_tipo: POINTER,
						server: {
							config: { use_self_section: false, use_observable_dato: true },
							perform: { function: 'set_dato_external', params: { references_limit: 0 } },
						},
					},
				],
				source: { section_to_search: [SRC_SECTION], component_to_search: [POINTER] },
			},
		},
	];
	for (const node of nodes) {
		await sql.unsafe(
			`INSERT INTO dd_ontology (id, tipo, parent, model, tld, properties)
			 VALUES ((SELECT COALESCE(MAX(id), 0) + 1400 FROM dd_ontology), $1, $2, 'component_portal', 'test', $3::text::jsonb)`,
			[node.tipo, node.parent, JSON.stringify(node.properties)],
		);
	}
	await clearResolverCaches();
	await sql.unsafe(
		`INSERT INTO ${SCRATCH_TABLE} (section_id, section_tipo, relation) VALUES ($1, '${TERM_SECTION}', '{}'::jsonb)`,
		[TARGET],
	);
	// 2,001 referencers in one statement (the relation index trigger indexes each).
	await sql.unsafe(
		`INSERT INTO ${SCRATCH_TABLE} (section_id, section_tipo, relation)
		 SELECT g, '${SRC_SECTION}', jsonb_build_object('${POINTER}', jsonb_build_array(jsonb_build_object(
		   'id', 1, 'type', 'dd151', 'section_tipo', '${TERM_SECTION}', 'section_id', ${TARGET}, 'from_component_tipo', '${POINTER}')))
		   FROM generate_series($1::int, $2::int) AS g`,
		[FIRST_REF, FIRST_REF + REFERENCERS - 1],
	);
}, 60000);

afterAll(async () => {
	await sweepScratch();
	await clearResolverCaches();
});

describe('RCZ-083: a frozen mirror is a refusal, never clean', () => {
	test('the REAL kernel’s locked over-freeze outcome classifies as drifted + bigResultRefused', async () => {
		const outcome = await recomputeExternalRelation(MIRROR, TERM_SECTION, TARGET, -1, new Date(), {
			write: true,
		});
		// The shape the kernel returns under the lock (RCX-255): unmaterialized.
		expect(outcome.refusedBigResult).toBe(true);
		expect(outcome.changed).toBe(false);
		const verdict = classifyReconcileOutcome(
			outcome,
			{ observerTipo: MIRROR, hostSection: TERM_SECTION },
			TARGET,
			true,
		);
		expect(verdict.drifted).toBe(true);
		expect(verdict.counted.bigResultRefused).toBe(1);
		expect(verdict.counted.repaired).toBe(0);
		expect(verdict.record?.refusal).toBe('big_result');
		expect(verdict.log).toContain('>2000-reference FREEZE');
		expect(verdict.log).toContain('not written');
	}, 60000);

	test('reconcile --apply counts the frozen mirror as drifted and refused, never repaired', async () => {
		const summary = await reconcileObserverMirrors({
			apply: true,
			onlyObserver: MIRROR,
			onlySection: TERM_SECTION,
		});
		expect(summary.candidates).toBe(1);
		expect(summary.drifted).toBe(1);
		expect(summary.bigResultRefused).toBe(1);
		expect(summary.repaired).toBe(0);
		// and nothing was written: the mirror stays as stored
		const rows = (await sql.unsafe(
			`SELECT relation->$1 AS bag FROM ${SCRATCH_TABLE} WHERE section_tipo = $2 AND section_id = $3`,
			[MIRROR, TERM_SECTION, TARGET],
		)) as { bag: unknown[] | null }[];
		expect(rows[0]?.bag ?? null).toBeNull();
	}, 60000);
});
