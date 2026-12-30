/**
 * LINK TARGETS ARE NOT PROJECT-SCOPED — the limits that stay
 * (WC-2026-12-30-link-targets-not-project-scoped, owner ruling 2026-12-30).
 *
 * link_targets_acceptance_native.test.ts proves what the ruling OPENS. This file
 * proves what it does not:
 *
 *   A. FORGED REQUESTS. The server decides from the verified link, never from what
 *      the client says: an extra SECRET column, a SECRET filter or order path, a
 *      source component that is not of the section, a link the user holds no grant
 *      on, a client-sent `skip_projects_filter`, a locator to a section the link does
 *      not target — none of them tells anything about a record outside the project.
 *   B. THE dd478 RECORD LIST is a hard removal. A record outside a user's list is
 *      never shown, searched, picked or labelled — through a link too, for a global
 *      admin too — while the stored link itself survives that user's save.
 *   C. USERS AND PRIVATE PRESETS as targets keep their own rule in a search: who may
 *      see a user, and the owner of a private preset.
 *
 * Requests are the client's shapes sent through dispatchRqo. A forged request is
 * judged by OUTCOME (which rows, which strings reach the browser), not by how the
 * server refuses it: a refusal, an empty answer and a project-limited answer all
 * reveal nothing.
 *
 * Situation and identities: test/helpers/link_targets_fixture.ts (scratch TLD zzlnk).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	type Answer,
	asCount,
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
	FOREIGN_ID,
	H_CHECK,
	H_DENIED,
	H_PORTAL,
	H_PRESETS,
	H_RADIO,
	H_SELECT,
	H_USERS,
	HOST,
	HOST_EMPTY,
	HOST_LIST_COLUMNS,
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
	O_PORTAL,
	OUTSIDE_STRINGS,
	OWNED_RECORD_COUNT,
	optionsOf,
	PRESET_MINE,
	PRESET_NAME,
	PRESET_NAMES,
	PRESET_THEIRS,
	PRESETS,
	picked,
	READER_ID,
	removeLinkTargetsFixture,
	resolveCast,
	resolveChips,
	sectionRead,
	send,
	T_CAT,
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
	USER_ID,
	USER_LISTED_ID,
	USER_NAME,
	USER_NAMES,
	USERS,
	valuesOf,
	WITHHELD_STRINGS,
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

const name = (id: number) => TYPE_NAMES[id] as string;
const catalogue = (id: number) => CAT_NAMES[id] as string;
const secret = (id: number) => TYPE_SECRETS[id] as string;

const OUTSIDE_TYPES = [TYPE_OUT, TYPE_OUT_FREE];
const OUTSIDE_SECRETS = OUTSIDE_TYPES.map(secret);
const sorted = (answer: Answer) => [...answer.rows].sort((a, b) => a - b);

/** The three option links of HOST: [tipo, model]. */
const OPTION_LINKS: [string, string][] = [
	[H_SELECT, 'component_select'],
	[H_CHECK, 'component_check_box'],
	[H_RADIO, 'component_radio_button'],
];

const hostSearch = (...leaves: Record<string, unknown>[]) =>
	sectionRead(HOST, { mode: 'list', show: HOST_LIST_COLUMNS, filter: { $and: leaves } });

/** What a search answer tells: its outcome, without the rows' data. */
const outcome = (answer: Answer) => ({
	status: answer.status,
	errorCode: answer.errorCode,
	rows: answer.rows,
	total: answer.total,
});

/** The served rows that are records OUTSIDE the project. */
const outsideRows = (answer: Answer) => answer.rows.filter((id) => OUTSIDE_TYPES.includes(id));

describe('precondition: what the forgeries reach for is really there', () => {
	test('the personas: two non-admins, two global admins, a reader', () => {
		expect(cast.user).toMatchObject({ isGlobalAdmin: false });
		expect(cast.userListed).toMatchObject({ isGlobalAdmin: false });
		expect(cast.reader).toMatchObject({ isGlobalAdmin: false });
		expect(cast.adminListed).toMatchObject({ isGlobalAdmin: true });
		expect(cast.admin).toMatchObject({ isGlobalAdmin: true });
	});

	test('the admin reads the out-of-project secrets, orders by them, and finds by them', async () => {
		const secretColumn = [column(T_NAME, TYPE, H_PORTAL), column(T_SECRET, TYPE, H_PORTAL)];
		const read = await send(linkSearch('*a*', { show: secretColumn }), cast.admin);
		expect(leaked(read, OUTSIDE_SECRETS)).toEqual(OUTSIDE_SECRETS);
		const ordered = (direction: string) =>
			linkSearch('*a*', {
				sqoExtra: {
					order: [{ direction, path: [{ section_tipo: TYPE, component_tipo: T_SECRET }] }],
				},
			});
		// agate (4) < amber (1) < basalt (2) < cobalt (3)
		expect((await send(ordered('ASC'), cast.admin)).rows).toEqual([4, 1, 2, 3]);
		expect((await send(ordered('DESC'), cast.admin)).rows).toEqual([3, 2, 1, 4]);
		const bySecret = linkSearch('', { leaves: [leaf('zzlnk vault basalt*', [TYPE, T_SECRET])] });
		expect((await send(bySecret, cast.admin)).rows).toEqual([TYPE_OUT]);
	});

	test('the unforged link search of the user reaches the out-of-project types', async () => {
		expect(sorted(await send(linkSearch('*a*'), cast.user))).toEqual([
			TYPE_IN,
			TYPE_OUT,
			TYPE_WITHHELD,
			TYPE_OUT_FREE,
		]);
	});
});

