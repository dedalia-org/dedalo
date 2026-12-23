/**
 * MAINTENANCE CLOSES THE MCP TOOL DOOR TOO (RCZ-072, gate 2b's one rule): writes, and
 * READS as well (owner ruling 2026-12-18 — stdio follows the HTTP door).
 *
 * While `maintenance_mode` is on every session but root's is refused at the
 * dispatcher. The stdio MCP server has no dispatcher: its write-mode service
 * account kept creating, saving and deleting records through a data-version
 * update or a move_locator run. The gate now stands in `runTool`, the one tool
 * door of every transport, and is asked on EVERY call of the acting principal.
 *
 *   A  runTool, a non-root account that MAY create: refused `auth.maintenance` with nothing
 *      written (no matrix row, no Time Machine row); CONTROL with maintenance off
 *      the same call creates the record; root is exempt.
 *   B  the stdio server as its entry point builds it (prepareStdioMcp + an MCP
 *      client): the write tool answers auth.maintenance; CONTROL off: it creates.
 *   C  maintenance lifted between two calls of ONE server: the next call passes the
 *      gate (asked per call, never captured at startup).
 *   E  EVERY registered tool, read and write, judged on the call alone (before its input
 *      is looked at); root is refused by none of them.
 *   F  a READ over the stdio server: refused while it is on, answered when it is lifted.
 *   G  the assistant's run, under way when maintenance is switched on: its two loop-local
 *      search tools and its change-plan proposal are refused as the registry's tools are.
 *   D  census: the process entry points under src/ are exactly the reviewed ones, so
 *      a new long-lived process cannot arrive with an unjudged write door.
 *
 * Mutants (red here): the runTool gate deleted → A + B + C + E + F; asked of write tools
 * only → E + F; asked after the input is parsed → E; the
 * loop not asking before a tool, or before a proposal, or asking once per run → G; the state read once at server
 * construction → C + F.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { AgentAssistantTurn, AgentLlmProvider } from '../../src/ai/agent/llm_provider.ts';
import { runAgent } from '../../src/ai/agent/loop.ts';
import { getToolSpec, runTool, TOOL_REGISTRY } from '../../src/ai/mcp/registry.ts';
import { prepareStdioMcp } from '../../src/ai/mcp/server.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { setServerState } from '../../src/core/resolve/server_state.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { sweepActivityRows } from '../helpers/activity_rows.ts';
import { TEST_METER } from '../helpers/agent_meter.ts';
import {
	DOOR_CONTROL_USER_ID,
	installReadDoorIdentityFixture,
	removeReadDoorIdentityFixture,
} from '../helpers/read_door_identity_fixture.ts';
import { stripComments } from '../helpers/strip_comments.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const REPO = join(import.meta.dir, '..', '..');
const ENV_KEYS = [
	'DEDALO_MCP_USER_ID',
	'DEDALO_MCP_ALLOW_WRITE',
	'DEDALO_RAG_EMBEDDING_PROVIDER', // leg G searches: never this machine's embedder
	'DEDALO_RAG_ENABLED', // … and its search tools need the switch, off in CI's env
] as const;
const PRIOR = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

const created: number[] = [];
/** The read-door CONTROL persona: level 2 on test3 and its New button. */
let writer: Principal;

async function create(principal: Principal): Promise<string> {
	const spec = getToolSpec('dedalo_create_record');
	if (spec === undefined) throw new Error('spec missing');
	const result = await runTool(spec, principal, { section_tipo: SECTION }, { allowWrite: true });
	if (!result.ok) return result.error.code;
	created.push((result.data as { section_id: number }).section_id);
	return 'ok';
}

