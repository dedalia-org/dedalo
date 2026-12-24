/**
 * Gate: MCP discovery tier + search upgrade (Phase 2 of the work-system MCP
 * foundation — rewrite/ai/mcp_review.md §2).
 *
 * - name→tipo resolution is accent/case-insensitive and NEVER auto-picks an
 *   ambiguous label (pure tests, no DB);
 * - dedalo_list_sections is ACL-honest: a gated user sees a strict subset of
 *   the admin census (live DB);
 * - dedalo_describe_section maps fields with simplified types and resolves a
 *   real portal's target sections (test3 → test80 → test3);
 * - dedalo_resolve_path validates a real traversal and rejects a fake one;
 * - dedalo_search_records routes typed recursive filters through the same
 *   per-component builders as the web search (exact-match ground truth), and
 *   the raw_sqo escape hatch cannot smuggle an invalid identifier past the
 *   chokepoint.
 *
 * THE SITUATION IS BUILT, NOT BORROWED (generic-`test`-TLD migration,
 * 2026-08-19). Every fixture used to be an install's record (`numisdata3`,
 * `numisdata6`, `numisdata267`, user 16) — green on one machine only, and
 * satisfiable at 0-versus-0 everywhere else. The gate now runs on the generic
 * `test` playground: `test3` with its portal `test80`, its literal `test52`,
 * and — for the ACL half — the synthetic identities of
 * test/helpers/acl_identity_fixture.ts plus three scratch records this file
 * creates and removes, two of them carrying the non-admin's project through
 * test3's own component_filter `test101`.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import {
	matchTerm,
	normalizeLabel,
	pickUnambiguous,
	resolveFieldCandidates,
} from '../../src/ai/mcp/label_resolution.ts';
import { getToolSpec, runTool, TOOL_REGISTRY } from '../../src/ai/mcp/registry.ts';
import { buildMcpServer } from '../../src/ai/mcp/server.ts';
import {
	describeSection,
	listSections,
	resolveFieldReference,
	resolveOntologyName,
	resolvePath,
} from '../../src/ai/mcp/tools/discovery.ts';
import { findOrCreate, portalUnlink } from '../../src/ai/mcp/tools/fields_write.ts';
import { describeOntologyNode, searchSectionRecords } from '../../src/ai/mcp/tools/records_read.ts';
import { countRecords, searchRecords } from '../../src/ai/mcp/tools/search.ts';
import { ddDateToSeconds } from '../../src/core/concepts/dd_date_time.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { labelByTipo } from '../../src/core/ontology/labels.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import {
	ACL_NON_ADMIN_USER_ID,
	ACL_PROJECT_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { profileIdentities } from '../helpers/profile_identities.ts';
import {
	cleanScratchRecord,
	createScratchRecord,
	ensureCanonicalTest3,
} from '../helpers/test_data.ts';

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
/** The synthetic non-admin: ONE project, a read grant on test3 (see the fixture). */
const NON_ADMIN: Principal = {
	userId: ACL_NON_ADMIN_USER_ID,
	isGlobalAdmin: false,
	isDeveloper: false,
};

/** Generic `test` playground fixtures (shared with the mcp_tools gate). */
const HOST_SECTION = 'test3';
/** test3's portal whose declared target is test3 itself. */
const PORTAL_FIELD = 'test80';
const TEXT_SECTION = 'test3';
const TEXT_COMPONENT = 'test52';
/** A section PORTAL_FIELD does NOT link — the negative half of resolve_path. */
const UNLINKED_SECTION = 'test2';
/** The project-gated section (component_filter test101) — test3 again. */
const GATED_SECTION = 'test3';
const FILTER_COMPONENT = 'test101';
const PROJECTS_SECTION = 'dd153';
const PROJECT_LOCATOR_TYPE = 'dd675';

/** Scratch records this gate owns (reserved >= 900000 band). */
const VISIBLE_IDS = [942001, 942002];
const HIDDEN_ID = 942003;
/** A project the non-admin does NOT hold — what makes HIDDEN_ID hidden. */
const OTHER_PROJECT_ID = 1;

