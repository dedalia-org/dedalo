/**
 * tool_hierarchy `generate_virtual_section` — TS-NATIVE write-path contract.
 *
 * The virtual sections are provisioned with FIXED record ids (`<tld>0/1`
 * descriptor, `<tld>0/2` model), so Generate is NOT idempotent: a second run on
 * the same tld used to collide on matrix_ontology's
 * (section_id, section_tipo) unique key and surface the raw PostgresError to the
 * operator. Two contracts are pinned here:
 *
 *  1. RE-GENERATE REFUSES CLEANLY — an already-provisioned tld is detected
 *     BEFORE the write phase (result:false, "already generated", pointing at
 *     Force to create). No throw, and the existing nodes are left alone.
 *
 *  2. force_to_create REBUILDS WITHOUT EATING THE REGISTRY RECORD — the teardown
 *     is BY TLD (ontology::delete_ontology): dd_ontology nodes + the ontology_main
 *     row resolved from the tld + the `<tld>0` node records. The hierarchy1 record
 *     that DESCRIBES the hierarchy must survive, because provisioning re-reads it
 *     immediately afterwards. The pre-fix code called deleteOntologyMain, which
 *     deletes the CALLER's record — force_to_create destroyed the hierarchy1 record
 *     and then failed with "hierarchy record not found". That is the regression this
 *     test exists to catch; deleteOntologyMain keeps the record-deleting behavior for
 *     its OTHER caller (the dd_core_api delete cascade), where it is correct.
 *
 * Scratch hygiene: one throwaway hierarchy1 twin (tld 'zz'), its provisioned
 * dd_ontology nodes, its `zz0` node records and its ontology_main row — all swept
 * in afterAll. 'zz' is not a real Dédalo tld, so the sweep can be tld-scoped.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	exportableTipos,
	exportTipoRefusal,
} from '../../src/core/area_maintenance/widgets/export_hierarchy.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { activationBlocker } from '../../src/core/install/hierarchy_activate.ts';
import type { HierarchyMeta } from '../../src/core/install/hierarchy_meta.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { hasActiveHierarchy } from '../../src/core/ontology/dependency_report.ts';
import { buildHierarchyManifest } from '../../src/core/ontology/hierarchy_census.ts';
import { generateVirtualSection } from '../../src/core/ontology/hierarchy_provision.ts';
import {
	inspectHierarchy,
	provisionBlocker,
	type RegistryRow,
} from '../../src/core/ontology/hierarchy_state.ts';
import { deleteOntologyByTld } from '../../src/core/ontology/ontology_delete.ts';
import { listProjectedTlds } from '../../src/core/ontology/ontology_state.ts';
import {
	HIERARCHY_TLD_SQL,
	hierarchyTldEqualsSql,
} from '../../src/core/ontology/ontology_tipos.ts';
import { hierarchyTld } from '../../src/core/ontology/tld.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { getMainLang } from '../../src/core/ts_object/term_resolver.ts';
import { toolHierarchyGenerateVirtualSection } from '../../tools/tool_hierarchy/server/tool_hierarchy.ts';

const SECTION_TIPO = 'hierarchy1';
const TABLE = 'matrix_hierarchy_main';
const SCRATCH_ID = 900001;
const TLD = 'zz';
const NODES_SECTION = 'zz0';
const USER_ID = -1;

/** The tool's context, minus the parts this handler never reads. */
const toolContext = (options: Record<string, unknown>) =>
	({
		principal: { userId: USER_ID, isGlobalAdmin: true },
		userId: USER_ID,
		options,
		background: false,
	}) as never;

async function nodeRecordIds(): Promise<number[]> {
	const rows = (await sql.unsafe(
		'SELECT section_id FROM matrix_ontology WHERE section_tipo = $1 ORDER BY section_id',
		[NODES_SECTION],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

async function scratchRecordExists(): Promise<boolean> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION_TIPO, SCRATCH_ID],
	)) as unknown[];
	return rows.length > 0;
}

