/**
 * AUTOMATIC TRANSLATION WRITES ONLY A LANGUAGE THE COMPONENT CAN HOLD (RCD-18).
 *
 * THE DEFECT. `translateAndWrite` (tool_lang / tool_lang_multi
 * `automatic_translation`) checked `target_lang` for non-emptiness only and
 * wrote its items through `persistRecordKeys` — never through the save door's
 * P0-7 law (`assertInstalledWriteLang`). A level-2 user could therefore store a
 * slice in a language this installation does not declare (no read reaches it;
 * later saves were then admitted into it by the stored-slice allowance), a
 * slice tagged `lg-nolan` on a translatable component, or a language-tagged
 * slice on a NON-translatable component (whose every save is `lg-nolan`).
 *
 * WHAT IS ASSERTED — outcomes:
 *   L1 an undeclared target (`lg-qaa`, ISO local-use, never declared) is
 *      refused `request.invalid_options`; the provider is never called; the
 *      record is byte-unchanged; no TM row;
 *   L2 `lg-nolan` as target is refused the same way (it is no language a
 *      translator produces; the base of a transliterable is not a translation);
 *   L3 a NON-translatable component (test162) is refused, though its lg-nolan
 *      source slice exists — nothing written, no TM row, provider not called;
 *   L4 non-vacuity: a declared target on a translatable component (test52)
 *      IS written; a TRANSLITERABLE component (test166, `with_lang_versions`)
 *      lg-nolan → lg-ell IS written (its per-language versions are legal).
 *
 * Situation: the suite's `test3` playground; records minted through the
 * counter at runtime and removed (rows, TM rows, activity rows) in afterAll.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import {
	deleteMatrixRecord,
	insertMatrixRecordWithCounter,
	updateMatrixRecord,
} from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { isInstalledDataLang } from '../../src/core/section/record/save_component.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { type TranslationProvider, translateAndWrite } from '../../src/core/tools/translation.ts';
import { refusalOf } from '../helpers/refusal.ts';
import { superuserTranslationGrant } from '../helpers/translation_grant.ts';

const SECTION = 'test3';
/** component_input_text, translatable. */
const TRANSLATABLE = 'test52';
/** component_input_text, NOT translatable, no lang versions: every save is lg-nolan. */
const NON_TRANSLATABLE = 'test162';
/** component_input_text, NOT translatable, `with_lang_versions` (transliterable). */
const TRANSLITERABLE = 'test166';
const MODEL = 'component_input_text';
const UNDECLARED = 'lg-qaa';
const URI = 'https://93.184.216.34/translate'; // IP literal: no DNS (see translation_pipeline_native)

let table = 'matrix_test';
const minted: number[] = [];

beforeAll(async () => {
	await assertTestDatabase('translation_target_lang_native');
	table = (await getMatrixTableFromTipo(SECTION)) ?? 'matrix_test';
	// The situation the gate needs, stated: an undeclared code, and the three
	// component kinds as the ontology defines them.
	expect(isInstalledDataLang(UNDECLARED)).toBe(false);
	const rows = (await sql`
		SELECT tipo, is_translatable, properties->'with_lang_versions' AS wlv
		  FROM dd_ontology WHERE tipo IN (${TRANSLATABLE}, ${NON_TRANSLATABLE}, ${TRANSLITERABLE})
	`) as { tipo: string; is_translatable: boolean; wlv: unknown }[];
	const byTipo = new Map(rows.map((row) => [row.tipo, row]));
	expect(byTipo.get(TRANSLATABLE)?.is_translatable).toBe(true);
	expect(byTipo.get(NON_TRANSLATABLE)?.is_translatable).toBe(false);
	expect(byTipo.get(NON_TRANSLATABLE)?.wlv ?? null).toBeNull();
	expect(byTipo.get(TRANSLITERABLE)?.is_translatable).toBe(false);
	expect(byTipo.get(TRANSLITERABLE)?.wlv).toBe(true);
});

