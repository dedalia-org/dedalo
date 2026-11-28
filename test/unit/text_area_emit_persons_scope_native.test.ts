/**
 * RCD-03 — the text_area EMIT persons feed is SCOPED to the reader
 * (WC-2026-11-28-text-area-emit-persons-scoped).
 *
 * The edit read and the scalar save echo of a text_area declaring
 * `properties.tags_persons` embed `related_sections` (the referencing records +
 * their relation_list cells) and `tags_persons` (each referencing record's
 * persons). Before this gate the emit hook built both with NO principal: a
 * project-IN editor was served the cells and persons of a project-OUT record.
 * The feed now answers to the SAME scope as its gated twins — related_search
 * (WC-2026-10-22-related-search-one-scope) and get_tags_info
 * (WC-2026-11-10-tags-info-read-door): an out-of-scope referencing record is
 * absent (pointer and cells, in SQL), each owner's persons component needs its
 * pair grant (a refused owner is skipped + one perm.out_of_scope notice), and a
 * hook run with no principal fails CLOSED.
 *
 * Every narrowing is a PAIR: the same call as a superuser carries the sentinel,
 * so the negative half cannot pass by the feed being empty everywhere.
 *
 * Situation: the shared `zztags` scratch ontology (test/helpers/zztags_situation.ts,
 * zztags12 = the note section's relation_list → zztags5) + the get_tags_info
 * door fixture (test/helpers/tags_info_door_fixture.ts: 937351 OUT carries the
 * SENTINEL title, 937352 IN), both swept in afterAll with residue asserted.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { textAreaEmitHook } from '../../src/core/components/component_text_area/emit.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { EmissionContext } from '../../src/core/resolve/component_data.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { dropSituation, ensureSituation } from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { mustGet } from '../helpers/assert.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';
import {
	installTagsInfoDoorFixture,
	removeTagsInfoDoorFixture,
	TAGS_HOST_ID,
	TAGS_HOST_TEXT,
	TAGS_PERSON_OF_IN,
	TAGS_PERSON_OF_OUT,
	TAGS_PERSONAS,
	TAGS_RELATED_IN_ID,
	TAGS_RELATED_IN_TITLE,
	TAGS_RELATED_OUT_ID,
	TAGS_RELATED_OUT_TITLE,
} from '../helpers/tags_info_door_fixture.ts';
import {
	ZZTAGS_NOTE_SECTION,
	ZZTAGS_NOTE_TITLE,
	ZZTAGS_PERSONS_PORTAL,
	ZZTAGS_SECTION,
	ZZTAGS_SITUATION,
	ZZTAGS_TEXT_AREA,
} from '../helpers/zztags_situation.ts';

registerSessionCleanup();

const SENTINEL = TAGS_RELATED_OUT_TITLE;
const LANG = 'lg-spa';

type Persona = keyof typeof TAGS_PERSONAS | 'ADMIN';
type Item = Record<string, unknown> & { tipo?: string };
interface SectionsEntry {
	typo: string;
	tipo: string;
	section_tipo: unknown[];
	value: { section_tipo: string; section_id: unknown }[];
}
interface Related {
	context: Record<string, unknown>[];
	data: (Record<string, unknown> & { value?: unknown })[];
}

async function contextOf(persona: Persona): Promise<Record<string, unknown>> {
	const userId = persona === 'ADMIN' ? -1 : TAGS_PERSONAS[persona].userId;
	const token = createSession(userId, `zztags_${persona.toLowerCase()}`, persona === 'ADMIN');
	const session = getSession(token) as Record<string, unknown> | null;
	return {
		requestId: `rcd03-${persona}`,
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal: await resolvePrincipal(userId),
	};
}

const source = (extra: Record<string, unknown> = {}) => ({
	model: 'component_text_area',
	tipo: ZZTAGS_TEXT_AREA,
	section_tipo: ZZTAGS_SECTION,
	section_id: TAGS_HOST_ID,
	mode: 'edit',
	lang: LANG,
	...extra,
});

function textAreaItem(body: unknown): Item {
	const items = (body as { data?: { data?: Item[] } }).data?.data ?? [];
	return mustGet(
		items.find((item) => item.tipo === ZZTAGS_TEXT_AREA),
		`${ZZTAGS_TEXT_AREA} item in the response`,
	);
}

/** The edit read through the real dispatch door (component get_data). */
async function editRead(persona: Persona): Promise<{ body: unknown; item: Item }> {
	const response = await dispatchRqo(
		{
			action: 'read',
			dd_api: 'dd_core_api',
			source: source({ action: 'get_data' }),
		} as unknown as Rqo,
		(await contextOf(persona)) as never,
	);
	expect(response.status).toBe(200);
	return { body: response.body, item: textAreaItem(response.body) };
}