async function sweep(): Promise<void> {
	await deleteOntologyByTld(TLD, (st, sid) => deleteSectionRecord(st, sid, USER_ID));
	await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
		SECTION_TIPO,
		SCRATCH_ID,
	]);
	await sql.unsafe('DELETE FROM dd_ontology WHERE tld = $1', [TLD]);
	// The tool SEEDS a General Term record into the provisioned thesaurus sections
	// ('<tld>1' descriptors + '<tld>2' models, in matrix_hierarchy) via
	// createThesaurusGeneralTerm. deleteOntologyByTld only sweeps the '<tld>0' NODE
	// records, so without this the twins accumulate in matrix_hierarchy on every run.
	await sql.unsafe('DELETE FROM matrix_hierarchy WHERE section_tipo IN ($1, $2)', [
		`${TLD}1`,
		`${TLD}2`,
	]);
	await sql.unsafe(
		`DELETE FROM matrix_time_machine
		 WHERE section_tipo IN ($1, $2, $3) OR (section_tipo = $4 AND section_id = $5)`,
		[`${TLD}0`, `${TLD}1`, `${TLD}2`, SECTION_TIPO, SCRATCH_ID],
	);
	await clearOntologyDerivedCaches();
}

beforeAll(async () => {
	await sweep(); // a killed prior run must not poison this one
	await sql.unsafe(
		`INSERT INTO "${TABLE}" (section_id, section_tipo, string, relation)
		 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)`,
		[
			SCRATCH_ID,
			SECTION_TIPO,
			JSON.stringify({
				hierarchy5: [{ id: 1, lang: 'lg-eng', value: 'ZZ Scratch' }],
				hierarchy6: [{ id: 1, lang: 'lg-nolan', value: 'ZZ' }],
				hierarchy109: [{ id: 1, lang: 'lg-nolan', value: 'hierarchy20' }],
			}),
			JSON.stringify({
				// active = si_no YES (dd64/1) and a typology — both mandatory preconditions.
				hierarchy4: [{ id: 1, section_id: '1', section_tipo: 'dd64' }],
				hierarchy9: [
					{
						id: 1,
						type: 'dd151',
						section_id: '2',
						section_tipo: 'hierarchy13',
						from_component_tipo: 'hierarchy9',
					},
				],
			}),
		],
	);
	await clearOntologyDerivedCaches();
});

afterAll(async () => {
	await sweep();
});

describe('generate_virtual_section', () => {
	test('provisions the descriptor + model virtual sections', async () => {
		const response = await generateVirtualSection({
			section_tipo: SECTION_TIPO,
			section_id: SCRATCH_ID,
			userId: USER_ID,
		});

		expect(response.ok).toBe(true);
		expect(await nodeRecordIds()).toEqual([1, 2]);
	});

	test('a second Generate refuses cleanly instead of hitting the unique key', async () => {
		const response = await generateVirtualSection({
			section_tipo: SECTION_TIPO,
			section_id: SCRATCH_ID,
			userId: USER_ID,
		});

		expect(response.ok).toBe(false);
		expect(response.msg).toContain('already generated');
		expect(response.errors.join(' ')).toContain('Force to create');
		// and it stopped BEFORE the write phase — the existing nodes are untouched.
		expect(await nodeRecordIds()).toEqual([1, 2]);
	});

	test('force_to_create rebuilds the tld and the hierarchy1 record survives', async () => {
		const response = await toolHierarchyGenerateVirtualSection(
			toolContext({
				section_tipo: SECTION_TIPO,
				section_id: SCRATCH_ID,
				force_to_create: true,
			}),
		);

		expect(response.ok).toBe(true);
		// THE regression: the teardown must not delete the record it provisions from.
		expect(await scratchRecordExists()).toBe(true);
		expect(await nodeRecordIds()).toEqual([1, 2]);
	});

	test('RDA-758: a teardown removes EVERY ontology35 row of the tld, not only the oldest', async () => {
		const mains = async () =>
			(
				(await sql.unsafe(
					`SELECT section_id FROM matrix_ontology_main
					  WHERE section_tipo = 'ontology35' AND string->'hierarchy6'->0->>'value' = $1`,
					[TLD],
				)) as unknown[]
			).length;
		expect(await mains()).toBe(1);
		await sql.unsafe(
			`INSERT INTO matrix_ontology_main (section_id, section_tipo, string, relation)
			 SELECT (SELECT max(section_id) + 1 FROM matrix_ontology_main WHERE section_tipo = 'ontology35'),
			        section_tipo, string, relation
			   FROM matrix_ontology_main
			  WHERE section_tipo = 'ontology35' AND string->'hierarchy6'->0->>'value' = $1`,
			[TLD],
		);
		expect(await mains()).toBe(2);
		await deleteOntologyByTld(TLD, (st, sid) => deleteSectionRecord(st, sid, USER_ID));
		expect(await mains()).toBe(0);
	});
});