async function createGatedRecord(sectionId: number, projectId: number): Promise<void> {
	await createScratchRecord(GATED_SECTION, sectionId, {
		relation: {
			[FILTER_COMPONENT]: [
				{
					id: 1,
					type: PROJECT_LOCATOR_TYPE,
					section_id: String(projectId),
					section_tipo: PROJECTS_SECTION,
					from_component_tipo: FILTER_COMPONENT,
				},
			],
		},
		string: { [TEXT_COMPONENT]: [{ id: 1, lang: 'lg-eng', value: `acl scratch ${sectionId}` }] },
	});
}

beforeAll(async () => {
	await ensureCanonicalTest3();
	await installAclIdentityFixture();
	for (const id of VISIBLE_IDS) await createGatedRecord(id, ACL_PROJECT_ID);
	await createGatedRecord(HIDDEN_ID, OTHER_PROJECT_ID);
});

afterAll(async () => {
	for (const id of [...VISIBLE_IDS, HIDDEN_ID]) await cleanScratchRecord(GATED_SECTION, id);
	await removeAclIdentityFixture();
});

describe('label resolution (pure)', () => {
	test('normalizeLabel strips accents, case and extra whitespace', () => {
		expect(normalizeLabel('  História   ORAL ')).toBe('historia oral');
		expect(normalizeLabel('Ceca')).toBe('ceca');
	});

	test('matchTerm ranks exact < prefix < substring across languages', () => {
		const term = { 'lg-eng': 'Surname', 'lg-spa': 'Apellido' };
		expect(matchTerm(term, 'surname')?.rank).toBe(0);
		expect(matchTerm(term, 'apellido')?.rank).toBe(0);
		expect(matchTerm(term, 'sur')?.rank).toBe(1);
		expect(matchTerm(term, 'name')?.rank).toBe(2);
		expect(matchTerm(term, 'zzz')).toBeNull();
	});

	test('pickUnambiguous: one exact wins over looser matches; two exacts are ambiguous', () => {
		const fields = [
			{ tipo: 'aa1', term: { 'lg-eng': 'Name' } },
			{ tipo: 'aa2', term: { 'lg-eng': 'Name (variant)' } },
			{ tipo: 'aa3', term: { 'lg-eng': 'Name' } },
		];
		// 'name' matches aa1+aa3 exactly and aa2 by prefix → ambiguous.
		expect(pickUnambiguous(resolveFieldCandidates('name', fields))).toBeNull();
		// 'name (variant)' matches aa2 exactly, others not at all → unambiguous.
		expect(pickUnambiguous(resolveFieldCandidates('name (variant)', fields))?.tipo).toBe('aa2');
		// A valid tipo passes through without touching labels.
		expect(pickUnambiguous(resolveFieldCandidates('aa3', fields))?.tipo).toBe('aa3');
	});
});

