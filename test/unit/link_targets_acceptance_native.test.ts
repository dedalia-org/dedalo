/**
 * LINK TARGETS ARE NOT PROJECT-SCOPED — the user story, end to end through the API
 * door (WC-2026-12-30-link-targets-not-project-scoped, owner ruling 2026-12-30).
 *
 * THE CASE. A regular user of one project edits a host record whose portal points at
 * a Type of ANOTHER project, whose select points at a Catalogue of another project.
 * They read "(restricted)" where the type's catalogue should be, and could not find
 * the types outside their project to link them.
 *
 * THE RULING, as asserted here:
 *   1. who may read a link sees what it shows of its targets, whatever project they
 *      are in — portal, select, check_box and radio_button alike, in the edit form,
 *      in a list cell, in a search-panel chip and in an unsaved form;
 *   2. the link's search finds those targets, the count agrees, and a writer may pick
 *      and save one;
 *   3. a search of the HOST section THROUGH the link follows the same rule, only for
 *      the fields the link shows — a field it does not show (the type's SECRET)
 *      keeps the project limit;
 *   4. OPENING or EDITING the target record stays closed, and the target section's
 *      own list and search stay limited to the user's projects.
 *
 * Every request is the client's (common.js build_rqo_show / build_rqo_search,
 * component_common.js save), sent through dispatchRqo as a NON-ADMIN; every
 * expectation is an exact id or label. The kept limits (forged requests, the dd478
 * list, Users and private presets) are link_targets_limits_native.test.ts.
 *
 * Situation and identities: test/helpers/link_targets_fixture.ts (scratch TLD zzlnk).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { getComponentFilterTipo } from '../../src/core/ontology/resolver.ts';
import {
	type Answer,
	asCount,
	C_FILTER,
	C_NAME,
	CAT,
	CAT_IN,
	CAT_NAMES,
	CAT_OUT,
	CAT_WITHHELD,
	type Cast,
	column,
	componentRead,
	componentSave,
	H_CHECK,
	H_FILTER,
	H_PORTAL,
	H_RADIO,
	H_SELECT,
	HOST,
	HOST_EMPTY,
	HOST_LIST_COLUMNS,
	HOST_OTHER_PROJECT,
	HOST_TO_IN,
	HOST_TO_OUT,
	HOST_TO_OUT_FREE,
	HOST_TO_WITHHELD,
	installLinkTargetsFixture,
	itemsOf,
	leaf,
	leaked,
	linkSearch,
	locatorLeaf,
	OUTSIDE_STRINGS,
	OWNED_RECORD_COUNT,
	optionsOf,
	picked,
	removeLinkTargetsFixture,
	resolveCast,
	resolveChips,
	sectionRead,
	send,
	T_CAT,
	T_FILTER,
	T_NAME,
	T_SECRET,
	TYPE,
	TYPE_IN,
	TYPE_NAMES,
	TYPE_OUT,
	TYPE_OUT_FREE,
	TYPE_SECRETS,
	TYPE_WITHHELD,
	targetsOf,
	valuesOf,
} from '../helpers/link_targets_fixture.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

let cast: Cast;

beforeAll(async () => {
	await installLinkTargetsFixture();
	cast = await resolveCast();
}, 120_000);

afterAll(async () => {
	const removed = await removeLinkTargetsFixture();
	expect(removed.identitiesRemoved).toBe(OWNED_RECORD_COUNT);
	expect(removed.residue).toBe(0);
});

/** The two non-admin readers of the story, by name (resolved in beforeAll). */
const READERS = ['user', 'reader'] as const;

const ALL_TYPES = [TYPE_IN, TYPE_OUT, TYPE_WITHHELD, TYPE_OUT_FREE];
const SECRETS = Object.values(TYPE_SECRETS);

const name = (id: number) => TYPE_NAMES[id] as string;
const catalogue = (id: number) => CAT_NAMES[id] as string;

/** Every catalogue, as an option list: [id, label]. */
const EVERY_CATALOGUE: [number, string][] = [
	[CAT_IN, catalogue(CAT_IN)],
	[CAT_OUT, catalogue(CAT_OUT)],
	[CAT_WITHHELD, catalogue(CAT_WITHHELD)],
];

