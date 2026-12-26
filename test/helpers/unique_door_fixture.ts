/**
 * THE UNIQUE-WARNING FIXTURE — the situation of the
 * `dd_component_input_text_api:check_hidden_duplicate` leg in
 * read_door_acl_native (RDA-1497, WC-2026-12-25-unique-hidden-duplicate).
 *
 * `zzuniq1`: a project-gated section (component_filter zzuniq4) with an input_text
 * whose properties ask for `unique` in the object form the ontologies ship
 * (zzuniq2) and a plain one (zzuniq3). Its records (band 937500-937599):
 *
 *   HOST     project IN   the record being edited; holds OWN and SAVED
 *   VISIBLE  project IN   holds READABLE and BOTH
 *   HIDDEN   project OUT  holds SECRET (one language), FOLDED (accents), SAVED and BOTH
 *
 *   ALONE    project ALONE, holds nothing
 *
 * Three NON-ADMIN personas of project IN, one grant apart: EDITOR (section 1,
 * component 2), READER (component 1), NO_SECTION (section 0, component 2). And
 * ALONE, an editor who can read the record ALONE only, so that every other record
 * of the section is hidden. None holds any grant on dd128.
 */

import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
} from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

export const UNIQUE_SECTION = 'zzuniq1';
export const UNIQUE_TEXT = 'zzuniq2';
export const UNIQUE_PLAIN = 'zzuniq3';
const FILTER = 'zzuniq4';

const PROJECT_IN = 937501;
const PROJECT_OUT = 937502;
const PROJECT_ALONE = 937503;

export const UNIQUE_PERSONAS = {
	EDITOR: { userId: 937511, profileId: 937521, project: PROJECT_IN, section: 1, component: 2 },
	READER: { userId: 937512, profileId: 937522, project: PROJECT_IN, section: 1, component: 1 },
	NO_SECTION: { userId: 937513, profileId: 937523, project: PROJECT_IN, section: 0, component: 2 },
	ALONE: { userId: 937514, profileId: 937524, project: PROJECT_ALONE, section: 1, component: 2 },
} as const;

export const UNIQUE_HOST_ID = 937531;
const VISIBLE_ID = 937532;
export const UNIQUE_HIDDEN_ID = 937533;
export const UNIQUE_ALONE_ID = 937534;

export const UNIQUE_VALUES = {
	OWN: 'zzuniq own 1',
	READABLE: 'zzuniq readable 2',
	SECRET: 'zzuniq secret 3',
	FOLDED: 'zzuniq señal 4',
	BOTH: 'zzuniq both 5',
	SAVED: 'zzuniq saved 6',
} as const;

function locator(componentTipo: string, sectionTipo: string, sectionId: number) {
	return {
		id: 1,
		type: 'dd151',
		section_id: sectionId,
		section_tipo: sectionTipo,
		from_component_tipo: componentTipo,
	};
}

/** One record of the section; each value is an item in the language given. */
function record(sectionId: number, project: number, values: [lang: string, value: string][]) {
	return {
		section_tipo: UNIQUE_SECTION,
		section_id: sectionId,
		columns: {
			string: {
				[UNIQUE_TEXT]: values.map(([lang, value], index) => ({ id: index + 1, lang, value })),
			},
			relation: { [FILTER]: [locator(FILTER, 'dd153', project)] },
		},
	};
}

const SITUATION = situation({
	tld: 'zzuniq',
	name: 'unique warning',
	nodes: [
		{ tipo: UNIQUE_SECTION, model: 'section', parent: 'dd14' },
		{
			tipo: UNIQUE_TEXT,
			model: 'component_input_text',
			parent: UNIQUE_SECTION,
			is_translatable: true,
			properties: { unique: { check: true } },
		},
		{ tipo: UNIQUE_PLAIN, model: 'component_input_text', parent: UNIQUE_SECTION },
		{ tipo: FILTER, model: 'component_filter', parent: UNIQUE_SECTION },
	],
	records: [
		record(UNIQUE_HOST_ID, PROJECT_IN, [
			['lg-spa', UNIQUE_VALUES.OWN],
			['lg-spa', UNIQUE_VALUES.SAVED],
		]),
		record(VISIBLE_ID, PROJECT_IN, [
			['lg-spa', UNIQUE_VALUES.READABLE],
			['lg-spa', UNIQUE_VALUES.BOTH],
		]),
		record(UNIQUE_HIDDEN_ID, PROJECT_OUT, [
			['lg-eng', UNIQUE_VALUES.SECRET],
			['lg-spa', UNIQUE_VALUES.FOLDED],
			['lg-spa', UNIQUE_VALUES.SAVED],
			['lg-spa', UNIQUE_VALUES.BOTH],
		]),
		record(UNIQUE_ALONE_ID, PROJECT_ALONE, []),
	],
});

