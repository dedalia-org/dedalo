/**
 * RCD-30 — the agent/MCP write allowlist (DEDALO_MCP_WRITE_SECTIONS /
 * DEDALO_AGENT_WRITE_SECTIONS) reaches EVERY record a write touches, not only
 * the section the tool input names (WC-2026-11-28-mcp-write-scope-children).
 *
 * THE DEFECT: runTool checked the parsed `section_tipo` only. A save on a
 * component_relation_children field is a set of saves on each CHILD record
 * (relations/children_write.ts), and a child may live in another section of
 * the same table — every virtual section over hierarchy20 shares
 * matrix_hierarchy and its parent component. With allowlist [A], a `clear` of
 * an A term's children rewrote the parent pointer of a record in excluded
 * section B; an `insert` linked a B record.
 *
 * THE LAW: under an allowlist, every joining / leaving child's section and an
 * add_new_element target must be in it (security/write_section_scope.ts,
 * opened by runTool around a write handler). Outside it nothing narrows.
 *
 * SITUATION: two virtual hierarchy sections of the generic `test` TLD
 * (test1020 = A, test1023 = B — both over hierarchy20, asserted below), fresh
 * records created at runtime as the superuser, swept after. Every refusal
 * reads the child's raw stored parent links (anti-vacuity: the link is shown
 * present before a refused clear, absent before a refused insert).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { applyChangePlan, validateChangePlan } from '../../src/ai/agent/change_plan.ts';
import { getToolSpec, type RegistryGates, runTool } from '../../src/ai/mcp/registry.ts';
import {
	describeSection,
	resolveFieldReference,
	SIMPLIFIED_TYPE_MAP,
} from '../../src/ai/mcp/tools/discovery.ts';
import {
	__test,
	findOrCreate,
	portalLink,
	portalUnlink,
} from '../../src/ai/mcp/tools/fields_write.ts';
import { buildGatedSqo } from '../../src/ai/mcp/tools/search.ts';
import { getComponentModel } from '../../src/core/components/registry.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { getMatrixTableFromTipo, getSectionRealTipo } from '../../src/core/ontology/resolver.ts';
import { getChildrenTipo, getParentTipo } from '../../src/core/relations/children.ts';
import { buildImplicitSectionEditConfig } from '../../src/core/relations/request_config/implicit.ts';
import { getThesaurusTermTipos } from '../../src/core/section/list_definitions/section_list_thesaurus.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	type Principal,
	resolvePrincipal,
	SUPERUSER_ID,
} from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import {
	assertSectionInWriteScope,
	runWithWritableSections,
} from '../../src/core/security/write_section_scope.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { mustGet } from '../helpers/assert.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const { assertStoresLinks } = __test;

const SECTION_A = 'test1020';
const SECTION_B = 'test1023';

let principal: Principal;
let table = '';
let childrenTipo = '';
let parentTipo = '';
const created: { section_tipo: string; section_id: number }[] = [];

async function newRecord(sectionTipo: string): Promise<number> {
	const id = await createSectionRecord(sectionTipo, SUPERUSER_ID);
	created.push({ section_tipo: sectionTipo, section_id: id });
	return id;
}

/** The child's raw stored parent links that point at `hostId` of section A. */
async function linksTo(childSection: string, childId: number, hostId: number): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT relation -> $3::text AS links FROM "${table}" WHERE section_tipo = $1 AND section_id = $2`,
		[childSection, childId, parentTipo],
	)) as { links: unknown }[];
	const raw = rows[0]?.links;
	const links = (typeof raw === 'string' ? JSON.parse(raw) : raw) as
		| { section_tipo?: string; section_id?: unknown }[]
		| null;
	return (links ?? []).filter(
		(l) => l.section_tipo === SECTION_A && Number(l.section_id) === hostId,
	).length;
}

/**
 * Store a B child's parent link to host A/`hostId` by direct SQL. The engine's
 * own insert refuses it (hierarchy36 targets its own section only:
 * relation.insert_refused off_target), but the READ calls it a child (target +
 * from_component_tipo) — a PHP-era / imported link, or a parent component whose
 * targets span sections — and a clear/remove unlinks it: that is the bypass.
 */
async function seedForeignLink(childId: number, hostId: number): Promise<void> {
	const link = {
		id: 1,
		type: 'dd47',
		section_tipo: SECTION_A,
		section_id: hostId,
		from_component_tipo: parentTipo,
	};
	await sql.unsafe(
		`UPDATE "${table}"
		    SET relation = jsonb_set(COALESCE(relation, '{}'::jsonb), ARRAY[$3::text], $4::text::jsonb)
		  WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION_B, childId, parentTipo, JSON.stringify([link])],
	);
	expect(await linksTo(SECTION_B, childId, hostId)).toBe(1);
}