afterAll(async () => {
	await assertTestDatabase('translation_target_lang_native');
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

async function mint(tipo: string, items: unknown[]): Promise<number> {
	const id = await insertMatrixRecordWithCounter(table, SECTION, {});
	minted.push(id);
	expect(await updateMatrixRecord(table, SECTION, id, { string: { [tipo]: items } })).toBe(
		'updated',
	);
	return id;
}

async function storedItems(id: number, tipo: string): Promise<unknown> {
	const record = await readMatrixRecord(table, SECTION, id);
	return ((record?.columns.string ?? {}) as Record<string, unknown>)[tipo];
}

async function tmRowCount(id: number): Promise<number> {
	const rows = (await sql`
		SELECT count(*)::int AS n FROM matrix_time_machine
		 WHERE section_tipo = ${SECTION} AND section_id = ${id}
	`) as { n: number }[];
	return rows[0]?.n ?? 0;
}

/** A stub provider that counts its calls. */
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

async function translate(
	id: number,
	tipo: string,
	sourceLang: string,
	targetLang: string,
	provider: TranslationProvider,
) {
	return await translateAndWrite(await superuserTranslationGrant(SECTION, tipo, id), {
		model: MODEL,
		sourceLang,
		targetLang,
		provider,
		uri: URI,
		key: 'k',
	});
}

/** Refused, provider never called, record byte-unchanged, no TM row. */
async function expectRefusedUntouched(
	tipo: string,
	seed: unknown[],
	sourceLang: string,
	targetLang: string,
): Promise<void> {
	const id = await mint(tipo, seed);
	const before = await storedItems(id, tipo);
	const stub = countingProvider();
	const refusal = await refusalOf(translate(id, tipo, sourceLang, targetLang, stub.provider));
	expect(refusal.code).toBe('request.invalid_options');
	expect(stub.calls()).toBe(0);
	expect(await storedItems(id, tipo)).toEqual(before);
	expect(await tmRowCount(id)).toBe(0);
}

describe('RCD-18 — the target language is validated before anything is written', () => {
	test('L1 an undeclared target language is refused, nothing written', async () => {
		await expectRefusedUntouched(
			TRANSLATABLE,
			[{ id: 1, lang: 'lg-eng', value: 'the retreat' }],
			'lg-eng',
			UNDECLARED,
		);
	});

	test('L2 lg-nolan as target is refused, nothing written', async () => {
		await expectRefusedUntouched(
			TRANSLATABLE,
			[{ id: 1, lang: 'lg-eng', value: 'the retreat' }],
			'lg-eng',
			'lg-nolan',
		);
	});

	test('L3 a non-translatable component is refused, nothing written', async () => {
		await expectRefusedUntouched(
			NON_TRANSLATABLE,
			[{ id: 1, lang: 'lg-nolan', value: 'Augustus' }],
			'lg-nolan',
			'lg-spa',
		);
	});
});

describe('RCD-18 — non-vacuity: legal targets are written', () => {
	test('L4a a declared target on a translatable component is written', async () => {
		const id = await mint(TRANSLATABLE, [{ id: 1, lang: 'lg-eng', value: 'the retreat' }]);
		const stub = countingProvider();
		const outcome = await translate(id, TRANSLATABLE, 'lg-eng', 'lg-spa', stub.provider);
		expect(outcome.ok).toBe(true);
		expect(stub.calls()).toBe(1);
		expect(await storedItems(id, TRANSLATABLE)).toEqual([
			{ id: 1, lang: 'lg-eng', value: 'the retreat' },
			{ id: 1, lang: 'lg-spa', value: 'traducido' },
		]);
		expect(await tmRowCount(id)).toBe(1);
	});

	test('L4b a transliterable component takes a per-language version of its lg-nolan base', async () => {
		const id = await mint(TRANSLITERABLE, [{ id: 1, lang: 'lg-nolan', value: 'Augustus' }]);
		const stub = countingProvider();
		const outcome = await translate(id, TRANSLITERABLE, 'lg-nolan', 'lg-ell', stub.provider);
		expect(outcome.ok).toBe(true);
		expect(stub.calls()).toBe(1);
		expect(await storedItems(id, TRANSLITERABLE)).toEqual([
			{ id: 1, lang: 'lg-nolan', value: 'Augustus' },
			{ id: 1, lang: 'lg-ell', value: 'traducido' },
		]);
	});
});
