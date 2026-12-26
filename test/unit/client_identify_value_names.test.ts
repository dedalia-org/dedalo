/**
 * THE IDENTIFICATION PANELS NAME THE TERM THEY OFFER (RDA-829, RDA-830) — DOM-stubbed.
 *
 * A corpus vote on a link criterion arrives as a locator. Shown as such ("term1/57"), the
 * curator accepted a value they could not read; and the card claimed every neighbour with
 * ANY value "already records this value". Both panels are built whole here over a fake
 * `ui`; only the tool's server calls are answered. No network, no DB.
 *
 * And WHAT THE TOOL WRITES AND ASKS (RDA-886, RDA-1064, RDA-1185), below.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveToolClient } from '../helpers/served_tool_client.ts';

class FakeNode {
	children: FakeNode[] = [];
	classes = new Set<string>();
	text = '';
	title = '';
	classList = {
		add: (name: string) => void this.classes.add(name),
		remove: (name: string) => void this.classes.delete(name),
	};
	appendChild(child: FakeNode) {
		this.children.push(child);
		return child;
	}
	replaceChildren() {
		this.children = [];
	}
	click = () => {};
	addEventListener(type: string, handler: (event: unknown) => void) {
		if (type === 'click') this.click = () => handler({ stopPropagation() {} });
	}
	find(name: string): FakeNode | undefined {
		if (this.classes.has(name)) return this;
		return this.children.map((child) => child.find(name)).find((node) => node !== undefined);
	}
	/** The whole text of every descendant carrying the class. */
	textOf(name: string): string[] {
		return this.children.flatMap((child) => [
			...(child.classes.has(name) ? [child.whole()] : []),
			...child.textOf(name),
		]);
	}
	whole(): string {
		return [this.text, ...this.children.map((child) => child.whole())].filter(Boolean).join(' ');
	}
}

/** The panel under construction: its spinner callback is awaited by the case. */
let painted: Promise<FakeNode>;
const ui = {
	create_dom_element(options: Record<string, unknown>): FakeNode {
		const node = new FakeNode();
		for (const name of String(options.class_name ?? '').split(' ')) node.classes.add(name);
		node.text = String(options.text_content ?? '');
		if (options.parent instanceof FakeNode) options.parent.appendChild(node);
		return node;
	},
	load_item_with_spinner({ callback }: { callback: () => Promise<FakeNode> }) {
		painted = callback();
		return painted;
	},
};

const TERMS: Record<string, string> = { term1_57: 'Athena', term1_91: 'Nike' };
const term = (section_id: number) => ({ section_tipo: 'term1', section_id });
/** What the panels ask titles for; an unreadable record is simply not answered. */
const asked: string[] = [];
const tool = (state: Record<string, unknown>) => ({
	get_tool_label: () => null,
	proposal_key: () => '',
	get_proposals: async () => true,
	cluster: async () => true,
	resolve_type_link: async () => null,
	resolve_labels: async (locators: { section_tipo: string; section_id: number }[]) => {
		const keys = locators.map((el) => `${el.section_tipo}_${el.section_id}`);
		asked.push(...keys);
		return Object.fromEntries(keys.filter((k) => k in TERMS).map((k) => [k, TERMS[k]]));
	},
	...state,
});

type Panel = (self: unknown, container: FakeNode) => FakeNode;
let proposals_panel: Panel;
let clusters_panel: Panel;

/** The tool's own files beside a stub of each core module they import, at the SERVED layout. */
const served = mkdtempSync(join(tmpdir(), 'dedalo_identify_panels_'));

beforeAll(async () => {
	const js = join(served, 'tools', 'tool_identify', 'js');
	cpSync(join(import.meta.dir, '..', '..', 'tools', 'tool_identify', 'js'), js, {
		recursive: true,
	});
	const common = join(served, 'core', 'common', 'js');
	mkdirSync(common, { recursive: true });
	for (const [file, name] of [
		['ui', 'ui'],
		['event_manager', 'event_manager'],
		['render_api_error', 'error_text'],
		['error_policy', 'register_error_policy'],
	] as const) {
		writeFileSync(join(common, `${file}.js`), `export const ${name} = () => {};\n`);
	}
	Object.assign((await import(join(common, 'ui.js'))).ui, ui);
	proposals_panel = (await import(join(js, 'render_tool_identify.js'))).build_proposals_panel;
	clusters_panel = (await import(join(js, 'render_tool_identify_clusters.js')))
		.build_clusters_panel;
});
afterAll(() => rmSync(served, { recursive: true, force: true }));