/** The three option links of HOST: [tipo, model]. */
const OPTION_LINKS: [string, string][] = [
	[H_SELECT, 'component_select'],
	[H_CHECK, 'component_check_box'],
	[H_RADIO, 'component_radio_button'],
];

/** A HOST list search filtered by `leaves`, as the search panel sends it. */
const hostSearch = (...leaves: Record<string, unknown>[]) =>
	sectionRead(HOST, { mode: 'list', show: HOST_LIST_COLUMNS, filter: { $and: leaves } });

/** The served rows, sorted (a search's row ORDER is not what these cases are about). */
const sorted = (answer: Answer) => [...answer.rows].sort((a, b) => a - b);

/** A served answer: no error, HTTP 200. */
function expectServed(answer: Answer): void {
	expect(answer.errorCode).toBeNull();
	expect(answer.status).toBe(200);
}

describe('precondition: the situation is what the story says', () => {
	test('HOST, TYPE and CATALOGUE are project-gated by their own component_filter', async () => {
		expect(await getComponentFilterTipo(HOST)).toBe(H_FILTER);
		expect(await getComponentFilterTipo(TYPE)).toBe(T_FILTER);
		expect(await getComponentFilterTipo(CAT)).toBe(C_FILTER);
	});

	test('the user and the reader are NON-admins; the admin is one', () => {
		expect(cast.user).toMatchObject({ isGlobalAdmin: false, isDeveloper: false });
		expect(cast.reader).toMatchObject({ isGlobalAdmin: false, isDeveloper: false });
		expect(cast.admin).toMatchObject({ isGlobalAdmin: true });
	});

	test('the out-of-project values are REAL: the admin reads every name and secret at TYPE', async () => {
		const answer = await send(
			sectionRead(TYPE, {
				mode: 'list',
				show: [column(T_NAME, TYPE, TYPE), column(T_SECRET, TYPE, TYPE)],
			}),
			cast.admin,
		);
		expectServed(answer);
		expect(answer.rows).toEqual(ALL_TYPES);
		expect(valuesOf(answer, T_NAME)).toEqual({
			[TYPE_IN]: [name(TYPE_IN)],
			[TYPE_OUT]: [name(TYPE_OUT)],
			[TYPE_WITHHELD]: [name(TYPE_WITHHELD)],
			[TYPE_OUT_FREE]: [name(TYPE_OUT_FREE)],
		});
		expect(leaked(answer, SECRETS)).toEqual(SECRETS);
	});
});