/** Link `child` under host A/`hostId` through the engine, unscoped (the fixture). */
async function seedChild(hostId: number, child: { section_tipo: string; section_id: number }) {
	const outcome = await saveComponentData({
		componentTipo: childrenTipo,
		sectionTipo: SECTION_A,
		sectionId: hostId,
		lang: 'lg-nolan',
		changedData: [{ action: 'insert', id: null, value: child }],
		userId: principal.userId,
		principal,
	});
	expect(outcome.ok).toBe(true);
	expect(await linksTo(child.section_tipo, child.section_id, hostId)).toBe(1);
}

function saveTool(
	hostId: number,
	action: 'insert' | 'remove' | 'clear',
	gates: RegistryGates,
	value?: unknown,
) {
	return runTool(
		mustGet(getToolSpec('dedalo_save_component'), 'dedalo_save_component spec'),
		principal,
		{
			section_tipo: SECTION_A,
			section_id: hostId,
			tipo: childrenTipo,
			action,
			...(value === undefined ? {} : { value }),
		},
		{ allowWrite: true, ...gates },
	);
}

const onlyA = (): RegistryGates => ({ writableSections: new Set([SECTION_A]) });

function errorCode(envelope: unknown): string | null {
	const e = envelope as { ok: boolean; error?: { code?: string } };
	return e.ok ? null : (e.error?.code ?? 'unknown');
}

beforeAll(async () => {
	await assertTestDatabase('mcp_write_scope_children_native');
	// The premise: A and B are DIFFERENT sections sharing one table and one parent
	// component, so the write-through accepts a B child under an A host.
	expect(await getSectionRealTipo(SECTION_A)).toBe('hierarchy20');
	expect(await getSectionRealTipo(SECTION_B)).toBe('hierarchy20');
	table = mustGet(await getMatrixTableFromTipo(SECTION_A), 'table of A');
	expect<unknown>(await getMatrixTableFromTipo(SECTION_B)).toBe(table);
	parentTipo = mustGet(await getParentTipo(SECTION_A), 'parent tipo of A');
	expect(await getParentTipo(SECTION_B)).toBe(parentTipo);
	childrenTipo = mustGet(await getChildrenTipo(SECTION_A), 'children tipo of A');
	principal = await resolvePrincipal(SUPERUSER_ID);
});

afterAll(async () => {
	for (const record of created.reverse()) {
		await cleanScratchRecord(record.section_tipo, record.section_id, table);
	}
});

