/**
 * THE STDIO MCP SERVER RUNS EVERY TOOL CALL INSIDE ITS SERVICE ACCOUNT'S
 * REQUEST CONTEXT (RCD-09).
 *
 * `src/ai/mcp/server.ts` opened a request-LANG scope per call but no request
 * CONTEXT, so every reader that asks the ambient principal (`currentPrincipal()`
 * — the component_inverse backlinks, relation_index's pointingSectionReadable,
 * the request_config sqo section ddos) saw `undefined` = "a system walk" and
 * answered UNSCOPED. A least-privilege `DEDALO_MCP_USER_ID` (the documented
 * posture) then read, through `dedalo_read_record {mode:'edit'}`, backlinks
 * from sections it holds no grant on and records outside its projects — the
 * same read over HTTP is scoped.
 *
 * The call goes through the REAL server: `buildMcpServer` + the SDK's
 * in-memory transport + an MCP client — the callback the stdio transport
 * drives, not the handler called directly.
 *
 * Situation (zzmcpctx TLD, built here, dropped in afterAll with residue 0):
 *   zzmcpctx1  section TARGET (project-gated)        §946131 the pointed-at record (project IN)
 *     zzmcpctx2  component_inverse                   its computed backlinks
 *     zzmcpctx3  component_filter
 *   zzmcpctx4  section OWNER (granted, project-gated)
 *     zzmcpctx5  component_portal → TARGET            §946141 project IN  (VISIBLE)
 *     zzmcpctx6  component_filter                     §946142 project OUT (hidden: projects leg)
 *   zzmcpctx7  section DENIED (explicit 0 grant)
 *     zzmcpctx8  component_portal → TARGET            §946151 (hidden: section-grant leg)
 *   + matrix_projects 946101 (IN) / 946102 (OUT), matrix_profiles 946111,
 *     matrix_users 946121 (non-admin, active, project IN). Swept strictly.
 *
 * Pair law: the scoped persona's answer is asserted next to the superuser's on
 * the SAME record (the superuser names all three owners), so a read naming no
 * owner at all cannot pass.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../../src/ai/mcp/server.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql } from '../../src/core/db/postgres.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const TARGET = 'zzmcpctx1';
const INVERSE = 'zzmcpctx2';
const TARGET_FILTER = 'zzmcpctx3';
const OWNER = 'zzmcpctx4';
const OWNER_PORTAL = 'zzmcpctx5';
const OWNER_FILTER = 'zzmcpctx6';
const DENIED = 'zzmcpctx7';
const DENIED_PORTAL = 'zzmcpctx8';
/** A section the persona may CREATE in (section + button_new at 2) — the Activity host leg. */
const CREATE = 'zzmcpctx9';
const CREATE_BUTTON = 'zzmcpctx10';

const PROJECT_IN = 946101;
const PROJECT_OUT = 946102;
const PROFILE_ID = 946111;
const USER_ID = 946121;
const TARGET_ID = 946131;
const OWNER_IN_ID = 946141;
const OWNER_OUT_ID = 946142;
const DENIED_ID = 946151;

function locator(from: string, sectionTipo: string, sectionId: number) {
	return {
		id: 1,
		type: 'dd151',
		section_id: sectionId,
		section_tipo: sectionTipo,
		from_component_tipo: from,
	};
}

const S = situation({
	name: 'stdio MCP request context',
	tld: 'zzmcpctx',
	nodes: [
		{ tipo: TARGET, parent: 'dd14', model: 'section', term: { 'lg-eng': 'MCP ctx target' } },
		{ tipo: INVERSE, parent: TARGET, model: 'component_inverse' },
		{ tipo: TARGET_FILTER, parent: TARGET, model: 'component_filter' },
		{ tipo: OWNER, parent: 'dd14', model: 'section', term: { 'lg-eng': 'MCP ctx owner' } },
		{ tipo: OWNER_PORTAL, parent: OWNER, model: 'component_portal' },
		{ tipo: OWNER_FILTER, parent: OWNER, model: 'component_filter' },
		{ tipo: DENIED, parent: 'dd14', model: 'section', term: { 'lg-eng': 'MCP ctx denied' } },
		{ tipo: DENIED_PORTAL, parent: DENIED, model: 'component_portal' },
		{ tipo: CREATE, parent: 'dd14', model: 'section', term: { 'lg-eng': 'MCP ctx create' } },
		{ tipo: CREATE_BUTTON, parent: CREATE, model: 'button_new' },
	],
	records: [
		{
			section_tipo: TARGET,
			section_id: TARGET_ID,
			columns: { relation: { [TARGET_FILTER]: [locator(TARGET_FILTER, 'dd153', PROJECT_IN)] } },
		},
		...[
			[OWNER_IN_ID, PROJECT_IN],
			[OWNER_OUT_ID, PROJECT_OUT],
		].map(([id, project]) => ({
			section_tipo: OWNER,
			section_id: id as number,
			columns: {
				relation: {
					[OWNER_PORTAL]: [locator(OWNER_PORTAL, TARGET, TARGET_ID)],
					[OWNER_FILTER]: [locator(OWNER_FILTER, 'dd153', project as number)],
				},
			},
		})),
		{
			section_tipo: DENIED,
			section_id: DENIED_ID,
			columns: { relation: { [DENIED_PORTAL]: [locator(DENIED_PORTAL, TARGET, TARGET_ID)] } },
		},
	],
});