describe('MCP discovery tools (live ontology)', () => {
	test('list_sections: gated user sees a strict subset of the admin census', async () => {
		const adminView = await listSections(SUPERUSER, {});
		const userView = await listSections(NON_ADMIN, {});
		expect(adminView.sections.length).toBeGreaterThan(0);
		const adminTipos = new Set(adminView.sections.map((section) => section.tipo));
		expect(adminTipos.has(TEXT_SECTION)).toBe(true);
		// Subset + strictly fewer (user 16 is project-gated).
		for (const section of userView.sections) {
			expect(adminTipos.has(section.tipo)).toBe(true);
		}
		expect(userView.sections.length).toBeLessThan(adminView.sections.length);
	});

	test('describe_section maps fields with simplified types + portal targets', async () => {
		const described = await describeSection(SUPERUSER, { section: HOST_SECTION });
		expect(described.section_tipo).toBe(HOST_SECTION);
		const portal = described.fields.find((field) => field.tipo === PORTAL_FIELD);
		expect(portal).toBeDefined();
		expect(portal?.type).toBe('link');
		expect(portal?.target_sections?.length ?? 0).toBeGreaterThan(0);

		const textSection = await describeSection(SUPERUSER, { section: TEXT_SECTION });
		const textField = textSection.fields.find((field) => field.tipo === TEXT_COMPONENT);
		expect(textField?.type).toBe('text');
	});

	test('describe_section accepts the human section name (round-trip via label)', async () => {
		const label = await labelByTipo(TEXT_SECTION, 'lg-spa');
		expect(label).toBeTruthy();
		const described = await describeSection(SUPERUSER, {
			section: label as string,
			lang: 'lg-spa',
		});
		expect(described.section_tipo).toBe(TEXT_SECTION);
	});

	test('resolve: a section label resolves to its tipo among the candidates', async () => {
		const label = await labelByTipo(TEXT_SECTION, 'lg-spa');
		const resolved = await resolveOntologyName(SUPERUSER, { name: label as string });
		expect(resolved.candidates.some((candidate) => candidate.tipo === TEXT_SECTION)).toBe(true);
	});

	test('resolve_path validates a real portal traversal and rejects a fake one', async () => {
		const described = await describeSection(SUPERUSER, { section: HOST_SECTION });
		const portal = described.fields.find((field) => field.tipo === PORTAL_FIELD);
		const target = portal?.target_sections?.[0] as string;
		expect(target).toBeTruthy();
		// Any leaf field of the target completes a [section, portal, section, leaf] path.
		const targetMap = await describeSection(SUPERUSER, { section: target });
		const leaf = targetMap.fields[0];
		expect(leaf).toBeDefined();

		const resolved = await resolvePath(SUPERUSER, {
			path: [HOST_SECTION, PORTAL_FIELD, target, (leaf as { tipo: string }).tipo],
		});
		expect(resolved.path).toEqual([
			{ section_tipo: HOST_SECTION, component_tipo: PORTAL_FIELD },
			{ section_tipo: target, component_tipo: (leaf as { tipo: string }).tipo },
		]);

		// A traversal into a section the portal does NOT target fails loudly.
		const unlinked = await describeSection(SUPERUSER, { section: UNLINKED_SECTION });
		const unlinkedLeaf = unlinked.fields[0] as { tipo: string };
		expect(unlinkedLeaf).toBeDefined();
		await expect(
			resolvePath(SUPERUSER, {
				path: [HOST_SECTION, PORTAL_FIELD, UNLINKED_SECTION, unlinkedLeaf.tipo],
			}),
		).rejects.toMatchObject({
			code: 'request.invalid',
			publicMessage: expect.stringMatching(/does not link/),
		});
	});
});

