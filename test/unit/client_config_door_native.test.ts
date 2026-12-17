/**
 * THE CLIENT-CONFIG DOOR — behaviour matrix (RC deep audit G1, owner ruling D1
 * 2026-11-30; src/core/relations/request_config/client_config.ts;
 * WC-2026-12-05-client-config-door).
 *
 * The door judges an rqo `source.properties` against the SERVER-DERIVABLE bases
 * of the element (its own ontology properties, a tool entry's for a held tool).
 * Every DATA-SELECTING key the client changes is refused
 * (`request.config_override_refused`) — show/ddo_map children, ddo targets,
 * `fixed_filter` (`component_data`, `hierarchy_terms`), `filter_by_list`,
 * ontology-only sqo sources — for EVERY principal, because a refusal never
 * depends on a grant. The one data change a client may make is NARROWING the
 * configured target sections (owner addition): a subset is accepted and each
 * narrowed section is grant-judged (dropped when not readable; refused when
 * none is left); a section outside the configuration is refused even when it is
 * a public list every user reads (dd1324).
 *
 * Principals (built here, swept after): OWN (every grant), CROSS_GRANT (no
 * grant on the second target T2), CROSS_PROJECT (OWN's grants, another
 * project — section grants are equal, so the door answers as for OWN; the
 * record scope of what a narrowed config then reads is the search ACL's).
 *
 * Plus the end-to-end legs through the real doors: the RCX-013 get_data
 * exploit, the RCX-017 section-read filter_by_list exploit, and the
 * presentation / pagination / column-order overrides that must still pass.
 *
 * Mutation: make resolveClientConfig mint the client object unjudged → every
 * refused cell goes red.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rqoSchema, SOURCE_PROPERTIES_BYTES } from '../../src/core/concepts/rqo.ts';
import { CLIENT_MAX_LIMIT } from '../../src/core/concepts/sqo.ts';
import {
	clientNamesWithin,
	type JudgedConfig,
	resolveClientConfig,
} from '../../src/core/relations/request_config/client_config.ts';
import { readComponentData, readSection } from '../../src/core/section/read.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { asPrincipal, type Grant, profileIdentities } from '../helpers/profile_identities.ts';

const TLD = 'zzccd';
const S = `${TLD}1`; // the host section
const P = `${TLD}2`; // portal in S → [T1, T2]
const T1 = `${TLD}3`;
const T2 = `${TLD}4`;
const F1 = `${TLD}5`; // field of T1
const F2 = `${TLD}6`; // field of T2
const SF = `${TLD}7`; // field of S
const UNCONFIGURED = `${TLD}8`; // a section P does not target
const PUBLIC_LIST = 'dd1324'; // tools register: RULE_READ for every user

/** One ddo of a config item: every key a client may send or forge. */
type ConfigDdo = Record<string, unknown>;
/** A config item as a client sends it — a forgery may set any sqo / show key. */
interface ConfigItem {
	sqo: Record<string, unknown>;
	show: { ddo_map: [ConfigDdo, ...ConfigDdo[]] };
}
/** Properties carrying config items: what the door judges, and the shape it serves back. */
interface ConfigProperties extends Record<string, unknown> {
	source: { request_config: [ConfigItem, ...ConfigItem[]] };
}

/** The judged config's items (the door serves the client's shape back, branded). */
function itemsOf(judged: JudgedConfig | undefined): ConfigItem[] {
	return (judged as unknown as ConfigProperties | undefined)?.source.request_config ?? [];
}

/** The judged config's `source` (undefined: no override was served). */
function sourceOf(judged: JudgedConfig | undefined): unknown {
	return (judged as unknown as ConfigProperties | undefined)?.source;
}

const P_CONFIG: ConfigProperties = {
	source: {
		request_config: [
			{
				sqo: { section_tipo: [{ source: 'section', value: [T1, T2] }] },
				show: {
					ddo_map: [
						{ tipo: F1, parent: 'self', section_tipo: T1 },
						{ tipo: F2, parent: 'self', section_tipo: T2 },
					],
				},
			},
		],
	},
};

const SECTION_NODE = { model: 'section', parent: 'dd14', relations: [{ tipo: 'test24' }] };