/** Persona grants: read on TARGET + OWNER (every component), an EXPLICIT 0 on DENIED. */
const GRANTS: [string, string, number][] = [
	[TARGET, TARGET, 1],
	[TARGET, INVERSE, 1],
	[TARGET, TARGET_FILTER, 1],
	[OWNER, OWNER, 1],
	[OWNER, OWNER_PORTAL, 1],
	[OWNER, OWNER_FILTER, 1],
	[DENIED, DENIED, 0],
	[DENIED, DENIED_PORTAL, 0],
	[CREATE, CREATE, 2],
	[CREATE, CREATE_BUTTON, 2],
];

const OWNED: [string, string, number][] = [
	['matrix_projects', 'dd153', PROJECT_IN],
	['matrix_projects', 'dd153', PROJECT_OUT],
	['matrix_profiles', 'dd234', PROFILE_ID],
	['matrix_users', 'dd128', USER_ID],
];

async function insertRecord(
	table: string,
	sectionTipo: string,
	sectionId: number,
	columns: Record<string, unknown>,
): Promise<void> {
	const names = Object.keys(columns).map((column) => `"${column}"`);
	const placeholders = names.map((_, index) => `$${index + 3}::text::jsonb`);
	await sql.unsafe(
		`INSERT INTO "${table}" ("section_tipo", "section_id", ${names.join(', ')}) VALUES ($1, $2, ${placeholders.join(', ')})`,
		[sectionTipo, sectionId, ...Object.values(columns).map((value) => encodeForJsonb(value))],
	);
}

function clearCaches(): void {
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
}

/** Delete the persona rows (+ TM tail); strict ⇒ a 0-row delete throws. */
async function sweepIdentity(strict: boolean): Promise<void> {
	await assertTestDatabase('mcp_stdio_request_context sweep');
	const missing: string[] = [];
	for (const [table, sectionTipo, sectionId] of OWNED) {
		const removed = (await sql.unsafe(
			`DELETE FROM "${table}" WHERE section_tipo = $1 AND section_id = $2 RETURNING 1`,
			[sectionTipo, sectionId],
		)) as unknown[];
		if (removed.length === 0) missing.push(`${table}/${sectionId}`);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[sectionTipo, sectionId],
		);
	}
	if (strict && missing.length > 0)
		throw new Error(`sweep removed 0 rows for ${missing.join(', ')}`);
	clearCaches();
}

async function installIdentity(): Promise<void> {
	await assertTestDatabase('mcp_stdio_request_context install');
	await sweepIdentity(false);
	for (const id of [PROJECT_IN, PROJECT_OUT]) {
		await insertRecord('matrix_projects', 'dd153', id, {
			string: { dd156: [{ id: 1, lang: 'lg-eng', value: `zzmcpctx project ${id}` }] },
		});
	}
	await insertRecord('matrix_profiles', 'dd234', PROFILE_ID, {
		string: { dd237: [{ id: 1, lang: 'lg-eng', value: 'zzmcpctx scoped reader' }] },
		misc: {
			dd774: GRANTS.map(([section, tipo, value], index) => ({
				id: index + 1,
				tipo,
				section_tipo: section,
				value,
			})),
		},
	});
	await insertRecord('matrix_users', 'dd128', USER_ID, {
		string: { dd132: [{ id: 1, lang: 'lg-nolan', value: 'zzmcpctx_scoped_reader' }] },
		relation: {
			dd131: [locator('dd131', 'dd64', 1)],
			dd244: [locator('dd244', 'dd64', 2)],
			dd515: [locator('dd515', 'dd64', 2)],
			dd1725: [locator('dd1725', 'dd234', PROFILE_ID)],
			dd170: [locator('dd170', 'dd153', PROJECT_IN)],
		},
	});
	clearCaches();
}