describe('RCD-30: the write allowlist bounds every child a children save touches', () => {
	test('clear under [A] refuses when a child lives in B — the B child keeps its link', async () => {
		const host = await newRecord(SECTION_A);
		const childB = { section_tipo: SECTION_B, section_id: await newRecord(SECTION_B) };
		await seedForeignLink(childB.section_id, host);
		expect(errorCode(await saveTool(host, 'clear', onlyA()))).toBe('perm.section_not_writable');
		expect(await linksTo(SECTION_B, childB.section_id, host)).toBe(1);
	});

	test('clear under [A] refuses WHOLE: an in-scope A sibling is not unlinked either', async () => {
		const host = await newRecord(SECTION_A);
		const childA = { section_tipo: SECTION_A, section_id: await newRecord(SECTION_A) };
		const childB = { section_tipo: SECTION_B, section_id: await newRecord(SECTION_B) };
		await seedChild(host, childA);
		await seedForeignLink(childB.section_id, host);
		expect(errorCode(await saveTool(host, 'clear', onlyA()))).toBe('perm.section_not_writable');
		expect(await linksTo(SECTION_A, childA.section_id, host)).toBe(1);
		expect(await linksTo(SECTION_B, childB.section_id, host)).toBe(1);
	});

	test('remove of a B child under [A] refuses — the link stays', async () => {
		const host = await newRecord(SECTION_A);
		const childB = { section_tipo: SECTION_B, section_id: await newRecord(SECTION_B) };
		await seedForeignLink(childB.section_id, host);
		expect(errorCode(await saveTool(host, 'remove', onlyA(), childB))).toBe(
			'perm.section_not_writable',
		);
		expect(await linksTo(SECTION_B, childB.section_id, host)).toBe(1);
	});

	test('insert of a B child under [A] answers the allowlist — no link is written', async () => {
		const host = await newRecord(SECTION_A);
		const childB = { section_tipo: SECTION_B, section_id: await newRecord(SECTION_B) };
		expect(errorCode(await saveTool(host, 'insert', onlyA(), childB))).toBe(
			'perm.section_not_writable',
		);
		expect(await linksTo(SECTION_B, childB.section_id, host)).toBe(0);
	});

	test('an empty allowlist narrows children to nothing (insert of an A child refused)', async () => {
		const host = await newRecord(SECTION_A);
		const childA = { section_tipo: SECTION_A, section_id: await newRecord(SECTION_A) };
		// The named section is refused first by runTool itself; the scope says the same.
		expect(errorCode(await saveTool(host, 'insert', { writableSections: new Set() }, childA))).toBe(
			'perm.section_not_writable',
		);
		expect(await linksTo(SECTION_A, childA.section_id, host)).toBe(0);
	});

	test('CONTROL: an in-scope A child links and clears under [A]', async () => {
		const host = await newRecord(SECTION_A);
		const childA = { section_tipo: SECTION_A, section_id: await newRecord(SECTION_A) };
		expect(errorCode(await saveTool(host, 'insert', onlyA(), childA))).toBeNull();
		expect(await linksTo(SECTION_A, childA.section_id, host)).toBe(1);
		expect(errorCode(await saveTool(host, 'clear', onlyA()))).toBeNull();
		expect(await linksTo(SECTION_A, childA.section_id, host)).toBe(0);
	});

	test('CONTROL: [A, B] admits the B child (clear unlinks it)', async () => {
		const host = await newRecord(SECTION_A);
		const childB = { section_tipo: SECTION_B, section_id: await newRecord(SECTION_B) };
		await seedForeignLink(childB.section_id, host);
		const both = { writableSections: new Set([SECTION_A, SECTION_B]) };
		expect(errorCode(await saveTool(host, 'clear', both))).toBeNull();
		expect(await linksTo(SECTION_B, childB.section_id, host)).toBe(0);
	});

	test('CONTROL: no allowlist (unset) does not narrow — clear of a B child succeeds', async () => {
		const host = await newRecord(SECTION_A);
		const childB = { section_tipo: SECTION_B, section_id: await newRecord(SECTION_B) };
		await seedForeignLink(childB.section_id, host);
		expect(errorCode(await saveTool(host, 'clear', {}))).toBeNull();
		expect(await linksTo(SECTION_B, childB.section_id, host)).toBe(0);
	});

	test('add_new_element into B inside an [A] scope refuses — the created B record is rolled back', async () => {
		const host = await newRecord(SECTION_A);
		const maxB = async () =>
			Number(
				(
					(await sql.unsafe(
						`SELECT COALESCE(MAX(section_id), 0)::int AS id FROM "${table}" WHERE section_tipo = $1`,
						[SECTION_B],
					)) as { id: number }[]
				)[0]?.id ?? 0,
			);
		const before = await maxB();
		let code: string | null = null;
		try {
			await runWithWritableSections(new Set([SECTION_A]), () =>
				saveComponentData({
					componentTipo: childrenTipo,
					sectionTipo: SECTION_A,
					sectionId: host,
					lang: 'lg-nolan',
					changedData: [{ action: 'add_new_element', id: null, value: SECTION_B }],
					userId: principal.userId,
					principal,
				}),
			);
		} catch (error) {
			code = isDedaloError(error) ? error.code : String(error);
		}
		expect(code).toBe('perm.section_not_writable');
		expect(await maxB()).toBe(before);
	});
});

