/**
 * THE IDENTIFICATION PANELS NAME THE TERM THEY OFFER (RDA-829, RDA-830) — DOM-stubbed.
 *
 * A corpus vote on a link criterion arrives as a locator. Shown as such ("term1/57"), the
 * curator accepted a value they could not read; and the card claimed every neighbour with
 * ANY value "already records this value". Both panels are built whole here over a fake
 * `ui`; only the tool's server calls are answered. No network, no DB.
 */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
	] as const) {
		writeFileSync(join(common, `${file}.js`), `export const ${name} = {};\n`);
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