describe('MCP search upgrade (live DB)', () => {
	/** A stored lg-eng value of test3.test52 (the playground's searchable literal). */
	async function sampleValue(): Promise<string> {
		const rows = (await sql`
			SELECT (
				SELECT e->>'value'
				FROM jsonb_array_elements(string->${TEXT_COMPONENT}) e
				WHERE e->>'lang' = 'lg-eng' AND e->>'value' <> ''
				LIMIT 1
			) AS v
			FROM matrix_test
			WHERE section_tipo = ${TEXT_SECTION}
			  AND string->${TEXT_COMPONENT} IS NOT NULL
			ORDER BY section_id
		`) as { v: string | null }[];
		const value = rows.map((row) => row.v).find((v) => v !== null && v !== '');
		if (value === undefined || value === null) throw new Error('fixture value missing');
		return value;
	}

	test('typed eq filter reproduces the ground truth via the real builders', async () => {
		const value = await sampleValue();
		const result = await searchRecords(SUPERUSER, {
			section_tipo: TEXT_SECTION,
			filter: { field: TEXT_COMPONENT, op: 'eq', value, lang: 'lg-eng' },
			full_count: true,
			limit: 100,
		});
		expect(result.pagination.total).toBeGreaterThan(0);

		const truth = new Set(
			(
				(await sql`
					SELECT section_id FROM matrix_test
					WHERE section_tipo = ${TEXT_SECTION}
					  AND EXISTS (
						SELECT 1 FROM jsonb_array_elements(string->${TEXT_COMPONENT}) e
						WHERE e->>'lang' = 'lg-eng' AND e->>'value' = ${value}
					)
				`) as { section_id: number }[]
			).map((row) => Number(row.section_id)),
		);
		expect(result.data.hits.length).toBe(truth.size);
		for (const hit of result.data.hits) {
			expect(truth.has(hit.section_id)).toBe(true);
		}
	});

	test('recursive OR nesting widens the result; count agrees with full_count', async () => {
		const value = await sampleValue();
		const eqOnly = await searchRecords(SUPERUSER, {
			section_tipo: TEXT_SECTION,
			filter: { field: TEXT_COMPONENT, op: 'eq', value, lang: 'lg-eng' },
			full_count: true,
		});
		const orWidened = await searchRecords(SUPERUSER, {
			section_tipo: TEXT_SECTION,
			filter: {
				or: [
					{ field: TEXT_COMPONENT, op: 'eq', value, lang: 'lg-eng' },
					{ field: TEXT_COMPONENT, op: 'not_empty', lang: 'lg-eng' },
				],
			},
			full_count: true,
		});
		expect(orWidened.pagination.total as number).toBeGreaterThanOrEqual(
			eqOnly.pagination.total as number,
		);

		const counted = await countRecords(SUPERUSER, {
			section_tipo: TEXT_SECTION,
			filter: { field: TEXT_COMPONENT, op: 'eq', value, lang: 'lg-eng' },
		});
		expect(counted.total).toBe(eqOnly.pagination.total as number);
	});

	test('field labels resolve inside filters (label ≡ tipo result)', async () => {
		const value = await sampleValue();
		const label = await labelByTipo(TEXT_COMPONENT, 'lg-spa');
		expect(label).toBeTruthy();
		const byTipo = await countRecords(SUPERUSER, {
			section_tipo: TEXT_SECTION,
			filter: { field: TEXT_COMPONENT, op: 'eq', value, lang: 'lg-eng' },
		});
		const byLabel = await countRecords(SUPERUSER, {
			section_tipo: TEXT_SECTION,
			filter: { field: label as string, op: 'eq', value, lang: 'lg-eng' },
		});
		expect(byLabel.total).toBe(byTipo.total);
	});

	test('ACL: the gated user total is strictly below the admin total', async () => {
		const adminCount = await countRecords(SUPERUSER, { section_tipo: GATED_SECTION });
		const userCount = await countRecords(NON_ADMIN, { section_tipo: GATED_SECTION });
		expect(adminCount.total).toBeGreaterThan(0);
		expect(userCount.total).toBeGreaterThan(0);
		expect(userCount.total).toBeLessThan(adminCount.total);
	});

	test('every typed op is applied or refused on every kind of field, never ignored', async () => {
		// two records of this section: one holds a value in every field below, one holds none
		const FULL = 942011;
		const BARE = 942012;
		const FIELDS: readonly (readonly [string, string])[] = [
			['test52', 'acl matrix'],
			['test140', 'https://example.org/matrix'],
			['test18', 'matrix'],
			['test22', '1939'],
			['test145', '1936'],
			['test54', 'matrix'],
			['test25', 'matrix'],
		];
		const locator = (from: string) => ({
			id: 1,
			type: 'dd151',
			section_id: BARE,
			section_tipo: TEXT_SECTION,
			from_component_tipo: from,
		});
		await createScratchRecord(TEXT_SECTION, BARE, {});
		await createScratchRecord(TEXT_SECTION, FULL, {
			string: { test52: [{ id: 1, lang: 'lg-nolan', value: 'acl matrix' }] },
			iri: { test140: [{ id: 1, lang: 'lg-nolan', iri: 'https://example.org/matrix' }] },
			misc: { test18: [{ id: 1, lang: 'lg-nolan', value: 'matrix' }] },
			number: { test22: [{ id: 1, lang: 'lg-nolan', value: 1939 }] },
			date: { test145: [{ id: 1, start: { year: 1936, time: ddDateToSeconds({ year: 1936 }) } }] },
			relation: { test54: [locator('test54')] },
		});
		const REFUSALS = ['request.invalid', 'search.invalid_sqo'];
		type Rule = { op: 'contains' | 'eq' | 'empty' | 'not_empty'; value?: string };
		const ask = async (field: string, rule: Rule): Promise<string> => {
			const hits: number[] = [];
			for (let offset = 0; ; offset += 100) {
				const page = await searchRecords(SUPERUSER, {
					section_tipo: TEXT_SECTION,
					filter: { field, ...rule },
					limit: 100,
					offset,
				}).catch((error: { code?: string }) => error.code as string);
				if (typeof page === 'string') return page;
				hits.push(...page.data.hits.map((hit) => hit.section_id));
				if (page.data.hits.length < 100) break;
			}
			return [FULL, BARE]
				.filter((id) => hits.includes(id))
				.map((id) => (id === FULL ? 'full' : 'bare'))
				.join('+');
		};
		try {
			for (const [field, value] of FIELDS) {
				if (field !== 'test25') {
					expect([field, await ask(field, { op: 'not_empty' })]).toEqual([field, 'full']);
					expect([field, await ask(field, { op: 'empty' })]).toEqual([field, 'bare']);
				} else {
					// the index of a record nobody indexes: BARE and FULL are both "empty"
					expect(await ask(field, { op: 'not_empty' })).toBe('');
				}
				for (const op of ['eq', 'contains'] as const) {
					const answer = await ask(field, { op, value });
					const relation = field === 'test54' || field === 'test25';
					expect([field, op, relation ? REFUSALS.includes(answer) : answer]).toEqual([
						field,
						op,
						relation ? true : 'full',
					]);
					const miss = await ask(field, { op, value: 'zz no such value' });
					expect([field, op, miss === '' || REFUSALS.includes(miss)]).toEqual([field, op, true]);
				}
			}
			// the single-field filter of dedalo_search_section reads the same fields
			const section = (component_tipo: string, query: string) =>
				searchSectionRecords(SUPERUSER, {
					section_tipo: TEXT_SECTION,
					filter: { component_tipo, query },
				}).then(
					(found) => found.total,
					(error: { code?: string }) => error.code,
				);
			expect(await section('test145', '==1936')).toBeGreaterThan(0);
			// a comparison typed in the text is the operator, not a second one
			expect(await ask('test145', { op: 'contains', value: '>=1936' })).toBe('full');
			expect(await ask('test145', { op: 'contains', value: '>1936' })).toBe('');
			expect(await section('test145', '<=1936')).toBeGreaterThan(0);
			expect(await ask('test145', { op: 'contains', value: '!=1936' })).toBe(
				'engine.uncovered_scope',
			);
			expect(REFUSALS).toContain((await section('test145', 'spring')) as string);
			expect(REFUSALS).toContain((await section('test22', 'spring')) as string);
		} finally {
			for (const id of [FULL, BARE]) await cleanScratchRecord(TEXT_SECTION, id);
		}
	});

	test('raw_sqo cannot smuggle an invalid identifier or retarget the search', async () => {
		const spec = getToolSpec('dedalo_search_records');
		if (spec === undefined) throw new Error('spec missing');
		// Injection-shaped component tipo inside a raw_sqo leaf → invalid_tipo.
		const smuggled = await runTool(spec, SUPERUSER, {
			section_tipo: TEXT_SECTION,
			raw_sqo: {
				filter: {
					$and: [
						{
							q: 'x',
							path: [{ section_tipo: TEXT_SECTION, component_tipo: "x'; DROP TABLE matrix; --" }],
						},
					],
				},
			},
		});
		expect(smuggled.ok).toBe(false);
		if (!smuggled.ok) expect(smuggled.error.code).toBe('request.invalid_tipo');

		// A section_tipo INSIDE raw_sqo may restate the searched section, never change it.
		await expect(
			searchRecords(SUPERUSER, {
				section_tipo: TEXT_SECTION,
				raw_sqo: { limit: 5, section_tipo: [UNLINKED_SECTION] },
			}),
		).rejects.toMatchObject({ code: 'request.invalid' });
		const restated = await searchRecords(SUPERUSER, {
			section_tipo: TEXT_SECTION,
			raw_sqo: { limit: 5, section_tipo: [TEXT_SECTION] },
		});
		expect(restated.data.hits.length).toBeGreaterThan(0);
	});

	test('a part of a question the door does not take is refused by name, never dropped (RDA-671)', async () => {
		const rule = (value: string) => ({ field: 'test52', op: 'eq', value });
		const refused: [string, Record<string, unknown>, string][] = [
			['and beside or', { filter: { and: [rule('a')], or: [rule('b')] } }, 'or'],
			[
				'a misspelt operator',
				{ filter: { field: 'test52', operator: 'eq', value: 'a' } },
				'operator',
			],
			['nested', { filter: { and: [{ ...rule('a'), valeu: 'b' }] } }, 'valeu'],
			['a server-only filter', { raw_sqo: { filter_by_locators: [] } }, 'filter_by_locators'],
			['a top-level argument', { filters: rule('a') }, 'filters'],
			// RDA-1054: two parts the schema takes that cannot both be answered
			['two filters', { filter: rule('a'), raw_sqo: { filter: {} } }, 'raw_sqo.filter'],
			[
				'a field off its path',
				{
					filter: {
						...rule('a'),
						path: [{ section_tipo: TEXT_SECTION, component_tipo: 'test80' }],
					},
				},
				'test80',
			],
		];
		for (const tool of ['dedalo_search_records', 'dedalo_count_records']) {
			const spec = getToolSpec(tool);
			if (spec === undefined) throw new Error('spec missing');
			for (const [name, args, key] of refused) {
				const answer = await runTool(spec, SUPERUSER, { section_tipo: TEXT_SECTION, ...args });
				const told = answer.ok ? 'answered' : `${answer.error.code} ${answer.error.message}`;
				expect({ tool, name, told }).toEqual({ tool, name, told: expect.stringContaining(key) });
				expect(told).toStartWith('request.invalid ');
			}
		}
		for (const [key, twice] of [
			['order', { order: [{ field: 'test52' }], raw_sqo: { order: [] } }],
			['limit', { limit: 5, raw_sqo: { limit: 50 } }],
			['offset', { offset: 5, raw_sqo: { offset: 50 } }],
		] as const) {
			await expect(
				searchRecords(SUPERUSER, { section_tipo: TEXT_SECTION, ...twice } as never),
			).rejects.toMatchObject({
				code: 'request.invalid',
				publicMessage: expect.stringContaining(`raw_sqo.${key}`),
			});
		}
	});

	test('raw_sqo.full_count is answered, as the argument is (RDA-1054)', async () => {
		const total = async (asked: Record<string, unknown>) =>
			(await searchRecords(SUPERUSER, { section_tipo: TEXT_SECTION, ...asked })).pagination.total;
		const counted = await total({ full_count: true });
		expect(counted).toBeGreaterThan(0);
		expect(await total({ raw_sqo: { full_count: true } })).toBe(counted);
		expect(await total({ raw_sqo: { limit: 1 } })).toBeNull();
	});

	test('over stdio, a key no tool declares is refused at any depth, never dropped (RDA-1652)', async () => {
		// The SDK parses before runTool sees the call: whatever a shape drops there is gone.
		const loose: string[] = [];
		const walk = (name: string, node: unknown, at: string): void => {
			const { properties, additionalProperties } = Object(node) as Record<string, unknown>;
			if (properties !== undefined && additionalProperties !== false) loose.push(`${name} ${at}`);
			const children = typeof node === 'object' ? Object.entries(node ?? {}) : [];
			for (const [key, child] of children) walk(name, child, `${at}/${key}`);
		};
		let nested = 0;
		for (const spec of TOOL_REGISTRY) {
			for (const [key, schema] of Object.entries(spec.inputShape)) {
				// io 'input': as output, a plain object is published closed too, for it drops the key
				const published = z.toJSONSchema(schema as z.ZodType, {
					unrepresentable: 'any',
					io: 'input',
				});
				if (JSON.stringify(published).includes('"properties"')) nested++;
				walk(spec.name, published, key);
			}
		}
		expect(loose).toEqual([]);
		expect(nested).toBeGreaterThanOrEqual(9);

		const server = buildMcpServer(NON_ADMIN, { allowWrite: true });
		const client = new Client({ name: 'discovery', version: '0' });
		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
		try {
			const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
				client.callTool({ name, arguments: args }).then(
					(answer) => (answer.isError === true ? JSON.stringify(answer.content) : 'taken'),
					(error: Error) => error.message,
				);
			const link = { section_tipo: TEXT_SECTION, section_id: 1, field: 'test80' };
			const misspelt: [string, Record<string, unknown>, string][] = [
				[
					'dedalo_find_or_create',
					{ section_tipo: TEXT_SECTION, match: [{ field: 'test52', value: 'x', language: 'a' }] },
					'language',
				],
				[
					'dedalo_portal_unlink',
					{ ...link, target: { section_tipo: TEXT_SECTION, section_id: 1, link_no: 7 } },
					'link_no',
				],
				[
					'dedalo_read_record',
					{ section_tipo: TEXT_SECTION, section_id: 1, idioma: 'a' },
					'idioma',
				],
			];
			for (const [tool, args, key] of misspelt) {
				expect(`${tool}: ${await call(tool, args)}`).toContain(key);
			}
		} finally {
			await client.close();
			await server.close();
		}
	});

	test('server-only SQO keys are refused before the assembler', async () => {
		for (const key of ['sentence', 'params', 'skip_projects_filter', 'parsed']) {
			await expect(
				searchRecords(SUPERUSER, {
					section_tipo: TEXT_SECTION,
					raw_sqo: { limit: 1, [key]: 'SELECT * FROM matrix_users' },
				}),
			).rejects.toMatchObject({
				code: 'request.invalid',
				publicMessage: expect.stringContaining(key),
			});
		}
	});
});

