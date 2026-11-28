/**
 * Scratch ontology SOURCE records for the machine-name converter's gates (P3,
 * WC-2026-11-04-ontology-machine-names): raw `matrix_ontology` rows of a `zz*` scratch
 * section, in every shape the kernel (src/core/ontology/machine_name_convert.ts) judges —
 * legacy name nodes, converted nodes, label nodes with and without a stated flag.
 *
 * Raw rows on purpose: the converter must judge the bytes an import or an old install
 * leaves, not what a save door would have normalised. Suite database only
 * (assertTestDatabase before the first write); `sweepMachineNameScratch` removes the
 * rows, any dd_ontology projection a rebuild made of them, and the Time Machine rows an
 * armed apply's saves wrote.
 */

import { deleteTldNodes } from '../../src/core/db/dd_ontology.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

/** A stored literal item. */
export interface ScratchItem {
	id: number;
	lang: string;
	value: string;
}

/** What one scratch record states (absent keys are not written). */
export interface ScratchRecord {
	sectionId: number;
	/** ontology5 items. */
	term?: ScratchItem[];
	/** ontology43 value (one lg-nolan item). */
	machineName?: string;
	/** ontology44: true = dd64/1, false = dd64/2. */
	flag?: boolean;
	/** ontology6: the model node's tipo (`dd<N>`), as the dd0/N locator. */
	modelTipo?: string;
	/**
	 * ontology8 (translatable): true = dd64/1, false = dd64/2. ABSENT = no ontology8
	 * at all, which the parser reads as translatable (its default-true rule).
	 */
	translatable?: boolean;
}

/** The dd model definition whose stored name is `name` (matrix_table, table, …). */
export async function modelTipoNamed(name: string): Promise<string> {
	const rows = (await sql.unsafe(
		`SELECT tipo FROM dd_ontology
		  WHERE tld = 'dd' AND is_model = true AND model_tipo IS NULL
		    AND (machine_name = $1 OR (machine_name IS NULL AND term->>'lg-spa' = $1))
		  ORDER BY id LIMIT 1`,
		[name],
	)) as { tipo: string }[];
	const tipo = rows[0]?.tipo;
	if (tipo === undefined) throw new Error(`machine_name_scratch: no dd model named '${name}'`);
	return tipo;
}

/** A yes/no (dd64) locator of a radio component — ontology44 by default, ontology8 too. */
function flagLocator(flag: boolean, componentTipo = 'ontology44'): Record<string, unknown> {
	return {
		type: 'dd151',
		section_id: flag ? '1' : '2',
		section_tipo: 'dd64',
		from_component_tipo: componentTipo,
	};
}

/** The model locator (`dd<N>` → dd0/N). */
function modelLocator(modelTipo: string): Record<string, unknown> {
	const match = /^([a-z]+)(\d+)$/.exec(modelTipo);
	if (match === null) throw new Error(`machine_name_scratch: bad model tipo '${modelTipo}'`);
	return {
		type: 'dd151',
		section_id: match[2],
		section_tipo: `${match[1]}0`,
		from_component_tipo: 'ontology6',
	};
}

/** The `string` / `relation` columns of one scratch record. */
export function scratchColumns(
	tld: string,
	record: ScratchRecord,
): { string: Record<string, unknown>; relation: Record<string, unknown> } {
	const string: Record<string, unknown> = { ontology7: [{ id: 1, lang: 'lg-nolan', value: tld }] };
	if (record.term !== undefined) string.ontology5 = record.term;
	if (record.machineName !== undefined) {
		string.ontology43 = [{ id: 1, lang: 'lg-nolan', value: record.machineName }];
	}
	const relation: Record<string, unknown> = {};
	if (record.flag !== undefined) relation.ontology44 = [flagLocator(record.flag)];
	if (record.modelTipo !== undefined) relation.ontology6 = [modelLocator(record.modelTipo)];
	if (record.translatable !== undefined) {
		relation.ontology8 = [flagLocator(record.translatable, 'ontology8')];
	}
	return { string, relation };
}