describe('A. forged requests reveal nothing outside the project', () => {
	for (const who of ['user', 'reader'] as const) {
		test(`${who}: an extra SECRET column in the link's search serves no out-of-project secret`, async () => {
			for (const mode of ['edit', 'search'] as const) {
				const answer = await send(
					linkSearch('*a*', {
						mode,
						show: [column(T_NAME, TYPE, H_PORTAL), column(T_SECRET, TYPE, H_PORTAL)],
					}),
					cast[who],
				);
				expect(leaked(answer, OUTSIDE_SECRETS)).toEqual([]);
				for (const id of OUTSIDE_TYPES) expect(itemsOf(answer, T_SECRET, id)).toEqual([]);
			}
		});

		test(`${who}: an extra SECRET column in the HOST read (list, edit, refresh) or a chip serves no out-of-project secret`, async () => {
			const forgedColumns = [...HOST_LIST_COLUMNS, column(T_SECRET, TYPE, H_PORTAL)];
			const list = await send(sectionRead(HOST, { mode: 'list', show: forgedColumns }), cast[who]);
			const edit = await send(
				sectionRead(HOST, { sectionId: HOST_TO_OUT, show: forgedColumns }),
				cast[who],
			);
			const refresh = componentRead(H_PORTAL, 'component_portal', HOST, HOST_TO_OUT);
			const forgedRefresh = await send({ ...refresh, show: { ddo_map: forgedColumns } }, cast[who]);
			const chip = await send(
				resolveChips(H_PORTAL, 'component_portal', [picked(H_PORTAL, TYPE, TYPE_OUT)], {
					show: [column(T_NAME, TYPE, H_PORTAL), column(T_SECRET, TYPE, H_PORTAL)],
				}),
				cast[who],
			);
			// One assertion over the four doors, so a red names every door that leaks.
			expect({
				list: leaked(list, OUTSIDE_SECRETS),
				edit: leaked(edit, OUTSIDE_SECRETS),
				refresh: leaked(forgedRefresh, OUTSIDE_SECRETS),
				chip: leaked(chip, OUTSIDE_SECRETS),
			}).toEqual({ list: [], edit: [], refresh: [], chip: [] });
			// NOT VACUOUS: the forged reads were served, with the columns the link does show.
			expect(valuesOf(list, T_NAME)[TYPE_OUT]).toEqual([name(TYPE_OUT)]);
			expect(valuesOf(edit, T_NAME)).toEqual({ [TYPE_OUT]: [name(TYPE_OUT)] });
		});

		test(`${who}: a SECRET filter in the link's search answers a hit exactly as a miss`, async () => {
			const bySecret = (q: string) => linkSearch('', { leaves: [leaf(q, [TYPE, T_SECRET])] });
			for (const [hitQ, missQ] of [
				// Truncated, so an echo of the request can never pass for a served value.
				['zzlnk vault bas*', 'zzlnk vault bax*'],
				['zzlnk vault ag*', 'zzlnk vault ax*'],
			] as const) {
				const hit = await send(bySecret(hitQ), cast[who]);
				const miss = await send(bySecret(missQ), cast[who]);
				expect(outsideRows(hit)).toEqual([]);
				expect(outcome(hit)).toEqual(outcome(miss));
				expect(leaked(hit, OUTSIDE_STRINGS)).toEqual([]);
				const hitCount = await send(asCount(bySecret(hitQ)), cast[who]);
				const missCount = await send(asCount(bySecret(missQ)), cast[who]);
				expect(outcome(hitCount)).toEqual(outcome(missCount));
			}
		});

		test(`${who}: a SECRET leaf OR-ed beside the name leaf adds no out-of-project row`, async () => {
			// The autocomplete's filter is an $or: a forged leaf must not ride on the legitimate one.
			const forged = linkSearch('', {
				leaves: [leaf('Betx*', [TYPE, T_NAME]), leaf('zzlnk vault bas*', [TYPE, T_SECRET])],
			});
			const answer = await send(forged, cast[who]);
			expect(outsideRows(answer)).toEqual([]);
			expect(leaked(answer, OUTSIDE_STRINGS)).toEqual([]);
		});

		test(`${who}: a SECRET order path does not order the out-of-project rows`, async () => {
			const ordered = (direction: string) =>
				linkSearch('*a*', {
					sqoExtra: {
						order: [{ direction, path: [{ section_tipo: TYPE, component_tipo: T_SECRET }] }],
					},
				});
			const ascending = await send(ordered('ASC'), cast[who]);
			const descending = await send(ordered('DESC'), cast[who]);
			// By secret, 4 (agate) and 2 (basalt) swap between ASC and DESC: an answer whose
			// out-of-project rows keep one order under both was not ordered by the secret.
			expect(outsideRows(ascending)).toEqual(outsideRows(descending));
			expect(leaked(ascending, OUTSIDE_SECRETS)).toEqual([]);
			expect(leaked(descending, OUTSIDE_SECRETS)).toEqual([]);
		});

		test(`${who}: a HOST search ordered through portal > SECRET does not order hosts by an out-of-project secret`, async () => {
			const ordered = (direction: string) =>
				sectionRead(HOST, {
					mode: 'list',
					sqoExtra: {
						order: [
							{
								direction,
								path: [
									{ section_tipo: HOST, component_tipo: H_PORTAL },
									{ section_tipo: TYPE, component_tipo: T_SECRET },
								],
							},
						],
					},
				});
			// By secret, host 6 (→ agate) and host 1 (→ basalt) swap between ASC and DESC.
			const pair = (answer: Answer) =>
				answer.rows.filter((id) => id === HOST_TO_OUT || id === HOST_TO_OUT_FREE);
			const ascending = await send(ordered('ASC'), cast[who]);
			const descending = await send(ordered('DESC'), cast[who]);
			expect(pair(ascending)).toEqual(pair(descending));
		});

		test(`${who}: a link the user holds no grant on is refused, whatever it shows`, async () => {
			const answer = await send(
				linkSearch('*a*', {
					tipo: H_DENIED,
					show: [column(T_NAME, TYPE, H_DENIED), column(T_SECRET, TYPE, H_DENIED)],
				}),
				cast[who],
			);
			expect(answer.errorCode).toBe('perm.denied');
			expect(answer.rows).toEqual([]);
			expect(leaked(answer, OUTSIDE_STRINGS)).toEqual([]);
			// The count door may refuse or count the project's own types: never the four.
			const counted = await send(asCount(linkSearch('*a*', { tipo: H_DENIED })), cast[who]);
			expect([2, null]).toContain(counted.total as number | null);
			// Its stored value on the host record is not served either.
			const read = await send(
				componentRead(H_DENIED, 'component_portal', HOST, HOST_TO_OUT),
				cast[who],
			);
			expect(itemsOf(read, H_DENIED)).toEqual([]);
			expect(leaked(read, OUTSIDE_STRINGS)).toEqual([]);
			const through = await send(
				hostSearch(leaf('zzlnk vault basalt*', [HOST, H_DENIED], [TYPE, T_SECRET])),
				cast[who],
			);
			expect(through.rows).toEqual([]);
		});

		test(`${who}: a client-sent skip_projects_filter changes nothing`, async () => {
			const flag = { skip_projects_filter: true };
			const types = await send(sectionRead(TYPE, { mode: 'list', sqoExtra: flag }), cast[who]);
			expect(types.rows).toEqual([TYPE_IN, TYPE_WITHHELD]);
			const typesCount = await send(
				asCount(sectionRead(TYPE, { mode: 'list', sqoExtra: flag })),
				cast[who],
			);
			expect(typesCount.total).toBe(2);
			const hosts = await send(sectionRead(HOST, { mode: 'list', sqoExtra: flag }), cast[who]);
			expect(hosts.rows).toEqual([
				HOST_TO_OUT,
				HOST_TO_IN,
				HOST_TO_WITHHELD,
				HOST_EMPTY,
				HOST_TO_OUT_FREE,
			]);
			const opened = await send(
				sectionRead(TYPE, { sectionId: TYPE_OUT, sqoExtra: flag }),
				cast[who],
			);
			expect(opened.rows).toEqual([]);
			expect(leaked(opened, OUTSIDE_STRINGS)).toEqual([]);
			const bySecret = await send(
				sectionRead(HOST, {
					mode: 'list',
					sqoExtra: flag,
					filter: { $and: [leaf('zzlnk vault basalt*', [HOST, H_PORTAL], [TYPE, T_SECRET])] },
				}),
				cast[who],
			);
			expect(bySecret.rows).toEqual([]);
		});

		test(`${who}: a search of a section the link does not target stays project-limited`, async () => {
			// H_PORTAL targets TYPE. Naming it as the link of a CATALOGUE search opens nothing.
			const forged = linkSearch('', {
				sections: [CAT],
				leaves: [leaf('Catalogue*', [CAT, C_NAME])],
				show: [column(C_NAME, CAT, H_PORTAL)],
			});
			const answer = await send(forged, cast[who]);
			expect(answer.rows.includes(CAT_OUT)).toBe(false);
			expect(leaked(answer, [catalogue(CAT_OUT)])).toEqual([]);
			const counted = await send(asCount(forged), cast[who]);
			expect([2, null]).toContain(counted.total as number | null);
			// NOT VACUOUS: the admin's same request finds it.
			expect((await send(forged, cast.admin)).rows).toEqual([CAT_IN, CAT_OUT, CAT_WITHHELD]);
		});

		test(`${who}: a chip for a locator to a section the link does not target resolves nothing`, async () => {
			const answer = await send(
				resolveChips(H_PORTAL, 'component_portal', [picked(H_PORTAL, CAT, CAT_OUT)], {
					show: [column(C_NAME, CAT, H_PORTAL)],
				}),
				cast[who],
			);
			expect(targetsOf(answer, H_PORTAL)).toEqual([]);
			expect(itemsOf(answer, C_NAME)).toEqual([]);
			expect(leaked(answer, [catalogue(CAT_OUT)])).toEqual([]);
		});
	}

	test('user: a source component that is not of the section opens nothing (a grant row for it is planted)', async () => {
		// O_PORTAL is OTHER's portal and shows the SECRET; the profile holds a planted
		// (HOST, O_PORTAL) grant, so only the membership law stands in the way.
		const forged = linkSearch('*a*', {
			tipo: O_PORTAL,
			show: [column(T_NAME, TYPE, O_PORTAL), column(T_SECRET, TYPE, O_PORTAL)],
		});
		const answer = await send(forged, cast.user);
		const bySecret = await send(
			linkSearch('', { tipo: O_PORTAL, leaves: [leaf('zzlnk vault bas*', [TYPE, T_SECRET])] }),
			cast.user,
		);
		const chips = await send(
			resolveChips(O_PORTAL, 'component_portal', [picked(O_PORTAL, TYPE, TYPE_OUT)], {
				show: [column(T_NAME, TYPE, O_PORTAL), column(T_SECRET, TYPE, O_PORTAL)],
			}),
			cast.user,
		);
		const unsaved = await send(
			componentSave(
				O_PORTAL,
				'component_portal',
				HOST,
				'tmp',
				[{ action: 'insert', key: 0, value: picked(O_PORTAL, TYPE, TYPE_OUT) }],
				{ is_temporal: true },
			),
			cast.user,
		);
		// One assertion over the doors, so a red names every door that opens.
		expect({
			searchRows: outsideRows(answer),
			search: leaked(answer, OUTSIDE_STRINGS),
			bySecretRows: outsideRows(bySecret),
			chips: leaked(chips, OUTSIDE_STRINGS),
			unsaved: leaked(unsaved, OUTSIDE_STRINGS),
		}).toEqual({ searchRows: [], search: [], bySecretRows: [], chips: [], unsaved: [] });
		const counted = await send(asCount(forged), cast.user);
		expect([2, null]).toContain(counted.total as number | null);
	});

	test('user: a locator to a section the link does not target is not saved, in a record or in an unsaved form', async () => {
		const forged = [{ action: 'insert', key: 0, value: picked(H_PORTAL, CAT, CAT_OUT) }];
		const saved = await send(
			componentSave(H_PORTAL, 'component_portal', HOST, HOST_EMPTY, forged),
			cast.user,
		);
		expect(saved.errorCode).toBe('relation.insert_refused');
		expect(leaked(saved, [catalogue(CAT_OUT)])).toEqual([]);
		const stored = await send(sectionRead(HOST, { sectionId: HOST_EMPTY }), cast.admin);
		expect(targetsOf(stored, H_PORTAL, HOST_EMPTY)).toEqual([]);
		const unsaved = await send(
			componentSave(H_PORTAL, 'component_portal', HOST, 'tmp', forged, { is_temporal: true }),
			cast.user,
		);
		expect(unsaved.errorCode).toBe('relation.insert_refused');
		expect(targetsOf(unsaved, H_PORTAL)).toEqual([]);
		expect(leaked(unsaved, [catalogue(CAT_OUT)])).toEqual([]);
	});
});