async function rowCounts(): Promise<{ records: number; history: number }> {
	const count = async (table: string) =>
		(
			(await sql.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE section_tipo = $1`, [
				SECTION,
			])) as { n: number }[]
		)[0]?.n ?? -1;
	return { records: await count(TABLE), history: await count('matrix_time_machine') };
}

/** One tool call through the server the stdio entry point builds; its error code. */
async function stdioSession(): Promise<{
	code: () => Promise<string>;
	readCode: () => Promise<string>;
	close: () => Promise<void>;
}> {
	const server = await prepareStdioMcp();
	const client = new Client({ name: 'maintenance-gate', version: '0' });
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
	return {
		code: async () => {
			const answer = await client.callTool({
				name: 'dedalo_create_record',
				arguments: { section_tipo: SECTION },
			});
			const body = answer.structuredContent as {
				ok: boolean;
				data?: { section_id: number };
				error?: { code: string };
			};
			if (!body.ok) return String(body.error?.code);
			created.push((body.data as { section_id: number }).section_id);
			return 'ok';
		},
		readCode: async () => {
			const answer = await client.callTool({
				name: 'dedalo_count_records',
				arguments: { section_tipo: SECTION },
			});
			const body = answer.structuredContent as { ok: boolean; error?: { code: string } };
			return body.ok ? 'ok' : String(body.error?.code);
		},
		close: () => client.close(),
	};
}

beforeAll(async () => {
	await assertTestDatabase('mcp_maintenance_write_gate_native');
	await installReadDoorIdentityFixture();
	writer = await resolvePrincipal(DOOR_CONTROL_USER_ID);
	process.env.DEDALO_MCP_USER_ID = String(DOOR_CONTROL_USER_ID);
	process.env.DEDALO_MCP_ALLOW_WRITE = 'true';
	process.env.DEDALO_RAG_EMBEDDING_PROVIDER = 'deterministic';
	process.env.DEDALO_RAG_ENABLED = 'true';
});

afterEach(() => {
	setServerState({ maintenance_mode: false });
});

afterAll(async () => {
	for (const id of created) await cleanScratchRecord(SECTION, id, TABLE);
	await sweepActivityRows(SECTION, created);
	await removeReadDoorIdentityFixture();
	for (const [key, value] of PRIOR) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

describe('RCZ-072 — the MCP tool door under maintenance', () => {
	test('A: a non-root account that may create is refused and nothing is written; off, the same call creates', async () => {
		const before = await rowCounts();
		setServerState({ maintenance_mode: true });
		expect(await create(writer)).toBe('auth.maintenance');
		expect(await rowCounts()).toEqual(before);
		setServerState({ maintenance_mode: false });
		expect(await create(writer)).toBe('ok');
		expect((await rowCounts()).records).toBe(before.records + 1);
	});

	test('A: root is the one exemption (who lifts maintenance must be able to work in it)', async () => {
		setServerState({ maintenance_mode: true });
		expect(await create(ROOT)).toBe('ok');
	});

	test('B + C: the stdio server refuses while it is on, and stops refusing when it is lifted', async () => {
		const session = await stdioSession();
		try {
			setServerState({ maintenance_mode: true });
			expect(await session.code()).toBe('auth.maintenance');
			setServerState({ maintenance_mode: false });
			expect(await session.code()).toBe('ok');
			setServerState({ maintenance_mode: true });
			expect(await session.code()).toBe('auth.maintenance');
		} finally {
			await session.close();
		}
	});

	test('E: every registered tool is refused, reads included, before its input is judged; root by none', async () => {
		const codes = async (principal: Principal): Promise<string[]> => {
			const seen: string[] = [];
			for (const spec of TOOL_REGISTRY) {
				const answer = await runTool(
					spec,
					principal,
					{ unknown_key: 'unjudged' },
					{ allowWrite: true },
				);
				seen.push(`${spec.name}: ${answer.ok ? 'ok' : answer.error.code}`);
			}
			return seen;
		};
		const allRefused = TOOL_REGISTRY.map((spec) => `${spec.name}: auth.maintenance`);
		expect(TOOL_REGISTRY.filter((spec) => !spec.write).length).toBeGreaterThan(5);
		setServerState({ maintenance_mode: true });
		expect(await codes(writer)).toEqual(allRefused);
		const asRoot = await codes(ROOT);
		expect(asRoot).toHaveLength(allRefused.length);
		expect(asRoot.filter((line) => line.endsWith('auth.maintenance'))).toHaveLength(0);
	});

	test('F: a read over stdio is refused while it is on and answered when it is lifted', async () => {
		const session = await stdioSession();
		try {
			setServerState({ maintenance_mode: true });
			expect(await session.readCode()).toBe('auth.maintenance');
			setServerState({ maintenance_mode: false });
			expect(await session.readCode()).toBe('ok');
		} finally {
			await session.close();
		}
	});
});

test('G: maintenance switched on DURING a run of the assistant refuses its next tool', async () => {
	const uses = [
		{ name: 'dedalo_semantic_search', open: 'ok' },
		{ name: 'dedalo_retrieve_passages', open: 'ok' },
		{ name: 'propose_change_plan', open: 'request.invalid' }, // it was judged, as a plan
	];
	/** One run using `name` twice, maintenance switched on between the two; what each answered. */
	const codesOf = async (principal: Principal, name: string): Promise<string[]> => {
		setServerState({ maintenance_mode: false });
		let turn = 0;
		const provider: AgentLlmProvider = {
			name: 'scripted',
			createTurn: async (): Promise<AgentAssistantTurn> => {
				turn++;
				if (turn === 2) setServerState({ maintenance_mode: true });
				if (turn > 2) return { text: 'done', tool_uses: [], stop_reason: 'end_turn' };
				const input = { query: 'a search', section_tipo: SECTION };
				const tool_uses = [{ id: `toolu_${turn}`, name, input }];
				return { text: '', tool_uses, stop_reason: 'tool_use' };
			},
		};
		const run = await runAgent(principal, 'q', provider, { meter: TEST_METER, mode: 'write' });
		return run.transcript
			.flatMap((line) => (line.role === 'tool_results' ? line.results : []))
			.map((result) => (result.is_error ? JSON.parse(result.content).error.code : 'ok'));
	};
	for (const { name, open } of uses) {
		expect(await codesOf(writer, name), name).toEqual([open, 'auth.maintenance']);
		expect(await codesOf(ROOT, name), name).toEqual([open, open]);
	}
});

/** Every process entry point under src/, and how it stands to a record read or write under maintenance. */
const ENTRY_POINTS: Record<string, string> = {
	'src/server.ts': 'the HTTP server: gate 2b at the dispatcher',
	'src/ai/mcp/server.ts': 'the stdio MCP server: gate 2b in runTool (this file)',
	'src/ai/rag/cli/rag_drain.ts': 'writes the RAG index only, never a record',
	'src/core/install/install_probe.ts': 'probes during an installation, before any user exists',
	'src/diffusion/runner.ts': 'writes the publication target; its jobs are gated where submitted',
};

test('D: the process entry points under src/ are exactly the reviewed ones', () => {
	const found: string[] = [];
	let scanned = 0;
	for (const path of new Bun.Glob('src/**/*.ts').scanSync({ cwd: REPO })) {
		scanned++;
		const text = readFileSync(join(REPO, path), 'utf8');
		if (text.includes('import.meta.main') && stripComments(text).includes('import.meta.main')) {
			found.push(path);
		}
	}
	expect(scanned).toBeGreaterThan(500);
	expect(found.sort()).toEqual(Object.keys(ENTRY_POINTS).sort());
});