/** One dedalo_read_record {mode:'edit'} through a real McpServer + MCP client. */
async function readOverTheWire(principal: Principal): Promise<Record<string, unknown>> {
	const server = buildMcpServer(principal);
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: 'mcp-context-gate', version: '0.0.1' });
	await server.connect(serverSide);
	await client.connect(clientSide);
	try {
		const result = await client.callTool({
			name: 'dedalo_read_record',
			arguments: { section_tipo: TARGET, section_id: TARGET_ID, mode: 'edit' },
		});
		return result.structuredContent as Record<string, unknown>;
	} finally {
		await client.close();
		await server.close();
	}
}

/** Activity rows this gate made (NEW rows for CREATE), swept in afterAll. */
async function sweepActivity(): Promise<void> {
	await assertTestDatabase('mcp_stdio_request_context activity sweep');
	await sql.unsafe("DELETE FROM matrix_activity WHERE string->'dd546'->0->>'value' = $1", [CREATE]);
}

/** One dedalo_create_record through a real write-enabled McpServer + MCP client. */
async function createOverTheWire(principal: Principal): Promise<Record<string, unknown>> {
	const server = buildMcpServer(principal, { allowWrite: true });
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: 'mcp-context-gate', version: '0.0.1' });
	await server.connect(serverSide);
	await client.connect(clientSide);
	try {
		const result = await client.callTool({
			name: 'dedalo_create_record',
			arguments: { section_tipo: CREATE },
		});
		return result.structuredContent as Record<string, unknown>;
	} finally {
		await client.close();
		await server.close();
	}
}

/** The dd544 host of the NEW Activity row for CREATE §sectionId (undefined = no row). */
async function newRowHost(sectionId: number): Promise<string | undefined> {
	const rows = (await sql.unsafe(
		`SELECT string->'dd544'->0->>'value' AS host FROM matrix_activity
		 WHERE string->'dd546'->0->>'value' = $1
		   AND misc->'dd551'->0->'value'->>'section_id' = $2
		 ORDER BY section_id DESC LIMIT 1`,
		[CREATE, String(sectionId)],
	)) as { host: string | null }[];
	return rows[0] === undefined ? undefined : (rows[0].host ?? 'NULL');
}

/** The owners the record's component_inverse names, as sorted `tipo|id`. */
function backlinkOwners(body: Record<string, unknown>): string[] {
	expect(body.ok).toBe(true);
	const items = ((body.data as { data?: Record<string, unknown>[] })?.data ?? []).filter(
		(item) => item.tipo === INVERSE,
	);
	// Non-vacuity floor: the read emitted the inverse item (one, for the one record).
	expect(items).toHaveLength(1);
	const entries = (items[0]?.entries ?? []) as Record<string, unknown>[];
	return entries.map((entry) => `${entry.from_section_tipo}|${entry.from_section_id}`).sort();
}

beforeAll(async () => {
	await ensureSituation(S);
	await installIdentity();
});

afterAll(async () => {
	await sweepActivity();
	await sweepIdentity(true);
	expect(await dropSituation(S)).toBe(0);
});

describe('stdio MCP: ambient-principal readers see the service account (RCD-09)', () => {
	test('floor: the persona is a live, non-admin, project-scoped account', async () => {
		const principal = await resolvePrincipal(USER_ID);
		expect(principal.isGlobalAdmin).toBe(false);
		expect(principal.userId).toBe(USER_ID);
	});

	test('superuser (control): the backlinks name every owner', async () => {
		const owners = backlinkOwners(
			await readOverTheWire({ userId: -1, isGlobalAdmin: true, isDeveloper: true }),
		);
		expect(owners).toEqual(
			[`${OWNER}|${OWNER_IN_ID}`, `${OWNER}|${OWNER_OUT_ID}`, `${DENIED}|${DENIED_ID}`].sort(),
		);
	});

	test('scoped account: only the in-scope owner — no 0-grant section, no out-of-project record', async () => {
		const owners = backlinkOwners(await readOverTheWire(await resolvePrincipal(USER_ID)));
		expect(owners).toEqual([`${OWNER}|${OWNER_IN_ID}`]);
	});

	// A stdio call has no client: the Activity host is PHP's 'unknown' (the value
	// before the request scope existed), never the empty string a '' clientIp
	// stores through hostFromClientIp.
	test("create over stdio: the Activity NEW row's host is 'unknown', never ''", async () => {
		const body = await createOverTheWire(await resolvePrincipal(USER_ID));
		expect(body.ok).toBe(true);
		const sectionId = Number((body.data as { section_id?: unknown })?.section_id);
		expect(Number.isInteger(sectionId) && sectionId > 0).toBe(true);
		expect(await newRowHost(sectionId)).toBe('unknown');
	});
});