describe('B. the dd478 record list removes a record everywhere, for a user and for a global admin', () => {
	const LISTED = ['userListed', 'adminListed'] as const;
	const ALLOWED_CATALOGUES: [number, string][] = [
		[CAT_IN, catalogue(CAT_IN)],
		[CAT_OUT, catalogue(CAT_OUT)],
	];
	/** The options a list offers, whatever stands in for a withheld stored pick. */
	const offered = (answer: Answer, tipo: string, hostId?: number) =>
		optionsOf(answer, tipo, hostId).filter(([id]) => id !== CAT_WITHHELD);

	test('CONTROL: without a list, the user and the admin see the same records by name', async () => {
		for (const who of ['user', 'admin'] as const) {
			const edit = await send(sectionRead(HOST, { sectionId: HOST_TO_WITHHELD }), cast[who]);
			expect(valuesOf(edit, T_NAME)).toEqual({ [TYPE_WITHHELD]: [name(TYPE_WITHHELD)] });
			expect(optionsOf(edit, H_SELECT, HOST_TO_WITHHELD)).toEqual([
				...ALLOWED_CATALOGUES,
				[CAT_WITHHELD, catalogue(CAT_WITHHELD)],
			]);
			const found = await send(
				hostSearch(leaf('Gamma*', [HOST, H_PORTAL], [TYPE, T_NAME])),
				cast[who],
			);
			expect(found.rows).toEqual([HOST_TO_WITHHELD]);
		}
	});

	for (const who of LISTED) {
		test(`${who}: the edit form shows nothing of a withheld type or catalogue`, async () => {
			const answer = await send(sectionRead(HOST, { sectionId: HOST_TO_WITHHELD }), cast[who]);
			expect(answer.rows).toEqual([HOST_TO_WITHHELD]);
			expect(itemsOf(answer, T_NAME, TYPE_WITHHELD)).toEqual([]);
			expect(itemsOf(answer, T_CAT, TYPE_WITHHELD)).toEqual([]);
			expect(leaked(answer, WITHHELD_STRINGS)).toEqual([]);
			for (const [tipo] of OPTION_LINKS) {
				expect(offered(answer, tipo, HOST_TO_WITHHELD)).toEqual(ALLOWED_CATALOGUES);
			}
		});

		test(`${who}: an allowed type is shown, its withheld catalogue is not`, async () => {
			const answer = await send(sectionRead(HOST, { sectionId: HOST_TO_OUT_FREE }), cast[who]);
			expect(targetsOf(answer, H_PORTAL, HOST_TO_OUT_FREE)).toEqual([[TYPE, TYPE_OUT_FREE]]);
			expect(valuesOf(answer, T_NAME)).toEqual({ [TYPE_OUT_FREE]: [name(TYPE_OUT_FREE)] });
			expect(leaked(answer, WITHHELD_STRINGS)).toEqual([]);
		});

		test(`${who}: the list cells and each link's own read show nothing of them`, async () => {
			const list = await send(
				sectionRead(HOST, { mode: 'list', show: HOST_LIST_COLUMNS }),
				cast[who],
			);
			expect(list.rows.includes(HOST_TO_WITHHELD)).toBe(true);
			expect(itemsOf(list, T_NAME, TYPE_WITHHELD)).toEqual([]);
			expect(leaked(list, WITHHELD_STRINGS)).toEqual([]);
			// NOT VACUOUS: the allowed out-of-project type is in the same list.
			expect(valuesOf(list, T_NAME)[TYPE_OUT]).toEqual([name(TYPE_OUT)]);
			const portal = await send(
				componentRead(H_PORTAL, 'component_portal', HOST, HOST_TO_WITHHELD),
				cast[who],
			);
			expect(leaked(portal, WITHHELD_STRINGS)).toEqual([]);
			for (const [tipo, model] of OPTION_LINKS) {
				const own = await send(componentRead(tipo, model, HOST, HOST_TO_WITHHELD), cast[who]);
				expect(offered(own, tipo, HOST_TO_WITHHELD)).toEqual(ALLOWED_CATALOGUES);
				expect(leaked(own, WITHHELD_STRINGS)).toEqual([]);
			}
		});

		test(`${who}: the link's search finds every type but the withheld one; the count agrees`, async () => {
			for (const mode of ['edit', 'search'] as const) {
				const request = linkSearch('*a*', { mode });
				const answer = await send(request, cast[who]);
				expect(answer.errorCode).toBeNull();
				expect(sorted(answer)).toEqual([TYPE_IN, TYPE_OUT, TYPE_OUT_FREE]);
				expect(leaked(answer, WITHHELD_STRINGS)).toEqual([]);
				expect((await send(asCount(request), cast[who])).total).toBe(3);
			}
			const gamma = await send(linkSearch('Gamma*'), cast[who]);
			expect(gamma.rows).toEqual([]);
			expect((await send(asCount(linkSearch('Gamma*')), cast[who])).total).toBe(0);
		});

		test(`${who}: a HOST search through a link never finds by a withheld record`, async () => {
			const leaves = [
				// Truncated, so an echo of the request can never pass for a served label.
				leaf('Gam*', [HOST, H_PORTAL], [TYPE, T_NAME]),
				leaf('Catalogue with*', [HOST, H_SELECT], [CAT, C_NAME]),
				leaf('Catalogue with*', [HOST, H_CHECK], [CAT, C_NAME]),
				leaf('Catalogue with*', [HOST, H_PORTAL], [TYPE, T_CAT], [CAT, C_NAME]),
			];
			for (const one of leaves) {
				const answer = await send(hostSearch(one), cast[who]);
				expect(answer.rows).toEqual([]);
				expect(leaked(answer, WITHHELD_STRINGS)).toEqual([]);
				expect([0, null]).toContain(
					(await send(asCount(hostSearch(one)), cast[who])).total as number | null,
				);
			}
			// NOT VACUOUS: the unlisted user's same searches find the hosts.
			const found = await Promise.all(
				leaves.map(async (one) => (await send(hostSearch(one), cast.user)).rows),
			);
			expect(found).toEqual([
				[HOST_TO_WITHHELD],
				[HOST_TO_WITHHELD],
				[HOST_TO_WITHHELD],
				[HOST_TO_OUT_FREE],
			]);
		});

		test(`${who}: chips of withheld records resolve nothing`, async () => {
			const type = await send(
				resolveChips(H_PORTAL, 'component_portal', [picked(H_PORTAL, TYPE, TYPE_WITHHELD)]),
				cast[who],
			);
			expect(targetsOf(type, H_PORTAL)).toEqual([]);
			expect(leaked(type, WITHHELD_STRINGS)).toEqual([]);
			for (const [tipo, model] of OPTION_LINKS) {
				const option = await send(
					resolveChips(tipo, model, [picked(tipo, CAT, CAT_WITHHELD)]),
					cast[who],
				);
				expect(targetsOf(option, tipo)).toEqual([]);
				expect(leaked(option, WITHHELD_STRINGS)).toEqual([]);
			}
			// NOT VACUOUS: a chip of an allowed out-of-project type resolves.
			const allowed = await send(
				resolveChips(H_PORTAL, 'component_portal', [picked(H_PORTAL, TYPE, TYPE_OUT)]),
				cast[who],
			);
			expect(valuesOf(allowed, T_NAME)).toEqual({ [TYPE_OUT]: [name(TYPE_OUT)] });
		});

		test(`${who}: an unsaved form offers and resolves nothing withheld`, async () => {
			for (const [tipo, model] of OPTION_LINKS) {
				const options = await send(
					componentRead(tipo, model, HOST, 'tmp', { is_temporal: true }),
					cast[who],
				);
				expect(optionsOf(options, tipo)).toEqual(ALLOWED_CATALOGUES);
				const pick = await send(
					componentSave(
						tipo,
						model,
						HOST,
						'tmp',
						[{ action: 'insert', key: 0, value: picked(tipo, CAT, CAT_WITHHELD) }],
						{ is_temporal: true },
					),
					cast[who],
				);
				expect(targetsOf(pick, tipo)).toEqual([]);
				expect(leaked(pick, WITHHELD_STRINGS)).toEqual([]);
			}
			const pick = await send(
				componentSave(
					H_PORTAL,
					'component_portal',
					HOST,
					'tmp',
					[{ action: 'insert', key: 0, value: picked(H_PORTAL, TYPE, TYPE_WITHHELD) }],
					{ is_temporal: true },
				),
				cast[who],
			);
			expect(targetsOf(pick, H_PORTAL)).toEqual([]);
			expect(leaked(pick, WITHHELD_STRINGS)).toEqual([]);
		});

		test(`${who}: the withheld type does not open, list or save at its own section`, async () => {
			const list = await send(sectionRead(TYPE, { mode: 'list' }), cast[who]);
			expect(list.rows.includes(TYPE_WITHHELD)).toBe(false);
			const opened = await send(sectionRead(TYPE, { sectionId: TYPE_WITHHELD }), cast[who]);
			expect(opened.rows).toEqual([]);
			expect(leaked(opened, WITHHELD_STRINGS)).toEqual([]);
			const saved = await send(
				componentSave(T_NAME, 'component_input_text', TYPE, TYPE_WITHHELD, [
					{
						action: 'update',
						key: 0,
						value: { id: 1, lang: 'lg-nolan', value: 'zzlnk overwritten' },
					},
				]),
				cast[who],
			);
			expect(saved.errorCode).toBe('perm.out_of_scope');
			const after = await send(sectionRead(TYPE, { sectionId: TYPE_WITHHELD }), cast.admin);
			expect(valuesOf(after, T_NAME)).toEqual({ [TYPE_WITHHELD]: [name(TYPE_WITHHELD)] });
		});
	}

	test('the TYPE list of each listed identity: the list AND the project for the user, the list alone for the admin', async () => {
		expect((await send(sectionRead(TYPE, { mode: 'list' }), cast.userListed)).rows).toEqual([
			TYPE_IN,
		]);
		expect((await send(sectionRead(TYPE, { mode: 'list' }), cast.adminListed)).rows).toEqual([
			TYPE_IN,
			TYPE_OUT,
			TYPE_OUT_FREE,
		]);
	});

	// LAST in this block: these cases write.
	for (const who of LISTED) {
		test(`${who}: picking a withheld record is refused and stores nothing`, async () => {
			const type = await send(
				componentSave(H_PORTAL, 'component_portal', HOST, HOST_EMPTY, [
					{ action: 'insert', key: 0, value: picked(H_PORTAL, TYPE, TYPE_WITHHELD) },
				]),
				cast[who],
			);
			expect(type.errorCode).toBe('relation.insert_refused');
			expect(leaked(type, WITHHELD_STRINGS)).toEqual([]);
			for (const [tipo, model] of OPTION_LINKS) {
				const option = await send(
					componentSave(tipo, model, HOST, HOST_EMPTY, [
						{ action: 'insert', key: 0, value: picked(tipo, CAT, CAT_WITHHELD) },
					]),
					cast[who],
				);
				expect(option.errorCode).toBe('relation.insert_refused');
				expect(leaked(option, WITHHELD_STRINGS)).toEqual([]);
			}
			const stored = await send(sectionRead(HOST, { sectionId: HOST_EMPTY }), cast.admin);
			expect(targetsOf(stored, H_PORTAL, HOST_EMPTY)).toEqual([]);
			for (const [tipo] of OPTION_LINKS) {
				expect(targetsOf(stored, tipo, HOST_EMPTY)).toEqual([]);
			}
		});
	}

	test('the stored link to a withheld record SURVIVES a save by a user who cannot see it', async () => {
		// userListed adds an allowed type next to the withheld one, and an allowed
		// catalogue next to the withheld one: nothing they cannot see is dropped.
		const portal = await send(
			componentSave(H_PORTAL, 'component_portal', HOST, HOST_TO_WITHHELD, [
				{ action: 'insert', key: 1, value: picked(H_PORTAL, TYPE, TYPE_OUT) },
			]),
			cast.userListed,
		);
		expect(portal.errorCode).toBeNull();
		expect(leaked(portal, WITHHELD_STRINGS)).toEqual([]);
		expect(valuesOf(portal, T_NAME)).toEqual({ [TYPE_OUT]: [name(TYPE_OUT)] });
		const check = await send(
			componentSave(H_CHECK, 'component_check_box', HOST, HOST_TO_WITHHELD, [
				{ action: 'insert', key: 1, value: picked(H_CHECK, CAT, CAT_IN) },
			]),
			cast.userListed,
		);
		expect(check.errorCode).toBeNull();
		expect(leaked(check, WITHHELD_STRINGS)).toEqual([]);

		const stored = await send(sectionRead(HOST, { sectionId: HOST_TO_WITHHELD }), cast.admin);
		expect(targetsOf(stored, H_PORTAL, HOST_TO_WITHHELD)).toEqual([
			[TYPE, TYPE_WITHHELD],
			[TYPE, TYPE_OUT],
		]);
		expect(targetsOf(stored, H_CHECK, HOST_TO_WITHHELD)).toEqual([
			[CAT, CAT_WITHHELD],
			[CAT, CAT_IN],
		]);
		expect(valuesOf(stored, T_NAME)).toEqual({
			[TYPE_WITHHELD]: [name(TYPE_WITHHELD)],
			[TYPE_OUT]: [name(TYPE_OUT)],
		});
		// And the admin WITH the same list saves beside it as well, dropping nothing.
		const again = await send(
			componentSave(H_PORTAL, 'component_portal', HOST, HOST_TO_WITHHELD, [
				{ action: 'insert', key: 2, value: picked(H_PORTAL, TYPE, TYPE_OUT_FREE) },
			]),
			cast.adminListed,
		);
		expect(again.errorCode).toBeNull();
		expect(leaked(again, WITHHELD_STRINGS)).toEqual([]);
		const final = await send(sectionRead(HOST, { sectionId: HOST_TO_WITHHELD }), cast.admin);
		expect(targetsOf(final, H_PORTAL, HOST_TO_WITHHELD)).toEqual([
			[TYPE, TYPE_WITHHELD],
			[TYPE, TYPE_OUT],
			[TYPE, TYPE_OUT_FREE],
		]);
	});
});