describe('RDA-846: a child linked through the MCP doors is unlinked through them', () => {
	test('portal_link, then portal_unlink, on a children field; a stranger is not_found', async () => {
		const [host, child, stranger] = [
			await newRecord(SECTION_A),
			await newRecord(SECTION_A),
			await newRecord(SECTION_A),
		];
		const at = (section_id: number) => ({
			section_tipo: SECTION_A,
			section_id: host,
			field: childrenTipo,
			target: { section_tipo: SECTION_A, section_id },
		});
		await portalLink(principal, at(child));
		expect(await linksTo(SECTION_A, child, host)).toBe(1);
		await expect(portalUnlink(principal, at(stranger))).rejects.toMatchObject({
			code: 'resource.not_found',
		});
		expect(await portalUnlink(principal, at(child))).toEqual({
			unlinked: true,
			tipo: childrenTipo,
			remaining: 0,
		});
		expect(await linksTo(SECTION_A, child, host)).toBe(0);
	});

	test('every other computed link field says so instead of "no locator"', () => {
		const link = Object.keys(SIMPLIFIED_TYPE_MAP).filter(
			(model) =>
				SIMPLIFIED_TYPE_MAP[model] === 'link' &&
				model !== 'component_relation_children' &&
				getComponentModel(model)?.alias === undefined, // a legacy name never reaches a tool
		);
		const refused = link.filter((model) => {
			try {
				assertStoresLinks({ fieldTipo: 'test1', model });
				return false;
			} catch (error) {
				return isDedaloError(error) && error.code === 'request.invalid';
			}
		});
		expect(refused.sort()).toEqual(['component_external', 'component_relation_index']);
	});
});

describe('the write-section scope (pure)', () => {
	test('outside a scope nothing is narrowed', () => {
		expect(() => assertSectionInWriteScope('test3', 'probe')).not.toThrow();
	});

	test('concurrent scopes do not bleed', async () => {
		const probe = (sections: string[], section: string) =>
			runWithWritableSections(new Set(sections), async () => {
				await Bun.sleep(5);
				try {
					assertSectionInWriteScope(section, 'probe');
					return true;
				} catch {
					return false;
				}
			});
		expect(
			await Promise.all([probe(['test3'], 'test3'), probe(['test2'], 'test3'), probe([], 'test3')]),
		).toEqual([true, false, false]);
	});

	test('the scope copies its set: a caller mutating its own Set later does not widen it', async () => {
		const sections = new Set(['test3']);
		const allowed = await runWithWritableSections(sections, async () => {
			sections.add('test2');
			await Bun.sleep(1);
			try {
				assertSectionInWriteScope('test2', 'probe');
				return true;
			} catch {
				return false;
			}
		});
		expect(allowed).toBe(false);
	});
});

describe('RDA-462: a virtual section’s labels mean the same field to every tool', () => {
	test('each label describe_section lists resolves in search, count and order', async () => {
		const { fields } = await describeSection(principal, { section: SECTION_A });
		const unique = fields.filter(
			(field) =>
				field.label !== null && fields.filter((other) => other.label === field.label).length === 1,
		);
		expect(unique.length).toBeGreaterThan(3);
		for (const field of unique) {
			const named = (reference: string) => ({
				section_tipo: SECTION_A,
				filter: { field: reference, op: 'not_empty' as const },
				order: [{ field: reference }],
			});
			const label = field.label as string;
			const byLabel = await buildGatedSqo(principal, named(label), 'test');
			const byTipo = await buildGatedSqo(principal, named(field.tipo), 'test');
			expect([label, byLabel.sqo]).toEqual([label, byTipo.sqo]);
		}
	});

	test('a validated plan names tipos in match and set, and applies', async () => {
		const termTipo = mustGet((await getThesaurusTermTipos(SECTION_A))[0], 'term tipo of A');
		const { fields } = await describeSection(principal, { section: SECTION_A });
		const label = mustGet(
			fields.find((field) => field.tipo === termTipo)?.label ?? null,
			'label of the term',
		);
		const value = `rda462 ${process.pid}`;
		const plan = await validateChangePlan(
			principal,
			{
				plan_version: 1,
				summary: 'by label',
				ops: [
					{
						op_id: 'op1',
						tool: 'dedalo_find_or_create',
						args: { section_tipo: SECTION_A, match: [{ field: label, value }] },
						summary: 'find or create',
					},
				],
			},
			{ allowWrite: true },
		);
		expect(plan.ops[0]?.args.match).toEqual([{ field: termTipo, value }]);
		const report = await applyChangePlan(principal, plan, plan.plan_hash, { allowWrite: true });
		expect(report.failed).toBeUndefined();
		created.push({ section_tipo: SECTION_A, section_id: report.created.op1 as number });
		// The tool itself, by the same label: it finds the record, and creates none.
		const found = await findOrCreate(principal, {
			section_tipo: SECTION_A,
			match: [{ field: label, value }],
		});
		expect(found).toMatchObject({ section_id: report.created.op1 as number, created: false });
	});
});