// A HELD TOOL's base (client_config_candidates.ts toolEntryCandidates): TOOL
// declares, for P, a layout the own config refuses (an added child) and a
// presentation-only entry (the best-match base rule).
const TOOL = 'tool_cataloging';
const TOOL_NODE = `${TLD}10`;
const TOOL_PROPS = (() => {
	const properties = structuredClone(P_CONFIG);
	properties.source.request_config[0].show.ddo_map.push({ tipo: SF, parent: F1, section_tipo: S });
	return properties;
})();
const TOOL_VIEW_ONLY = { view: 'mosaic' };
// A section whose own config targets [T1, T2] (the readSection narrowing leg).
const S_LIST = `${TLD}9`;
const S_LIST_CONFIG = {
	source: { request_config: [{ sqo: { section_tipo: [{ source: 'section', value: [T1, T2] }] } }] },
};
// A portal with TWO items: item 0 declares no sections, item 1 targets [T2].
const P_TWO = `${TLD}11`;
/** Items that declare only an sqo (no show): narrowing reads and sets nothing else. */
const P_TWO_CONFIG: { source: { request_config: { sqo: Record<string, unknown> }[] } } = {
	source: {
		request_config: [
			{ sqo: { limit: 5 } },
			{ sqo: { section_tipo: [{ source: 'section', value: [T2] }] } },
		],
	},
};

const SITUATION = situation({
	name: 'client-config door matrix',
	tld: TLD,
	nodes: [
		{ tipo: S, ...SECTION_NODE },
		{ tipo: P, parent: S, model: 'component_portal', properties: P_CONFIG },
		{ tipo: SF, parent: S, model: 'component_input_text' },
		{ tipo: T1, ...SECTION_NODE },
		{ tipo: F1, parent: T1, model: 'component_input_text' },
		{ tipo: T2, ...SECTION_NODE },
		{ tipo: F2, parent: T2, model: 'component_input_text' },
		{ tipo: UNCONFIGURED, ...SECTION_NODE },
		{ tipo: S_LIST, ...SECTION_NODE, properties: S_LIST_CONFIG },
		{ tipo: P_TWO, parent: S, model: 'component_portal', properties: P_TWO_CONFIG },
		{
			tipo: TOOL_NODE,
			...SECTION_NODE,
			properties: {
				tool_config: {
					[TOOL]: {
						ddo_map: [
							{ tipo: P, section_tipo: S, properties: TOOL_PROPS },
							{ tipo: P, section_tipo: S, properties: TOOL_VIEW_ONLY },
						],
					},
				},
			},
		},
	],
	records: [
		{
			section_tipo: S,
			section_id: 1,
			columns: {
				relation: {
					[P]: [{ id: 1, type: 'dd151', section_tipo: T1, section_id: 1, from_component_tipo: P }],
				},
			},
		},
		{
			section_tipo: T1,
			section_id: 1,
			columns: { string: { [F1]: [{ id: 1, lang: 'lg-nolan', value: 'target one' }] } },
		},
	],
});

// ---------------------------------------------------------------- identities

const PROJECT_P = 945121;
const PROJECT_Q = 945122;

const OWN_GRANTS: Grant[] = [
	[S, S, 2],
	[S, P, 2],
	[S, SF, 2],
	[T1, T1, 1],
	[T1, F1, 1],
	[T2, T2, 1],
	[T2, F2, 1],
	[UNCONFIGURED, UNCONFIGURED, 1],
	[S_LIST, S_LIST, 1],
	[S, P_TWO, 2],
];
const CROSS_GRANTS = OWN_GRANTS.filter(([section]) => section !== T2);

const IDENTITY_SPECS = {
	own: { userId: 945101, project: PROJECT_P, grants: OWN_GRANTS },
	crossGrant: { userId: 945102, project: PROJECT_P, grants: CROSS_GRANTS },
	crossProject: { userId: 945103, project: PROJECT_Q, grants: OWN_GRANTS },
} as const;
type IdentityName = keyof typeof IDENTITY_SPECS;
const IDENTITIES = profileIdentities<IdentityName>('client_config_door_native', IDENTITY_SPECS);
const IDENTITY_NAMES = Object.keys(IDENTITY_SPECS) as IdentityName[];

let principals = {} as Record<IdentityName, Principal>;