describe('1. a link shows its targets, whatever project they are in', () => {
	for (const who of READERS) {
		test(`${who}: the edit form shows the out-of-project type and its out-of-project catalogue`, async () => {
			const answer = await send(sectionRead(HOST, { sectionId: HOST_TO_OUT }), cast[who]);
			expectServed(answer);
			expect(answer.rows).toEqual([HOST_TO_OUT]);
			expect(targetsOf(answer, H_PORTAL, HOST_TO_OUT)).toEqual([[TYPE, TYPE_OUT]]);
			expect(valuesOf(answer, T_NAME)).toEqual({ [TYPE_OUT]: [name(TYPE_OUT)] });
			expect(valuesOf(answer, T_CAT)).toEqual({ [TYPE_OUT]: [catalogue(CAT_OUT)] });
			// What the link does NOT show stays unshown.
			expect(itemsOf(answer, T_SECRET)).toEqual([]);
			expect(leaked(answer, SECRETS)).toEqual([]);
		});

		test(`${who}: the portal's own refresh read (get_data) shows the same`, async () => {
			const answer = await send(
				componentRead(H_PORTAL, 'component_portal', HOST, HOST_TO_OUT),
				cast[who],
			);
			expectServed(answer);
			expect(targetsOf(answer, H_PORTAL, HOST_TO_OUT)).toEqual([[TYPE, TYPE_OUT]]);
			expect(valuesOf(answer, T_NAME)).toEqual({ [TYPE_OUT]: [name(TYPE_OUT)] });
			expect(valuesOf(answer, T_CAT)).toEqual({ [TYPE_OUT]: [catalogue(CAT_OUT)] });
			expect(leaked(answer, SECRETS)).toEqual([]);
		});

		test(`${who}: the list cells show them too, row by row`, async () => {
			const answer = await send(
				sectionRead(HOST, { mode: 'list', show: HOST_LIST_COLUMNS }),
				cast[who],
			);
			expectServed(answer);
			// The host of the OTHER project is not theirs to list: the HOST limit is untouched.
			expect(answer.rows).toEqual([
				HOST_TO_OUT,
				HOST_TO_IN,
				HOST_TO_WITHHELD,
				HOST_EMPTY,
				HOST_TO_OUT_FREE,
			]);
			expect(targetsOf(answer, H_PORTAL, HOST_TO_OUT)).toEqual([[TYPE, TYPE_OUT]]);
			expect(targetsOf(answer, H_PORTAL, HOST_TO_IN)).toEqual([[TYPE, TYPE_IN]]);
			expect(targetsOf(answer, H_PORTAL, HOST_TO_WITHHELD)).toEqual([[TYPE, TYPE_WITHHELD]]);
			expect(targetsOf(answer, H_PORTAL, HOST_EMPTY)).toEqual([]);
			expect(targetsOf(answer, H_PORTAL, HOST_TO_OUT_FREE)).toEqual([[TYPE, TYPE_OUT_FREE]]);
			expect(valuesOf(answer, T_NAME)).toEqual({
				[TYPE_IN]: [name(TYPE_IN)],
				[TYPE_OUT]: [name(TYPE_OUT)],
				[TYPE_WITHHELD]: [name(TYPE_WITHHELD)],
				[TYPE_OUT_FREE]: [name(TYPE_OUT_FREE)],
			});
			expect(valuesOf(answer, T_CAT)).toEqual({
				[TYPE_IN]: [catalogue(CAT_IN)],
				[TYPE_OUT]: [catalogue(CAT_OUT)],
				[TYPE_WITHHELD]: [catalogue(CAT_IN)],
				[TYPE_OUT_FREE]: [catalogue(CAT_WITHHELD)],
			});
			// The option links' cells: the labels of what each host stores.
			expect(valuesOf(answer, H_SELECT)[HOST_TO_OUT]).toEqual([catalogue(CAT_OUT)]);
			expect(valuesOf(answer, H_CHECK)[HOST_TO_OUT]).toEqual([
				catalogue(CAT_IN),
				catalogue(CAT_OUT),
			]);
			expect(valuesOf(answer, H_RADIO)[HOST_TO_OUT]).toEqual([catalogue(CAT_OUT)]);
			expect(leaked(answer, SECRETS)).toEqual([]);
		});

		test(`${who}: select, check_box and radio_button offer EVERY catalogue and keep what is stored`, async () => {
			const answer = await send(sectionRead(HOST, { sectionId: HOST_TO_OUT }), cast[who]);
			expectServed(answer);
			for (const [tipo] of OPTION_LINKS) {
				expect(optionsOf(answer, tipo, HOST_TO_OUT)).toEqual(EVERY_CATALOGUE);
			}
			expect(targetsOf(answer, H_SELECT, HOST_TO_OUT)).toEqual([[CAT, CAT_OUT]]);
			expect(targetsOf(answer, H_CHECK, HOST_TO_OUT)).toEqual([
				[CAT, CAT_IN],
				[CAT, CAT_OUT],
			]);
			expect(targetsOf(answer, H_RADIO, HOST_TO_OUT)).toEqual([[CAT, CAT_OUT]]);
		});

		test(`${who}: each option link's own read (get_data) offers every catalogue`, async () => {
			for (const [tipo, model] of OPTION_LINKS) {
				const answer = await send(componentRead(tipo, model, HOST, HOST_TO_OUT), cast[who]);
				expectServed(answer);
				expect(optionsOf(answer, tipo, HOST_TO_OUT)).toEqual(EVERY_CATALOGUE);
			}
		});
	}
});