const vote = (overrides: Record<string, unknown> = {}) => ({
	source: 'neighbour_vote',
	criterion_id: 'deity',
	label: 'Deity',
	kind: 'categorical',
	display: 'term1/57',
	value: { kind: 'locators', locators: [term(57)] },
	distribution: [
		{ value: 'term1/57', share: 0.4, locator: term(57) },
		{ value: 'term1/91', share: 0.3, locator: term(91) },
		{ value: 'term1/12', share: 0.3, locator: term(12) },
	],
	evidence: [],
	provenance: { kind: 'neighbour_vote', votes: 4, voters: 10 },
	target: { writable: true },
	...overrides,
});
const cards = async (...proposals: unknown[]): Promise<FakeNode> => {
	proposals_panel(tool({ proposals: { sources: [], proposals } }), new FakeNode());
	return painted;
};

test('a link proposal and its rivals are named; one the caller may not read keeps its locator', async () => {
	const card = await cards(vote());
	expect(asked).toEqual(['term1_57', 'term1_91', 'term1_12']);
	expect(card.textOf('identify_proposal_value')).toEqual(['Athena term1 / 57']);
	expect(card.textOf('identify_distribution_entry')).toEqual([
		'Athena 40%',
		'Nike 30%',
		'term1 / 12 30%',
	]);
});

test('the claim counts the records that hold THIS value, out of those that hold any', async () => {
	const [claim] = (await cards(vote())).textOf('identify_provenance_claim');
	expect(claim).toStartWith('4 / 10 ');
	const range = vote({
		kind: 'date_range',
		display: '1628 – 1650',
		value: { kind: 'date', ranges: [] },
		distribution: [],
		provenance: { kind: 'neighbour_vote', votes: 3, voters: 3 },
	});
	const dated = await cards(range);
	expect(dated.textOf('identify_provenance_claim')[0]).toContain('summarised into this range');
	expect(dated.textOf('identify_proposal_value')).toEqual(['1628 – 1650']);
});

test('a cluster names the term its members share', async () => {
	const group = {
		members: [term(1), term(2)],
		representative: term(1),
		consensus: [{ label: 'Deity', state: 'agreed', value: 'term1/57', locators: [term(57)] }],
	};
	const panel = clusters_panel(tool({ clusters: { clusters: [group] } }), new FakeNode());
	panel.find('identify_cluster_run')?.click();
	expect((await painted).textOf('identify_consensus_value')).toEqual(['Athena']);
});

/**
 * WHAT THE TOOL ASKS AND WRITES — its own code and the REAL component save
 * (component_common.js), over a server that is a map of what is stored.
 */