// The tool contrast: the SAME grants, the tool authorized or not.
// Its OWN project id (review S3 #5): a fixture purges and sweeps every row it
// names, so two fixtures naming PROJECT_P made each other's users point at a
// missing project as soon as their install/sweep order changed.
const PROJECT_T = 945123;
const TOOL_IDENTITIES = profileIdentities<'holder' | 'toolless'>('client_config_door_native_tool', {
	holder: { userId: 945104, project: PROJECT_T, grants: OWN_GRANTS, tools: [TOOL] },
	toolless: { userId: 945105, project: PROJECT_T, grants: OWN_GRANTS },
});
let toolPrincipals = {} as Record<'holder' | 'toolless', Principal>;

beforeAll(async () => {
	await ensureSituation(SITUATION);
	principals = await IDENTITIES.install();
	toolPrincipals = await TOOL_IDENTITIES.install();
}, 60000);

afterAll(async () => {
	await TOOL_IDENTITIES.sweep();
	await IDENTITIES.sweep();
	expect(await dropSituation(SITUATION)).toBe(0);
}, 60000);

// ---------------------------------------------------------------- the matrix

/** P's config item with `edit` applied to a clone (the client's forged properties). */
function forgedConfig(edit: (item: ConfigItem) => void): Record<string, unknown> {
	const properties = structuredClone(P_CONFIG);
	edit(properties.source.request_config[0]);
	return properties;
}

const P_TARGET = { tipo: P, sectionTipo: S, mode: 'edit', model: 'component_portal' };

function judge(properties: Record<string, unknown>, principal: Principal) {
	return resolveClientConfig({ source: { properties } }, principal, P_TARGET);
}

/** Every DATA-SELECTING change the door must refuse, whoever asks. */
const REFUSED: Record<string, Record<string, unknown>> = {
	'show child added': forgedConfig((item) =>
		item.show.ddo_map.push({ tipo: SF, parent: F1, section_tipo: S }),
	),
	'duplicate show child (RCX-021 fan-out)': forgedConfig((item) =>
		item.show.ddo_map.push({ tipo: F1, parent: 'self', section_tipo: T1 }),
	),
	'ddo target moved': forgedConfig((item) => {
		item.show.ddo_map[0].section_tipo = UNCONFIGURED;
	}),
	'ddo mode changed': forgedConfig((item) => {
		item.show.ddo_map[0].mode = 'search';
	}),
	'fixed_filter component_data (RCX-014)': forgedConfig((item) => {
		item.sqo.fixed_filter = [
			{ source: 'component_data', value: [{ q: SF, ddo_map: [{ tipo: SF, parent: 'self' }] }] },
		];
	}),
	'fixed_filter hierarchy_terms (RCX-121)': forgedConfig((item) => {
		item.sqo.fixed_filter = [
			{ source: 'hierarchy_terms', value: [{ section_tipo: T1, section_id: 1, recursive: true }] },
		];
	}),
	'filter_by_list (RCX-017)': forgedConfig((item) => {
		item.sqo.filter_by_list = [{ section_tipo: S, component_tipo: P }];
	}),
	'sqo section source hierarchy_types (RCX-119)': forgedConfig((item) => {
		item.sqo.section_tipo = [{ source: 'hierarchy_types', value: [99999] }];
	}),
	'sqo section source field_value (RCX-119)': forgedConfig((item) => {
		item.sqo.section_tipo = [{ source: 'field_value', value: [SF] }];
	}),
	'superset: an unconfigured section added': forgedConfig((item) => {
		item.sqo.section_tipo = [T1, T2, UNCONFIGURED];
	}),
	'superset: a public-list section added': forgedConfig((item) => {
		item.sqo.section_tipo = [T1, PUBLIC_LIST];
	}),
	'replacement: only an unconfigured section': forgedConfig((item) => {
		item.sqo.section_tipo = [UNCONFIGURED];
	}),
	'an extra config item': (() => {
		const properties = structuredClone(P_CONFIG);
		properties.source.request_config.push(structuredClone(properties.source.request_config[0]));
		return properties;
	})(),
	'a data key outside source (hierarchy_types)': { ...P_CONFIG, hierarchy_types: [1] },
};