describe('2. the search panel and the unsaved form resolve the same targets', () => {
	for (const who of READERS) {
		test(`${who}: a search-panel chip of the out-of-project type resolves its name and catalogue`, async () => {
			const answer = await send(
				resolveChips(H_PORTAL, 'component_portal', [picked(H_PORTAL, TYPE, TYPE_OUT)]),
				cast[who],
			);
			expectServed(answer);
			expect(targetsOf(answer, H_PORTAL)).toEqual([[TYPE, TYPE_OUT]]);
			expect(valuesOf(answer, T_NAME)).toEqual({ [TYPE_OUT]: [name(TYPE_OUT)] });
			expect(valuesOf(answer, T_CAT)).toEqual({ [TYPE_OUT]: [catalogue(CAT_OUT)] });
			expect(leaked(answer, SECRETS)).toEqual([]);
		});

		test(`${who}: a search-panel chip of the out-of-project catalogue resolves in select, check_box and radio_button`, async () => {
			for (const [tipo, model] of OPTION_LINKS) {
				const answer = await send(
					resolveChips(tipo, model, [picked(tipo, CAT, CAT_OUT)]),
					cast[who],
				);
				expectServed(answer);
				expect(targetsOf(answer, tipo)).toEqual([[CAT, CAT_OUT]]);
				expect(valuesOf(answer, C_NAME)).toEqual({ [CAT_OUT]: [catalogue(CAT_OUT)] });
			}
		});

		test(`${who}: an unsaved form's option links offer every catalogue`, async () => {
			for (const [tipo, model] of OPTION_LINKS) {
				const answer = await send(
					componentRead(tipo, model, HOST, 'tmp', { is_temporal: true }),
					cast[who],
				);
				expectServed(answer);
				expect(optionsOf(answer, tipo)).toEqual(EVERY_CATALOGUE);
				expect(targetsOf(answer, tipo)).toEqual([]);
			}
		});
	}

	test('user: a pick in an unsaved form resolves the out-of-project type and catalogue', async () => {
		const portal = await send(
			componentSave(
				H_PORTAL,
				'component_portal',
				HOST,
				'tmp',
				[{ action: 'insert', key: 0, value: picked(H_PORTAL, TYPE, TYPE_OUT) }],
				{ is_temporal: true },
			),
			cast.user,
		);
		expectServed(portal);
		expect(targetsOf(portal, H_PORTAL)).toEqual([[TYPE, TYPE_OUT]]);
		expect(valuesOf(portal, T_NAME)).toEqual({ [TYPE_OUT]: [name(TYPE_OUT)] });
		expect(valuesOf(portal, T_CAT)).toEqual({ [TYPE_OUT]: [catalogue(CAT_OUT)] });
		expect(leaked(portal, SECRETS)).toEqual([]);

		for (const [tipo, model] of OPTION_LINKS) {
			const option = await send(
				componentSave(
					tipo,
					model,
					HOST,
					'tmp',
					[{ action: 'insert', key: 0, value: picked(tipo, CAT, CAT_OUT) }],
					{ is_temporal: true },
				),
				cast.user,
			);
			expectServed(option);
			expect(targetsOf(option, tipo)).toEqual([[CAT, CAT_OUT]]);
			expect(optionsOf(option, tipo)).toEqual(EVERY_CATALOGUE);
		}
	});
});