/**
 * RCZ-157 — ONE normaliser for hierarchy6 (tld.ts hierarchyTld). The judge
 * (provisionBlocker / the inspect `tld` check) trimmed and lowercased; Generate only
 * lowercased, then threw an untyped Error on `'zz '` — every press, with the operator
 * told the hierarchy was provisionable. Now the judge and the door agree, both ways.
 */
describe('generate_virtual_section — the TLD is read the way the judge reads it (RCZ-157)', () => {
	async function setStoredTld(value: string): Promise<RegistryRow> {
		await deleteOntologyByTld(TLD, (st, sid) => deleteSectionRecord(st, sid, USER_ID));
		await sql.unsafe('DELETE FROM dd_ontology WHERE tld = $1', [TLD]);
		await sql.unsafe(
			`UPDATE "${TABLE}" SET string = jsonb_set(string, '{hierarchy6}', $3::text::jsonb)
			  WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION_TIPO, SCRATCH_ID, JSON.stringify([{ id: 1, lang: 'lg-nolan', value }])],
		);
		await clearOntologyDerivedCaches();
		const rows = (await sql.unsafe(
			`SELECT relation, string FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION_TIPO, SCRATCH_ID],
		)) as RegistryRow[];
		return rows[0] as RegistryRow;
	}

	test("' Zz ' (whitespace, mixed case): the judge says provisionable AND Generate provisions it", async () => {
		const row = await setStoredTld(' Zz ');
		expect(provisionBlocker(row, 'section')).toBeNull();
		const tldCheck = (await inspectHierarchy(SCRATCH_ID)).checks.find(
			(check) => check.id === 'tld',
		);
		expect(tldCheck?.ok).toBe(true);
		const response = await generateVirtualSection({
			section_tipo: SECTION_TIPO,
			section_id: SCRATCH_ID,
			userId: USER_ID,
		});
		expect(response.errors).toEqual([]);
		expect(response.ok).toBe(true);
		// the probe's floor: it reads the provisioned nodes (the ' z9 ' leg's [] means something)
		const provisioned = await nodeRecordIds();
		expect(provisioned).toHaveLength(2);
		expect(provisioned).toEqual([1, 2]);
	});

	test("' z9 ' (not a namespace): the judge blocks it AND Generate refuses it cleanly — never a throw", async () => {
		const row = await setStoredTld(' z9 ');
		expect(provisionBlocker(row, 'section')).toContain('no valid TLD');
		const response = await generateVirtualSection({
			section_tipo: SECTION_TIPO,
			section_id: SCRATCH_ID,
			userId: USER_ID,
		});
		expect(response.ok).toBe(false);
		expect(response.errors.join(' ')).toContain('hierarchy6');
		expect(await nodeRecordIds()).toEqual([]);
	});
	/**
	 * Review of RCZ-157: the one normaliser has an SQL side (HIERARCHY_TLD_SQL) — the
	 * dependency report's active-hierarchy judge and the activation's registry lookup
	 * compared `lower(…)` untrimmed, so the row the provisioner calls `zz` was "no
	 * active hierarchy" to one and "absent" (re-described) to the other. Census:
	 * hierarchy_tld_reader_census_tripwire.
	 */
	test("' Zz ' is `zz` to every SQL judge — the comparand read by the same grammar: the active-hierarchy judge, the activation lookup, the main lang", async () => {
		const row = await setStoredTld(' Zz ');
		const judged = async (comparand: string): Promise<number[]> =>
			(
				(await sql.unsafe(
					`SELECT section_id FROM "${TABLE}" WHERE section_tipo = $1 AND ${hierarchyTldEqualsSql('$2')}`,
					[SECTION_TIPO, comparand],
				)) as { section_id: number }[]
			).map((item) => Number(item.section_id));
		// review pass 2 #5: the judge never depends on its caller normalising the comparand
		expect(await judged(TLD)).toEqual([SCRATCH_ID]);
		expect(await judged(' ZZ ')).toEqual([SCRATCH_ID]);
		expect(await judged('zz\t')).toEqual([]);
		expect(await hasActiveHierarchy(TLD)).toBe(true);
		// an EXISTING registry row is never re-described: no creation precondition is judged,
		// so a meta whose typology is no record of this install is still no blocker
		const meta = {
			tld: TLD,
			typology_id: 2_000_000_000,
			lang: { section_id: 2_000_000_000 },
		} as unknown as HierarchyMeta;
		expect(await activationBlocker(meta)).toBeNull();
		// review pass 2 #8: the thesaurus main lang (term_resolver getMainLang) finds the
		// row's hierarchy8 — the old case-insensitive jsonpath missed a padded TLD and fell
		// back to lg-eng. The lang record is read on THIS database (the suite's lg1).
		const spa = (await sql.unsafe(
			`SELECT section_id FROM matrix_langs WHERE section_tipo = 'lg1'
			  AND string->'hierarchy41'->0->>'value' = 'spa' ORDER BY section_id LIMIT 1`,
		)) as { section_id: number }[];
		expect(spa).toHaveLength(1);
		const langLocator = [
			{
				id: 1,
				type: 'dd151',
				section_id: Number(spa[0]?.section_id),
				section_tipo: 'lg1',
				from_component_tipo: 'hierarchy8',
			},
		];
		await sql.unsafe(
			`UPDATE "${TABLE}" SET relation = jsonb_set(relation, '{hierarchy8}', $3::text::jsonb)
			  WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION_TIPO, SCRATCH_ID, JSON.stringify(langLocator)],
		);
		try {
			await clearOntologyDerivedCaches();
			expect(await getMainLang(`${TLD}1`)).toBe('lg-spa');
			// RDA-712: a second row declaring the tld, PHYSICALLY first and with no language,
			// never decides — the lowest id does.
			const younger = SCRATCH_ID + 1;
			await sql.unsafe(
				`INSERT INTO "${TABLE}" (section_id, section_tipo, string)
				 SELECT $3, section_tipo, string FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
				[SECTION_TIPO, SCRATCH_ID, younger],
			);
			try {
				await sql.unsafe(
					`UPDATE "${TABLE}" SET relation = relation WHERE section_tipo = $1 AND section_id = $2`,
					[SECTION_TIPO, SCRATCH_ID],
				);
				await clearOntologyDerivedCaches();
				expect(await getMainLang(`${TLD}1`)).toBe('lg-spa');
			} finally {
				await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
					SECTION_TIPO,
					younger,
				]);
			}
		} finally {
			await sql.unsafe(
				`UPDATE "${TABLE}" SET relation = relation - 'hierarchy8' WHERE section_tipo = $1 AND section_id = $2`,
				[SECTION_TIPO, SCRATCH_ID],
			);
			await clearOntologyDerivedCaches();
		}
		// regression only (the old reading agreed on ' Zz '): the projection list names it
		expect(row.string?.hierarchy6?.[0]?.value).toBe(' Zz ');
		expect(await listProjectedTlds()).toContain(TLD);
	});

	/**
	 * Review pass 2 of RCZ-157 (#0-#3): JS `trim()` strips every Unicode space, Postgres
	 * `btrim` U+0020 only — 'zz\t' was `zz` to the TS judges and absent to the SQL ones.
	 * The grammar is now one both sides state EXACTLY; measured, not spelled: every BMP
	 * code point before, after and inside a TLD reads the same in SQL and in TS.
	 */
	test('ONE grammar, measured: the SQL reading equals hierarchyTld for every BMP code point around and inside a TLD', async () => {
		const rows = (await sql.unsafe(
			`SELECT c, t, ${HIERARCHY_TLD_SQL} AS tld FROM (
			   SELECT c, t, jsonb_build_object('hierarchy6', jsonb_build_array(jsonb_build_object('value',
			     CASE t WHEN 1 THEN chr(c) || 'Zz' WHEN 2 THEN 'Zz' || chr(c) ELSE 'Z' || chr(c) END))) AS string
			   FROM generate_series(1, 65535) AS c, (VALUES (1), (2), (3)) AS templates(t)
			   WHERE c NOT BETWEEN 55296 AND 57343
			 ) AS probe`,
		)) as { c: number; t: number; tld: string | null }[];
		expect(rows).toHaveLength(3 * (65535 - 2048));
		const textOf = (c: number, t: number): string => {
			const char = String.fromCharCode(c);
			return t === 1 ? `${char}Zz` : t === 2 ? `Zz${char}` : `Z${char}`;
		};
		const split = rows
			.filter((row) => hierarchyTld(textOf(row.c, row.t)) !== row.tld)
			.slice(0, 12)
			.map(
				(row) =>
					`U+${row.c.toString(16)} t${row.t}: sql=${row.tld} ts=${hierarchyTld(textOf(row.c, row.t))}`,
			);
		expect(split).toEqual([]);
		// floors: the probe is not all-null — letters and spaces read as a TLD on both sides
		expect(rows.filter((row) => row.tld !== null).length).toBeGreaterThan(100);
		// review pass 3 #1: SHAPE and LENGTH read the same too (TLD_PATTERN's {2,} lives in both)
		const shapes = [
			'',
			' ',
			'  ',
			'Z',
			' Z ',
			'Zz',
			' Z z ',
			'Z'.repeat(64),
			` ${'Zq'.repeat(150)} `,
		];
		const shapeRows = (await sql.unsafe(
			`SELECT ord, ${HIERARCHY_TLD_SQL} AS tld FROM (
			   SELECT ord, jsonb_build_object('hierarchy6', jsonb_build_array(jsonb_build_object('value', v))) AS string
			   FROM unnest($1::text[]) WITH ORDINALITY AS shape(v, ord)
			 ) AS probe ORDER BY ord`,
			[shapes],
		)) as { ord: number; tld: string | null }[];
		expect(shapeRows.map((row) => row.tld)).toEqual(shapes.map((shape) => hierarchyTld(shape)));
		expect(shapeRows.filter((row) => row.tld !== null)).toHaveLength(3);
		// review pass 3 #2 #3: the fold is not the cluster's locale — under a Turkish ICU
		// collation lower('TI') is 'tı'; the grammar's fold reads 'ti', as JS does
		const turkish = (await sql.unsafe(
			`SELECT ${hierarchyTldEqualsSql(`$1 COLLATE "tr-TR-x-icu"`)} AS hit
			   FROM (SELECT jsonb_build_object('hierarchy6', jsonb_build_array(jsonb_build_object('value', 'ti'))) AS string) AS probe`,
			['TI'],
		)) as { hit: boolean | null }[];
		expect(turkish.map((row) => row.hit)).toEqual([true]);
		expect(hierarchyTld('TI')).toBe('ti');
		// the cases the review named
		expect(hierarchyTld(' Es ')).toBe('es');
		expect(hierarchyTld('es\t')).toBeNull();
		expect(hierarchyTld('es\u00a0')).toBeNull();
		expect(hierarchyTld('\u212Ak')).toBeNull();
		// the export keys by the same grammar: a tab-padded TLD is no hierarchy to dump
		// (the old `.trim()` read it as `zz` — review pass 2 #6)
		expect(
			exportTipoRefusal(
				`${TLD}1`,
				exportableTipos([{ target: `${TLD}1`, model: `${TLD}2`, tld: 'Zz\t' }]),
			),
		).toContain('Refused');
		expect(
			exportTipoRefusal(
				`${TLD}1`,
				exportableTipos([{ target: `${TLD}1`, model: `${TLD}2`, tld: ' Zz ' }]),
			),
		).toBeNull();
	});

	/** Review of RCZ-157 (#20): the census (the hierarchy manifest's export) keys the row the same way. */
	test("the census keys ' Zz ' as `zz` and refuses ' z9 ' as no valid TLD", async () => {
		const censusOf = async (stored: string): Promise<string[]> => {
			await setStoredTld(stored);
			const { errors } = await buildHierarchyManifest({ dataDir: '/nonexistent-z8-census' });
			return errors.filter((line) => line.includes(`${SECTION_TIPO}/${SCRATCH_ID}`));
		};
		const zz = await censusOf(' Zz ');
		// the scratch row has no lang (hierarchy8): the census names WHY, keyed by the tld it read
		expect(zz).toHaveLength(1);
		expect(zz[0]).toContain(`'${TLD}':`);
		expect(zz[0]).not.toContain('no valid tld');
		const z9 = await censusOf(' z9 ');
		expect(z9).toHaveLength(1);
		expect(z9[0]).toContain('no valid tld (hierarchy6)');
	});
});