/** A scalar save of the UNCHANGED host text through the real dispatch door. */
async function save(persona: Persona): Promise<{ body: unknown; item: Item }> {
	const response = await dispatchRqo(
		{
			action: 'save',
			dd_api: 'dd_core_api',
			prevent_lock: true,
			source: source(),
			data: {
				entries: [],
				changed_data: [
					{ action: 'update', id: 1, value: { id: 1, lang: LANG, value: TAGS_HOST_TEXT } },
				],
			},
		} as unknown as Rqo,
		(await contextOf(persona)) as never,
	);
	expect(response.status).toBe(200);
	return { body: response.body, item: textAreaItem(response.body) };
}

const sectionsOf = (item: Item): SectionsEntry =>
	mustGet(
		((item.related_sections as Related | undefined)?.data ?? []).find(
			(entry) => entry.typo === 'sections',
		) as SectionsEntry | undefined,
		'related_sections sections item',
	);
const relatedIds = (item: Item) =>
	sectionsOf(item)
		.value.map((l) => Number(l.section_id))
		.sort();
const ownerIds = (item: Item) =>
	[
		...new Set(
			((item.tags_persons as { section_id: unknown }[]) ?? []).map((p) => Number(p.section_id)),
		),
	].sort();
const cellValues = (item: Item) =>
	((item.related_sections as Related).data ?? [])
		.filter((entry) => entry.tipo === ZZTAGS_NOTE_TITLE)
		.flatMap((entry) => entry.value as string[]);
const noticeCodes = (body: unknown) =>
	((body as { notices?: { code: string }[] }).notices ?? []).map((n) => n.code);

/** Nothing of the out-of-scope referencing record: title, id, nor its person. */
function expectNoHiddenRecord(body: unknown): void {
	const bytes = JSON.stringify(body);
	expect(bytes).not.toContain(SENTINEL);
	expect(bytes).not.toContain(String(TAGS_RELATED_OUT_ID));
	expect(bytes).not.toContain(String(TAGS_PERSON_OF_OUT));
}

const ADMIN_PRINCIPAL: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

beforeAll(async () => {
	await assertTestDatabase('text_area_emit_persons_scope_native');
	await ensureSituation(ZZTAGS_SITUATION);
	await installTagsInfoDoorFixture();
});

afterAll(async () => {
	// The saves' dd542 activity rows are ours; the fixture sweep takes the host TM rows.
	await sql.unsafe(
		`DELETE FROM matrix_activity
		 WHERE section_tipo = 'dd542'
		   AND misc->'dd551'->0->'value'->>'section_tipo' = $1
		   AND misc->'dd551'->0->'value'->>'section_id' = $2`,
		[ZZTAGS_SECTION, String(TAGS_HOST_ID)],
	);
	await removeTagsInfoDoorFixture();
	expect(await dropSituation(ZZTAGS_SITUATION)).toBe(0);
});

describe('edit read (get_data) — the embedded feed answers to the reader', () => {
	test('E1 a project-IN reader: no trace of the project-OUT referencing record; the in-scope one is served', async () => {
		const { body, item } = await editRead('CONTROL');
		expectNoHiddenRecord(body);
		expect(sectionsOf(item).value).toEqual([
			{ section_tipo: ZZTAGS_NOTE_SECTION, section_id: TAGS_RELATED_IN_ID },
		]);
		// Pair law: the reader IS served the in-scope record's cell and persons.
		expect(cellValues(item)).toEqual([TAGS_RELATED_IN_TITLE]);
		expect(ownerIds(item)).toEqual([TAGS_RELATED_IN_ID]);
		expect(noticeCodes(body)).not.toContain('perm.out_of_scope');
	});

	test('E2 the superuser on the same call carries the sentinel (E1 is not vacuous)', async () => {
		const { body, item } = await editRead('ADMIN');
		expect(JSON.stringify(body)).toContain(SENTINEL);
		expect(relatedIds(item)).toEqual([TAGS_RELATED_IN_ID, TAGS_RELATED_OUT_ID].sort());
		expect(cellValues(item).sort()).toEqual([TAGS_RELATED_IN_TITLE, SENTINEL].sort());
		expect(ownerIds(item)).toEqual([TAGS_RELATED_IN_ID, TAGS_RELATED_OUT_ID].sort());
	});

	test('E3 persons SOURCE component (zztags9) at 0 ⇒ tags_persons [] + perm.out_of_scope; control served', async () => {
		const reader = await editRead('NO_PERSONS_COMPONENT');
		expect(reader.item.tags_persons).toEqual([]);
		expect(noticeCodes(reader.body)).toContain('perm.out_of_scope');
		// The related record itself is still listed (only its persons are withheld).
		expect(relatedIds(reader.item)).toEqual([TAGS_RELATED_IN_ID]);

		const control = await editRead('CONTROL');
		const persons = control.item.tags_persons as { section_id: unknown; data: unknown }[];
		expect(persons.map((p) => p.data)).toEqual(
			[TAGS_HOST_ID, TAGS_PERSON_OF_IN].map((id) => ({
				section_tipo: ZZTAGS_SECTION,
				section_id: id,
				component_tipo: ZZTAGS_PERSONS_PORTAL,
			})),
		);
		expect(noticeCodes(control.body)).not.toContain('perm.out_of_scope');
	});
});

