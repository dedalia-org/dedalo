/**
 * EVERY REQUEST ENTRY RUNS INSIDE ONE WORK BUDGET (E2; C2 hand-off of Wave A;
 * WC-2026-12-11-request-weight-budget addendum).
 *
 * THE CLASS: the budget was opened by ONE door — server.ts handleRequest,
 * around the parse — so every other entry ran its fan-out unbudgeted
 * (`chargeRequestBudget` is a no-op outside a budget): an in-process
 * `dispatchRqo` and every stdio MCP tool call (no HTTP door in front).
 *
 * WHAT THIS GATE MEASURES — outcomes, through the real entries:
 *  1. `dispatchRqo` with NO outer budget: a search the dispatcher runs is
 *     CHARGED (a budget is open around the handler);
 *  2. `dispatchRqo` inside an outer budget (the HTTP door): the charge lands on
 *     THAT budget — the door's budget is kept, never replaced;
 *  3. a stdio MCP tool call (`buildMcpServer` over an in-memory transport): its
 *     search is charged too.
 *
 * Mutants (each red): dispatchRqo opens no budget → 1; dispatchRqo always
 * opens a fresh one → 2; the stdio runToolCall opens none → 3.
 */

import { beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../../src/ai/mcp/server.ts';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession, type Session } from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

/** The suite playground and its plain text field. */
const SECTION = 'test3';
const FIELD = 'test52';

let root: Principal;
let session: Session;

/** A list read of test3 filtered on test52 — the search conform charges its filter. */
function searchRqo(): Rqo {
	return {
		action: 'read',
		dd_api: 'dd_core_api',
		prevent_lock: true,
		source: {
			typo: 'source',
			action: 'search',
			model: 'section',
			tipo: SECTION,
			section_tipo: SECTION,
			mode: 'list',
			lang: 'lg-eng',
		},
		sqo: {
			section_tipo: [SECTION],
			limit: 1,
			offset: 0,
			filter: {
				$and: [
					{
						q: ['zzbudget-entry'],
						q_operator: null,
						path: [{ section_tipo: SECTION, component_tipo: FIELD, model: 'component_input_text' }],
					},
				],
			},
		},
	} as unknown as Rqo;
}

function context() {
	return {
		requestId: crypto.randomUUID(),
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session.csrfToken,
		principal: root,
	} as never;
}

/** The budgets charged while `fn` runs (one entry per charge, by instance). */
async function chargedBudgets(fn: () => Promise<unknown>): Promise<RequestBudget[]> {
	const charge = spyOn(RequestBudget.prototype, 'charge');
	try {
		await fn();
		return charge.mock.contexts as RequestBudget[];
	} finally {
		charge.mockRestore();
	}
}

beforeAll(async () => {
	await assertTestDatabase('request_budget_every_entry_native');
	root = await resolvePrincipal(-1);
	const token = createSession(-1, 'request_budget_every_entry', true);
	session = getSession(token) as Session;
});

describe('every request entry runs inside one work budget', () => {
	test('1. dispatchRqo with no outer budget charges a budget of its own', async () => {
		const budgets = await chargedBudgets(async () => {
			const result = await dispatchRqo(searchRqo(), context());
			expect(result.status).toBe(200);
		});
		expect(
			budgets.length,
			'the dispatched search charged nothing — no budget open',
		).toBeGreaterThan(0);
	});

	test('2. inside the HTTP door’s budget, dispatchRqo charges THAT budget', async () => {
		const outer = new RequestBudget();
		const budgets = await chargedBudgets(() =>
			runWithRequestBudget(outer, () => dispatchRqo(searchRqo(), context())),
		);
		expect(budgets.length).toBeGreaterThan(0);
		expect(
			budgets.every((budget) => budget === outer),
			'a fresh budget replaced the door’s',
		).toBe(true);
		expect(outer.spent).toBeGreaterThan(0);
	});

	test('3. a stdio MCP tool call is charged', async () => {
		const server = buildMcpServer(root);
		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		const client = new Client({ name: 'budget-gate', version: '1' });
		await server.connect(serverSide);
		await client.connect(clientSide);
		try {
			const budgets = await chargedBudgets(async () => {
				const result = await client.callTool({
					name: 'dedalo_search_records',
					arguments: {
						section_tipo: SECTION,
						filter: { field: FIELD, op: 'contains', value: 'zzbudget-entry' },
						limit: 1,
					},
				});
				expect(result.isError ?? false, JSON.stringify(result.structuredContent)).toBe(false);
			});
			expect(budgets.length, 'the MCP tool call charged nothing — no budget open').toBeGreaterThan(
				0,
			);
		} finally {
			await client.close();
		}
	});
});