describe('every data-selecting change is refused, for every principal', () => {
	for (const [name, properties] of Object.entries(REFUSED)) {
		for (const who of IDENTITY_NAMES) {
			test(`${name} × ${who}`, async () => {
				await expect(judge(properties, principals[who])).rejects.toMatchObject({
					code: 'request.config_override_refused',
				});
			});
		}
	}
});

/** The judged item's narrowed sections, or the refusal code. */
async function narrowedSections(sections: unknown[], who: IdentityName): Promise<unknown> {
	try {
		const judged = await judge(
			forgedConfig((item) => {
				item.sqo.section_tipo = sections;
			}),
			principals[who],
		);
		return itemsOf(judged)[0]?.sqo.section_tipo;
	} catch (error) {
		return (error as { code?: string }).code;
	}
}

describe('narrowing the configured targets (owner addition to D1)', () => {
	const REFUSED_CODE = 'request.config_override_refused';
	const cases: [string, unknown[], Record<IdentityName, unknown>][] = [
		['subset [T1]', [T1], { own: [T1], crossGrant: [T1], crossProject: [T1] }],
		[
			'subset [T2] (CROSS_GRANT cannot read T2)',
			[T2],
			{ own: [T2], crossGrant: REFUSED_CODE, crossProject: [T2] },
		],
		[
			'the whole set re-spelled [T1, T2]',
			[T1, T2],
			{ own: [T1, T2], crossGrant: [T1], crossProject: [T1, T2] },
		],
		[
			'client grammar {source:section}',
			[{ source: 'section', value: [T1] }],
			{ own: [T1], crossGrant: [T1], crossProject: [T1] },
		],
	];
	for (const [name, sections, expected] of cases) {
		for (const who of IDENTITY_NAMES) {
			test(`${name} × ${who}`, async () => {
				expect(await narrowedSections(sections, who)).toEqual(expected[who]);
			});
		}
	}
});

/**
 * RCY-027: the client's section names are judged against the (trusted, resolved)
 * base BEFORE any of them reaches the resolver — a plain-string array was never
 * capped and each unknown tipo cost a dd_ontology SELECT + a warn + a cached
 * null before the subset refusal. The resolver's per-unknown-tipo warn is the
 * observable lookup. Mutants: name check dropped ([T1, unknown] accepted as
 * [T1], one warn); count cap dropped ([T1 × 5000] accepted); properties
 * ceiling dropped (the oversize RQO parses).
 */
describe('RCY-027: client section names judged before resolution, bounded', () => {
	const REFUSED_CODE = 'request.config_override_refused';
	async function withWarns<T>(run: () => Promise<T>): Promise<{ value: T; lookups: number }> {
		const warn = console.warn;
		let lookups = 0;
		console.warn = (...args: unknown[]) => {
			if (String(args[0]).includes('dropped sqo target')) lookups++;
		};
		try {
			return { value: await run(), lookups };
		} finally {
			console.warn = warn;
		}
	}

	test('an unknown plain tipo beside a configured one: refused, no lookup', async () => {
		const { value, lookups } = await withWarns(() => narrowedSections([T1, `${TLD}x0`], 'own'));
		expect(value).toBe(REFUSED_CODE);
		expect(lookups).toBe(0);
	});

	test('5,000 unknown plain tipos: refused, no lookup', async () => {
		const forged = Array.from({ length: 5_000 }, (_, i) => `${TLD}x${i}`);
		const { value, lookups } = await withWarns(() => narrowedSections(forged, 'own'));
		expect(value).toBe(REFUSED_CODE);
		expect(lookups).toBe(0);
	});

	test('a section-source object naming an unknown tipo: refused, no lookup', async () => {
		const { value, lookups } = await withWarns(() =>
			narrowedSections([{ source: 'section', value: [T1, `${TLD}x0`] }], 'own'),
		);
		expect(value).toBe(REFUSED_CODE);
		expect(lookups).toBe(0);
	});

	test("'self' does not count toward the name cap; a repeated 'self' does", () => {
		expect(clientNamesWithin(['self', T1], [T1])).toBe(true);
		expect(clientNamesWithin([{ source: 'self' }, T1], [T1])).toBe(true);
		expect(clientNamesWithin(['self', 'self', T1], [T1])).toBe(false);
		expect(clientNamesWithin([T1, T1], [T1])).toBe(false);
	});

	test('more names than the base holds (a configured tipo repeated): refused', async () => {
		expect(await narrowedSections(Array(5_000).fill(T1), 'own')).toBe(REFUSED_CODE);
		// Control: a duplicate within the base's size still narrows.
		expect(await narrowedSections([T1, T1], 'own')).toEqual([T1]);
	});

	test('source.properties carries a serialized ceiling at the RQO door', () => {
		const rqo = (properties: unknown) => ({
			action: 'read',
			dd_api: 'dd_core_api',
			source: { tipo: P, section_tipo: S, properties },
		});
		expect(rqoSchema.safeParse(rqo(P_CONFIG)).success).toBe(true);
		const oversize = {
			source: { request_config: [{ sqo: { section_tipo: ['x'.repeat(100)] } }] },
			pad: 'p'.repeat(SOURCE_PROPERTIES_BYTES),
		};
		expect(rqoSchema.safeParse(rqo(oversize)).success).toBe(false);
	});
});