describe('save echo — the item that REPLACES the client data is scoped the same', () => {
	test('S1 a project-IN editor saves: the echo carries no trace of the project-OUT record', async () => {
		const { body, item } = await save('EDITOR');
		expectNoHiddenRecord(body);
		expect(sectionsOf(item).value).toEqual([
			{ section_tipo: ZZTAGS_NOTE_SECTION, section_id: TAGS_RELATED_IN_ID },
		]);
		expect(cellValues(item)).toEqual([TAGS_RELATED_IN_TITLE]);
		expect(ownerIds(item)).toEqual([TAGS_RELATED_IN_ID]);
	});

	test('S3 persons SOURCE component at 0 ⇒ echo tags_persons [] + perm.out_of_scope on the SAVE envelope; EDITOR served', async () => {
		const reader = await save('EDITOR_NO_PERSONS');
		expect(reader.item.tags_persons).toEqual([]);
		expect(noticeCodes(reader.body)).toContain('perm.out_of_scope');
		expect(relatedIds(reader.item)).toEqual([TAGS_RELATED_IN_ID]);

		const control = await save('EDITOR');
		expect(ownerIds(control.item)).toEqual([TAGS_RELATED_IN_ID]);
		expect(noticeCodes(control.body)).not.toContain('perm.out_of_scope');
	});

	test('S2 the superuser save echo carries the sentinel (S1 is not vacuous)', async () => {
		const { body, item } = await save('ADMIN');
		expect(JSON.stringify(body)).toContain(SENTINEL);
		expect(ownerIds(item)).toEqual([TAGS_RELATED_IN_ID, TAGS_RELATED_OUT_ID].sort());
	});
});

describe('no principal — the hook fails CLOSED', () => {
	async function decorate(principal: Principal | undefined): Promise<Item> {
		const table = mustGet(await getMatrixTableFromTipo(ZZTAGS_SECTION), 'host table');
		const record = mustGet(
			await readMatrixRecord(table, ZZTAGS_SECTION, TAGS_HOST_ID),
			'scratch host record',
		);
		const item: Item = {
			section_id: TAGS_HOST_ID,
			section_tipo: ZZTAGS_SECTION,
			tipo: ZZTAGS_TEXT_AREA,
			mode: 'edit',
			lang: LANG,
			entries: [{ id: 1, lang: LANG, value: TAGS_HOST_TEXT }],
		};
		const decorateItem = mustGet(textAreaEmitHook.decorateItem, 'text_area decorateItem');
		await decorateItem(item as never, {
			ddo: { tipo: ZZTAGS_TEXT_AREA, section_tipo: ZZTAGS_SECTION, mode: 'edit' } as never,
			record,
			row: { section_tipo: ZZTAGS_SECTION, section_id: TAGS_HOST_ID },
			model: 'component_text_area',
			ddoMode: 'edit',
			ddoLang: LANG,
			defaultMode: 'edit',
			defaultLang: LANG,
			callerTipo: ZZTAGS_SECTION,
			emission: new EmissionContext([item as never]),
			door: 'read',
			principal,
		});
		return item;
	}

	test('F1 principal undefined ⇒ the WC-065 empty sections item + tags_persons []; a principal is served', async () => {
		const closed = await decorate(undefined);
		expect(closed.related_sections).toEqual({
			context: [],
			data: [{ typo: 'sections', tipo: ZZTAGS_SECTION, section_tipo: [], value: [] }],
		});
		expect(closed.tags_persons).toEqual([]);

		const open = await decorate(ADMIN_PRINCIPAL);
		expect(relatedIds(open)).toEqual([TAGS_RELATED_IN_ID, TAGS_RELATED_OUT_ID].sort());
		expect(ownerIds(open).length).toBeGreaterThan(0);
	});
});
