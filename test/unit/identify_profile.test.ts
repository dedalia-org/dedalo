/**
 * Identification profiles are CURATORIAL data — authored by hand, edited as a
 * collection is studied. So the gate is that a wrong profile is refused loudly
 * rather than quietly doing less than it claims.
 *
 * The failure this file exists to prevent: a criterion whose path no longer
 * resolves being skipped instead of raised. Ranked output hides that perfectly —
 * scores still come out, still look plausible, and are simply computed from
 * fewer features than the curator configured.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	MAX_PATH_HOPS,
	ProfileError,
	parseProfile,
	validateProfilePaths,
	validateProfilePreviewComponent,
} from '../../src/core/identify/profile.ts';
import {
	getModelByTipo,
	getRecursiveChildrenTipos,
	getSectionRealTipo,
} from '../../src/core/ontology/resolver.ts';
import { editScopeComponents } from '../../src/core/ontology/virtual_scope.ts';
import { getElementTargetSectionTipos } from '../../src/core/relations/request_config/build.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { installScratchToolConfig } from '../helpers/tool_config_fixture.ts';

const PATH = [{ section_tipo: 'test3', component_tipo: 'test145' }];

/** A minimal valid profile; each test perturbs one thing. */
function profile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: 'coins',
		label: 'Coins',
		sectionTipos: ['test3'],
		criteria: [
			{
				id: 'legend',
				label: 'Legend',
				path: PATH,
				role: 'identifying',
				weight: 2,
				mode: 'date_overlap',
				tolerance: 0,
			},
		],
		...overrides,
	};
}

describe('parseProfile', () => {
	test('parses a minimal profile and applies defaults', () => {
		const parsed = parseProfile(
			profile({ criteria: [{ id: 'legend', path: PATH, role: 'identifying' }] }),
		);
		expect(parsed.criteria[0]?.mode).toBe('same_locator');
		expect(parsed.criteria[0]?.required).toBe(false);
		expect(parsed.thresholds).toEqual({ sameType: 0.85, candidate: 0.5 });
		expect(parsed.exactSetIdentity).toBe(false);
		expect(parsed.typeSectionTipo).toBeNull();
		// no picture declared is the normal case, and it is a NULL, not a ''
		expect(parsed.previewComponent).toBeNull();
	});

	test('keeps the declared previewComponent', () => {
		expect(parseProfile(profile({ previewComponent: 'test99' })).previewComponent).toBe('test99');
		expect(parseProfile(profile({ previewComponent: null })).previewComponent).toBeNull();
		expect(() => parseProfile(profile({ previewComponent: '' }))).toThrow(ProfileError);
	});

	test('refuses a profile with no identifying criterion', () => {
		// Every candidate would score identically — the profile could only ever
		// say "everything matches equally".
		expect(() =>
			parseProfile(
				profile({
					criteria: [{ id: 'weight', path: PATH, role: 'descriptive' }],
				}),
			),
		).toThrow(ProfileError);
	});

	test('refuses unknown roles and match modes', () => {
		expect(() =>
			parseProfile(profile({ criteria: [{ id: 'x', path: PATH, role: 'sort_of' }] })),
		).toThrow(/unknown role/);
		expect(() =>
			parseProfile(
				profile({ criteria: [{ id: 'x', path: PATH, role: 'identifying', mode: 'vibes' }] }),
			),
		).toThrow(/unknown match mode/);
	});

	test('refuses a tolerance-based mode with no tolerance', () => {
		// 'within tolerance' with no tolerance is not a comparison at all.
		expect(() =>
			parseProfile(
				profile({
					criteria: [{ id: 'w', path: PATH, role: 'identifying', mode: 'numeric_tolerance' }],
				}),
			),
		).toThrow(/sets no tolerance/);
	});

	test('refuses duplicate criterion ids', () => {
		expect(() =>
			parseProfile(
				profile({
					criteria: [
						{ id: 'dup', path: PATH, role: 'identifying' },
						{ id: 'dup', path: PATH, role: 'identifying' },
					],
				}),
			),
		).toThrow(/duplicate criterion id/);
	});

	test('refuses thresholds that can never be satisfied', () => {
		expect(() => parseProfile(profile({ thresholds: { sameType: 0.4, candidate: 0.9 } }))).toThrow(
			/nothing could ever be a candidate/,
		);
		expect(() => parseProfile(profile({ thresholds: { sameType: 1.5 } }))).toThrow(/within 0\.\.1/);
	});

	test('refuses an empty, missing or absurdly deep path', () => {
		expect(() => parseProfile(profile({ criteria: [{ id: 'x', role: 'identifying' }] }))).toThrow(
			/no field path/,
		);
		expect(() =>
			parseProfile(profile({ criteria: [{ id: 'x', path: [], role: 'identifying' }] })),
		).toThrow(/no field path/);
		const deep = Array.from({ length: MAX_PATH_HOPS + 2 }, () => PATH[0]);
		expect(() =>
			parseProfile(profile({ criteria: [{ id: 'x', path: deep, role: 'identifying' }] })),
		).toThrow(new RegExp(`max ${MAX_PATH_HOPS}`));
	});

	test('the parse gate and the walker cap the same thing: HOPS, not steps', () => {
		// One definition, two gates (profile.ts re-exports MAX_PATH_HOPS from the
		// walker). A path of N steps performs N-1 hops, so the deepest ACCEPTABLE
		// path has MAX_PATH_HOPS + 1 steps — refusing it here would mean parse-time
		// refusing a path the reader would happily walk.
		const atCap = Array.from({ length: MAX_PATH_HOPS + 1 }, () => PATH[0]);
		expect(
			parseProfile(profile({ criteria: [{ id: 'x', path: atCap, role: 'identifying' }] }))
				.criteria[0]?.path,
		).toHaveLength(MAX_PATH_HOPS + 1);
	});

	test('refuses a profile that applies to nothing', () => {
		expect(() => parseProfile(profile({ sectionTipos: [] }))).toThrow(/applies to no section/);
	});

	test('refuses a negative weight', () => {
		expect(() =>
			parseProfile(
				profile({ criteria: [{ id: 'x', path: PATH, role: 'identifying', weight: -1 }] }),
			),
		).toThrow(/must not be negative/);
	});
});

