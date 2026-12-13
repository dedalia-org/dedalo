/**
 * GATE — delete_tag is ALL OR NOTHING (RCY-391; component_text_area/tag_delete.ts
 * deleteTagFromAllLangs + dd_component_text_area_api delete_tag,
 * WC-077 addendum 2026-12-13).
 *
 * RCX-176 put every language's save in ONE transaction, but a FAILING language
 * was never driven: (a) an `ok:false` refusal on lang N RETURNED, so the joined
 * transaction COMMITTED langs < N (and the refused save's own pre-refusal
 * writes); (b) a THROWN failure on lang N rolled everything back, but the
 * handler's catch-all relabelled it `request.invalid_options` "tag_id is
 * malformed". The law now: any failing language → a throw, nothing written,
 * the failure answered as itself.
 *
 *   T. THROW leg (real engine refusal): lg-eng holds the tag, lg-spa holds it in
 *      an item whose stored id is not an integer — the item-id law refuses that
 *      language's save. Through the HANDLER: the answer is the save's own code
 *      (`request.invalid_data`), never `request.invalid_options`; the committed
 *      row is byte-identical (lg-eng still holds the tag); no TM row.
 *   R. REFUSAL leg (an `ok:false` save on the 2nd language, the save door spied;
 *      the 1st language goes through the REAL save): the call throws
 *      `record.save_failed`; the 1st language's write is rolled back.
 *   C. CONTROL: the same seeds without a failing language strip both languages
 *      (the legs above are red for the failure, not for a broken fixture).
 *
 * Mutants (each red, run 2026-12-13):
 *   - handler catch-all restored around deleteTagFromAllLangs → T red (code);
 *   - `if (!saved.ok) return result` instead of the throw → R red (lang 1 kept);
 *   - withTransaction dropped (one commit per language) → T + R red.
 *
 * SITUATION: the `zzdta` scratch section (→ matrix_test), one translatable
 * component_text_area; records created at runtime; residue asserted 0.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { componentTextAreaApiActions } from '../../src/core/api/handlers/dd_component_text_area_api.ts';
import { deleteTagFromAllLangs } from '../../src/core/components/component_text_area/tag_delete.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import * as saveComponentModule from '../../src/core/section/record/save_component.ts';
import { SUPERUSER_ID } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { cleanScratchTipo } from '../helpers/test_data.ts';

const SECTION = 'zzdta1';
const TEXT = 'zzdta2';
const TABLE = 'matrix_test';

const SITUATION = situation({
	tld: 'zzdta',
	name: 'delete_tag all or nothing',
	nodes: [
		{ tipo: SECTION, model: 'section', parent: 'dd14' },
		{ tipo: TEXT, model: 'component_text_area', parent: SECTION, is_translatable: true },
	],
});

type Item = { id: number | string; lang: string; value: string };
const ENG: Item = { id: 1, lang: 'lg-eng', value: 'EN [index-n-7]x[/index-n-7]' };
const SPA: Item = { id: 2, lang: 'lg-spa', value: 'ES [index-n-7]A[/index-n-7]' };
/** lg-spa with a stored id the item-id law refuses to write back. */
const SPA_BAD_ID: Item = { ...SPA, id: 'x' };

async function writeItems(sectionId: number, items: Item[]): Promise<void> {
	await sql.unsafe(
		`UPDATE "${TABLE}" SET string = jsonb_build_object($3::text, $4::text::jsonb)
		  WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, TEXT, JSON.stringify(items)],
	);
}

async function storedItems(sectionId: number): Promise<Item[]> {
	const rows = (await sql.unsafe(
		`SELECT string->$3 AS items FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, TEXT],
	)) as { items: Item[] | null }[];
	return rows[0]?.items ?? [];
}

async function tmRows(sectionId: number): Promise<number> {
	const rows = (await sql`
		SELECT count(*)::int AS n FROM matrix_time_machine
		WHERE section_tipo = ${SECTION} AND section_id = ${sectionId}
	`) as { n: number }[];
	return rows[0]?.n ?? 0;
}

async function seeded(items: Item[]): Promise<number> {
	const id = await createSectionRecord(SECTION, SUPERUSER_ID);
	await writeItems(id, items);
	return id;
}

