/**
 * Gate: the agent write harness — images through the provider seam and the
 * propose→confirm→apply change-plan protocol (Phase 4 of the work-system MCP
 * foundation). Fully OFFLINE via the scripted provider; DB writes only on the
 * scratch section (test65 → matrix_test) and removed afterwards.
 *
 * The load-bearing assertions:
 *   - a valid proposal ENDS the turn with a validated plan and ZERO writes;
 *   - an invalid proposal returns to the model as is_error (loop continues);
 *   - the hash pins what the human confirmed (mutation ⇒ plan_hash_mismatch);
 *   - apply executes ops sequentially THROUGH the registry handlers with
 *     {ref} chaining, and reports partial failure precisely;
 *   - image entries map to Messages-API image blocks (pure toMessages).
 */
// Migrated to the generic `test` TLD 2026-08-20 (AGENTS.md hard rules). Two
// bindings went:
//   - the write surface is `test65` + its OWN component_input_text `test159`
//     (a coherent section/component pair, matrix_test, present on every
//     install). NOT `test3`, whose component_external `test215` would turn an
//     edit read into an outbound request; `test159` is is_translatable, so the
//     lg-* a plan asks for survives the round trip. (2026-11-10, T0-2 / D4: the
//     surface moved from test183 to test65 — find_or_create now asks the create
//     predicate, and test183 has no button_new, so it admits no create at all,
//     the superuser included; test65 carries test13.)
//   - the out-of-scope half no longer reads whatever install records the
//     database happens to hold (`expect(hiddenId).toBeGreaterThan(0)` was the
//     file's one red on the suite DB). It BUILDS the split: the synthetic ACL
//     identities (test/helpers/acl_identity_fixture.ts) plus one scratch
//     `test3` record carrying a project the non-admin does NOT hold — test3 is
//     project-gated for real through its component_filter `test101`.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { toMessages } from '../../src/ai/agent/anthropic_provider.ts';
import {
	applyChangePlan,
	hashChangePlan,
	validateChangePlan,
} from '../../src/ai/agent/change_plan.ts';
import type {
	AgentAssistantTurn,
	AgentLlmProvider,
	AgentTranscriptEntry,
} from '../../src/ai/agent/llm_provider.ts';
import { runAgent } from '../../src/ai/agent/loop.ts';
import { registeredTools } from '../../src/ai/mcp/registry.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { principalCanAccessRecord } from '../../src/core/security/record_scope.ts';
import {
	ACL_NON_ADMIN_USER_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { TEST_METER } from '../helpers/agent_meter.ts';
import { cleanScratchRecord, createScratchRecord } from '../helpers/test_data.ts';

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
/**
 * Non-admin scoped principal (the only kind write surfaces accept) — the
 * SYNTHETIC identity, which really exists and really holds exactly one project.
 */
const SCOPED: Principal = {
	userId: ACL_NON_ADMIN_USER_ID,
	isGlobalAdmin: false,
	isDeveloper: false,
};

const SCRATCH_SECTION = 'test65';
const SCRATCH_TABLE = 'matrix_test';
const TEXT_FIELD = 'test159';

/** The project-gated section of the out-of-scope half, and what gates it. */
const GATED_SECTION = 'test3';
const GATED_FILTER = 'test101'; // test3's component_filter — buildProjectsFilter keys on it
const GATED_TEXT = 'test52'; // test3's own component_input_text
/** The scratch record the scoped principal must NOT be able to name (≥900000). */
const HIDDEN_ID = 941101;
/** A project the scoped principal does NOT hold — what makes HIDDEN_ID hidden. */
const OTHER_PROJECT_ID = 1;
const PROJECTS_SECTION = 'dd153';
const PROJECT_LOCATOR_TYPE = 'dd675';

const createdIds: number[] = [];

beforeAll(async () => {
	await installAclIdentityFixture();
	await createScratchRecord(GATED_SECTION, HIDDEN_ID, {
		relation: {
			[GATED_FILTER]: [
				{
					id: 1,
					type: PROJECT_LOCATOR_TYPE,
					section_id: String(OTHER_PROJECT_ID),
					section_tipo: PROJECTS_SECTION,
					from_component_tipo: GATED_FILTER,
				},
			],
		},
		string: { [GATED_TEXT]: [{ id: 1, lang: 'lg-eng', value: 'out-of-scope scratch' }] },
	});
});

afterAll(async () => {
	for (const id of createdIds) {
		await cleanScratchRecord(SCRATCH_SECTION, id, SCRATCH_TABLE);
	}
	await cleanScratchRecord(GATED_SECTION, HIDDEN_ID);
	await removeAclIdentityFixture();
});

class ScriptedProvider implements AgentLlmProvider {
	readonly name = 'scripted';
	readonly seenTranscripts: AgentTranscriptEntry[][] = [];
	private turnIndex = 0;
	constructor(private readonly script: AgentAssistantTurn[]) {}
	async createTurn(request: { transcript: AgentTranscriptEntry[] }): Promise<AgentAssistantTurn> {
		this.seenTranscripts.push([...request.transcript]);
		const turn = this.script[Math.min(this.turnIndex, this.script.length - 1)];
		this.turnIndex++;
		return turn as AgentAssistantTurn;
	}
}

function planFixture(unique: string) {
	return {
		plan_version: 1 as const,
		summary: `Create a scratch record holding '${unique}'.`,
		ops: [
			{
				op_id: 'op1',
				tool: 'dedalo_find_or_create',
				args: {
					section_tipo: SCRATCH_SECTION,
					match: [{ field: TEXT_FIELD, value: unique, lang: 'lg-spa' }],
				},
				summary: `Find-or-create the '${unique}' record`,
			},
			{
				op_id: 'op2',
				tool: 'dedalo_set_field',
				args: {
					section_tipo: SCRATCH_SECTION,
					section_id: { ref: 'op1' },
					field: TEXT_FIELD,
					value: `${unique}-second`,
					lang: 'lg-eng',
				},
				summary: 'Add the English value onto the created record',
			},
		],
	};
}

describe('images through the provider seam (pure)', () => {
	test('a user entry with images maps to image blocks BEFORE the text', () => {
		const messages = toMessages([
			{
				role: 'user',
				text: 'What does this photo show?',
				images: [
					{ media_type: 'image/jpeg', data_base64: 'aGVsbG8=' },
					{ url: 'https://example.org/pic.png' },
				],
			},
		]);
		const content = messages[0]?.content as {
			type: string;
			source?: { type: string; media_type?: string; url?: string };
			text?: string;
		}[];
		expect(content.length).toBe(3);
		expect(content[0]?.type).toBe('image');
		expect(content[0]?.source?.type).toBe('base64');
		expect(content[0]?.source?.media_type).toBe('image/jpeg');
		expect(content[1]?.source?.type).toBe('url');
		expect(content[1]?.source?.url).toBe('https://example.org/pic.png');
		expect(content[2]?.type).toBe('text');
	});

	test('image entries reach the provider request untouched (scripted loop)', async () => {
		const provider = new ScriptedProvider([
			{ text: 'seen', tool_uses: [], stop_reason: 'end_turn' },
		]);
		await runAgent(
			SUPERUSER,
			{ text: 'analyze', images: [{ media_type: 'image/png', data_base64: 'eA==' }] },
			provider,
			{ meter: TEST_METER },
		);
		const first = provider.seenTranscripts[0]?.[0] as { images?: unknown[] };
		expect(first.images?.length).toBe(1);
	});
});

describe('propose_change_plan (scripted loop, write mode)', () => {
	test('a valid proposal ends the turn with a validated plan and ZERO writes', async () => {
		const unique = `mcp-plan-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
		const provider = new ScriptedProvider([
			{
				text: 'Proposing the plan.',
				tool_uses: [{ id: 'tu1', name: 'propose_change_plan', input: planFixture(unique) }],
				stop_reason: 'tool_use',
			},
		]);
		const run = await runAgent(SUPERUSER, 'file this', provider, {
			meter: TEST_METER,
			mode: 'write',
		});
		expect(run.stop).toBe('change_plan');
		expect(run.change_plan).toBeDefined();
		expect(run.change_plan?.plan_hash).toMatch(/^[0-9a-f]{64}$/);
		expect(run.change_plan?.ops.length).toBe(2);

		// NOTHING was written: the unique value exists nowhere.
		const rows = (await sql`
			SELECT section_id FROM matrix_test
			WHERE section_tipo = ${SCRATCH_SECTION}
			  AND EXISTS (
				SELECT 1 FROM jsonb_array_elements(string->'test159') e
				WHERE e->>'value' LIKE ${`${unique}%`}
			)
		`) as { section_id: number }[];
		expect(rows.length).toBe(0);
	});

	test('write tools stay UNEXECUTABLE inside the loop, even in write mode', async () => {
		const provider = new ScriptedProvider([
			{
				text: '',
				tool_uses: [
					{
						id: 'tu1',
						name: 'dedalo_create_record',
						input: { section_tipo: SCRATCH_SECTION },
					},
				],
				stop_reason: 'tool_use',
			},
			{ text: 'done', tool_uses: [], stop_reason: 'end_turn' },
		]);
		const run = await runAgent(SUPERUSER, 'create it', provider, {
			meter: TEST_METER,
			mode: 'write',
		});
		expect(run.stop).toBe('end_turn');
		const results = provider.seenTranscripts[1]?.find((entry) => entry.role === 'tool_results') as {
			results: { is_error: boolean; content: string }[];
		};
		expect(results.results[0]?.is_error).toBe(true);
		expect(results.results[0]?.content).toContain('Unknown tool');
	});

	test('an invalid proposal returns as is_error and the loop continues', async () => {
		const badPlan = {
			plan_version: 1,
			summary: 'bad',
			ops: [
				{
					op_id: 'op1',
					tool: 'dedalo_read_record', // not a write tool
					args: { section_tipo: SCRATCH_SECTION },
					summary: 'nope',
				},
			],
		};
		const provider = new ScriptedProvider([
			{
				text: '',
				tool_uses: [{ id: 'tu1', name: 'propose_change_plan', input: badPlan }],
				stop_reason: 'tool_use',
			},
			{ text: 'repaired answer', tool_uses: [], stop_reason: 'end_turn' },
		]);
		const run = await runAgent(SUPERUSER, 'file this', provider, {
			meter: TEST_METER,
			mode: 'write',
		});
		expect(run.stop).toBe('end_turn');
		expect(run.change_plan).toBeUndefined();
		const results = provider.seenTranscripts[1]?.find((entry) => entry.role === 'tool_results') as {
			results: { is_error: boolean; content: string }[];
		};
		expect(results.results[0]?.is_error).toBe(true);
		expect(results.results[0]?.content).toContain('not a write tool');
	});
});

describe('validate + hash + apply (live scratch writes)', () => {
	test('hash pins the confirmed plan; mutation ⇒ plan_hash_mismatch', async () => {
		const unique = `mcp-hash-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
		const plan = planFixture(unique);
		const validated = await validateChangePlan(SUPERUSER, plan, { allowWrite: true });
		const mutated = structuredClone(validated);
		(mutated.ops[1] as unknown as { args: { value: string } }).args.value = 'evil';
		await expect(
			applyChangePlan(SUPERUSER, mutated, validated.plan_hash, { allowWrite: true }),
		).rejects.toMatchObject({ code: 'mcp.plan_hash_mismatch' });
	});

	test('apply chains {ref} through the registry handlers; report is precise', async () => {
		const unique = `mcp-apply-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
		const validated = await validateChangePlan(SUPERUSER, planFixture(unique), {
			allowWrite: true,
		});
		const report = await applyChangePlan(SUPERUSER, validated, validated.plan_hash, {
			allowWrite: true,
		});
		expect(report.failed).toBeUndefined();
		expect(report.applied.map((entry) => entry.op_id)).toEqual(['op1', 'op2']);
		const createdId = report.created.op1 as number;
		expect(createdId).toBeGreaterThan(0);
		createdIds.push(createdId);

		// Both values landed on the SAME record (the ref resolved).
		const rows = (await sql.unsafe(
			`SELECT string->'${TEXT_FIELD}' AS items FROM ${SCRATCH_TABLE} WHERE section_tipo = $1 AND section_id = $2`,
			[SCRATCH_SECTION, createdId],
		)) as { items: { value?: string }[] | null }[];
		const values = (rows[0]?.items ?? []).map((item) => item.value);
		expect(values).toContain(unique);
		expect(values).toContain(`${unique}-second`);

		// RDA-1452: the same plan again FINDS the record; it is not reported as created,
		// and the later op still lands on it.
		const again = await applyChangePlan(SUPERUSER, validated, validated.plan_hash, {
			allowWrite: true,
		});
		expect(again.failed).toBeUndefined();
		expect(again.created).toEqual({});
		expect(again.found).toEqual({ op1: createdId });
		expect(again.applied.map((entry) => entry.op_id)).toEqual(['op1', 'op2']);
	});

	test('partial failure: first op applies, the bad op fails, the rest skip', async () => {
		const unique = `mcp-partial-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
		const plan = {
			plan_version: 1 as const,
			summary: 'partial failure fixture',
			ops: [
				{
					op_id: 'op1',
					tool: 'dedalo_find_or_create',
					args: {
						section_tipo: SCRATCH_SECTION,
						match: [{ field: TEXT_FIELD, value: unique, lang: 'lg-spa' }],
					},
					summary: 'create',
				},
				{
					op_id: 'op2',
					tool: 'dedalo_portal_unlink',
					args: {
						section_tipo: SCRATCH_SECTION,
						section_id: { ref: 'op1' },
						field: 'test80',
						// what the record will hold is known only at apply: it has no such link
						target: { section_tipo: SCRATCH_SECTION, section_id: 1 },
					},
					summary: 'broken unlink',
				},
				{
					op_id: 'op3',
					tool: 'dedalo_set_field',
					args: {
						section_tipo: SCRATCH_SECTION,
						section_id: { ref: 'op1' },
						field: TEXT_FIELD,
						value: 'never-runs',
						lang: 'lg-eng',
					},
					summary: 'never runs',
				},
			],
		};
		const validated = await validateChangePlan(SUPERUSER, plan, { allowWrite: true });
		const report = await applyChangePlan(SUPERUSER, validated, validated.plan_hash, {
			allowWrite: true,
		});
		if (report.created.op1 !== undefined) createdIds.push(report.created.op1);
		expect(report.applied.map((entry) => entry.op_id)).toEqual(['op1']);
		expect(report.failed?.op_id).toBe('op2');
		expect(report.skipped).toEqual(['op3']);
	});

	test('validation walls: allowlist, permissions, forward refs, read-only surface', async () => {
		const base = planFixture(`mcp-walls-${process.pid}`);
		// Read-only surface refuses plans outright.
		await expect(validateChangePlan(SUPERUSER, base, {})).rejects.toMatchObject({
			code: 'mcp.write_disabled',
		});
		// Off-allowlist section.
		await expect(
			validateChangePlan(SUPERUSER, base, {
				allowWrite: true,
				writableSections: new Set([GATED_SECTION]),
			}),
		).rejects.toMatchObject({ code: 'perm.section_not_writable' });
		// RCX-156: a PRESENT-but-EMPTY allowlist narrows to nothing (it was open here
		// while runTool refused — the same predicate now answers both walls).
		await expect(
			validateChangePlan(SUPERUSER, base, { allowWrite: true, writableSections: new Set() }),
		).rejects.toMatchObject({ code: 'perm.section_not_writable' });
		// A denied user fails the permission dry-run before anything else runs.
		await expect(
			validateChangePlan({ userId: 999999, isGlobalAdmin: false, isDeveloper: false }, base, {
				allowWrite: true,
			}),
		).rejects.toMatchObject({ code: 'perm.denied' });
		// Forward ref (op2 references op1 BEFORE it) is rejected.
		const forward = structuredClone(base);
		forward.ops.reverse();
		await expect(
			validateChangePlan(SUPERUSER, forward, { allowWrite: true }),
		).rejects.toMatchObject({ code: 'request.invalid' });
		// Field labels are STAMPED to tipos in the validated plan.
		const validated = await validateChangePlan(SUPERUSER, base, { allowWrite: true });
		expect((validated.ops[1] as unknown as { args: { field: string } }).args.field).toBe(
			TEXT_FIELD,
		);
		// And the hash is over the resolved plan.
		expect(validated.plan_hash).toBe(hashChangePlan(validated));
	});

	test('RDA-485: an op its own tool would refuse at apply is refused before anyone confirms', async () => {
		const record = { section_tipo: SCRATCH_SECTION, section_id: { ref: 'op1' } };
		const target = { section_tipo: SCRATCH_SECTION, section_id: 1 };
		const field = TEXT_FIELD;
		// One op per write tool: args its tool takes, and one change that breaks its schema.
		const cases: Record<string, [Record<string, unknown>, Record<string, unknown>]> = {
			dedalo_set_field: [{ ...record, field, value: 'x' }, { lang: 'es' }],
			dedalo_portal_link: [
				{
					section_tipo: 'test3',
					section_id: 1,
					field: 'test80', // a portal: a text field refuses a link at apply
					target: { section_tipo: 'test3', section_id: 1 },
				},
				{ target: 7 },
			],
			dedalo_portal_unlink: [
				{ section_tipo: 'test3', section_id: 1, field: 'test80', target },
				{ target: 7 },
			],
			dedalo_upload_media: [
				// test65's image: a field that holds no media refuses the file at apply
				{
					...record,
					field: 'test175',
					source: { kind: 'base64', data: 'eA==', filename: 'x.jpg' },
				},
				{ source: 'x.jpg' },
			],
			dedalo_save_component: [{ ...record, tipo: field, action: 'clear' }, { action: 'replace' }],
			dedalo_delete_record: [{ ...record }, { section_id: 'one' }],
			dedalo_duplicate_record: [{ ...record }, { section_id: 'one' }],
			dedalo_create_record: [{ section_tipo: SCRATCH_SECTION }, { undeclared: true }],
			dedalo_find_or_create: [
				{ section_tipo: SCRATCH_SECTION, match: [{ field, value: 'x' }] },
				{ match: [{ field, value: 1881 }] },
			],
		};
		const writeTools = registeredTools({ allowWrite: true }).filter((spec) => spec.write);
		expect(Object.keys(cases).sort()).toEqual(writeTools.map((spec) => spec.name).sort());
		const validate = (tool: string, args: Record<string, unknown>) =>
			validateChangePlan(
				SUPERUSER,
				{
					plan_version: 1,
					summary: 'schema',
					ops: [
						{
							op_id: 'op1',
							tool: 'dedalo_create_record',
							args: { section_tipo: SCRATCH_SECTION },
							summary: 'create',
						},
						{ op_id: 'op2', tool, args, summary: tool },
					],
				},
				{ allowWrite: true },
			);
		for (const [tool, [good, broken]] of Object.entries(cases)) {
			const plan = await validate(tool, good);
			expect(plan.ops[1]?.tool).toBe(tool);
			await expect(validate(tool, { ...good, ...broken })).rejects.toMatchObject({
				code: 'request.invalid',
				extend: { op_id: 'op2' },
			});
		}
		// A key the tool drops in silence is refused at any depth.
		await expect(
			validate('dedalo_find_or_create', {
				section_tipo: SCRATCH_SECTION,
				match: [{ field, value: 'x', mode: 'replace' }],
			}),
		).rejects.toMatchObject({ publicMessage: expect.stringContaining('args.match.0.mode') });
	});

	test('RDA-833: a value its own tool would refuse is refused before anyone confirms', async () => {
		const portal = 'test80'; // test3's portal: its links go to test3 records
		const children = 'test201'; // test3's children field
		const create = (section_tipo: string) => ({
			op_id: 'op1',
			tool: 'dedalo_create_record',
			args: { section_tipo },
			summary: 'create',
		});
		const validate = (section: string, tool: string, args: Record<string, unknown>) =>
			validateChangePlan(
				SUPERUSER,
				{
					plan_version: 1,
					summary: 'values',
					ops: [create(section), { op_id: 'op2', tool, args, summary: tool }],
				},
				{ allowWrite: true },
			);
		const host = { section_tipo: 'test3', section_id: { ref: 'op1' } };
		const off = { section_tipo: SCRATCH_SECTION, section_id: 1 };
		const on = { section_tipo: 'test3', section_id: 1 };
		const refused: [string, Record<string, unknown>, string][] = [
			['dedalo_portal_link', { ...host, field: portal, target: off }, 'relation.insert_refused'],
			['dedalo_set_field', { ...host, field: portal, value: off }, 'relation.insert_refused'],
			['dedalo_set_field', { ...host, field: portal, value: 'a name' }, 'request.invalid'],
			['dedalo_set_field', { ...host, field: TEXT_FIELD, value: null }, 'request.invalid'],
			[
				'dedalo_save_component',
				{ ...host, tipo: portal, action: 'insert', value: off },
				'relation.insert_refused',
			],
			// RDA-1697: an update is judged as an insert is, and a literal item by its shape
			[
				'dedalo_save_component',
				{ ...host, tipo: portal, action: 'update', item_id: 1, value: off },
				'relation.insert_refused',
			],
			[
				'dedalo_save_component',
				{ ...host, tipo: portal, action: 'insert', value: { section_tipo: 'test3' } },
				'request.invalid_data',
			],
			...['insert', 'update'].map((action): [string, Record<string, unknown>, string] => [
				'dedalo_save_component',
				{ ...host, tipo: GATED_TEXT, action, item_id: 1, value: 'a name' },
				'request.invalid_data',
			]),
			// RDA-1679: a file goes to a media field of the section
			...[TEXT_FIELD, 'test175'].map((field): [string, Record<string, unknown>, string] => [
				'dedalo_upload_media',
				{ ...host, field, source: { kind: 'base64', data: 'eA==', filename: 'x.jpg' } },
				field === TEXT_FIELD ? 'request.invalid_model' : 'request.invalid_tipo',
			]),
			// RDA-1696, RDA-1715: links are made and removed only where they are stored
			...['test52', 'test18', 'test25'].flatMap((field) =>
				['dedalo_portal_link', 'dedalo_portal_unlink'].map(
					(tool): [string, Record<string, unknown>, string] => [
						tool,
						{ ...host, field, target: on },
						'request.invalid',
					],
				),
			),
			['dedalo_set_field', { ...host, field: 'test25', value: on }, 'request.invalid'],
			['dedalo_set_field', { ...host, field: 'test22', value: [1.28] }, 'request.invalid'],
			// (test212: a component_info, computed too)
			[
				'dedalo_save_component',
				{ ...host, tipo: 'test212', action: 'insert', value: { value: 'x' } },
				'request.invalid',
			],
			// (a literal object is stored as given by the two field tools too)
			[
				'dedalo_set_field',
				{ ...host, field: TEXT_FIELD, value: { number: 5 } },
				'request.invalid_data',
			],
			[
				'dedalo_find_or_create',
				{
					section_tipo: 'test3',
					match: [{ field: TEXT_FIELD, value: 'x' }],
					set: [{ field: TEXT_FIELD, value: { number: 5 } }],
				},
				'request.invalid_data',
			],
			[
				'dedalo_save_component',
				{
					section_tipo: 'dd128',
					section_id: 1,
					tipo: 'dd478',
					action: 'insert',
					value: { tipo: 'test3', value: [] },
				},
				'request.invalid_data',
			],
			// the item laws of the save door: content no field reads, an id no caller may name
			...[{ number: 5 }, { id: -1, value: 'a name' }].map(
				(value): [string, Record<string, unknown>, string] => [
					'dedalo_save_component',
					{ ...host, tipo: GATED_TEXT, action: 'insert', value },
					'request.invalid_data',
				],
			),
			// an IRI item never carries its label (test140: test3's component_iri)
			[
				'dedalo_save_component',
				{
					...host,
					tipo: 'test140',
					action: 'insert',
					value: { iri: 'https://x.test', label_id: 1 },
				},
				'request.invalid_data',
			],
			[
				'dedalo_save_component',
				{ ...host, tipo: GATED_TEXT, action: 'remove' },
				'record.remove_without_id',
			],
			// a child is removed by the record its value names, never by an item id
			...[undefined, { section_tipo: 'test3' }].map(
				(value): [string, Record<string, unknown>, string] => [
					'dedalo_save_component',
					{ ...host, tipo: children, action: 'remove', item_id: 1, value },
					'request.invalid_data',
				],
			),
			[
				'dedalo_find_or_create',
				{
					section_tipo: 'test3',
					match: [{ field: TEXT_FIELD, value: 'x' }],
					set: [{ field: portal, value: off }],
				},
				'relation.insert_refused',
			],
		];
		for (const [tool, args, code] of refused) {
			const outcome = await validate('test3', tool, args).then(
				() => 'validated',
				(error: { code?: string }) => error.code,
			);
			expect([tool, outcome]).toEqual([tool, code]);
		}
		// what the save door takes still validates
		const accepted: Record<string, unknown>[] = [
			{ tipo: portal, action: 'insert', value: on },
			{ tipo: portal, action: 'update', item_id: 1, value: on },
			{
				tipo: portal,
				action: 'insert',
				value: { section_tipo: 'test3', section_id: { ref: 'op1' } },
			},
			{ tipo: GATED_TEXT, action: 'insert', value: { value: 'a name' } },
			{ tipo: GATED_TEXT, action: 'remove', item_id: 1 },
			{ tipo: GATED_TEXT, action: 'clear' },
			{ tipo: children, action: 'remove', value: on },
			{ tipo: children, action: 'clear' },
		];
		for (const args of accepted) {
			const plan = await validate('test3', 'dedalo_save_component', { ...host, ...args });
			expect(plan.ops).toHaveLength(2);
		}
		// an earlier op's record: its section is judged, the record itself at apply
		const created = (section: string) => ({
			section_tipo: 'test3',
			section_id: 1,
			field: portal,
			target: { section_tipo: section, section_id: { ref: 'op1' } },
		});
		await expect(
			validate(SCRATCH_SECTION, 'dedalo_portal_link', created(SCRATCH_SECTION)),
		).rejects.toMatchObject({ code: 'relation.insert_refused' });
		expect((await validate('test3', 'dedalo_portal_link', created('test3'))).ops).toHaveLength(2);
		// ... and a field that stores no link refuses it now, not after op1 made its record
		for (const [tool, key, code] of [
			['dedalo_portal_link', 'target', 'request.invalid'],
			['dedalo_set_field', 'value', 'request.invalid_data'],
		] as const) {
			const link = { section_tipo: 'test3', section_id: { ref: 'op1' } };
			await expect(
				validate('test3', tool, { ...host, field: TEXT_FIELD, [key]: link }),
			).rejects.toMatchObject({ code });
		}
		expect(
			(await validate('test3', 'dedalo_portal_link', { ...host, field: portal, target: on })).ops,
		).toHaveLength(2);
	});

	test('RCY-237: a {ref} addresses ONLY the record its create-op minted, in that section', async () => {
		const unique = `zzref${Date.now()}`;
		const base = planFixture(unique); // op1 creates in SCRATCH_SECTION
		const refusal = (plan: unknown) =>
			validateChangePlan(SUPERUSER, plan, { allowWrite: true }).then(
				() => null,
				(error: { code?: string; publicMessage?: string }) => error,
			);
		const REF_LAW = /is a record of section/;
		const withOp2 = (args: Record<string, unknown>, tool = 'dedalo_set_field') => {
			const plan = structuredClone(base) as { ops: Array<{ tool: string; args: unknown }> };
			const op2 = plan.ops[1] as { tool: string; args: unknown };
			op2.tool = tool;
			op2.args = args;
			return plan;
		};

		// The finding: op1 mints N in SCRATCH_SECTION; op2 writes GATED_SECTION/N —
		// an unrelated existing record of another section.
		const crossSection = await refusal(
			withOp2({
				section_tipo: GATED_SECTION,
				section_id: { ref: 'op1' },
				field: GATED_TEXT,
				value: 'overwrite',
				lang: 'lg-eng',
			}),
		);
		expect(crossSection?.code).toBe('request.invalid');
		expect(crossSection?.publicMessage).toMatch(REF_LAW);

		// A link TARGET naming another section with the ref: the same wrong record.
		const crossTarget = await refusal(
			withOp2(
				{
					section_tipo: GATED_SECTION,
					section_id: 1,
					field: GATED_TEXT,
					target: { section_tipo: GATED_SECTION, section_id: { ref: 'op1' } },
				},
				'dedalo_portal_link',
			),
		);
		expect(crossTarget?.publicMessage).toMatch(REF_LAW);

		// A bare ref (no section beside it) and a ref under another key: refused.
		for (const target of [{ ref: 'op1' }, { section_tipo: SCRATCH_SECTION, id: { ref: 'op1' } }]) {
			const bare = await refusal(
				withOp2(
					{ section_tipo: GATED_SECTION, section_id: 1, field: GATED_TEXT, target },
					'dedalo_portal_link',
				),
			);
			expect(bare?.publicMessage).toMatch(REF_LAW);
		}

		// RCZ-222: a ref that is an ELEMENT of an array was never asked — the value's, the
		// section_id's, a nested list's — and reached apply as a bare id.
		for (const args of [
			{ section_tipo: SCRATCH_SECTION, section_id: 1, value: [{ ref: 'op1' }] },
			{ section_tipo: SCRATCH_SECTION, section_id: [{ ref: 'op1' }], value: 'x' },
			{ section_tipo: SCRATCH_SECTION, section_id: 1, value: { section_id: [[{ ref: 'op1' }]] } },
			{ section_tipo: SCRATCH_SECTION, section_id: 1, value: { ref: 'op1' } },
		]) {
			const inArray = await refusal(withOp2({ field: TEXT_FIELD, lang: 'lg-eng', ...args }));
			expect([JSON.stringify(args), inArray?.publicMessage]).toEqual([
				JSON.stringify(args),
				expect.stringMatching(REF_LAW),
			]);
		}

		// Control: the SAME section passes the ref law (the plan validates whole).
		expect(await refusal(base)).toBeNull();
		// …and a link target in the create's own section is not refused BY THE REF LAW.
		const sameTarget = await refusal(
			withOp2(
				{
					section_tipo: GATED_SECTION,
					section_id: 1,
					field: GATED_TEXT,
					target: { section_tipo: SCRATCH_SECTION, section_id: { ref: 'op1' } },
				},
				'dedalo_portal_link',
			),
		);
		expect(sameTarget?.publicMessage ?? '').not.toMatch(REF_LAW);
	});

	test('scoped user cannot smuggle an out-of-scope record into a plan', async () => {
		// The record EXISTS and carries a project the scoped principal does not
		// hold — built above, never borrowed from an install.
		const visible = await sql`
			SELECT section_id FROM matrix_test
			WHERE section_tipo = ${GATED_SECTION} AND section_id = ${HIDDEN_ID}
		`;
		expect((visible as { section_id: number }[]).length).toBe(1);
		// …and it is genuinely OUT of the principal's scope: the gate the plan
		// validator consults says no, so the wall below cannot be vacuous.
		expect(await principalCanAccessRecord(GATED_SECTION, HIDDEN_ID, SCOPED)).toBe(false);
		try {
			await validateChangePlan(
				SCOPED,
				{
					plan_version: 1,
					summary: 'smuggle',
					ops: [
						{
							op_id: 'op1',
							tool: 'dedalo_set_field',
							args: {
								section_tipo: GATED_SECTION,
								section_id: HIDDEN_ID,
								field: GATED_TEXT,
								value: 'x',
							},
							summary: 'smuggle',
						},
					],
				},
				{ allowWrite: true },
			);
			throw new Error('expected a wall');
		} catch (error) {
			expect(error).toBeInstanceOf(DedaloError);
			// Either the permission dry-run or the scope gate stops it — both walls
			// are correct; what matters is that it NEVER validates.
			expect(['perm.denied', 'perm.out_of_scope']).toContain((error as DedaloError).code);
		}
	});
});
