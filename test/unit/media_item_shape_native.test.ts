/**
 * RCY-068 — a media item's addressing keys (lang, normalized names) stay inside the
 * path grammar, and a read never throws for one that does not.
 *
 * Before: component_av's emit rescanned the disk from EVERY stored item outside any
 * catch, so ONE item with a lang like `lg-x_y` or a normalized name `a.j/pg` made the
 * path builder throw `media.invalid_identifier` / `media.invalid_extension` — and the
 * whole section read failed for every viewer. The save door did not judge the item.
 *
 * Legs: (1) the pure law; (2) the emit fails soft PER ITEM — the bad item keeps its
 * stored files_info, the good item is rescanned, nothing throws; (3) the save door
 * refuses the shape before anything is stored (scratch test3 record, swept).
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import type { MatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { mediaEmitHook } from '../../src/core/media/component_emit.ts';
import { mediaItemShapeRefusal } from '../../src/core/media/item_shape.ts';
import * as ontologyPath from '../../src/core/media/ontology_path.ts';
import { readStoredMediaItems } from '../../src/core/media/tool_support.ts';
import { EmissionContext } from '../../src/core/resolve/component_data.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { refusalOf } from '../helpers/refusal.ts';

const SECTION = 'test3';
const AV = 'test94';

describe('the media item shape (pure)', () => {
	test.each([
		[{ id: 1, lang: 'lg-spa', original_normalized_name: 'test94_test3_1.mp4' }, false],
		[{ id: 1, lang: null, files_info: [] }, false],
		[{ id: 1, lang: 'lg-nolan' }, false],
		[{ id: 1 }, false],
		[{ id: 1, lang: 'lg-x_y' }, true], // an underscore forges an identifier tail
		[{ id: 1, lang: 'spa' }, true],
		[{ id: 1, lang: 7 }, true],
		[{ id: 1, original_normalized_name: 'a.j/pg' }, true],
		[{ id: 1, original_normalized_name: '../../etc/passwd.mp4' }, true],
		[{ id: 1, modified_normalized_name: 'no_extension' }, true],
		[{ id: 1, original_normalized_name: 'tab\there.mp4' }, true],
		[{ id: 1, original_normalized_name: 'Película final.MP4' }, false],
		[{ id: 1, external_source: 'https://example.org/a.jpg' }, false],
		[{ id: 1, external_source: 'http://example.org/a.jpg' }, false],
		[{ id: 1, external_source: '/dedalo/media/a.jpg' }, false],
		[{ id: 1, external_source: '' }, false],
		[{ id: 1, external_source: null }, false],
		[{ id: 1, external_source: 'javascript:alert(1)' }, true],
		[{ id: 1, external_source: 'data:text/html,x' }, true],
		[{ id: 1, external_source: '//evil.example/a.jpg' }, true],
		[{ id: 1, external_source: '/\\evil.example/a.jpg' }, true],
		[{ id: 1, external_source: 'https://example.org/a\n.jpg' }, true],
	] as const)('%j refused: %p', (item, refused) => {
		expect(mediaItemShapeRefusal(item) !== null).toBe(refused);
	});
});

describe('the component_av emit fails soft per item (RCY-068)', () => {
	test('a stored item outside the grammar keeps its stored files_info; the read does not throw', async () => {
		const stored = [{ quality: 'original', file_exist: true, file_name: 'kept.mp4' }];
		const record = {
			section_tipo: SECTION,
			section_id: 987_655,
			columns: {
				media: {
					[AV]: [
						{ id: 1, lang: 'lg-x_y', files_info: stored },
						{ id: 2, original_normalized_name: 'a.j/pg', files_info: stored },
						// a SENTINEL only a fresh scan replaces (no such quality exists)
						{ id: 3, files_info: [{ quality: 'not_rescanned', file_exist: true }] },
					],
				},
			},
		} as unknown as MatrixRecord;
		const emission = new EmissionContext();
		await mediaEmitHook.emitItem?.({
			ddo: { tipo: AV, section_tipo: SECTION } as never,
			record,
			row: { section_tipo: SECTION, section_id: 987_655 },
			model: 'component_av',
			ddoMode: 'edit',
			ddoLang: 'lg-nolan',
			defaultMode: 'edit',
			defaultLang: 'lg-nolan',
			callerTipo: SECTION,
			emission,
			door: 'read',
			principal: undefined,
		});
		const entries = (emission.items[0] as { entries?: { id: number; files_info: unknown }[] })
			.entries;
		expect(entries?.find((entry) => entry.id === 1)?.files_info).toEqual(stored);
		expect(entries?.find((entry) => entry.id === 2)?.files_info).toEqual(stored);
		// the healthy item WAS rescanned: its stored sentinel is gone (kept, it would mean
		// the emit fell soft for EVERY item, not just the two outside the grammar)
		const healthy = entries?.find((entry) => entry.id === 3)?.files_info;
		expect(Array.isArray(healthy)).toBe(true);
		expect(JSON.stringify(healthy)).not.toContain('not_rescanned');
	});
});

describe('RCZ-124: the record-scoped path refused (a bad additional_path sibling value) fails SOFT', () => {
	test.each(['component_av', 'component_3d'] as const)(
		'%s: stored files_info, posterframe_url null, no throw',
		async (model) => {
			const stored = [{ quality: 'original', file_exist: true, file_name: 'kept.glb' }];
			const record = {
				section_tipo: SECTION,
				section_id: 987_656,
				columns: { media: { [AV]: [{ id: 1, files_info: stored }] } },
			} as unknown as MatrixRecord;
			// the resolver refuses the record's additional_path value ('box#1'), as normalizeAdditionalPath does
			const refuse = spyOn(ontologyPath, 'resolveMediaPathOptions').mockImplementation(() => {
				throw new DedaloError('media.invalid_identifier', {
					message: "additional_path 'box#1' refused",
				});
			});
			const logged = spyOn(console, 'error').mockImplementation(() => {});
			try {
				const emission = new EmissionContext();
				await mediaEmitHook.emitItem?.({
					ddo: { tipo: AV, section_tipo: SECTION } as never,
					record,
					row: { section_tipo: SECTION, section_id: 987_656 },
					model,
					ddoMode: 'edit',
					ddoLang: 'lg-nolan',
					defaultMode: 'edit',
					defaultLang: 'lg-nolan',
					callerTipo: SECTION,
					emission,
					door: 'read',
					principal: undefined,
				});
				const item = emission.items[0] as {
					entries?: { files_info: unknown }[];
					posterframe_url?: unknown;
				};
				expect(refuse).toHaveBeenCalled(); // anti-vacuity: the refusal WAS on the path
				expect(item.entries?.[0]?.files_info).toEqual(stored);
				expect(item.posterframe_url).toBeNull();
			} finally {
				refuse.mockRestore();
				logged.mockRestore();
			}
		},
	);
});

const scratch: number[] = [];
afterAll(async () => {
	for (const id of scratch) {
		await deleteSectionRecord(SECTION, id, -1);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[SECTION, id],
		);
	}
});

describe.if(DB_READY)('the save door refuses the shape (RCY-068)', () => {
	test('a media item with a forged lang or a path-shaped name is never stored', async () => {
		const sectionId = await createSectionRecord(SECTION, -1);
		scratch.push(sectionId);
		for (const item of [
			{ id: 1, lang: 'lg-x_y', files_info: [] },
			{ id: 1, original_normalized_name: '../x.mp4', files_info: [] },
		]) {
			const refusal = await refusalOf(
				saveComponentData({
					componentTipo: AV,
					sectionTipo: SECTION,
					sectionId,
					lang: 'lg-nolan',
					changedData: [{ action: 'set_data', id: null, value: [item] }],
					userId: -1,
				}),
			);
			expect(refusal.code).toBe('request.invalid_data');
		}
		expect(await readStoredMediaItems(SECTION, sectionId, AV)).toEqual([]);
		// control: a well-shaped item saves
		await saveComponentData({
			componentTipo: AV,
			sectionTipo: SECTION,
			sectionId,
			lang: 'lg-nolan',
			changedData: [{ action: 'set_data', id: null, value: [{ id: 1, files_info: [] }] }],
			userId: -1,
		});
		expect((await readStoredMediaItems(SECTION, sectionId, AV)).length).toBe(1);
	});
});