/**
 * Insert the records into `<tld>0` (suite database only), with the `<tld>0` root node
 * every installed TLD carries (virtual of ontology1): the save door judges membership
 * through it (RCD-50 save twin), so a root-less scratch TLD would refuse every write
 * an installation's TLD accepts.
 */
export async function seedMachineNameScratch(
	tld: string,
	records: readonly ScratchRecord[],
): Promise<void> {
	await assertTestDatabase('seedMachineNameScratch');
	await sql.unsafe(
		`INSERT INTO dd_ontology (tipo, tld, model, model_tipo, is_main, relations, term)
		 SELECT $1::varchar, $2::varchar, 'section', 'dd6', true, $3::text::jsonb, $4::text::jsonb
		  WHERE NOT EXISTS (SELECT 1 FROM dd_ontology WHERE tipo = $1::varchar)`,
		[
			`${tld}0`,
			tld,
			JSON.stringify([{ tipo: 'ontology1' }, { tipo: 'dd1201' }]),
			JSON.stringify({ 'lg-spa': tld }),
		],
	);
	for (const record of records) {
		const { string, relation } = scratchColumns(tld, record);
		await sql.unsafe(
			`INSERT INTO matrix_ontology (section_id, section_tipo, string, relation)
			 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)`,
			[record.sectionId, `${tld}0`, JSON.stringify(string), JSON.stringify(relation)],
		);
	}
	await clearOntologyDerivedCaches();
}

/** Delete given records of `<tld>0` by id. */
export async function deleteMachineNameScratch(
	tld: string,
	sectionIds: readonly number[],
): Promise<void> {
	await assertTestDatabase('deleteMachineNameScratch');
	for (const id of sectionIds) {
		await sql.unsafe('DELETE FROM matrix_ontology WHERE section_tipo = $1 AND section_id = $2', [
			`${tld}0`,
			id,
		]);
	}
	await clearOntologyDerivedCaches();
}

/**
 * Every record of `<tld>0`, its projection, its Time Machine rows (an armed apply's
 * saves), and what a rebuild or the test-TLD materializer leaves beside them: the
 * tld's `matrix_ontology_main` registry row and the `<tld>0` counter an explicit-id
 * insert raised — gone.
 */
export async function sweepMachineNameScratch(tld: string): Promise<void> {
	await assertTestDatabase('sweepMachineNameScratch');
	await sql.unsafe('DELETE FROM matrix_ontology WHERE section_tipo = $1', [`${tld}0`]);
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1', [`${tld}0`]);
	await sql.unsafe('DELETE FROM matrix_counter WHERE tipo = $1', [`${tld}0`]);
	await sql.unsafe(
		`DELETE FROM matrix_ontology_main WHERE section_tipo = 'ontology35' AND string @> $1::text::jsonb`,
		[JSON.stringify({ hierarchy6: [{ value: tld }] })],
	);
	await deleteTldNodes(tld);
	await clearOntologyDerivedCaches();
}

/** The stored `string` + `relation` of every record of `<tld>0`, as text (byte-equality probes). */
export async function scratchBytes(tld: string): Promise<string> {
	const rows = (await sql.unsafe(
		`SELECT section_id, string::text AS s, relation::text AS r FROM matrix_ontology
		  WHERE section_tipo = $1 ORDER BY section_id`,
		[`${tld}0`],
	)) as { section_id: number; s: string | null; r: string | null }[];
	return JSON.stringify(rows);
}

/** The stored `string` + `relation` of ONE record of `<tld>0`, as text (per-record byte probes). */
export async function scratchRecordBytes(tld: string, sectionId: number): Promise<string> {
	const rows = (await sql.unsafe(
		`SELECT string::text AS s, relation::text AS r FROM matrix_ontology
		  WHERE section_tipo = $1 AND section_id = $2`,
		[`${tld}0`, sectionId],
	)) as { s: string | null; r: string | null }[];
	return JSON.stringify(rows);
}

/** How many Time Machine rows `<tld>0` holds (an armed apply writes one per saved key). */
export async function scratchTimeMachineRows(tld: string): Promise<number> {
	const rows = (await sql.unsafe(
		'SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = $1',
		[`${tld}0`],
	)) as { n: number }[];
	return rows[0]?.n ?? 0;
}