describe('what a client MAY change', () => {
	test('an exact echo of the ontology config is accepted unchanged', async () => {
		const judged = await judge(structuredClone(P_CONFIG), principals.crossGrant);
		expect(sourceOf(judged)).toEqual(P_CONFIG.source);
	});

	test('presentation keys apply; server-owned tool_config never does', async () => {
		const judged = await judge(
			{ ...structuredClone(P_CONFIG), view: 'line', tool_config: { tool_x: { ddo_map: [] } } },
			principals.own,
		);
		expect(judged?.view).toBe('line');
		expect(judged?.tool_config).toBeUndefined();
	});

	test('column order + subset: the base ddos, in the client order', async () => {
		const judged = await judge(
			forgedConfig((item) => {
				item.show.ddo_map = [{ ...item.show.ddo_map[1], view: 'text' }];
			}),
			principals.own,
		);
		expect(itemsOf(judged)[0]?.show.ddo_map).toEqual([
			{ tipo: F2, parent: 'self', section_tipo: T2, view: 'text' },
		]);
	});

	test('pagination is clamped at CLIENT_MAX_LIMIT (RCX-119)', async () => {
		const judged = await judge(
			forgedConfig((item) => {
				item.sqo.limit = CLIENT_MAX_LIMIT * 100;
			}),
			principals.own,
		);
		expect(itemsOf(judged)[0]?.sqo.limit).toBe(CLIENT_MAX_LIMIT);
	});

	test('no source.properties → no override (the builders read the ontology)', async () => {
		expect(await resolveClientConfig({ source: {} }, principals.own, P_TARGET)).toBeUndefined();
	});
});

// ---------------------------------------------------------------- end to end

/** Run a read as `who` (the request context every door reads its principal from). */
const runAs = <T>(who: IdentityName, work: () => Promise<T>) => asPrincipal(principals[who], work);

describe('end to end through the read doors', () => {
	test('RCX-013: a get_data whose source.properties adds a show child is refused', async () => {
		const forged = forgedConfig((item) =>
			item.show.ddo_map.push({ tipo: SF, parent: F1, section_tipo: S }),
		);
		const rqo = {
			action: 'read',
			source: {
				action: 'get_data',
				model: 'component_portal',
				tipo: P,
				section_tipo: S,
				section_id: 1,
				mode: 'edit',
				properties: forged,
			},
		};
		await expect(runAs('crossGrant', () => readComponentData(rqo as never))).rejects.toMatchObject({
			code: 'request.config_override_refused',
		});
	});

	test('RCX-017: a section read whose source.properties carries filter_by_list is refused', async () => {
		const rqo = {
			action: 'read',
			source: {
				action: 'search',
				model: 'section',
				tipo: S,
				section_tipo: S,
				mode: 'list',
				properties: {
					source: {
						request_config: [
							{
								sqo: {
									section_tipo: [S],
									filter_by_list: [{ section_tipo: S, component_tipo: P }],
								},
							},
						],
					},
				},
			},
			sqo: { section_tipo: [S], limit: 1 },
		};
		await expect(
			runAs('own', () => readSection(rqo as never, principals.own)),
		).rejects.toMatchObject({
			code: 'request.config_override_refused',
		});
	});

	test('control: the same section read with presentation-only properties is served', async () => {
		const rqo = {
			action: 'read',
			source: {
				action: 'search',
				model: 'section',
				tipo: S,
				section_tipo: S,
				mode: 'list',
				properties: { view: 'mosaic' },
			},
			sqo: { section_tipo: [S], limit: 1 },
		};
		const result = await runAs('own', () => readSection(rqo as never, principals.own));
		expect(Array.isArray(result.context)).toBe(true);
	});
});