describe("3. the link's own search finds targets outside the project", () => {
	test('user (edit form): every type is found, with its name and catalogue; the count equals the rows', async () => {
		const request = linkSearch('*a*');
		const answer = await send(request, cast.user);
		expectServed(answer);
		expect(sorted(answer)).toEqual(ALL_TYPES);
		expect(valuesOf(answer, T_NAME)).toEqual({
			[TYPE_IN]: [name(TYPE_IN)],
			[TYPE_OUT]: [name(TYPE_OUT)],
			[TYPE_WITHHELD]: [name(TYPE_WITHHELD)],
			[TYPE_OUT_FREE]: [name(TYPE_OUT_FREE)],
		});
		expect(valuesOf(answer, T_CAT)).toEqual({
			[TYPE_IN]: [catalogue(CAT_IN)],
			[TYPE_OUT]: [catalogue(CAT_OUT)],
			[TYPE_WITHHELD]: [catalogue(CAT_IN)],
			[TYPE_OUT_FREE]: [catalogue(CAT_WITHHELD)],
		});
		expect(leaked(answer, SECRETS)).toEqual([]);
		const counted = await send(asCount(request), cast.user);
		expectServed(counted);
		expect(counted.total).toBe(answer.rows.length);
		expect(counted.total).toBe(4);
	});

	test('user: a typed name finds exactly the out-of-project type; a miss finds nothing; the counts agree', async () => {
		const hit = await send(linkSearch('Beta*'), cast.user);
		expectServed(hit);
		expect(hit.rows).toEqual([TYPE_OUT]);
		expect(valuesOf(hit, T_NAME)).toEqual({ [TYPE_OUT]: [name(TYPE_OUT)] });
		expect((await send(asCount(linkSearch('Beta*')), cast.user)).total).toBe(1);
		const miss = await send(linkSearch('Betx*'), cast.user);
		expectServed(miss);
		expect(miss.rows).toEqual([]);
		expect((await send(asCount(linkSearch('Betx*')), cast.user)).total).toBe(0);
	});

	for (const who of READERS) {
		test(`${who} (search panel): the link's search offers every type as a filter value`, async () => {
			const request = linkSearch('*a*', { mode: 'search' });
			const answer = await send(request, cast[who]);
			expectServed(answer);
			expect(sorted(answer)).toEqual(ALL_TYPES);
			expect(valuesOf(answer, T_NAME)[TYPE_OUT]).toEqual([name(TYPE_OUT)]);
			expect(valuesOf(answer, T_NAME)[TYPE_OUT_FREE]).toEqual([name(TYPE_OUT_FREE)]);
			expect(leaked(answer, SECRETS)).toEqual([]);
			const counted = await send(asCount(request), cast[who]);
			expectServed(counted);
			expect(counted.total).toBe(4);
		});
	}
});

describe('4. a HOST search through a link follows the link, only for what it shows', () => {
	for (const who of READERS) {
		test(`${who}: through portal > name, the hosts of an out-of-project type are found`, async () => {
			const beta = hostSearch(leaf('Beta*', [HOST, H_PORTAL], [TYPE, T_NAME]));
			const found = await send(beta, cast[who]);
			expectServed(found);
			expect(found.rows).toEqual([HOST_TO_OUT]);
			expect((await send(asCount(beta), cast[who])).total).toBe(1);
			const delta = await send(
				hostSearch(leaf('Delta*', [HOST, H_PORTAL], [TYPE, T_NAME])),
				cast[who],
			);
			expect(delta.rows).toEqual([HOST_TO_OUT_FREE]);
			const miss = await send(
				hostSearch(leaf('Betx*', [HOST, H_PORTAL], [TYPE, T_NAME])),
				cast[who],
			);
			expectServed(miss);
			expect(miss.rows).toEqual([]);
		});

		test(`${who}: through portal > catalogue (the label the portal shows), the same`, async () => {
			const found = await send(
				hostSearch(leaf('Catalogue outside*', [HOST, H_PORTAL], [TYPE, T_CAT], [CAT, C_NAME])),
				cast[who],
			);
			expectServed(found);
			expect(found.rows).toEqual([HOST_TO_OUT]);
		});

		test(`${who}: through select, check_box and radio_button > catalogue name, the same`, async () => {
			for (const [tipo] of OPTION_LINKS) {
				const found = await send(
					hostSearch(leaf('Catalogue outside*', [HOST, tipo], [CAT, C_NAME])),
					cast[who],
				);
				expectServed(found);
				expect(found.rows).toEqual([HOST_TO_OUT]);
			}
		});

		test(`${who}: a picked out-of-project target works as the filter value`, async () => {
			const byType = await send(
				hostSearch(locatorLeaf(H_PORTAL, HOST, { section_tipo: TYPE, section_id: TYPE_OUT })),
				cast[who],
			);
			expectServed(byType);
			expect(byType.rows).toEqual([HOST_TO_OUT]);
			const byCatalogue = await send(
				hostSearch(locatorLeaf(H_SELECT, HOST, { section_tipo: CAT, section_id: CAT_OUT })),
				cast[who],
			);
			expectServed(byCatalogue);
			expect(byCatalogue.rows).toEqual([HOST_TO_OUT]);
		});

		test(`${who}: through the SECRET (a field the link does not show) the project limit stays`, async () => {
			const secretOf = (q: string) => hostSearch(leaf(q, [HOST, H_PORTAL], [TYPE, T_SECRET]));
			// The secret of the OUT-of-project type: a hit must answer exactly as a miss.
			const hit = await send(secretOf('zzlnk vault basalt*'), cast[who]);
			const miss = await send(secretOf('zzlnk vault basalx*'), cast[who]);
			expect(hit.rows).toEqual([]);
			expect({ status: hit.status, errorCode: hit.errorCode, rows: hit.rows }).toEqual({
				status: miss.status,
				errorCode: miss.errorCode,
				rows: miss.rows,
			});
			const hitCount = await send(asCount(secretOf('zzlnk vault basalt*')), cast[who]);
			const missCount = await send(asCount(secretOf('zzlnk vault basalx*')), cast[who]);
			expect(hitCount.total).toBe(missCount.total);
			expect([0, null]).toContain(hitCount.total as number | null);
			// NOT VACUOUS: the value is there — the admin's same search finds the host…
			expect((await send(secretOf('zzlnk vault basalt*'), cast.admin)).rows).toEqual([HOST_TO_OUT]);
			// …and their OWN project's type, whose secret they hold a grant on, still answers.
			expect((await send(secretOf('zzlnk vault amber*'), cast[who])).rows).toEqual([HOST_TO_IN]);
		});

		test(`${who}: the host of the other project is never found through a link`, async () => {
			const alpha = hostSearch(leaf('Alpha*', [HOST, H_PORTAL], [TYPE, T_NAME]));
			expect((await send(alpha, cast[who])).rows).toEqual([HOST_TO_IN]);
			expect((await send(alpha, cast.admin)).rows).toEqual([HOST_TO_IN, HOST_OTHER_PROJECT]);
		});
	}
});