describe('validateProfilePaths', () => {
	test('accepts a path whose every hop exists', async () => {
		await expect(validateProfilePaths(parseProfile(profile()))).resolves.toBeUndefined();
	});

	test('throws on a component that does not exist — never skips it', async () => {
		const parsed = parseProfile(
			profile({
				criteria: [
					{
						id: 'gone',
						path: [{ section_tipo: 'test3', component_tipo: 'test999999' }],
						role: 'identifying',
					},
				],
			}),
		);
		await expect(validateProfilePaths(parsed)).rejects.toThrow(/does not exist/);
	});

	test('throws when a component exists but lives in ANOTHER section', async () => {
		// The silent-failure case this catches: test52 is real, but declared here
		// under dd64 (langs), whose matrix table has no such column-key — the read
		// would resolve nothing and the criterion would score as "not recorded"
		// forever, with no error anywhere.
		const parsed = parseProfile(
			profile({
				criteria: [
					{
						id: 'misplaced',
						path: [{ section_tipo: 'dd64', component_tipo: 'test52' }],
						role: 'identifying',
					},
				],
			}),
		);
		await expect(validateProfilePaths(parsed)).rejects.toThrow(/does not contain it/);
	});

	test('throws when a path tries to continue through a non-relation', async () => {
		// test145 is a component_date: a field, not a route to one.
		const parsed = parseProfile(
			profile({
				criteria: [
					{
						id: 'through_a_date',
						path: [...PATH, ...PATH],
						role: 'identifying',
					},
				],
			}),
		);
		await expect(validateProfilePaths(parsed)).rejects.toThrow(/cannot continue through it/);
	});
});