describe('C. Users and private presets as targets keep their own rule in a search', () => {
	const userSearch = linkSearch('', {
		tipo: H_USERS,
		sections: [USERS],
		leaves: [leaf('zzlnk_*', [USERS, USER_NAME])],
	});
	const presetSearch = linkSearch('', {
		tipo: H_PRESETS,
		sections: [PRESETS],
		leaves: [leaf('zzlnk preset*', [PRESETS, PRESET_NAME])],
	});
	const foreignName = USER_NAMES[FOREIGN_ID] as string;
	const theirPreset = PRESET_NAMES[PRESET_THEIRS] as string;

	test("user: the Users link's search finds the users of their project, never the foreign one", async () => {
		const answer = await send(userSearch, cast.user);
		expect(answer.errorCode).toBeNull();
		expect(sorted(answer)).toEqual([USER_ID, USER_LISTED_ID, READER_ID]);
		expect(leaked(answer, [foreignName])).toEqual([]);
		expect((await send(asCount(userSearch), cast.user)).total).toBe(3);
		// NOT VACUOUS: the admin's same search finds the foreign user.
		expect((await send(userSearch, cast.admin)).rows.includes(FOREIGN_ID)).toBe(true);
	});

	test("user: the presets link's search finds their own preset, never another user's private one", async () => {
		const answer = await send(presetSearch, cast.user);
		expect(answer.errorCode).toBeNull();
		expect(answer.rows).toEqual([PRESET_MINE]);
		expect(leaked(answer, [theirPreset])).toEqual([]);
		expect((await send(asCount(presetSearch), cast.user)).total).toBe(1);
		expect(sorted(await send(presetSearch, cast.admin))).toEqual([PRESET_MINE, PRESET_THEIRS]);
	});

	test('user: a HOST search through the Users or presets link does not find by a record they may not see', async () => {
		const byUser = (q: string) => hostSearch(leaf(q, [HOST, H_USERS], [USERS, USER_NAME]));
		const byPreset = (q: string) => hostSearch(leaf(q, [HOST, H_PRESETS], [PRESETS, PRESET_NAME]));
		expect((await send(byUser('zzlnk_foreign*'), cast.user)).rows).toEqual([]);
		expect((await send(byPreset('zzlnk preset theirs*'), cast.user)).rows).toEqual([]);
		// NOT VACUOUS, both ways: the admin finds the host; the user finds by what is theirs.
		expect((await send(byUser('zzlnk_foreign*'), cast.admin)).rows).toEqual([HOST_TO_OUT]);
		expect((await send(byPreset('zzlnk preset theirs*'), cast.admin)).rows).toEqual([HOST_TO_OUT]);
		expect((await send(byUser('zzlnk_user*'), cast.user)).rows).toEqual([HOST_TO_IN]);
		expect((await send(byPreset('zzlnk preset mine*'), cast.user)).rows).toEqual([HOST_TO_IN]);
	});

	test('user: a search-panel chip of a user or preset they may not see resolves nothing', async () => {
		const foreign = await send(
			resolveChips(H_USERS, 'component_portal', [picked(H_USERS, USERS, FOREIGN_ID)]),
			cast.user,
		);
		expect(targetsOf(foreign, H_USERS)).toEqual([]);
		expect(leaked(foreign, [foreignName])).toEqual([]);
		const theirs = await send(
			resolveChips(H_PRESETS, 'component_portal', [picked(H_PRESETS, PRESETS, PRESET_THEIRS)]),
			cast.user,
		);
		expect(targetsOf(theirs, H_PRESETS)).toEqual([]);
		expect(leaked(theirs, [theirPreset])).toEqual([]);
		// NOT VACUOUS: their own resolve.
		const self = await send(
			resolveChips(H_USERS, 'component_portal', [picked(H_USERS, USERS, USER_ID)]),
			cast.user,
		);
		expect(valuesOf(self, USER_NAME)).toEqual({ [USER_ID]: [USER_NAMES[USER_ID] as string] });
		const mine = await send(
			resolveChips(H_PRESETS, 'component_portal', [picked(H_PRESETS, PRESETS, PRESET_MINE)]),
			cast.user,
		);
		expect(valuesOf(mine, PRESET_NAME)).toEqual({
			[PRESET_MINE]: [PRESET_NAMES[PRESET_MINE] as string],
		});
	});

	test('user: the root user is never offered by the Users link', async () => {
		const everyone = linkSearch('', {
			tipo: H_USERS,
			sections: [USERS],
			leaves: [leaf('*', [USERS, USER_NAME])],
		});
		const answer = await send(everyone, cast.user);
		expect(answer.errorCode).toBeNull();
		expect(answer.rows.length).toBeGreaterThan(0);
		expect(answer.rows.filter((id) => id <= 0)).toEqual([]);
	});

	test('user: the filter value of a locator they may not see finds nothing more than it stores', async () => {
		// A raw locator filter is a containment on the HOST's own stored value: it
		// tells what the host record itself (which the user may read) stores.
		const answer = await send(
			hostSearch(locatorLeaf(H_USERS, HOST, { section_tipo: USERS, section_id: FOREIGN_ID })),
			cast.user,
		);
		expect(answer.errorCode).toBeNull();
		expect(answer.rows.filter((id) => id !== HOST_TO_OUT)).toEqual([]);
		expect(leaked(answer, [secret(TYPE_OUT), secret(TYPE_OUT_FREE)])).toEqual([]);
	});
});