describe('5. opening or editing the target record stays closed', () => {
	for (const who of READERS) {
		test(`${who}: the TYPE list and search stay limited to their project`, async () => {
			const list = await send(sectionRead(TYPE, { mode: 'list' }), cast[who]);
			expectServed(list);
			expect(list.rows).toEqual([TYPE_IN, TYPE_WITHHELD]);
			expect((await send(asCount(sectionRead(TYPE, { mode: 'list' })), cast[who])).total).toBe(2);
			const everyName = { $and: [leaf('*a*', [TYPE, T_NAME])] };
			const search = await send(sectionRead(TYPE, { mode: 'list', filter: everyName }), cast[who]);
			expect(search.rows).toEqual([TYPE_IN, TYPE_WITHHELD]);
			const beta = { $and: [leaf('Beta*', [TYPE, T_NAME])] };
			const outside = await send(sectionRead(TYPE, { mode: 'list', filter: beta }), cast[who]);
			expectServed(outside);
			expect(outside.rows).toEqual([]);
			expect(
				(await send(asCount(sectionRead(TYPE, { mode: 'list', filter: beta })), cast[who])).total,
			).toBe(0);
		});

		test(`${who}: the TYPE list with its columns serves their project's records only`, async () => {
			const answer = await send(
				sectionRead(TYPE, {
					mode: 'list',
					show: [column(T_NAME, TYPE, TYPE), column(T_SECRET, TYPE, TYPE)],
				}),
				cast[who],
			);
			expectServed(answer);
			expect(valuesOf(answer, T_NAME)).toEqual({
				[TYPE_IN]: [name(TYPE_IN)],
				[TYPE_WITHHELD]: [name(TYPE_WITHHELD)],
			});
			expect(valuesOf(answer, T_SECRET)).toEqual({
				[TYPE_IN]: [TYPE_SECRETS[TYPE_IN] as string],
				[TYPE_WITHHELD]: [TYPE_SECRETS[TYPE_WITHHELD] as string],
			});
			expect(leaked(answer, OUTSIDE_STRINGS)).toEqual([]);
		});

		test(`${who}: the CATALOGUE list stays limited to their project`, async () => {
			const list = await send(sectionRead(CAT, { mode: 'list' }), cast[who]);
			expectServed(list);
			expect(list.rows).toEqual([CAT_IN, CAT_WITHHELD]);
		});

		test(`${who}: OPENING the out-of-project type serves nothing (their own type opens)`, async () => {
			for (const id of [TYPE_OUT, TYPE_OUT_FREE]) {
				const opened = await send(sectionRead(TYPE, { sectionId: id }), cast[who]);
				expect(opened.rows).toEqual([]);
				expect(opened.items).toEqual([]);
				expect(leaked(opened, OUTSIDE_STRINGS)).toEqual([]);
			}
			const own = await send(sectionRead(TYPE, { sectionId: TYPE_IN }), cast[who]);
			expectServed(own);
			expect(own.rows).toEqual([TYPE_IN]);
			expect(valuesOf(own, T_NAME)).toEqual({ [TYPE_IN]: [name(TYPE_IN)] });
			expect(valuesOf(own, T_SECRET)).toEqual({ [TYPE_IN]: [TYPE_SECRETS[TYPE_IN] as string] });
		});

		test(`${who}: a component read AT the out-of-project type serves nothing`, async () => {
			for (const tipo of [T_NAME, T_SECRET]) {
				const answer = await send(
					componentRead(tipo, 'component_input_text', TYPE, TYPE_OUT),
					cast[who],
				);
				expect(itemsOf(answer, tipo)).toEqual([]);
				expect(leaked(answer, OUTSIDE_STRINGS)).toEqual([]);
			}
			const own = await send(
				componentRead(T_NAME, 'component_input_text', TYPE, TYPE_IN),
				cast[who],
			);
			expectServed(own);
			expect(valuesOf(own, T_NAME)).toEqual({ [TYPE_IN]: [name(TYPE_IN)] });
		});

		test(`${who}: the out-of-project catalogue does not open either`, async () => {
			const opened = await send(sectionRead(CAT, { sectionId: CAT_OUT }), cast[who]);
			expect(opened.rows).toEqual([]);
			expect(opened.items).toEqual([]);
			expect(leaked(opened, OUTSIDE_STRINGS)).toEqual([]);
		});
	}

	test('user: SAVING into the out-of-project type is refused and changes nothing', async () => {
		const rename = (id: number, value: string) =>
			componentSave(T_NAME, 'component_input_text', TYPE, id, [
				{ action: 'update', key: 0, value: { id: 1, lang: 'lg-nolan', value } },
			]);
		const refused = await send(rename(TYPE_OUT, 'zzlnk overwritten'), cast.user);
		expect(refused.errorCode).toBe('perm.out_of_scope');
		expect(refused.status).toBe(403);
		const after = await send(sectionRead(TYPE, { sectionId: TYPE_OUT }), cast.admin);
		expect(valuesOf(after, T_NAME)).toEqual({ [TYPE_OUT]: [name(TYPE_OUT)] });
		// NOT VACUOUS: the same save into their OWN project's type is admitted.
		const admitted = await send(rename(TYPE_IN, name(TYPE_IN)), cast.user);
		expectServed(admitted);
		expect(valuesOf(admitted, T_NAME)).toEqual({ [TYPE_IN]: [name(TYPE_IN)] });
	});

	test("user: SAVING the out-of-project type's own link is refused too", async () => {
		const refused = await send(
			componentSave(T_CAT, 'component_select', TYPE, TYPE_OUT, [
				{ action: 'insert', key: 0, value: picked(T_CAT, CAT, CAT_IN) },
			]),
			cast.user,
		);
		expect(refused.errorCode).toBe('perm.out_of_scope');
		const after = await send(sectionRead(TYPE, { sectionId: TYPE_OUT }), cast.admin);
		expect(targetsOf(after, T_CAT, TYPE_OUT)).toEqual([[CAT, CAT_OUT]]);
	});
});