describe('a criterion nothing would compare is refused by name (RDA-807, RDA-808)', () => {
	const RELATION = 'test80'; // component_portal
	const TEXT = 'test52'; // component_input_text
	const DATE = 'test145'; // component_date
	const validate = (component_tipo: string, overrides: Record<string, unknown> = {}) =>
		validateProfilePaths(
			parseProfile(
				profile({
					criteria: [
						{ id: 'gate', path: PATH, role: 'identifying', mode: 'date_overlap', tolerance: 0 },
						{
							id: 'judged',
							path: [{ section_tipo: 'test3', component_tipo }],
							role: 'identifying',
							tolerance: 1,
							...overrides,
						},
					],
				}),
			),
		);

	test('image_similarity: no leg of the engine compares it', async () => {
		await expect(validate('test99', { mode: 'image_similarity' })).rejects.toThrow(
			/'judged' uses match mode 'image_similarity', which the engine does not compare yet/,
		);
	});

	test('a mode that cannot read its component: the DEFAULT mode on a text field first of all', async () => {
		await expect(validate(TEXT)).rejects.toThrow(
			/'judged' uses match mode 'same_locator', which compares locators, but 'test52'/,
		);
		for (const [component, mode] of [
			[DATE, 'same_term'],
			[RELATION, 'normalized_text'],
			[TEXT, 'numeric_tolerance'],
			[TEXT, 'date_overlap'],
		] as const) {
			await expect(validate(component, { mode })).rejects.toThrow(ProfileError);
		}
	});

	test('a field that stores no comparable value is refused under every mode (RDA-1703, RDA-1638)', async () => {
		for (const [component, model] of [
			['test99', 'component_image'],
			['test100', 'component_geolocation'],
			['test18', 'component_json'],
			['test102', 'component_section_id'],
			['test25', 'component_relation_index'],
			['test201', 'component_relation_children'],
		] as const) {
			expect({ component, model: await getModelByTipo(component) }).toEqual({ component, model });
			for (const mode of ['same_locator', 'same_term', 'normalized_text', 'numeric_tolerance']) {
				await expect(validate(component, { mode })).rejects.toThrow(
					/stores no value a criterion can compare/,
				);
			}
		}
	});

	test('each mode is accepted on a component that holds what it compares', async () => {
		await expect(validate(RELATION)).resolves.toBeUndefined();
		await expect(validate(TEXT, { mode: 'normalized_text' })).resolves.toBeUndefined();
		await expect(validate(DATE, { mode: 'date_overlap' })).resolves.toBeUndefined();
	});

	test("an 'ignored' criterion is switched off, so it is not judged", async () => {
		await expect(
			validate('test99', { mode: 'image_similarity', role: 'ignored' }),
		).resolves.toBeUndefined();
	});
});

describe('a path no record of the profile can walk is refused (RDA-1638)', () => {
	const LEGEND = { section_tipo: 'test65', component_tipo: 'test159' };
	const PORTAL = 'test80'; // component_portal of test3
	const validate = (path: unknown[], role = 'identifying') =>
		validateProfilePaths(
			parseProfile(
				profile({
					criteria: [
						{ id: 'gate', path: PATH, role: 'identifying', mode: 'date_overlap', tolerance: 0 },
						{ id: 'judged', path, role, mode: 'normalized_text' },
					],
				}),
			),
		);

	test('it starts outside the profile sections: the relation was forgotten', async () => {
		await expect(validate([LEGEND])).rejects.toThrow(/'judged' starts at section 'test65'/);
		await expect(validate([LEGEND], 'ignored')).resolves.toBeUndefined();
	});

	test('its relation leads to another section, or stores no links', async () => {
		const targets = await getElementTargetSectionTipos(PORTAL, 'test3');
		expect(targets.length).toBeGreaterThan(0);
		expect(targets).not.toContain('test65');
		const via = (component_tipo: string) => [{ section_tipo: 'test3', component_tipo }, LEGEND];
		await expect(validate(via(PORTAL))).rejects.toThrow(/but that relation leads to/);
		await expect(validate(via('test201'))).rejects.toThrow(/not a relation that stores its links/);
		// the control: the portal into the section it does lead to
		const [target] = targets;
		const text = (await editScopeComponents(target as string)).find(
			(node) => node.model === 'component_input_text',
		);
		const landing = { section_tipo: target, component_tipo: text?.tipo };
		await expect(
			validate([{ section_tipo: 'test3', component_tipo: PORTAL }, landing]),
		).resolves.toBeUndefined();
	});

	test('its relation leads where a tool links it, though its own config does not say so', async () => {
		const path = [{ section_tipo: 'test3', component_tipo: PORTAL }, LEGEND];
		const people = { role: 'people_section', tipo: 'test65', section_tipo: 'test65' };
		const linker = { role: 'indexing_component', tipo: PORTAL, section_tipo: 'test3' };
		const teardown = await installScratchToolConfig('tool_indexation', {
			properties: {
				tool_config: [{ tipo: PORTAL, section_tipo: 'test3', ddo_map: [linker, people] }],
			},
		});
		try {
			await expect(validate(path)).resolves.toBeUndefined();
		} finally {
			await teardown();
		}
		await expect(validate(path)).rejects.toThrow(/but that relation leads to/);
	});
});

