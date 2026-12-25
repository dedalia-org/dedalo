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
	// biome-ignore lint/suspicious/noExplicitAny: untyped client module
	let graph: any;
	let dataManager: { request: unknown } | undefined;
	let originalRequest: unknown;

	interface Drawn {
		style: Record<string, string>;
		textContent: string;
		fire: (type: string, target?: object) => void;
	}
	/** every element drawn, by its class name */
	const drawnElements = new Map<string, Drawn>();
	/** a node of the page: enough to be drawn, clicked and read back */
	const drawElement = (options: { class_name?: string; style?: Record<string, string> }) => {
		const listeners: Record<string, (event: object) => void> = {};
		const element = {
			style: { ...options.style },
			textContent: '',
			classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
			appendChild: () => {},
			setAttribute: () => {},
			getBoundingClientRect: () => ({ width: 800, height: 600 }),
			addEventListener: (type: string, listener: (event: object) => void) => {
				listeners[type] = listener;
			},
			fire: (type: string, target = {}) => listeners[type]?.({ stopPropagation: () => {}, target }),
		};
		drawnElements.set(options.class_name ?? '', element);
		return element;
	};

	beforeAll(async () => {
		for (const key of ['SHOW_DEBUG', 'window', 'page_globals', 'DEDALO_API_URL', 'get_label'])
			saved[key] = globals[key];
		globals.SHOW_DEBUG = false;
		globals.window = globalThis;
		globals.page_globals = {};
		globals.DEDALO_API_URL = '/api/v1/json/';
		// data_manager.js reaches ui.js (not importable from disk — see
		// client_upload_transport.test.ts); masked in this child only.
		mock.module(
			join(import.meta.dir, '..', '..', 'client', 'dedalo', 'core', 'common', 'js', 'ui.js'),
			() => ({
				ui: {
					create_dom_element: drawElement,
					show_message: () => {},
					activate_tooltips: () => {},
				},
			}),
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
		globals.get_label = {};
		graph = await import('../../client/dedalo/core/section/js/build_graph_data.js');
		fetchSectionTerms = graph.fetch_section_terms;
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

	/** run `body` with the API answered by `answer` */
	const withApi = async (
		answer: (body: Record<string, never>) => unknown,
		body: () => Promise<void>,
	) => {
		const manager = dataManager as { request: unknown };
		const real = manager.request;
		manager.request = async (options: { body: Record<string, never> }) => answer(options.body);
		try {
			await body();
		} finally {
			manager.request = real;
		}
	};
	const refused = { ok: false, error: { code: 'db.statement_timeout' } };

	describe('graph relations are the whole set, or say they are not', () => {
		test('RDA-1364: a field served by pages carries an "N more" node that loads the rest', async () => {
			const total = 73;
			const locators = Array.from({ length: total }, (_, at) => ({
				section_tipo: 'test3',
				section_id: at + 1,
			}));
			const pageOf = (offset: number, limit: number) => ({
				tipo: 'test80',
				section_tipo: 'test3',
				section_id: 900,
				entries: locators.slice(offset, offset + limit),
				pagination: { total, limit, offset },
			});
			const context = [
				{ tipo: 'test80', section_tipo: 'test3', model: 'component_portal', label: 'Links' },
			];
			// the form's paginator stands on its second page
			const { nodes, links, section_maps } = graph.datum_to_graph({
				section_tipo: 'test3',
				section_id: 900,
				datum: { context, data: [pageOf(10, 10)] },
			});
			const asked: { offset: number; limit: number }[] = [];
			const drawn = new Set<string>();
			let more = nodes.find((node: { more?: unknown }) => node.more);
			expect(more.label).toBe('+ 63 more');
			expect(links.some((link: { target: string }) => link.target === more.id)).toBe(true);
			for (const node of nodes) if (!node.is_root && !node.more) drawn.add(node.id);
			await withApi(
				(body) => {
					const { source, sqo } = body as unknown as {
						source: { action: string; tipo: string };
						sqo: { offset: number; limit: number };
					};
					expect([source.action, source.tipo]).toEqual(['get_data', 'test80']);
					asked.push(sqo);
					return { ok: true, data: { context: [], data: [pageOf(sqo.offset, sqo.limit)] } };
				},
				async () => {
					while (more) {
						const page = await graph.fetch_more_relations(nodes[0], more.more, section_maps);
						for (const node of page.nodes) if (!node.more) drawn.add(node.id);
						more = page.nodes.find((node: { more?: unknown }) => node.more);
						if (asked.length > 5) break;
					}
				},
			);
			expect(asked).toEqual([
				{ offset: 20, limit: 50 },
				{ offset: 70, limit: 3 },
				{ offset: 0, limit: 10 },
			]);
			expect(drawn.size).toBe(total);
			// a refused page is told apart from an empty one; a whole field has no marker
			const page = { tipo: 'test80', model: 'component_portal', seen: 10, next: 10, total };
			await withApi(
				() => refused,
				async () => {
					expect(await graph.fetch_more_relations(nodes[0], page, {})).toBeNull();
				},
			);
			const whole = { ...pageOf(0, 100) };
			const plain = graph.datum_to_graph({
				section_tipo: 'test3',
				section_id: 900,
				datum: { context, data: [whole] },
			});
			expect(plain.nodes.some((node: { more?: unknown }) => node.more)).toBe(false);
		});

		test('RDA-1107: a refused count of the inverse relations is unknown, not 0', async () => {
			const self = { context: { config: { relation_list_tipo: 'test17' } } };
			const start = { loaded: 0, total: null, more: false };
			const rows = (count: number) =>
				Array.from({ length: count }, (_, at) => ({
					component_tipo: 'id',
					section_tipo: 'test3',
					section_id: at + 1,
				}));
			const read = async (count: unknown, answer: unknown, state: unknown = start) => {
				let next: unknown;
				await withApi(
					({ action }) => (action === 'count' ? count : answer),
					async () => {
						const result = await graph.fetch_inverse_relations(self, 'test3', 900, { limit: 50 });
						next = graph.next_inverse_page(state, result, 50);
					},
				);
				return next;
			};
			const page = (count: number) => ({ ok: true, data: { context: [], data: rows(count) } });
			const known = { ok: true, data: { total: 300 } };
			expect(await read(refused, page(50))).toEqual({ loaded: 50, total: null, more: true });
			expect(await read(refused, page(7))).toEqual({ loaded: 7, total: null, more: false });
			expect(await read(known, page(50))).toEqual({ loaded: 50, total: 300, more: true });
			const first = { loaded: 50, total: 300, more: true };
			expect(await read(refused, page(50), first)).toEqual({ loaded: 100, total: 300, more: true });
			// a page that was not read moves nothing and can be asked again
			expect(await read(refused, refused)).toEqual({ loaded: 0, total: null, more: true });
			expect(await read(known, refused, first)).toEqual(first);
		});

		test('the graph view: "N more" node and "load more" button read the next page and draw it', async () => {
			interface GraphNode {
				id: string;
				label: string;
				more?: unknown;
			}
			// d3 draws nothing here: the stand-in keeps the nodes on show and the click of a node
			let shown: GraphNode[] = [];
			const clicks: ((event: object, node: GraphNode) => Promise<void>)[] = [];
			const chain: object = new Proxy(() => {}, {
				get: (_target, name) => {
					if (name === 'on') {
						return (type: string, listener: (typeof clicks)[number]) => {
							if (type === 'click') clicks.push(listener);
							return chain;
						};
					}
					if (name === 'nodes') {
						return (nodes: GraphNode[]) => {
							shown = [...nodes];
							return chain;
						};
					}
					return name === 'then' ? undefined : () => chain;
				},
				apply: () => chain,
			});
			// d3 is served, not on disk (src/core/client_libs)
			Bun.plugin({
				name: 'stand-in-d3',
				setup(build) {
					build.onResolve({ filter: /d3\/dist\/d3\.min\.js$/ }, () => ({
						path: 'd3',
						namespace: 'served-lib',
					}));
					build.onLoad({ filter: /^d3$/, namespace: 'served-lib' }, () => ({
						loader: 'object',
						exports: {},
					}));
				},
			});
			const replaced: Record<string, unknown> = {
				d3: chain,
				document: { contains: () => true },
				DocumentFragment: class {
					appendChild() {}
				},
				requestIdleCallback: (step: () => void) => setTimeout(step, 0),
				addEventListener: () => {},
				removeEventListener: () => {},
			};
			const before = Object.keys(replaced).map((name) => [name, globals[name]] as const);
			Object.assign(globals, replaced);
			const until = async (done: () => boolean) => {
				for (let turn = 0; turn < 100 && !done(); turn++) await Bun.sleep(1);
				expect(done()).toBe(true);
			};
			const names = (from: number, count: number) =>
				Array.from({ length: count }, (_, at) => ({
					section_tipo: 'test3',
					section_id: from + at,
				}));
			const field = (offset: number, count: number) => ({
				tipo: 'test80',
				section_tipo: 'test3',
				section_id: 900,
				entries: names(1 + offset, count),
				pagination: { total: 14, limit: 10, offset },
			});
			const context = [
				{ tipo: 'test80', section_tipo: 'test3', model: 'component_portal', label: 'Links' },
			];
			const self: { release_graph?: () => void } & Record<string, unknown> = {
				id: 'zz_graph',
				section_tipo: 'test3',
				section_id: 900,
				datum: { context, data: [field(0, 10)] },
				context: { config: { relation_list_tipo: 'test17' } },
			};
			const more = () => shown.find((node) => node.more);
			const inverseOffsets: number[] = [];
			const answer = (body: Record<string, never>) => {
				const { action, source, sqo } = body as unknown as {
					action: string;
					source?: { model?: string };
					sqo?: { offset: number; limit: number };
				};
				if (action === 'get_section_terms') return { ok: true, data: {} };
				if (action === 'count') return { ok: true, data: { total: 57 } };
				if (source?.model === 'relation_list') {
					const offset = Number(sqo?.offset);
					inverseOffsets.push(offset);
					const rows = names(1001 + offset, offset === 0 ? 50 : 7);
					return {
						ok: true,
						data: { context: [], data: rows.map((row) => ({ ...row, component_tipo: 'id' })) },
					};
				}
				return { ok: true, data: { context: [], data: [field(10, 4)] } };
			};
			try {
				const { view_graph_edit_section } = await import(
					'../../client/dedalo/core/section/js/view_graph_edit_section.js'
				);
				await withApi(answer, async () => {
					await view_graph_edit_section.render(self, {});
					await until(() => shown.length > 0);
					expect(shown.length).toBe(12); // the record, its ten relations, the "more" node
					expect(more()?.label).toBe('+ 4 more');
					await clicks[0]?.({ stopPropagation: () => {} }, more() as GraphNode);
					expect(more()).toBeUndefined();
					expect(shown.length).toBe(15);

					const button = drawnElements.get('light graph_inverse_more') as Drawn;
					expect(button.style.display).toBe('none');
					drawnElements.get('graph_inverse_checkbox')?.fire('change', { checked: true });
					await until(() => button.style.display === '');
					expect(button.textContent).toBe('Show 7 more (7 remaining)');
					expect(shown.length).toBe(65);
					button.fire('click');
					await until(() => button.style.display === 'none');
					expect(inverseOffsets).toEqual([0, 50]);
					expect(shown.length).toBe(72);
				});
			} finally {
				self.release_graph?.();
				for (const [name, value] of before) {
					if (value === undefined) delete globals[name];
					else globals[name] = value;
				}
			}
		});
	});
}
