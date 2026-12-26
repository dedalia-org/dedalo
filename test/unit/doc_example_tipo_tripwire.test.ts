/**
 * DOC EXAMPLE TIPO TRIPWIRE (RCY-340) — every tipo a fenced example in the
 * manual names is a real node of the vendored ontology release, with the model
 * and the section the example claims.
 *
 * THE DEFECT. Readers copy examples straight into their ontology. The
 * identification profile in tool_identify.md named a `component_filter` as its
 * previewComponent and a Mint section's `component_relation_parent` as the
 * coin's weight — a descriptor the parser refuses, so every find_matches on it
 * answered `identify.invalid_profile`. The same class (a real tipo with the
 * wrong model, or in a section that does not hold it) sat in a dozen more pages,
 * and the docs-authoring law that forbids it had no mechanical gate: an earlier
 * review fixed three instances and the rest stayed.
 *
 * THE LAW (`scripts/lib/doc_tipo_census.ts`): in every published page and every spec
 * of `engineering/` (RDA-957: the same descriptor stayed wrong there), EVERY
 * object of a fenced block, at every depth, is judged by its own keys against
 * `install/import/ontology/<release>/*.copy.gz` read offline — `unknown` (a
 * vendored-TLD tipo that is no node), `wrong_model` (a `model` beside the
 * `tipo` that is neither its stored model nor its runtime alias), and
 * `wrong_section` (an element `tipo` — any node that is not a section — /
 * path-step `component_tipo` beside a `section_tipo` that neither owns it nor
 * is a virtual of the section that does), and `wrong_grouper` (RCY-332: a ddo's
 * `parent_grouper` that is not a grouper — section_group/tab/the section — or
 * groups another section's form than the ddo's `tipo`). A ddo's
 * `section_tipo: "self"` is read from the request config's literal
 * `sqo.section_tipo` (RCZ-232). A node definition is also held to the node's own
 * terms, translatability and parent (RCZ-216: a nested `"properties": { }` hid
 * every definition from an innermost-only census, and five pages taught a wrong
 * one). A locator's `component_tipo` (its from-component) is not judged; a
 * TLD the release does not vendor (an install's own, the repo's `test`/`zz*`
 * fixtures) cannot be verified offline and is skipped.
 *
 * THE BANK is empty and shrink-only: a finding is corrected, not banked.
 *
 * HONEST LIMIT: prose and inline code are not read (`set_element_css('oh1_rsc75')`
 * in page.md is not an object), a ddo's `parent` is not judged, and a `label`
 * beside no `model` is taken as an authored override. Those are reviewed by the
 * docs-authoring checklist, not this gate.
 */

import { describe, expect, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	docTipoCensus,
	type FencedObject,
	fencedObjects,
	judgeObject,
	selfShown,
} from '../../scripts/lib/doc_tipo_census.ts';
import {
	loadVendoredOntology,
	owningSection,
	realSection,
	type VendoredNode,
	vendoredTlds,
} from '../../scripts/lib/vendored_ontology.ts';

const REPO = join(import.meta.dir, '..', '..');

/**
 * `<file>|<detail>` → why it is not corrected yet. SHRINK-ONLY. DATA about the
 * manual, so it lives beside the repo's other banks in `engineering/` — the
 * gate itself names no install node (generic_tld law): every planted control
 * below is DERIVED from the release.
 */
const BANK_PATH = join(REPO, 'engineering', 'doc_example_tipo_bank.json');
const BANK = JSON.parse(readFileSync(BANK_PATH, 'utf8')) as {
	max: number;
	entries: Record<string, string>;
};
const BANKED: ReadonlyMap<string, string> = new Map(Object.entries(BANK.entries));
/** Shrink-only: today's size; the file's `max` may only fall. */
const BANKED_MAX = 0;