/**
 * A virtual section with a component of its OWN. `zzmvf`: REAL holds NAME and a group with
 * HIDDEN; VIRTUAL stands on REAL, excludes the group and declares OWN.
 */
describe('a virtual section with a component of its own keeps the fields of its form', () => {
	const TLD = 'zzmvf';
	const [REAL, NAME, GROUP, HIDDEN, VIRTUAL, OWN, EXCLUDE] = [1, 2, 3, 4, 5, 6, 7].map(
		(n) => `${TLD}${n}`,
	) as [string, string, string, string, string, string, string];
	const node = (
		tipo: string,
		parent: string,
		model: string,
		label: string,
		targets?: string[],
	) => ({
		tipo,
		parent,
		model,
		term: { 'lg-eng': `Zzmvf ${label}` },
		...(targets === undefined ? {} : { relations: targets.map((target) => ({ tipo: target })) }),
	});
	const SITUATION = situation({
		name: 'virtual section fields',
		tld: TLD,
		nodes: [
			node(REAL, 'test1', 'section', 'real'),
			node(NAME, REAL, 'component_input_text', 'name'),
			node(GROUP, REAL, 'section_group', 'group'),
			node(HIDDEN, GROUP, 'component_input_text', 'hidden'),
			node(VIRTUAL, 'test1', 'section', 'virtual', [REAL]),
			node(OWN, VIRTUAL, 'component_input_text', 'own'),
			node(EXCLUDE, VIRTUAL, 'exclude_elements', 'exclude', [GROUP]),
		],
		records: [],
	});

	beforeAll(async () => {
		await ensureSituation(SITUATION);
	});
	afterAll(async () => {
		expect(await dropSituation(SITUATION)).toBe(0);
	});

	test('describe_section lists exactly what the edit form shows', async () => {
		const form = await runWithRequestContext(
			{ principal, requestId: TLD, session: null, clientIp: '127.0.0.1' },
			() =>
				buildImplicitSectionEditConfig({
					ownerTipo: VIRTUAL,
					ownerSectionTipo: VIRTUAL,
					mode: 'edit',
					ownerIsSection: true,
					lang: 'lg-eng',
				}),
		);
		const shown = (form[0]?.show?.ddo_map ?? [])
			.filter((ddo) => String(ddo.model).startsWith('component_'))
			.map((ddo) => ddo.tipo);
		expect(shown).toEqual([NAME]);
		const { fields } = await describeSection(principal, { section: VIRTUAL });
		expect(fields.map((field) => field.tipo)).toEqual(shown);
	});

	test('search and the write tools resolve the same labels, and no other', async () => {
		const named = (field: string) => ({
			section_tipo: VIRTUAL,
			filter: { field, op: 'not_empty' as const },
		});
		const byLabel = await buildGatedSqo(principal, named('Zzmvf name'), 'test');
		expect(byLabel.sqo).toEqual((await buildGatedSqo(principal, named(NAME), 'test')).sqo);
		expect(await resolveFieldReference(principal, VIRTUAL, 'Zzmvf name')).toBe(NAME);
		for (const absent of ['Zzmvf hidden', 'Zzmvf own']) {
			await expect(buildGatedSqo(principal, named(absent), 'test')).rejects.toThrow();
			await expect(resolveFieldReference(principal, VIRTUAL, absent)).rejects.toMatchObject({
				code: 'resource.not_found',
			});
		}
	});
});