describe('a second try, a second run, the record opened by itself', () => {
	type Item = { action: string; value: { value?: unknown; section_id?: unknown } };
	type Entry = Record<string, unknown>;
	const FIELD = 'test52';
	const LINK = 'test80';
	const TYPE = { section_tipo: 'test65', section_id: 9 };
	/** Entries by `section_id/tipo`; every save received; how the next saves go. */
	const store = new Map<string, Entry[]>();
	const saves: Item[][] = [];
	let fate: ('refused' | 'lost' | 'lost_but_stored')[] = [];
	let ledger: 'stored' | 'never' | 'unknown' = 'unknown';
	const requests: Record<string, unknown>[] = [];
	const held: ((body: unknown) => void)[] = [];

	// biome-ignore lint/suspicious/noExplicitAny: untyped browser modules
	let served2: any, tool_identify: any, component_common: any, api_error: any;

	const failure = (code: string, transport: boolean) =>
		api_error.client_failure(
			new api_error.ApiError({ code, message: code, source: 'client', transport }),
		);
	/** The save door: an insert appends, a link that is there already is dropped. */
	const persist = (source: Entry, items: Item[]) => {
		const key = `${source.section_id}/${source.tipo}`;
		const entries = store.get(key) ?? [];
		for (const { value } of items) {
			const twin = entries.some((el) => el.section_id === value.section_id);
			if (source.tipo !== LINK || !twin) entries.push({ ...value, id: entries.length + 1 });
		}
		store.set(key, entries);
		const saved = { ...source, entries, pagination: { total: entries.length } };
		return { ok: true, data: { context: [], data: [saved] } };
	};
	const answer_save = (rqo: { source: Entry; data: { changed_data: Item[] } }) => {
		saves.push(rqo.data.changed_data);
		const now = fate.shift();
		if (now === 'refused') return failure('perm.denied', false);
		if (now === undefined) return persist(rqo.source, rqo.data.changed_data);
		if (now === 'lost_but_stored') persist(rqo.source, rqo.data.changed_data);
		const replay = { generation: 'token', created: Date.now() };
		return Object.assign(failure('client.timeout', true), { replay });
	};

	const page = globalThis as unknown as Entry;
	const before = ['SHOW_DEBUG', 'SHOW_DEVELOPER', 'window', 'document'].map(
		(key) => [key, page[key]] as const,
	);
	/** Page-wide instances by key, as get_instance keeps them. */
	const instances = new Map<string, Entry>();
	const get_instance = async (options: Entry) => {
		const key = JSON.stringify([options.section_id, options.tipo, options.id_variant ?? null]);
		const known = instances.get(key);
		if (known !== undefined) return known;
		const instance = Object.assign(Object.create(component_common.prototype), options, {
			id: key,
			id_base: key,
			lang: 'lg-eng',
			model: options.tipo === LINK ? 'component_select' : 'component_input_text',
			context: { properties: {} },
			change_value_pool: [],
			status: null as string | null,
			// a component built once is not read again (component_common.build)
			async build(this: Entry) {
				if (this.status === 'built') return true;
				const entries = structuredClone(store.get(`${options.section_id}/${options.tipo}`) ?? []);
				this.data = { entries, changed_data: [], pagination: { total: entries.length } };
				this.datum = { context: [], data: [this.data] };
				this.status = 'built';
				return true;
			},
			async destroy() {
				instances.delete(key);
			},
		});
		instances.set(key, instance);
		return instance;
	};

	beforeAll(async () => {
		served2 = serveToolClient(
			['tool_identify'],
			{
				ui: { ...ui, component: { exec_save_successfully_animation() {} } },
				tool_common: class {},
				wire_tool: () => {},
				get_instance,
				clone: structuredClone,
				get_all_instances: () => [],
				create_source: ({ section_tipo, section_id, tipo, lang, mode }: Entry) => ({
					section_tipo,
					section_id,
					tipo,
					lang,
					mode,
				}),
				error_text: (error: { code: string; label_key: string; details: Entry }) =>
					`${error.code}|${error.label_key}|${error.details.limit}`,
				outcome_unknown: (error: { transport?: boolean }) => error?.transport === true,
				handle_api_error: async () => ({ recovered: false }),
				event_manager: { publish: () => {}, subscribe: () => 'token' },
				data_manager: {
					request: async ({ body }: { body: Entry }) => {
						if (body.action === 'save') return answer_save(body as never);
						requests.push(body);
						return new Promise((resolve) => held.push(resolve));
					},
					probe: async () => {
						if (ledger === 'stored')
							return persist(
								{
									section_tipo: 'test3',
									section_id: '7',
									tipo: FIELD,
									lang: 'lg-eng',
									mode: 'edit',
								},
								[],
							);
						return ledger === 'never'
							? Object.assign(failure('token', false), { idempotent_replay: true })
							: failure('client.timeout', true);
					},
				},
			},
			[
				'core/common/js/api_error.js',
				'core/common/js/error_policy.js',
				'core/common/js/events.js',
				'core/common/js/lifecycle.js',
				'core/common/js/unknown_outcome.js',
				'core/component_common/js/component_common.js',
				'core/search/js/search_utils.js',
			],
		);
		Object.assign(page, {
			SHOW_DEBUG: false,
			SHOW_DEVELOPER: false,
			// what the unsaved-edits registry reads of the page
			window: { addEventListener() {}, removeEventListener() {} },
			document: { querySelector: () => null, querySelectorAll: () => [] },
		});
		api_error = await served2.load('core/common/js/api_error.js');
		({ component_common } = await served2.load('core/component_common/js/component_common.js'));
		({ tool_identify } = await served2.load('tools/tool_identify/js/tool_identify.js'));
	});
	afterAll(() => {
		rmSync(served2.root, { recursive: true, force: true });
		for (const [key, value] of before) page[key] = value;
	});
	beforeEach(() => {
		store.clear();
		instances.clear();
		for (const list of [saves, requests, held]) list.length = 0;
		fate = [];
		ledger = 'unknown';
	});

	const opened = (extra: Entry = {}) =>
		Object.assign(new tool_identify(), {
			seed: { section_tipo: 'test3', section_id: 7 },
			get_tool_label: () => null,
			resolve_labels: async () => ({}),
			...extra,
		});
	const denarius = {
		value: { kind: 'text', values: ['Denarius'] },
		target: { writable: true, component_tipo: FIELD, section_tipo: 'test3' },
	};
	const texts = () => (store.get(`7/${FIELD}`) ?? []).map((el) => el.value);

	test('a refused value accepted again is stored once (RDA-886)', async () => {
		const self = opened();
		fate = ['refused'];
		expect(await self.accept_proposal(denarius)).toBe(false);
		expect(instances.size, "the try's instance ends with it").toBe(0);
		expect(await self.accept_proposal(denarius)).toBeTruthy();
		expect(saves.map((items) => items.length)).toEqual([1, 1]);
		expect(texts()).toEqual(['Denarius']);
		// a third press finds it there
		expect(await self.accept_proposal(denarius)).toBeTruthy();
		expect(texts()).toEqual(['Denarius']);
	});

	test('a lost answer is never "nothing was written", nor written over blindly (RDA-886)', async () => {
		const self = opened();
		fate = ['lost'];
		expect(await self.accept_proposal(denarius)).toBeNull();
		expect(await self.accept_proposal(denarius), 'the server cannot tell yet').toBeNull();
		expect(saves).toHaveLength(1);
		ledger = 'never';
		expect(await self.accept_proposal(denarius)).toBeTruthy();
		expect(texts()).toEqual(['Denarius']);
	});

	test('a lost answer whose value WAS stored is settled without a second one (RDA-886)', async () => {
		for (const knows of ['stored', 'unknown'] as const) {
			store.clear();
			ledger = knows;
			fate = ['lost_but_stored'];
			const self = opened();
			expect(await self.accept_proposal(denarius)).toBeNull();
			expect(await self.accept_proposal(denarius)).toBeTruthy();
			expect(texts()).toEqual(['Denarius']);
			expect(self.accepted).toBe(1);
			expect(self.unknown_writes.size, 'nothing is left unsaved').toBe(0);
		}
	});

	test('a stored lost write settles nothing but itself: another value, or a cleared one, is written (RDF-50)', async () => {
		const quinarius = { ...denarius, value: { kind: 'text', values: ['Quinarius'] } };
		for (const [then, clears, stored] of [
			[quinarius, false, ['Denarius', 'Quinarius']],
			[denarius, true, ['Denarius']],
		] as const) {
			store.clear();
			saves.length = 0;
			ledger = 'stored';
			fate = ['lost_but_stored'];
			const self = opened();
			expect(await self.accept_proposal(denarius)).toBeNull();
			if (clears) store.clear();
			expect(await self.accept_proposal(then)).toBeTruthy();
			expect(texts()).toEqual([...stored]);
			expect(saves).toHaveLength(2);
			expect(self.accepted).toBe(1);
		}
	});

	test('a member whose link failed is LINKED by the retry, not reported as already so (RDA-886)', async () => {
		const self = opened();
		const run = async () => {
			const members = [{ section_tipo: 'test3', section_id: 1 }];
			const [outcome] = await self.attach_members({
				members,
				type: TYPE,
				link_component_tipo: LINK,
			});
			return outcome.status;
		};
		fate = ['refused', 'lost_but_stored'];
		expect(await run()).toBe('failed');
		expect(store.get(`1/${LINK}`)).toBeUndefined();
		expect(await run()).toBe('failed');
		expect(await run()).toBe('already');
		expect(store.get(`1/${LINK}`)).toHaveLength(1);
	});

	test("a record opened by itself groups the SECTION; the user's filter is sent as it is (RDA-1064)", async () => {
		const asked: { sqo: Entry }[] = [];
		const sent = async (pins: Entry[], filter: Entry | null) => {
			const sqo = { filter_by_locators: pins, filter };
			const self = opened({
				caller: { rqo: { sqo } },
				tool_request: async ({ options }: { options: { sqo: Entry } }) => {
					asked.push(options);
					return { ok: true, data: { clusters: [] } };
				},
			});
			await self.cluster();
			expect(sqo.filter_by_locators, "the caller's own is untouched").toBe(pins);
			return asked.at(-1)?.sqo;
		};
		const own = { section_tipo: 'test3', section_id: '7' };
		expect(await sent([own], null)).toEqual({ filter: null });
		const hits = [own, { section_tipo: 'test3', section_id: '8' }];
		expect(await sent(hits, null)).toEqual({ filter_by_locators: hits, filter: null });
	});

	test('a pool of one says there was nothing to compare (RDA-1064)', async () => {
		const { build_clusters_panel } = await served2.load(
			'tools/tool_identify/js/render_tool_identify_clusters.js',
		);
		const said = async (records_considered: number) => {
			const self = opened({ cluster: async () => true, resolve_type_link: async () => null });
			self.clusters = { clusters: [], records_considered };
			const panel: FakeNode = build_clusters_panel(self, new FakeNode());
			panel.find('identify_cluster_run')?.click();
			const [answer] = (await painted).textOf('identify_notice');
			return answer;
		};
		expect(await said(1)).toContain('nothing to compare');
		expect(await said(2)).toContain('Nothing grouped');
	});

	test('a run asked for while one is going starts nothing: one set of notices (RDA-1185)', async () => {
		const { build_proposals_panel } = await served2.load(
			'tools/tool_identify/js/render_tool_identify.js',
		);
		const panel: FakeNode = build_proposals_panel(opened(), new FakeNode());
		const button = panel.find('identify_propose') as FakeNode;
		button.click();
		expect(requests).toHaveLength(1);
		const sources = [{ source: 'vision_model', declined: { reason: 'not_requested' } }];
		held.shift()?.({ ok: true, data: { sources, proposals: [] } });
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(panel.textOf('identify_source_notice')).toHaveLength(1);
		button.click();
		expect(requests).toHaveLength(2);
	});

	test('the photograph not examined for want of allowance is said once, in the panel, in the user’s language', async () => {
		const { build_proposals_panel } = await served2.load(
			'tools/tool_identify/js/render_tool_identify.js',
		);
		const label_key = 'error_identify_vision_budget_exhausted';
		const declined = {
			reason: 'vision_budget_exhausted',
			detail: 'English sentence',
			code: 'identify.vision_budget_exhausted',
			label_key,
			details: { limit: 5, window_resets_at: '2026-12-27T00:00:00.000Z' },
		};
		const sources = [
			{ source: 'neighbour_vote', requested: true, ran: true, declined: null },
			{ source: 'vision_model', requested: true, ran: false, declined },
		];
		const self = opened({
			get_proposals: async () => true,
			proposals: { sources, proposals: [vote()] },
			resolve_labels: async () => ({}),
		});
		const panel: FakeNode = build_proposals_panel(self, new FakeNode());
		const answer = await painted;
		const { code } = declined;
		expect(panel.textOf('identify_source_text')[1]).toBe(`${code}|${label_key}|5`);
		// the vote's suggestion is still offered
		expect(answer.textOf('identify_proposal_value')).toHaveLength(1);
		// …and the page does not say it a second time
		const { resolve_error_policy } = await served2.load('core/common/js/error_policy.js');
		expect(resolve_error_policy({ code }).action).toBe('silent');
	});
});