const census = docTipoCensus(REPO);
const nodes = loadVendoredOntology(REPO);
const vendored = vendoredTlds(nodes);
const modelNames = new Set([...nodes.values()].flatMap((node) => node.model ?? []));
const judge = (text: string) =>
	// the last object to close is the outermost: the one written
	judgeObject(
		nodes,
		vendored,
		modelNames,
		fencedObjects(`\`\`\`json\n${text}\n\`\`\``).at(-1) as FencedObject,
	).map((finding) => finding.problem);

describe('doc example tipos resolve against the vendored ontology (RCY-340)', () => {
	test('the corpus is real: the release, the published pages, their fenced objects', () => {
		expect(nodes.size).toBeGreaterThan(10_000);
		expect(vendored.size).toBeGreaterThan(100);
		expect(census.pages).toBeGreaterThan(300);
		expect(census.objects).toBeGreaterThan(2_000);
	});

	test('the engineering specs are in the corpus: a planted spec defect is a finding (RDA-957)', () => {
		const root = mkdtempSync(join(tmpdir(), 'doc_tipo_'));
		try {
			for (const dir of ['install', 'docs', 'mkdocs.yml']) {
				if (existsSync(join(REPO, dir))) symlinkSync(join(REPO, dir), join(root, dir));
			}
			mkdirSync(join(root, 'engineering'));
			const spec = '# spec\n\n```json\n{ "tipo": "dd1x", "model": "x" }\n```\n';
			const node = [...nodes.values()].find((one) => one.model === 'component_input_text');
			writeFileSync(
				join(root, 'engineering', 'ANY_SPEC.md'),
				spec.replace('dd1x', String(node?.tipo)).replace('"x"', '"component_date"'),
			);
			const found = docTipoCensus(root).findings.filter((one) =>
				one.file.startsWith('engineering/'),
			);
			expect(found.map((one) => [one.file, one.line, one.problem])).toEqual([
				['engineering/ANY_SPEC.md', 4, 'wrong_model'],
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test('no finding outside the bank, and no banked entry that no longer fires', () => {
		const keys = new Set(census.findings.map((finding) => `${finding.file}|${finding.detail}`));
		const fresh = census.findings
			.filter((finding) => !BANKED.has(`${finding.file}|${finding.detail}`))
			.map((finding) => `${finding.file}:${finding.line} ${finding.problem} — ${finding.detail}`);
		expect(fresh).toEqual([]);
		const stale = [...BANKED.keys()].filter((key) => !keys.has(key));
		expect(stale, 'corrected — delete the bank entry').toEqual([]);
		// A ratchet that lowers itself: `max` IS the size (deleting a row forces it
		// down in the same commit, so a corrected row's slot cannot be refilled),
		// and never above the frozen constant — lower BANKED_MAX as the bank shrinks.
		expect(BANK.max).toBe(BANKED.size);
		expect(BANK.max).toBeLessThanOrEqual(BANKED_MAX);
	});

	test('planted controls (derived from the release): each problem is caught, the legitimate shapes are not', () => {
		const all = [...nodes.values()];
		const ownerOf = (node: VendoredNode) => owningSection(nodes, node.tipo);
		const pick = (predicate: (node: VendoredNode) => boolean, what: string): VendoredNode => {
			const found = all.find(predicate);
			if (found === undefined) throw new Error(`the release holds no ${what}`);
			return found;
		};
		const filter = pick((node) => node.model === 'component_filter', 'component_filter');
		const component = pick(
			(node) => node.model === 'component_input_text' && ownerOf(node) !== null,
			'owned component_input_text',
		);
		const owner = ownerOf(component) as string;
		const stranger = pick(
			(node) =>
				node.model === 'section' && node.tipo !== owner && realSection(nodes, node.tipo) !== owner,
			'unrelated section',
		);
		const virtual = pick(
			(node) =>
				node.model === 'section' &&
				realSection(nodes, node.tipo) !== node.tipo &&
				all.some(
					(other) =>
						other.model === 'component_input_text' &&
						ownerOf(other) === realSection(nodes, node.tipo),
				),
			'virtual section of a section with a text field',
		);
		const virtualsField = pick(
			(node) =>
				node.model === 'component_input_text' && ownerOf(node) === realSection(nodes, virtual.tipo),
			'text field of the virtual section’s real section',
		);
		const autocomplete = pick(
			(node) => node.model === 'component_autocomplete',
			'component_autocomplete',
		);
		const tld = component.tipo.replace(/\d+$/, '');

		expect(judge(`{ "tipo": "${filter.tipo}", "model": "component_image" }`)).toEqual([
			'wrong_model',
		]);
		expect(
			judge(`{ "section_tipo": "${stranger.tipo}", "component_tipo": "${component.tipo}" }`),
		).toEqual(['wrong_section']);
		expect(judge(`{ tipo: '${tld}999999999', section_tipo: '${owner}' }`)).toEqual(['unknown']);
		// a runtime alias is the model a payload shows (autocomplete → portal)
		expect(judge(`{ "tipo": "${autocomplete.tipo}", "model": "component_portal" }`)).toEqual([]);
		// a virtual section holds its real section's components
		expect(
			judge(
				`{ tipo: '${virtualsField.tipo}', section_tipo: '${virtual.tipo}', model: 'component_input_text' }`,
			),
		).toEqual([]);
		// a locator names the TARGET section and its from-component — not ownership
		expect(
			judge(
				`{ 'section_tipo':'${stranger.tipo}','section_id':'2','component_tipo':'${component.tipo}' }`,
			),
		).toEqual([]);
		expect(
			judge(`{ "section_tipo": "${stranger.tipo}", "from_component_tipo": "${component.tipo}" }`),
		).toEqual([]);
		// a model name that is no model of the release (a tool in an RQO source)
		expect(
			judge(`{ "model": "tool_export", "tipo": "${owner}", "section_tipo": "${owner}" }`),
		).toEqual([]);
		// the repo's own fixtures are not in the release: not judged
		expect(judge("{ tipo: 'test52', section_tipo: 'test3', model: 'component_date' }")).toEqual([]);

		// RCY-332 — an element that is NOT a component (a state_map shown as a
		// portal source) is still owned by one section
		const element = pick(
			(node) => node.model === 'state_map' && ownerOf(node) !== null,
			'owned state_map',
		);
		const elementsStranger = pick(
			(node) =>
				node.model === 'section' &&
				realSection(nodes, node.tipo) !== realSection(nodes, ownerOf(element) as string),
			'section unrelated to the state_map',
		);
		expect(
			judge(`{ tipo: '${element.tipo}', section_tipo: '${elementsStranger.tipo}', section_id: 1 }`),
		).toEqual(['wrong_section']);
		// RCY-332 — parent_grouper: a grouper of the ddo's own section, the section
		// itself, never a component nor another section's group
		const group = pick(
			(node) =>
				node.model === 'section_group' &&
				ownerOf(node) === owner &&
				realSection(nodes, owner) === owner,
			'section_group of the text field’s section',
		);
		const foreignGroup = pick(
			(node) =>
				node.model === 'section_group' &&
				ownerOf(node) !== null &&
				realSection(nodes, ownerOf(node) as string) !== realSection(nodes, owner),
			'section_group of another section',
		);
		const ddo = (grouper: string) =>
			judge(
				`{ "tipo": "${component.tipo}", "section_tipo": "self", "parent_grouper": "${grouper}" }`,
			);
		expect(ddo(group.tipo)).toEqual([]);
		expect(ddo(owner)).toEqual([]);
		expect(ddo(filter.tipo)).toEqual(['wrong_grouper']);
		expect(ddo(foreignGroup.tipo)).toEqual(['wrong_grouper']);
		// the engine's default grouper — the node's ontology parent — is always valid,
		// whatever its model (a portal for a portal's child, an area for a section)
		const portalChild = pick(
			(node) => node.parent !== null && nodes.get(node.parent)?.model === 'component_portal',
			'child of a component_portal',
		);
		expect(
			judge(`{ "tipo": "${portalChild.tipo}", "parent_grouper": "${portalChild.parent}" }`),
		).toEqual([]);
	});

	test('planted controls: an object is judged at every depth, and "self" is the request config’s section (RCZ-216/232)', () => {
		const all = [...nodes.values()];
		const field = all.find(
			(node) =>
				node.model === 'component_input_text' &&
				node.translatable === true &&
				node.terms['lg-eng'] !== undefined &&
				owningSection(nodes, node.tipo) !== null &&
				node.parent !== owningSection(nodes, node.tipo),
		) as VendoredNode;
		const owner = owningSection(nodes, field.tipo) as string;
		const stranger = all.find(
			(node) =>
				node.model === 'section' && realSection(nodes, node.tipo) !== realSection(nodes, owner),
		) as VendoredNode;
		const definition = (over: Record<string, unknown>) =>
			judge(
				JSON.stringify({
					tipo: field.tipo,
					model: field.model,
					parent: field.parent,
					'lg-eng': field.terms['lg-eng'],
					translatable: true,
					properties: {},
					...over,
				}),
			);
		expect(definition({})).toEqual([]);
		expect(definition({ parent: owner })).toEqual([]);
		expect(definition({ model: 'component_image' })).toEqual(['wrong_model']);
		expect(definition({ 'lg-eng': 'No such term' })).toEqual(['wrong_label']);
		expect(definition({ 'lg-eng': undefined, term: { 'lg-eng': 'No such term' } })).toEqual([
			'wrong_label',
		]);
		expect(definition({ translatable: false })).toEqual(['wrong_translatable']);
		expect(definition({ parent: stranger.tipo })).toEqual(['wrong_parent']);
		// a child object's keys are the child's: they never complete nor contradict its holder
		expect(definition({ properties: { model: 'component_image', label: 'x' } })).toEqual([]);

		/** What the census says of a whole block, every depth included. */
		const block = (value: unknown) =>
			fencedObjects(`\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``).flatMap((object) =>
				judgeObject(nodes, vendored, modelNames, object).map((finding) => finding.problem),
			);
		const config = (sqo: unknown, section = 'self') => ({
			request_config: [
				{ sqo, show: { ddo_map: [{ tipo: field.tipo, section_tipo: section, parent: 'self' }] } },
			],
		});
		const literal = (...value: string[]) => ({ section_tipo: [{ value, source: 'section' }] });
		expect(block(config(literal(owner)))).toEqual([]);
		expect(block(config(literal(stranger.tipo)))).toEqual(['wrong_section']);
		expect(block(config({ section_tipo: [stranger.tipo] }))).toEqual(['wrong_section']);
		expect(block(config({ section_tipo: stranger.tipo }))).toEqual(['wrong_section']);
		// any of the targets may hold it; an explicit section ignores the sqo
		expect(block(config(literal(stranger.tipo, owner)))).toEqual([]);
		expect(block(config(literal(stranger.tipo), owner))).toEqual([]);
		// resolved at run time: nothing literal to judge against
		expect(
			block(config({ section_tipo: [{ value: [stranger.tipo], source: 'hierarchy_types' }] })),
		).toEqual([]);
		// the node being defined is never a column of its own request config, in the
		// definition or in the example that follows it (RDA-1489)
		const portal = { tipo: field.tipo, model: field.model, parent: field.parent };
		const page = (...blocks: unknown[]) =>
			selfShown(
				fencedObjects(
					blocks.map((one) => `\`\`\`json\n${JSON.stringify(one)}\n\`\`\``).join('\ntext\n'),
				),
			).length;
		const shows = config(literal(owner));
		expect(page({ ...portal, properties: { source: shows } })).toBe(1);
		expect(page({ ...portal, properties: {} }, { source: shows })).toBe(1);
		expect(page({ ...portal, properties: {} }, { a: 1 }, { source: shows })).toBe(0);
		expect(page({ ...portal, tipo: owner, properties: {} }, { source: shows })).toBe(0);
		// the line a finding names is the object's own
		expect(
			fencedObjects('intro\n```json\n[\n  { "a": 1 },\n  { "b": { } }\n]\n```').map((o) => o.line),
		).toEqual([4, 5, 5]);
	});
});