// LAST: these cases write. Everything above reads the situation as installed.
describe('6. a writer picks an out-of-project target and saves it', () => {
	test('user: search, pick the found type, save — and every re-read shows it', async () => {
		const found = await send(linkSearch('Delta*'), cast.user);
		expectServed(found);
		expect(found.rows).toEqual([TYPE_OUT_FREE]);
		const pickedId = found.rows[0] as number;

		const saved = await send(
			componentSave(H_PORTAL, 'component_portal', HOST, HOST_EMPTY, [
				{ action: 'insert', key: 0, value: picked(H_PORTAL, TYPE, pickedId) },
			]),
			cast.user,
		);
		expectServed(saved);
		expect(targetsOf(saved, H_PORTAL, HOST_EMPTY)).toEqual([[TYPE, TYPE_OUT_FREE]]);
		expect(valuesOf(saved, T_NAME)).toEqual({ [TYPE_OUT_FREE]: [name(TYPE_OUT_FREE)] });

		const refreshed = await send(
			componentRead(H_PORTAL, 'component_portal', HOST, HOST_EMPTY),
			cast.user,
		);
		expect(targetsOf(refreshed, H_PORTAL, HOST_EMPTY)).toEqual([[TYPE, TYPE_OUT_FREE]]);
		expect(valuesOf(refreshed, T_NAME)).toEqual({ [TYPE_OUT_FREE]: [name(TYPE_OUT_FREE)] });

		const reopened = await send(sectionRead(HOST, { sectionId: HOST_EMPTY }), cast.user);
		expectServed(reopened);
		expect(targetsOf(reopened, H_PORTAL, HOST_EMPTY)).toEqual([[TYPE, TYPE_OUT_FREE]]);
		expect(valuesOf(reopened, T_NAME)).toEqual({ [TYPE_OUT_FREE]: [name(TYPE_OUT_FREE)] });
		expect(valuesOf(reopened, T_CAT)).toEqual({ [TYPE_OUT_FREE]: [catalogue(CAT_WITHHELD)] });
		expect(leaked(reopened, SECRETS)).toEqual([]);

		// The stored link is the admin's truth too, and the host is now found through it.
		const stored = await send(sectionRead(HOST, { sectionId: HOST_EMPTY }), cast.admin);
		expect(targetsOf(stored, H_PORTAL, HOST_EMPTY)).toEqual([[TYPE, TYPE_OUT_FREE]]);
		const through = await send(
			hostSearch(leaf('Delta*', [HOST, H_PORTAL], [TYPE, T_NAME])),
			cast.user,
		);
		expect(through.rows).toEqual([HOST_EMPTY, HOST_TO_OUT_FREE]);
	});

	test('user: select, check_box and radio_button save an out-of-project catalogue', async () => {
		for (const [tipo, model] of OPTION_LINKS) {
			const saved = await send(
				componentSave(tipo, model, HOST, HOST_EMPTY, [
					{ action: 'insert', key: 0, value: picked(tipo, CAT, CAT_OUT) },
				]),
				cast.user,
			);
			expectServed(saved);
			expect(targetsOf(saved, tipo, HOST_EMPTY)).toEqual([[CAT, CAT_OUT]]);
			expect(optionsOf(saved, tipo, HOST_EMPTY)).toEqual(EVERY_CATALOGUE);
		}
		const reopened = await send(sectionRead(HOST, { sectionId: HOST_EMPTY }), cast.user);
		for (const [tipo] of OPTION_LINKS) {
			expect(targetsOf(reopened, tipo, HOST_EMPTY)).toEqual([[CAT, CAT_OUT]]);
		}
		const listed = await send(
			sectionRead(HOST, { mode: 'list', show: HOST_LIST_COLUMNS }),
			cast.user,
		);
		for (const [tipo] of OPTION_LINKS) {
			expect(valuesOf(listed, tipo)[HOST_EMPTY]).toEqual([catalogue(CAT_OUT)]);
		}
	});

	test('reader: a read-only link saves nothing (the component grant is unchanged)', async () => {
		const refused = await send(
			componentSave(H_PORTAL, 'component_portal', HOST, HOST_TO_IN, [
				{ action: 'insert', key: 1, value: picked(H_PORTAL, TYPE, TYPE_OUT) },
			]),
			cast.reader,
		);
		expect(refused.errorCode).toBe('perm.denied');
		expect(refused.status).toBe(403);
		const stored = await send(sectionRead(HOST, { sectionId: HOST_TO_IN }), cast.admin);
		expect(targetsOf(stored, H_PORTAL, HOST_TO_IN)).toEqual([[TYPE, TYPE_IN]]);
	});
});