/** Every users / profiles / projects row the fixture owns, with its columns. */
function identityRows(): [table: string, tipo: string, id: number, columns: object][] {
	const rows: [string, string, number, object][] = [PROJECT_IN, PROJECT_OUT, PROJECT_ALONE].map(
		(id) => [
			'matrix_projects',
			'dd153',
			id,
			{ string: { dd156: [{ id: 1, lang: 'lg-eng', value: `zzuniq project ${id}` }] } },
		],
	);
	for (const [name, persona] of Object.entries(UNIQUE_PERSONAS)) {
		const grants: [string, number][] = [
			[UNIQUE_SECTION, persona.section],
			[UNIQUE_TEXT, persona.component],
			[UNIQUE_PLAIN, persona.component],
			[FILTER, 1],
		];
		rows.push([
			'matrix_profiles',
			'dd234',
			persona.profileId,
			{
				string: { dd237: [{ id: 1, lang: 'lg-eng', value: `zzuniq ${name}` }] },
				misc: {
					dd774: grants.map(([tipo, value], index) => ({
						id: index + 1,
						tipo,
						section_tipo: UNIQUE_SECTION,
						value,
					})),
				},
			},
		]);
		rows.push([
			'matrix_users',
			'dd128',
			persona.userId,
			{
				string: { dd132: [{ id: 1, lang: 'lg-nolan', value: `zzuniq_${name.toLowerCase()}` }] },
				relation: {
					dd131: [locator('dd131', 'dd64', 1)],
					dd244: [locator('dd244', 'dd64', 2)],
					dd515: [locator('dd515', 'dd64', 2)],
					dd1725: [locator('dd1725', 'dd234', persona.profileId)],
					dd170: [locator('dd170', 'dd153', persona.project)],
				},
			},
		]);
	}
	return rows;
}

function clearCaches(): void {
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
}

/** Delete the identity rows + their TM tail; returns how many matrix rows went. */
async function purgeIdentities(): Promise<number> {
	let removed = 0;
	for (const [table, tipo, id] of identityRows()) {
		removed += await deleteMatrixRecord(table, tipo, id);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[tipo, id],
		);
	}
	return removed;
}

/** Mint the fixture. Idempotent: a crashed run's rows are swept first. */
export async function installUniqueDoorFixture(): Promise<void> {
	await assertTestDatabase('installUniqueDoorFixture');
	await purgeIdentities();
	await ensureSituation(SITUATION);
	for (const [table, tipo, id, columns] of identityRows()) {
		const entries = Object.entries(columns);
		await sql.unsafe(
			`INSERT INTO "${table}" ("section_tipo", "section_id", ${entries.map(([name]) => `"${name}"`).join(', ')})
			 VALUES ($1, $2, ${entries.map((_, index) => `$${index + 3}::text::jsonb`).join(', ')})`,
			[tipo, id, ...entries.map(([, value]) => encodeForJsonb(value))],
		);
	}
	clearCaches();
}

/** Sweep the fixture; THROWS when a row was missing or a record is left. */
export async function removeUniqueDoorFixture(): Promise<void> {
	await assertTestDatabase('removeUniqueDoorFixture');
	const removed = await purgeIdentities();
	const residue = await dropSituation(SITUATION);
	clearCaches();
	if (removed !== identityRows().length || residue !== 0) {
		throw new Error(
			`unique_door_fixture sweep: ${removed} of ${identityRows().length} identity rows removed, residue ${residue}`,
		);
	}
}