describe("a held tool's entry is a base only for the tool holder (S2-c)", () => {
	test('control: the tool layout is refused by the own config alone (internal: no tool held)', async () => {
		await expect(
			resolveClientConfig(
				{ source: { properties: TOOL_PROPS } },
				toolPrincipals.toolless,
				P_TARGET,
			),
		).rejects.toMatchObject({ code: 'request.config_override_refused' });
	});

	test('the HOLDER is served the tool layout', async () => {
		const judged = await judge(structuredClone(TOOL_PROPS), toolPrincipals.holder);
		expect(itemsOf(judged)[0]?.show.ddo_map).toHaveLength(3);
	});

	test('a presentation-only entry is selected AS ITSELF for the holder, the own config for the rest', async () => {
		const asHolder = await judge(structuredClone(TOOL_VIEW_ONLY), toolPrincipals.holder);
		expect({ ...asHolder }).toEqual(TOOL_VIEW_ONLY);
		const asToolless = await judge(structuredClone(TOOL_VIEW_ONLY), toolPrincipals.toolless);
		expect(sourceOf(asToolless)).toEqual(P_CONFIG.source);
		expect(asToolless?.view).toBe('mosaic');
	});

	const getData = (who: 'holder' | 'toolless') => {
		const rqo = {
			action: 'read',
			source: {
				action: 'get_data',
				model: 'component_portal',
				tipo: P,
				section_tipo: S,
				section_id: 1,
				mode: 'edit',
				properties: structuredClone(TOOL_PROPS),
			},
		};
		const principal = toolPrincipals[who];
		return asPrincipal(principal, () => readComponentData(rqo as never));
	};

	test('end to end: get_data with the tool layout is served for the holder', async () => {
		expect(Array.isArray(await getData('holder'))).toBe(true);
	});

	test('end to end: the same get_data is refused without the tool', async () => {
		await expect(getData('toolless')).rejects.toMatchObject({
			code: 'request.config_override_refused',
		});
	});
});

describe("the section read judges narrowing with the CALLER's grants (principal threading)", () => {
	const read = (who: IdentityName) => {
		const rqo = {
			action: 'read',
			source: {
				action: 'search',
				model: 'section',
				tipo: S_LIST,
				section_tipo: S_LIST,
				mode: 'list',
				properties: { source: { request_config: [{ sqo: { section_tipo: [T2] } }] } },
			},
			sqo: { section_tipo: [S_LIST], limit: 1 },
		};
		return runAs(who, () => readSection(rqo as never, principals[who]));
	};

	test('OWN may narrow S_LIST to [T2]', async () => {
		expect(Array.isArray((await read('own')).context)).toBe(true);
	});

	test('CROSS_GRANT (no T2 grant) is refused the same narrowing', async () => {
		await expect(read('crossGrant')).rejects.toMatchObject({
			code: 'request.config_override_refused',
		});
	});
});

describe("narrowing an item is judged against THAT item's targets (S3 #12)", () => {
	const P_TWO_TARGET = { tipo: P_TWO, sectionTipo: S, mode: 'edit', model: 'component_portal' };
	const narrow = (position: number, sections: string[]) => {
		const properties = structuredClone(P_TWO_CONFIG);
		const item = properties.source.request_config[position];
		if (item === undefined) throw new Error(`P_TWO has no config item ${position}`);
		item.sqo.section_tipo = sections;
		return resolveClientConfig({ source: { properties } }, principals.own, P_TWO_TARGET);
	};

	test('control: item 1 narrows to its own [T2]', async () => {
		const judged = await narrow(1, [T2]);
		expect(itemsOf(judged)[1]?.sqo.section_tipo).toEqual([T2]);
	});

	test("item 0 cannot take item 1's target", async () => {
		await expect(narrow(0, [T2])).rejects.toMatchObject({
			code: 'request.config_override_refused',
		});
	});
});
