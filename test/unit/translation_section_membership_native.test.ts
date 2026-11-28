/**
 * AUTOMATIC TRANSLATION ASKS THE SECTION-MEMBERSHIP LAW (RCD-50 translation
 * twin, WC-2026-11-28-save-section-membership).
 *
 * THE DEFECT. `translateAndWrite` (tool_lang / tool_lang_multi
 * `automatic_translation`) writes through `persistRecordKeys`, not the save
 * chokepoint, so `assertSectionStoresTipo` never ran on it. Its door
 * (`authorizeRecordAccess`) is level-only — a global admin holds 3 on every
 * tipo — so a request naming a FOREIGN component on a record that already holds
 * a legacy key under it added a new target-language slice to that invisible key.
 *
 * ASSERTED — outcomes:
 *   M1 a foreign translatable component on a test3 record carrying a legacy key
 *      under it → refused `request.invalid_data`; provider never called; row
 *      byte-unchanged; no TM row;
 *   M2 control: a member (test52) on the same kind of record IS translated.
 *
 * Situation: scratch zztlm section + one translatable component (FOREIGN to
 * test3), test3 records minted at runtime; all swept in afterAll.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { deleteTldNodes, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import {
	deleteMatrixRecord,
	insertMatrixRecordWithCounter,
	updateMatrixRecord,
} from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { isSectionStoredTipo } from '../../src/core/section/record/stored_members.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { type TranslationProvider, translateAndWrite } from '../../src/core/tools/translation.ts';
import { refusalOf } from '../helpers/refusal.ts';
import { superuserTranslationGrant } from '../helpers/translation_grant.ts';

const SECTION = 'test3';
const MEMBER = 'test52'; // component_input_text of test3, translatable
const MODEL = 'component_input_text';
const TLD = 'zztlm';
const FOREIGN_SECTION = `${TLD}1`;
const FOREIGN = `${TLD}2`; // translatable component_input_text of FOREIGN_SECTION
const URI = 'https://93.184.216.34/translate'; // IP literal: no DNS
const SEED = [{ id: 1, lang: 'lg-eng', value: 'the retreat' }];

let table = 'matrix_test';
const minted: number[] = [];

beforeAll(async () => {
	await assertTestDatabase('translation_section_membership_native');
	table = (await getMatrixTableFromTipo(SECTION)) ?? 'matrix_test';
	await deleteTldNodes(TLD);
	await upsertDdOntologyNode({
		tipo: FOREIGN_SECTION,
		parent: `${TLD}999999`,
		model: 'section',
		tld: TLD,
		term: { 'lg-spa': 'scratch translation membership section' },
		is_model: false,
		is_translatable: false,
		is_main: false,
	});
	await upsertDdOntologyNode({
		tipo: FOREIGN,
		parent: FOREIGN_SECTION,
		model: MODEL,
		tld: TLD,
		term: { 'lg-spa': 'scratch translation membership text' },
		is_model: false,
		is_translatable: true,
		is_main: false,
	});
	await clearOntologyDerivedCaches();
	// The situation stated: FOREIGN is no key of test3, MEMBER is.
	expect(await isSectionStoredTipo(SECTION, FOREIGN)).toBe(false);
	expect(await isSectionStoredTipo(SECTION, MEMBER)).toBe(true);
}, 30000);

afterAll(async () => {
	await assertTestDatabase('translation_section_membership_native');
	await deleteTldNodes(TLD);
	await clearOntologyDerivedCaches();
	for (const id of minted) {
		await deleteMatrixRecord(table, SECTION, id);
		await sql`DELETE FROM matrix_time_machine WHERE section_tipo = ${SECTION} AND section_id = ${id}`;
		await sql`
			DELETE FROM matrix_activity WHERE section_tipo = 'dd542'
			  AND misc->'dd551'->0->'value'->>'section_tipo' = ${SECTION}
			  AND misc->'dd551'->0->'value'->>'section_id' = ${String(id)}
		`;
	}
});

/** A test3 record holding `tipo` → SEED in its string column (a legacy foreign key when foreign). */
async function mint(tipo: string): Promise<number> {
	const id = await insertMatrixRecordWithCounter(table, SECTION, {});
	minted.push(id);
	expect(await updateMatrixRecord(table, SECTION, id, { string: { [tipo]: SEED } })).toBe(
		'updated',
	);
	return id;
}

async function rowText(id: number): Promise<string> {
	const rows = (await sql.unsafe(
		`SELECT row_to_json(t)::text AS j FROM ${table} t WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, id],
	)) as { j: string }[];
	return rows[0]?.j ?? '';
}

async function tmRowCount(id: number): Promise<number> {
	const rows = (await sql`
		SELECT count(*)::int AS n FROM matrix_time_machine
		 WHERE section_tipo = ${SECTION} AND section_id = ${id}
	`) as { n: number }[];
	return rows[0]?.n ?? 0;
}

function countingProvider(): { provider: TranslationProvider; calls: () => number } {
	let calls = 0;
	return {
		provider: async () => {
			calls++;
			return { ok: true, text: 'traducido', msg: 'ok' };
		},
		calls: () => calls,
	};
}

async function translate(id: number, tipo: string, provider: TranslationProvider) {
	return await translateAndWrite(await superuserTranslationGrant(SECTION, tipo, id), {
		model: MODEL,
		sourceLang: 'lg-eng',
		targetLang: 'lg-spa',
		provider,
		uri: URI,
		key: 'k',
	});
}

describe('automatic translation refuses a component its section does not store', () => {
	test('M1 a foreign key is not extended: refused, provider not called, row unchanged', async () => {
		const id = await mint(FOREIGN);
		const before = await rowText(id);
		expect(before).toContain('the retreat');
		const stub = countingProvider();
		const refusal = await refusalOf(translate(id, FOREIGN, stub.provider));
		expect(refusal.code).toBe('request.invalid_data');
		expect(stub.calls()).toBe(0);
		const after = await rowText(id);
		expect(after).not.toContain('traducido');
		expect(after).toBe(before);
		expect(await tmRowCount(id)).toBe(0);
	});

	test('M2 control: a member is translated', async () => {
		const id = await mint(MEMBER);
		const stub = countingProvider();
		const outcome = await translate(id, MEMBER, stub.provider);
		expect(outcome.ok).toBe(true);
		expect(stub.calls()).toBe(1);
		expect(await rowText(id)).toContain('traducido');
		expect(await tmRowCount(id)).toBe(1);
	});
});
