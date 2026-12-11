/**
 * THE GRAPH VIEW'S TERM READ IS BATCHED (E2 review of WC-2026-12-11-request-weight-budget).
 *
 * WHAT WENT WRONG. `fetch_section_terms` (client build_graph_data.js) sent EVERY
 * deduped graph node as one `get_section_terms` body. The server resolves at
 * most MAX_TERM_LOCATORS (1000) per request — a 2 500-node graph was labelled
 * for its first 1000 nodes only — and since E2 the parse door refuses a body
 * whose `locators` array passes SERVER_REQUEST_MAX_ARRAY: the whole graph kept
 * its provisional labels.
 *
 * WHAT THIS GATE MEASURES — the outcome: a 2 500-locator graph (with
 * duplicates) is read in ceil(2500 / MAX_TERM_LOCATORS) requests, none larger
 * than the server resolves, sequential, carrying the lang; every term of every
 * batch is returned. Mutant: one request for all → red (1 request of 2 500).
 */

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { join } from 'node:path';
import { MAX_TERM_LOCATORS } from '../../src/core/api/handlers/section_terms.ts';
import { isIsolatedGateChild, mirrorIsolatedGate } from '../helpers/isolated_gate.ts';

// ISOLATED GATE (test/helpers/isolated_gate.ts): this file substitutes client
// modules, which are process-global — in the tier's process it only MIRRORS a
// child run of itself; its body below registers in that child alone.
if (!isIsolatedGateChild(import.meta.path)) mirrorIsolatedGate(import.meta.path);
else {
	interface SentBody {
		action: string;
		locators: { section_tipo: string; section_id: string }[];
		lang?: string;
	}

	const sent: SentBody[] = [];
	let inFlight = 0;
	let maxInFlight = 0;
	let fetchSectionTerms: (self: unknown, locators: unknown[]) => Promise<Record<string, string>>;

	const globals = globalThis as unknown as Record<string, unknown>;
	const saved: Record<string, unknown> = {};
	let dataManager: { request: unknown } | undefined;
	let originalRequest: unknown;

	beforeAll(async () => {
		for (const key of ['SHOW_DEBUG', 'window', 'page_globals', 'DEDALO_API_URL'])
			saved[key] = globals[key];
		globals.SHOW_DEBUG = false;
		globals.window = globalThis;
		globals.page_globals = {};
		globals.DEDALO_API_URL = '/api/v1/json/';
		// data_manager.js reaches ui.js (not importable from disk — see
		// client_upload_transport.test.ts); masked in this child only.
		mock.module(
			join(import.meta.dir, '..', '..', 'client', 'dedalo', 'core', 'common', 'js', 'ui.js'),
			() => ({ ui: { create_dom_element: () => ({}), show_message: () => {} } }),
		);
		const { data_manager } = await import('../../client/dedalo/core/common/js/data_manager.js');
		dataManager = data_manager as unknown as { request: unknown };
		originalRequest = dataManager.request;
		dataManager.request = async ({ body }: { body: SentBody }) => {
			sent.push(body);
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await Bun.sleep(1);
			inFlight -= 1;
			const data: Record<string, string> = {};
			for (const locator of body.locators) {
				data[`${locator.section_tipo}_${locator.section_id}`] = `term ${locator.section_id}`;
			}
			return { ok: true, request_id: 'zzterms', data };
		};
		fetchSectionTerms = (await import('../../client/dedalo/core/section/js/build_graph_data.js'))
			.fetch_section_terms as unknown as typeof fetchSectionTerms;
	});

	afterAll(() => {
		// this child is its own process, but leave nothing behind regardless
		if (dataManager !== undefined) dataManager.request = originalRequest;
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete globals[key];
			else globals[key] = value;
		}
		mock.restore();
	});

	describe('graph term read (build_graph_data.fetch_section_terms)', () => {
		test('a large graph is read in server-sized, sequential batches, every term returned', async () => {
			const nodes = Array.from({ length: 2500 }, (_, index) => ({
				section_tipo: 'test3',
				section_id: index + 1,
			}));
			// duplicates are deduped before batching
			const terms = await fetchSectionTerms({ lang: 'lg-spa' }, [...nodes, ...nodes.slice(0, 300)]);
			expect(sent.length).toBe(Math.ceil(2500 / MAX_TERM_LOCATORS));
			for (const body of sent) {
				expect(body.action).toBe('get_section_terms');
				expect(body.locators.length).toBeLessThanOrEqual(MAX_TERM_LOCATORS);
				expect(body.lang).toBe('lg-spa');
			}
			expect(sent.reduce((total, body) => total + body.locators.length, 0)).toBe(2500);
			expect(maxInFlight).toBe(1);
			expect(Object.keys(terms).length).toBe(2500);
			expect(terms.test3_2500).toBe('term 2500');
		});
	});
}
