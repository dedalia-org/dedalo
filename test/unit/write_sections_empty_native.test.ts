/**
 * RCY-311 — a write-section allowlist that is PRESENT AND EMPTY means NOTHING is
 * writable; only an UNSET key means "no narrowing".
 *
 * Both doors read the key through `readOptionalList` (null = unset → no narrowing,
 * [] = present-but-empty → nothing writable). The catalog entries defaulted to
 * `emptyIsUnset` (true for list keys), so `readEnv` folded `KEY=` into "unset" and the
 * operator who wrote `DEDALO_AGENT_WRITE_SECTIONS=` to lock writes got EVERY section
 * writable. The fix is in the catalog (`emptyIsUnset: false`); this gate drives the real
 * reader through the real environment, both spellings of "empty".
 *
 * RCZ-282: the reader alone proves nothing about the DOORS — `undefined` (no narrowing)
 * and an empty Set (nothing writable) are one `??` apart. The last block reads the gates
 * each door hands its registry: the stdio server's (prepareStdioMcp, over a real client)
 * and the HTTP bridge's (dd_mcp_api tools/call as a granted non-admin).
 * Mutation-checked: `size === 0 ? undefined : set` at either door reddens its leg;
 * dropping `emptyIsUnset: false` from either entry reddens it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { prepareStdioMcp } from '../../src/ai/mcp/server.ts';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import { readOptionalList } from '../../src/config/readers.ts';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { mcpSessionIdFor } from '../../src/core/api/handlers/dd_mcp_api.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { createSession, getSession, type Session } from '../../src/core/security/session_store.ts';
import { sweepActivityRows } from '../helpers/activity_rows.ts';
import {
	authzStubAgentModels,
	installAuthzDoorFixture,
	removeAuthzDoorFixture,
	resolveAuthzIdentities,
} from '../helpers/authz_door_fixture.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

registerSessionCleanup();

const KEYS = ['DEDALO_AGENT_WRITE_SECTIONS', 'DEDALO_MCP_WRITE_SECTIONS'] as const;
const SAVED = new Map(KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
	for (const [key, value] of SAVED) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

describe('RCY-311 — an empty write allowlist locks writes', () => {
	for (const key of KEYS) {
		test(`${key}: the catalog keeps an empty value (emptyIsUnset: false)`, () => {
			expect(CONFIG_CATALOG[key]?.emptyIsUnset).toBe(false);
		});

		test(`${key}= and ${key}=[] read as [] (nothing writable), never null (no narrowing)`, () => {
			for (const empty of ['', '[]']) {
				process.env[key] = empty;
				expect(readOptionalList(key)).toEqual([]);
			}
		});

		test(`${key}: a configured list still narrows to exactly its entries`, () => {
			process.env[key] = '["test3","test65"]';
			expect(readOptionalList(key)).toEqual(['test3', 'test65']);
			process.env[key] = 'test3, test65';
			expect(readOptionalList(key)).toEqual(['test3', 'test65']);
		});
	}
});

/** The service principal prepareStdioMcp runs as, and the HTTP caller, are one scoped user. */
const DOOR_ENV = {
	DEDALO_MCP_ALLOW_WRITE: 'true',
	DEDALO_AGENT_HTTP_ENABLED: 'true',
	DEDALO_AGENT_ALLOW_WRITE: 'true',
	// tool_assistant is offered only when a model is configured: built here, never called
	DEDALO_AGENT_MODELS: authzStubAgentModels(9),
} as const;

describe('RCZ-282 — both doors refuse every write under an empty allowlist', () => {
	const savedEnv = new Map<string, string | undefined>();
	const created: number[] = [];
	let user: Principal;

	beforeAll(async () => {
		for (const key of [...Object.keys(DOOR_ENV), 'DEDALO_MCP_USER_ID']) {
			savedEnv.set(key, process.env[key]);
		}
		Object.assign(process.env, DOOR_ENV);
		await installAuthzDoorFixture();
		user = (await resolveAuthzIdentities()).toolGranted;
		process.env.DEDALO_MCP_USER_ID = String(user.userId);
	});
	afterAll(async () => {
		for (const [key, value] of savedEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		for (const id of created) await cleanScratchRecord('test3', id);
		await sweepActivityRows('test3', created);
		await removeAuthzDoorFixture();
	});

	/** The refusal's code, or 'ok'. */
	const codeOf = (content: unknown): string => {
		const body = content as {
			ok?: boolean;
			data?: { section_id?: number };
			error?: { code?: string };
		};
		if (body.ok !== true) return String(body.error?.code);
		const id = body.data?.section_id;
		if (id === undefined) throw new Error('a create that named no record');
		created.push(id);
		return 'ok';
	};

	const CREATE = { name: 'dedalo_create_record', arguments: { section_tipo: 'test3' } };

	async function overStdio(): Promise<string> {
		const server = await prepareStdioMcp();
		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		const client = new Client({ name: 'write-sections-gate', version: '0.0.1' });
		await server.connect(serverSide);
		await client.connect(clientSide);
		try {
			return codeOf((await client.callTool(CREATE)).structuredContent);
		} finally {
			await client.close();
			await server.close();
		}
	}

	async function overHttp(): Promise<string> {
		const session = getSession(createSession(user.userId, 'zzwritesections', false)) as Session;
		const result = await dispatchRqo(
			{
				action: 'mcp_proxy',
				dd_api: 'dd_mcp_api',
				options: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: CREATE },
				mcp_session_id: mcpSessionIdFor(session),
			} as unknown as Rqo,
			{
				requestId: crypto.randomUUID(),
				clientIp: '127.0.0.1',
				session,
				csrfCandidate: session.csrfToken,
			} as never,
		);
		const body = result.body as { data?: { result?: { structuredContent?: unknown } } };
		const content = body.data?.result?.structuredContent;
		if (content === undefined) throw new Error(`no tool result: ${JSON.stringify(result.body)}`);
		return codeOf(content);
	}

	for (const [key, create] of [
		['DEDALO_MCP_WRITE_SECTIONS', overStdio],
		['DEDALO_AGENT_WRITE_SECTIONS', overHttp],
	] as const) {
		test(`${key}: empty refuses; naming the section, or leaving the key unset, creates`, async () => {
			process.env[key] = '';
			expect(await create()).toBe('perm.section_not_writable');
			process.env[key] = 'test2';
			expect(await create()).toBe('perm.section_not_writable');
			process.env[key] = 'test3';
			expect(await create()).toBe('ok');
			delete process.env[key];
			expect(await create()).toBe('ok');
		}, 60_000);
	}
});
