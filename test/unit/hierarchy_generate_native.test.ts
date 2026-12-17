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
import { exportableTipos } from '../../src/core/area_maintenance/widgets/export_hierarchy.ts';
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
import { HIERARCHY_TLD_SQL } from '../../src/core/ontology/ontology_tipos.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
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
	test("' Zz ' is `zz` to every SQL judge: the helper, the active-hierarchy judge, the activation lookup, the projection list, the export", async () => {
		const row = await setStoredTld(' Zz ');
		const found = (await sql.unsafe(
			`SELECT section_id FROM "${TABLE}" WHERE section_tipo = $1 AND ${HIERARCHY_TLD_SQL} = $2`,
			[SECTION_TIPO, TLD],
		)) as { section_id: number }[];
		expect(found.map((item) => Number(item.section_id))).toEqual([SCRATCH_ID]);
		expect(await hasActiveHierarchy(TLD)).toBe(true);
		// an EXISTING registry row is never re-described: no creation precondition is judged,
		// so a meta whose typology is no record of this install is still no blocker
		const meta = {
			tld: TLD,
			typology_id: 2_000_000_000,
			lang: { section_id: 2_000_000_000 },
		} as unknown as HierarchyMeta;
		expect(await activationBlocker(meta)).toBeNull();
		expect(await listProjectedTlds()).toContain(TLD);
		expect(
			exportableTipos([
				{ target: `${TLD}1`, model: `${TLD}2`, tld: row.string?.hierarchy6?.[0]?.value as string },
			]),
		).toEqual(
			new Map([
				[`${TLD}1`, TLD],
				[`${TLD}2`, TLD],
			]),
		);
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