/**
 * WHAT THE SCHEMA TOOLS TELL WHOM (SEC7-124/125, RDA-146/147/148). `zzmcd`: PEOPLE and a
 * looser GROUPS, both readable; NAME and SECRET on PEOPLE, only NAME granted; VIRTUAL
 * stands on PEOPLE and grants SECRET to the second reader alone.
 */
describe('the schema tools answer by grant, for a non-superuser', () => {
	const TLD = 'zzmcd';
	const [PEOPLE, GROUPS, NAME, SECRET, VIRTUAL, TWIN] = [1, 2, 3, 4, 5, 6].map(
		(n) => `${TLD}${n}`,
	) as [string, string, string, string, string, string];
	const term = (label: string) => ({ 'lg-eng': label });
	const SITUATION = situation({
		name: 'mcp schema grants',
		tld: TLD,
		nodes: [
			{ tipo: PEOPLE, parent: 'test1', model: 'section', term: term('Zzmcd people') },
			{ tipo: GROUPS, parent: 'test1', model: 'section', term: term('Zzmcd people groups') },
			{ tipo: NAME, parent: PEOPLE, model: 'component_input_text', term: term('Zzmcd name') },
			{ tipo: SECRET, parent: PEOPLE, model: 'component_input_text', term: term('Zzmcd secret') },
			// a second field of the same name, which `reader` holds no grant on
			{ tipo: TWIN, parent: PEOPLE, model: 'component_input_text', term: term('Zzmcd name') },
			{
				tipo: VIRTUAL,
				parent: 'test1',
				model: 'section',
				term: term('Zzmcd virtual'),
				relations: [{ tipo: PEOPLE }],
			},
		],
		records: [],
	});
	const IDENTITIES = profileIdentities(TLD, {
		reader: {
			userId: 975_361,
			project: 975_371,
			grants: [
				[PEOPLE, PEOPLE, 1],
				[GROUPS, GROUPS, 1],
				[PEOPLE, NAME, 1],
			],
		},
		viaVirtual: {
			userId: 975_362,
			project: 975_371,
			grants: [
				[VIRTUAL, VIRTUAL, 1],
				[VIRTUAL, SECRET, 1],
			],
		},
	});
	let reader: Principal;
	let viaVirtual: Principal;

	beforeAll(async () => {
		await ensureSituation(SITUATION);
		({ reader, viaVirtual } = await IDENTITIES.install());
	});
	afterAll(async () => {
		await IDENTITIES.sweep();
		expect(await dropSituation(SITUATION)).toBe(0);
	});

	test('describe_section: an exact name wins over a looser one, and lists the granted fields', async () => {
		const described = await describeSection(reader, { section: 'Zzmcd people' });
		expect(described.section_tipo).toBe(PEOPLE);
		expect(described.fields.map((field) => field.tipo)).toEqual([NAME]);
		const all = await describeSection(SUPERUSER, { section: 'Zzmcd people' });
		expect(all.fields.map((field) => field.tipo).sort()).toEqual([NAME, SECRET, TWIN]);
	});

	test('one label is one field to every tool, and a withheld namesake is never named (RDA-780)', async () => {
		const field = 'Zzmcd name';
		const rule = { field, value: 'nobody' };
		const by: Record<string, () => Promise<unknown>> = {
			resolve_field: () => resolveFieldReference(reader, PEOPLE, field),
			search: () => searchRecords(reader, { section_tipo: PEOPLE, filter: rule }),
			count: () => countRecords(reader, { section_tipo: PEOPLE, filter: { and: [rule] } }),
			order: () => searchRecords(reader, { section_tipo: PEOPLE, order: [{ field }] }),
		};
		for (const [door, ask] of Object.entries(by)) {
			const outcome = await ask().then(
				() => 'resolved',
				(error: { code?: string }) => error.code,
			);
			expect([door, outcome]).toEqual([door, 'resolved']);
		}
		// no hit, then the create it may not make: the label itself was not the refusal
		await expect(
			findOrCreate(reader, { section_tipo: PEOPLE, match: [rule] }),
		).rejects.toMatchObject({ code: 'perm.denied' });
		// whoever may read both is asked which one, by search as by the write tools
		for (const ask of [
			() => searchRecords(SUPERUSER, { section_tipo: PEOPLE, filter: rule }),
			() => resolveFieldReference(SUPERUSER, PEOPLE, field),
		])
			await expect(ask()).rejects.toMatchObject({ code: 'mcp.label_ambiguous' });
		// and a withheld field, named alone, does not exist
		await expect(
			searchRecords(reader, {
				section_tipo: PEOPLE,
				filter: { field: 'Zzmcd secret', value: 'x' },
			}),
		).rejects.toMatchObject({ code: 'resource.not_found' });
	});

	test('describe_node: a component answers whoever holds it in a section, real or virtual', async () => {
		const model = async (principal: Principal, tipo: string) =>
			(await describeOntologyNode(principal, { tipo })).model;
		expect(await model(reader, NAME)).toBe('component_input_text');
		expect(await model(reader, SECRET)).toBeNull();
		expect(await model(reader, PEOPLE)).toBe('section');
		expect(await model(viaVirtual, SECRET)).toBe('component_input_text');
		expect(await model(viaVirtual, NAME)).toBeNull();
	});

	test('a write tool: the section grant before the label, and no field the caller cannot read', async () => {
		const codeOf = (principal: Principal, field: string) =>
			portalUnlink(principal, {
				section_tipo: PEOPLE,
				section_id: 1,
				field,
				target_section_tipo: GROUPS,
				target_section_id: 1,
			} as never).then(
				() => 'done',
				(error: { code?: string }) => error.code,
			);
		for (const field of ['Zzmcd secret', 'Zzmcd nothing']) {
			expect(await codeOf(viaVirtual, field)).toBe('perm.denied');
			expect(await codeOf(reader, field)).toBe('resource.not_found');
		}
	});
});
