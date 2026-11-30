/**
 * W7 review #3 — the runner's publication gate and the unpublish verdict ask ONE
 * flag rule (core/diffusion_bridge/publication_flag.ts).
 *
 * THE FINDING. record_verdict.ts kept its own copy of "first publication locator
 * is dd64/1" — a subtree walk with no virtual-section hop, over the RAW relation
 * bag (null holes included). It drives the D7 settle: when it disagrees with the
 * runner, the retry drain supersedes an unpublish the runner owes, or executes
 * one for a record the runner publishes.
 *
 * SITUATION (scratch tld `zzpfl`, torn down after): a real section `zzpfl1` with
 * its component_publication `zzpfl2`, and a VIRTUAL section `zzpfl3` of it (its
 * component lives in the real section only). Records, created at runtime:
 *   zzpfl3/1  [dd64/1]             publishable   (virtual hop)
 *   zzpfl3/2  [dd64/2]             unpublishable
 *   zzpfl3/3  no item              unpublishable (the component exists)
 *   zzpfl3/4  [null, dd64/1]       publishable   (a null hole is not an item)
 *   zzpfl3/5  [dd64/"1"]           publishable   (string section_id)
 *   zzpfl1/6  [dd64/1]             publishable   (real section)
 * ASSERTED: recordPublicationVerdicts answers the table above, AND the runner's
 * resolveGate answers the same for every record (the differential), and an
 * unknown id is `absent`.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { MatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	type MatrixVerdict,
	recordPublicationVerdicts,
} from '../../src/core/diffusion_bridge/record_verdict.ts';
import {
	dropSituation,
	ensureSituation,
	residueOf,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { type RunContext, resolveGate } from '../../src/diffusion/resolve/resolver.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const REAL = 'zzpfl1';
const PUBLICATION = 'zzpfl2';
const VIRTUAL = 'zzpfl3';
const TABLE = 'matrix_test';
const MATRIX_TEST_TIPO = 'test24';

const yes = {
	section_tipo: 'dd64',
	section_id: 1,
	type: 'dd151',
	from_component_tipo: PUBLICATION,
};
const no = { section_tipo: 'dd64', section_id: 2, type: 'dd151', from_component_tipo: PUBLICATION };

const SITUATION = situation({
	name: 'W7 #3 one publication flag rule',
	tld: 'zzpfl',
	nodes: [
		{ tipo: REAL, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzpfl real' } },
		{
			tipo: PUBLICATION,
			parent: REAL,
			model: 'component_publication',
			term: { 'lg-spa': 'zzpfl publication' },
		},
		{
			tipo: VIRTUAL,
			parent: 'test1',
			model: 'section',
			term: { 'lg-spa': 'zzpfl virtual' },
			relations: [{ tipo: MATRIX_TEST_TIPO }, { tipo: REAL }],
		},
	],
});

/** [section, id, stored items | undefined, expected verdict]. */
const CASES: [string, number, unknown[] | undefined, MatrixVerdict][] = [
	[VIRTUAL, 1, [yes], 'publishable'],
	[VIRTUAL, 2, [no], 'unpublishable'],
	[VIRTUAL, 3, undefined, 'unpublishable'],
	[VIRTUAL, 4, [null, yes], 'publishable'],
	[VIRTUAL, 5, [{ ...yes, section_id: '1' }], 'publishable'],
	[REAL, 6, [yes], 'publishable'],
];

function relationOf(items: unknown[] | undefined): Record<string, unknown> {
	return items === undefined ? {} : { [PUBLICATION]: items };
}

/** The minimum run context resolveGate reads (no overrides, a fresh tipo cache). */
function runContext(): RunContext {
	return {
		options: {},
		sectionPublishableOverride: new Map(),
		publishableOverrides: new Map(),
		publicationTipoCache: new Map(),
	} as unknown as RunContext;
}

async function sweepRecords(): Promise<void> {
	await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = ANY($1::text[])`, [
		`{${REAL},${VIRTUAL}}`,
	]);
}

describe.if(DB_READY)('one publication flag rule: runner gate ≡ unpublish verdict', () => {
	beforeAll(async () => {
		await dropSituation(SITUATION);
		expect(await residueOf(SITUATION)).toBe(0);
		await ensureSituation(SITUATION);
		await sweepRecords();
		for (const [section, id, items] of CASES) {
			await sql.unsafe(
				`INSERT INTO "${TABLE}" (section_tipo, section_id, data, relation)
				 VALUES ($1, $2, '{}'::jsonb, $3::text::jsonb)`,
				[section, id, JSON.stringify(relationOf(items))],
			);
		}
	}, 120_000);

	afterAll(async () => {
		await sweepRecords();
		await dropSituation(SITUATION);
		expect(await residueOf(SITUATION)).toBe(0);
	}, 120_000);

	test('the verdict answers the flag table, and an unknown id is absent', async () => {
		for (const section of [VIRTUAL, REAL]) {
			const cases = CASES.filter(([tipo]) => tipo === section);
			const verdicts = await recordPublicationVerdicts(section, [
				...cases.map(([, id]) => id),
				999_999_999,
			]);
			for (const [, id, , expected] of cases)
				expect([id, verdicts.get(id)]).toEqual([id, expected]);
			expect(verdicts.get(999_999_999)).toBe('absent');
		}
	});

	test('the runner gate decides the SAME for every record', async () => {
		for (const [section, id, items, expected] of CASES) {
			const record = {
				id: 0,
				section_tipo: section,
				section_id: id,
				columns: { relation: relationOf(items) },
				rawText: {},
			} as MatrixRecord;
			const gate = await resolveGate(runContext(), record);
			expect([section, id, gate.status]).toEqual([
				section,
				id,
				expected === 'publishable' ? 'publish' : 'unpublish',
			]);
		}
	});
});