describe('validateProfilePreviewComponent', () => {
	test('accepts a media component of the profile section', async () => {
		// test99 is test3's component_image — the picture a candidate is shown by.
		await expect(
			validateProfilePreviewComponent(parseProfile(profile({ previewComponent: 'test99' }))),
		).resolves.toBeUndefined();
	});

	test('a profile with no preview component is valid', async () => {
		await expect(validateProfilePreviewComponent(parseProfile(profile()))).resolves.toBeUndefined();
	});

	test('refuses a component that does not exist', async () => {
		await expect(
			validateProfilePreviewComponent(parseProfile(profile({ previewComponent: 'test999999' }))),
		).rejects.toThrow(/does not exist/);
	});

	test('refuses a non-media component', async () => {
		// The silent failure it prevents: a text component produces no thumb ever,
		// and "this record has no photograph" looks exactly the same on screen.
		await expect(
			validateProfilePreviewComponent(parseProfile(profile({ previewComponent: 'test52' }))),
		).rejects.toThrow(/not a media component/);
	});

	test('refuses a media component none of the profile sections holds', async () => {
		await expect(
			validateProfilePreviewComponent(
				parseProfile(profile({ sectionTipos: ['dd64'], previewComponent: 'test99' })),
			),
		).rejects.toThrow(/not held by any/);
	});
});

describe('a virtual section holds its real section components (RDA-443)', () => {
	// test7178 is virtual over test7149 and owns a section_list, as most virtual sections do.
	const VIRTUAL = 'test7178';
	const REAL = 'test7149';
	let component = '';

	beforeAll(async () => {
		for (const tipo of await getRecursiveChildrenTipos(REAL)) {
			if ((await getModelByTipo(tipo)) === 'component_input_text') component = tipo;
		}
	});

	const withPath = (component_tipo: string) =>
		parseProfile(
			profile({
				sectionTipos: [VIRTUAL],
				criteria: [
					{
						id: 'x',
						path: [{ section_tipo: VIRTUAL, component_tipo }],
						role: 'identifying',
						mode: 'normalized_text',
					},
				],
			}),
		);

	test('the situation is real: the virtual section has children of its own, not the component', async () => {
		expect(await getSectionRealTipo(VIRTUAL)).toBe(REAL);
		const own = await getRecursiveChildrenTipos(VIRTUAL);
		expect(own.length).toBeGreaterThan(0);
		expect(component).not.toBe('');
		expect(own).not.toContain(component);
	});

	test('a criterion on it is accepted; a component neither section holds is still refused', async () => {
		await expect(validateProfilePaths(withPath(component))).resolves.toBeUndefined();
		await expect(validateProfilePaths(withPath('test145'))).rejects.toThrow(/does not contain it/);
	});
});

/** `zzidv`: REAL holds NAME and HIDDEN; VIRTUAL stands on it, excludes HIDDEN, declares OWN. */
describe('a criterion path names what the form of its section shows', () => {
	const TLD = 'zzidv';
	const [REAL, NAME, HIDDEN, VIRTUAL, OWN, EXCLUDE] = [1, 2, 3, 4, 5, 6].map(
		(n) => `${TLD}${n}`,
	) as [string, string, string, string, string, string];
	const SITUATION = situation({
		name: 'identify virtual section fields',
		tld: TLD,
		nodes: [
			{ tipo: REAL, parent: 'test1', model: 'section' },
			{ tipo: NAME, parent: REAL, model: 'component_input_text' },
			{ tipo: HIDDEN, parent: REAL, model: 'component_input_text' },
			{ tipo: VIRTUAL, parent: 'test1', model: 'section', relations: [{ tipo: REAL }] },
			{ tipo: OWN, parent: VIRTUAL, model: 'component_input_text' },
			{
				tipo: EXCLUDE,
				parent: VIRTUAL,
				model: 'exclude_elements',
				relations: [{ tipo: HIDDEN }],
			},
		],
		records: [],
	});

	beforeAll(async () => {
		await ensureSituation(SITUATION);
	});
	afterAll(async () => {
		expect(await dropSituation(SITUATION)).toBe(0);
	});

	test('a shown component passes; an excluded one and the virtual section’s own are refused', async () => {
		const validate = (section_tipo: string, component_tipo: string) =>
			validateProfilePaths(
				parseProfile(
					profile({
						sectionTipos: [section_tipo],
						criteria: [
							{
								id: 'x',
								path: [{ section_tipo, component_tipo }],
								role: 'identifying',
								mode: 'normalized_text',
							},
						],
					}),
				),
			);
		await expect(validate(VIRTUAL, NAME)).resolves.toBeUndefined();
		await expect(validate(REAL, HIDDEN)).resolves.toBeUndefined();
		for (const absent of [HIDDEN, OWN]) {
			await expect(validate(VIRTUAL, absent)).rejects.toThrow(/does not contain it/);
		}
	});
});