/** The thrown failure of `call`, or a red test when it resolved. */
async function thrownBy(call: Promise<unknown>): Promise<DedaloError> {
	const outcome = await call.then(
		(value) => ({ threw: false as const, value }),
		(error: unknown) => ({ threw: true as const, error }),
	);
	if (!outcome.threw) throw new Error(`expected a throw, got ${JSON.stringify(outcome.value)}`);
	if (!(outcome.error instanceof DedaloError)) throw outcome.error;
	return outcome.error;
}

const context = {
	requestId: 'test',
	clientIp: '127.0.0.1',
	session: null,
	csrfCandidate: null,
	principal: { userId: SUPERUSER_ID, isGlobalAdmin: true, isDeveloper: true },
};

function callHandler(sectionId: number): Promise<unknown> {
	const action = componentTextAreaApiActions.delete_tag;
	if (action === undefined) throw new Error('delete_tag is not registered');
	return action(
		{
			action: 'delete_tag',
			source: { tipo: TEXT, section_tipo: SECTION, section_id: sectionId },
			options: { tag_id: '7', type: 'index' },
		} as unknown as Rqo,
		context,
	);
}

beforeAll(async () => {
	await assertTestDatabase('text_area_delete_tag_atomic_native');
	await ensureSituation(SITUATION);
}, 60_000);

afterAll(async () => {
	await cleanScratchTipo(SECTION, TABLE);
	expect(await dropSituation(SITUATION)).toBe(0);
});

describe('RCY-391 — delete_tag is all or nothing', () => {
	test('T. a thrown save on lang 2 rolls lang 1 back and answers as itself', async () => {
		const id = await seeded([ENG, SPA_BAD_ID]);
		const tmBefore = await tmRows(id);
		const failure = await thrownBy(callHandler(id));
		expect(failure.code).toBe('request.invalid_data');
		expect(failure.publicMessage ?? '').not.toContain('tag_id is malformed');
		expect(await storedItems(id)).toEqual([ENG, SPA_BAD_ID]);
		expect(await tmRows(id)).toBe(tmBefore);
	}, 30_000);

	test('R. an ok:false save on lang 2 throws record.save_failed; lang 1 rolled back', async () => {
		const id = await seeded([ENG, SPA]);
		const tmBefore = await tmRows(id);
		const real = saveComponentModule.saveComponentData;
		const save = spyOn(saveComponentModule, 'saveComponentData').mockImplementation(
			async (request) =>
				request.lang === 'lg-spa'
					? ({ ok: false, message: 'planted refusal' } as never)
					: real(request),
		);
		let failure: DedaloError;
		let langsSaved: string[];
		try {
			failure = await thrownBy(
				deleteTagFromAllLangs({
					componentTipo: TEXT,
					sectionTipo: SECTION,
					sectionId: id,
					tagId: '7',
					tagType: 'index',
					userId: SUPERUSER_ID,
				}),
			);
		} finally {
			langsSaved = save.mock.calls.map(([request]) => String(request.lang));
			save.mockRestore();
		}
		expect(langsSaved, 'FLOOR: lang 1 went through the real save first').toEqual([
			'lg-eng',
			'lg-spa',
		]);
		expect(failure.code).toBe('record.save_failed');
		expect(await storedItems(id)).toEqual([ENG, SPA]);
		expect(await tmRows(id)).toBe(tmBefore);
	}, 30_000);

	test('C. control: no failing language → both langs stripped, TM rows written', async () => {
		const id = await seeded([ENG, SPA]);
		const tmBefore = await tmRows(id);
		const result = await deleteTagFromAllLangs({
			componentTipo: TEXT,
			sectionTipo: SECTION,
			sectionId: id,
			tagId: '7',
			tagType: 'index',
			userId: SUPERUSER_ID,
		});
		expect(result.langsChanged).toEqual(['lg-eng', 'lg-spa']);
		const items = await storedItems(id);
		expect(items.map((item) => item.value)).toEqual(['EN x', 'ES A']);
		expect(
			await tmRows(id),
			'FLOOR: the saves leave TM rows (the legs above count them)',
		).toBeGreaterThan(tmBefore);
	}, 30_000);
});
