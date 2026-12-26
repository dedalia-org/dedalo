/**
 * DOC EXAMPLE TIPO CENSUS (RCY-340) — every tipo a fenced example in `docs/`
 * NAMES, checked against the vendored ontology release
 * (`scripts/lib/vendored_ontology.ts`). Readers copy examples straight into
 * their ontology, so a tipo with the wrong model or in the wrong section is a
 * config that cannot work, published as if it did (dedalo-docs-authoring law).
 *
 * WHAT IS READ: in every PUBLISHED page (`scripts/lib/docs_paths.ts`), inside fenced
 * code blocks, every `{ … }` object at every depth (JSON or JS literal), by its OWN
 * keys: a nested object is judged by itself, never as part of the one that holds it
 * (RCZ-216: only innermost objects were read, so a node definition with a
 * `"properties": { }` was never judged). In it, the values of `tipo` /
 * `component_tipo` / `section_tipo` / `model` / `parent` / `label` / `lg-*` /
 * `translatable`:
 *   - unknown     — a tipo of a VENDORED TLD that is not a node of the release;
 *   - wrong_model — `model` beside a `tipo`/`component_tipo` that is neither the
 *                   node's stored model nor its runtime alias target;
 *   - wrong_section — an element `tipo` (a component, a grouper, a state_map…
 *                   — any node that is not itself a section; RCY-332) or a path
 *                   step's `component_tipo` beside a `section_tipo` that neither
 *                   owns it nor is a virtual section of the section that does
 *                   (a locator's `component_tipo` is its from-component, never
 *                   judged). A ddo's `section_tipo: "self"` is the target of its
 *                   request config, so it is read from the nearest enclosing
 *                   `sqo.section_tipo` when that names its sections literally
 *                   (RCZ-232);
 *   - wrong_grouper — a ddo's `parent_grouper` that is not a grouper node
 *                   (section_group / section_tab …), or a grouper of another
 *                   section than the ddo's own `tipo` (RCY-332: a
 *                   component_filter of one section shown as the group of
 *                   another's fields);
 *   - wrong_label — an `lg-*` term, or a `label` beside a `model`, that is no
 *                   term of the node (a label with no model is an authored
 *                   override, not a claim);
 *   - wrong_translatable — `translatable` / `is_translatable` against the node's;
 *   - wrong_parent — a node definition (`tipo` + `model` + `parent`) whose parent
 *                   is neither an ancestor of the node nor a virtual section of
 *                   its own section (a ddo, which carries a `mode`, hangs from
 *                   the element that shows it and is not judged).
 *   - self_shown  — a node definition whose own request config (inside it, or in the
 *                   next example of the page) shows or offers that very node: a
 *                   column is a field of the records LINKED, never the field that
 *                   links them (RDA-1489).
 * A `model` that is no model name of the release (a tool's own name in an RQO
 * source, the generic 'component') is not a claim about the node.
 * A tipo of a TLD the release does not vendor (an install's own TLD, the
 * repo's `test`/`zz*` fixtures) cannot be verified offline and is skipped.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { publishedPageFiles } from './docs_paths.ts';
import {
	loadVendoredOntology,
	owningSection,
	realSection,
	type VendoredNode,
	vendoredTlds,
} from './vendored_ontology.ts';

export type DocTipoProblem =
	| 'unknown'
	| 'wrong_model'
	| 'wrong_section'
	| 'wrong_grouper'
	| 'wrong_label'
	| 'wrong_translatable'
	| 'wrong_parent'
	| 'self_shown';

export interface DocTipoFinding {
	file: string;
	line: number;
	problem: DocTipoProblem;
	detail: string;
}

/** Runtime model aliases a doc may legitimately show instead of the stored model. */
export const MODEL_ALIASES: Readonly<Record<string, string>> = {
	component_autocomplete: 'component_portal',
	component_autocomplete_hi: 'component_portal',
	component_input_text_large: 'component_text_area',
	section_group_div: 'section_group',
	tab: 'section_tab',
};

const TIPO = /^[a-z]{2,16}\d+$/;
/** A key of its own (never the tail of `from_component_tipo`), quoted or bare. */
const FIELD =
	/(?<![A-Za-z0-9_])(["']?)(tipo|component_tipo|section_tipo|model|parent_grouper|parent)\1\s*:\s*["']([A-Za-z0-9_]+)["']/g;
/** A term of the node: `"lg-eng": "…"`, or `"label": "…"`. */
const TERM = /(["']?)(lg-[a-z]{2,8}|label)\1\s*:\s*(?:"([^"\n]*)"|'([^'\n]*)')/g;
const TRANSLATABLE = /(?<![A-Za-z0-9_])(["']?)(?:is_)?translatable\1\s*:\s*(true|false)\b/;
/** `<tld>0` — a TLD's own ontology-record section (dd0, numisdata0), not a node. */
const ONTOLOGY_RECORD_SECTION = /^[a-z]+0$/;

/** One `{…}` of an example: its own keys, and what `"self"` means where it stands. */
export interface FencedObject {
	line: number;
	/** Which fenced block of the page it stands in, from 0. */
	fence: number;
	/** The object's own level: every nested object is `{}`, except its `term`. */
	text: string;
	/** The sections the enclosing request config targets; null when it names none literally. */
	selfSections: string[] | null;
}

/** Every `{…}` object inside fenced blocks, with the line each starts on. */
export function fencedObjects(markdown: string): FencedObject[] {
	const out: FencedObject[] = [];
	const lines = markdown.split('\n');
	let inFence = false;
	let block: string[] = [];
	let blockStart = 0;
	let fence = 0;
	for (const [index, line] of lines.entries()) {
		if (/^\s*(```|~~~)/.test(line)) {
			if (inFence) out.push(...blockObjects(block.join('\n'), blockStart, fence++));
			inFence = !inFence;
			block = [];
			blockStart = index + 2;
			continue;
		}
		if (inFence) block.push(line);
	}
	return out;
}

interface Span {
	start: number;
	end: number;
	parent: Span | null;
	children: Span[];
	/** The key the object is the value of, '' when it has none. */
	key: string;
}

/** The balanced `{…}` spans of a block, as a tree. An unclosed one is no object. */
function spans(text: string): Span[] {
	const out: Span[] = [];
	const open: Span[] = [];
	for (let at = 0; at < text.length; at += 1) {
		if (text[at] === '{') {
			const key = /([A-Za-z_]+)["']?\s*:\s*$/.exec(text.slice(Math.max(0, at - 80), at))?.[1] ?? '';
			open.push({ start: at, end: -1, parent: open.at(-1) ?? null, children: [], key });
		} else if (text[at] === '}') {
			const span = open.pop();
			if (span === undefined) continue;
			span.end = at + 1;
			span.parent?.children.push(span);
			out.push(span);
		}
	}
	return out;
}

/** The text of an object with every nested object emptied, except a node's `term`. */
function ownText(text: string, span: Span): string {
	let out = '';
	let from = span.start;
	for (const child of span.children) {
		out += text.slice(from, child.start);
		out += child.key === 'term' ? text.slice(child.start, child.end) : '{}';
		from = child.end;
	}
	return out + text.slice(from, span.end);
}

function blockObjects(text: string, firstLine: number, fence: number): FencedObject[] {
	return spans(text).map((span) => ({
		fence,
		line: firstLine + (text.slice(0, span.start).match(/\n/g)?.length ?? 0),
		text: ownText(text, span),
		selfSections: selfSections(text, span),
	}));
}

/** The `sqo` beside the object or beside one that holds it: the nearest wins. */
function selfSections(text: string, span: Span): string[] | null {
	for (let holder = span.parent; holder !== null; holder = holder.parent) {
		const sqo = holder.children.find((child) => child.key === 'sqo');
		if (sqo !== undefined) return sqoSections(text.slice(sqo.start, sqo.end));
	}
	return null;
}

/**
 * The literal sections of `sqo.section_tipo`. Null when it names none, or when an entry
 * resolves at run time (a `source` other than "section": hierarchy types, the caller).
 */
function sqoSections(sqo: string): string[] | null {
	const at = /["']?section_tipo["']?\s*:\s*/.exec(sqo);
	if (at === null) return null;
	const value = sqo.slice(at.index + at[0].length);
	const claim = value.startsWith('[')
		? value.slice(0, closing(value))
		: (value.split(',')[0] ?? '');
	const sources = [...claim.matchAll(/["']?source["']?\s*:\s*["']([A-Za-z_]+)["']/g)];
	if (sources.some((source) => source[1] !== 'section')) return null;
	const tipos = [...claim.matchAll(/["']([a-z]{2,16}\d+)["']/g)].map((match) => match[1] as string);
	return tipos.length === 0 ? null : tipos;
}

/** Where the `[` that opens `text` closes (one past it). */
function closing(text: string): number {
	let depth = 0;
	for (let at = 0; at < text.length; at += 1) {
		if (text[at] === '[') depth += 1;
		else if (text[at] === ']') depth -= 1;
		if (depth === 0) return at + 1;
	}
	return text.length;
}

interface Claim {
	nodes: ReadonlyMap<string, VendoredNode>;
	isVendored: (tipo: string) => boolean;
	modelNames: ReadonlySet<string>;
	/** The node the object is about. */
	node: VendoredNode;
	fields: ReadonlyMap<string, string>;
	object: Pick<FencedObject, 'text' | 'selfSections'>;
}
type Judged = { problem: DocTipoProblem; detail: string }[];

/** The object's own identifying fields, the first of each. */
function ownFields(text: string): Map<string, string> {
	const fields = new Map<string, string>();
	for (const match of text.matchAll(FIELD)) {
		if (!fields.has(match[2] as string)) fields.set(match[2] as string, match[3] as string);
	}
	return fields;
}

/** Judge one object's fields; the findings for it. */
export function judgeObject(
	nodes: ReadonlyMap<string, VendoredNode>,
	vendored: ReadonlySet<string>,
	modelNames: ReadonlySet<string>,
	object: Pick<FencedObject, 'text' | 'selfSections'>,
): Judged {
	const fields = ownFields(object.text);
	const isVendored = (tipo: string): boolean =>
		TIPO.test(tipo) && vendored.has(tipo.replace(/\d+$/, ''));
	const out: Judged = ['tipo', 'component_tipo', 'section_tipo', 'parent']
		.map((key) => ({ key, tipo: fields.get(key) ?? '' }))
		.filter(
			({ tipo }) => isVendored(tipo) && !ONTOLOGY_RECORD_SECTION.test(tipo) && !nodes.has(tipo),
		)
		.map(({ key, tipo }) => ({
			problem: 'unknown' as const,
			detail: `${key} ${tipo} is not a node of the release`,
		}));
	const node = nodes.get(fields.get('component_tipo') ?? fields.get('tipo') ?? '');
	if (node === undefined || node.model === null || !isVendored(node.tipo)) return out;
	const claim: Claim = { nodes, isVendored, modelNames, node, fields, object };
	return [
		...out,
		...judgeModel(claim),
		...judgeGrouper(nodes, fields, isVendored),
		...judgeSection(claim),
		...judgeTerms(claim),
		...judgeTranslatable(claim),
		...judgeParent(claim),
	];
}

function judgeModel({ node, fields, modelNames }: Claim): Judged {
	const claimed = fields.get('model');
	if (claimed === undefined || !modelNames.has(claimed) || claimed === node.model) return [];
	if (MODEL_ALIASES[node.model as string] === claimed) return [];
	return [
		{
			problem: 'wrong_model',
			detail: `${node.tipo} is ${node.model}, the example says ${claimed}`,
		},
	];
}

/** The sections the object says the node is in; null when it makes no ownership claim. */
function claimedSections({ node, fields, object, isVendored }: Claim): string[] | null {
	// A LOCATOR ({section_tipo, section_id, component_tipo}) names the TARGET
	// record's section and the component it was linked FROM — not an ownership
	// pair. Only a `tipo` (a ddo / an RQO source) or a section-less
	// `component_tipo` (a path step) claims the component is in that section.
	if (fields.has('component_tipo') && /["']?section_id["']?\s*:/.test(object.text)) return null;
	if (node.model === 'section') return null;
	const section = fields.get('section_tipo');
	const sections =
		section === 'self' ? object.selfSections : section === undefined ? null : [section];
	return sections?.every(isVendored) ? sections : null;
}

function judgeSection(claim: Claim): Judged {
	const { nodes, node } = claim;
	const sections = claimedSections(claim);
	const owner = owningSection(nodes, node.tipo);
	if (sections === null || owner === null) return [];
	if (sections.some((one) => one === owner || realSection(nodes, one) === owner)) return [];
	return [
		{
			problem: 'wrong_section',
			detail: `${node.tipo} belongs to ${owner}, the example puts it in ${sections.join(', ')}`,
		},
	];
}

/** An `lg-*` term is the node's in that language (any of its terms when it has none there). */
function judgeTerms({ node, fields, object }: Claim): Judged {
	const terms = Object.values(node.terms).map((term) => term.trim());
	if (terms.length === 0) return [];
	return [...object.text.matchAll(TERM)].flatMap((match) => {
		const key = match[2] as string;
		const claimed = (match[3] ?? match[4] ?? '').trim();
		if (key === 'label' && !fields.has('model')) return [];
		const own = node.terms[key]?.trim();
		if (own === undefined ? terms.includes(claimed) : own === claimed) return [];
		const said = own ?? node.terms['lg-eng'] ?? terms[0];
		return [
			{
				problem: 'wrong_label' as const,
				detail: `${node.tipo} is named '${said}', the example says ${key} '${claimed}'`,
			},
		];
	});
}

function judgeTranslatable({ node, object }: Claim): Judged {
	const claimed = TRANSLATABLE.exec(object.text)?.[2];
	if (claimed === undefined || node.translatable === null) return [];
	if ((claimed === 'true') === node.translatable) return [];
	return [
		{
			problem: 'wrong_translatable',
			detail: `${node.tipo} has translatable ${node.translatable}, the example says ${claimed}`,
		},
	];
}

/** The nodes above `tipo`, nearest first. */
function ancestors(nodes: ReadonlyMap<string, VendoredNode>, tipo: string): string[] {
	const out: string[] = [];
	for (
		let up = nodes.get(tipo)?.parent ?? null;
		up !== null && !out.includes(up);
		up = nodes.get(up)?.parent ?? null
	)
		out.push(up);
	return out;
}

/** A node definition's `parent`: above the node, or a virtual section of its section. */
function judgeParent({ nodes, node, fields, isVendored, object }: Claim): Judged {
	const parent = fields.get('parent') ?? '';
	if (!fields.has('model') || fields.get('tipo') !== node.tipo || !isVendored(parent)) return [];
	// a ddo's `parent` is the element it hangs from in a request config, not a node's
	if (/["']?mode["']?\s*:/.test(object.text)) return [];
	if (!nodes.has(parent)) return [];
	const owner = owningSection(nodes, node.tipo);
	if (owner !== null && realSection(nodes, parent) === owner) return [];
	const above = ancestors(nodes, node.tipo);
	if (owner === null ? above[0] === parent : above.includes(parent)) return [];
	return [
		{
			problem: 'wrong_parent',
			detail: `${node.tipo} is under ${above[0]}, the example says ${parent}`,
		},
	];
}

const GROUPER_MODELS: ReadonlySet<string> = new Set([
	'section',
	'section_group',
	'section_group_div',
	'section_tab',
	'tab',
]);

/**
 * What a ddo's `parent_grouper` may name: a grouper node, or the section itself
 * (a top-level element's grouper is its ontology parent — structure_context).
 */
function isGrouperModel(model: string | null): boolean {
	return model !== null && GROUPER_MODELS.has(model);
}

/** The section a grouper lays out: a section is its own; a group, its owner's. */
function grouperSection(
	nodes: ReadonlyMap<string, VendoredNode>,
	grouper: VendoredNode,
): string | null {
	return grouper.model === 'section'
		? realSection(nodes, grouper.tipo)
		: owningSection(nodes, grouper.tipo);
}

/**
 * A ddo's `parent_grouper` (RCY-332): a grouper node, of the section that owns
 * the ddo's own `tipo` (a ddo is laid out inside a group of its own form).
 */
function judgeGrouper(
	nodes: ReadonlyMap<string, VendoredNode>,
	fields: ReadonlyMap<string, string>,
	isVendored: (tipo: string) => boolean,
): { problem: DocTipoProblem; detail: string }[] {
	const grouper = fields.get('parent_grouper');
	const tipo = fields.get('tipo');
	if (grouper === undefined || tipo === undefined || !isVendored(grouper)) return [];
	const node = nodes.get(grouper);
	if (node === undefined) return [];
	// The engine's own default: an element's parent_grouper IS its ontology
	// parent (structure_context) — an area for a section, the portal for a
	// portal's child, the dataframe root for a frame's field. Always valid.
	if (nodes.get(tipo)?.parent === grouper) return [];
	if (!isGrouperModel(node.model)) {
		return [{ problem: 'wrong_grouper', detail: `${grouper} is ${node.model}, not a grouper` }];
	}
	const own = owningSection(nodes, tipo);
	const groupers = grouperSection(nodes, node);
	if (own === null || groupers === null) return [];
	if (realSection(nodes, own) === realSection(nodes, groupers)) return [];
	return [
		{
			problem: 'wrong_grouper',
			detail: `${tipo} belongs to ${own}, its parent_grouper ${grouper} to ${groupers}`,
		},
	];
}

/** The node an object DEFINES (`tipo` + `model` + `parent`; a ddo carries a `mode`), or null. */
function definedNode(text: string): string | null {
	const fields = ownFields(text);
	const defines = fields.has('model') && fields.has('parent') && !/["']?mode["']?\s*:/.test(text);
	return defines ? (fields.get('tipo') ?? null) : null;
}

/** The ddos of a page's request configs that show the node the example defines. */
export function selfShown(objects: readonly FencedObject[]): FencedObject[] {
	const definitions = objects.flatMap((object) => {
		const tipo = definedNode(object.text);
		return tipo === null ? [] : [{ tipo, fence: object.fence }];
	});
	return objects.filter((object) => {
		const fields = ownFields(object.text);
		if (fields.get('parent') !== 'self' || fields.has('model')) return false;
		return definitions.some(
			({ tipo, fence }) =>
				tipo === fields.get('tipo') && (object.fence === fence || object.fence === fence + 1),
		);
	});
}

/** The engineering specs: their examples are copied into ontologies too (RDA-957). */
function specFiles(repoRoot: string): string[] {
	return readdirSync(join(repoRoot, 'engineering'))
		.filter((name) => name.endsWith('.md'))
		.map((name) => `engineering/${name}`);
}

/** The census over every page under `docs/` and every spec of `engineering/`. */
export function docTipoCensus(repoRoot: string): {
	findings: DocTipoFinding[];
	pages: number;
	objects: number;
} {
	const nodes = loadVendoredOntology(repoRoot);
	const vendored = vendoredTlds(nodes);
	// A `model` that is no model of the release ('component' in a tool option, a
	// tool's own name in an RQO source) is not a claim about the node.
	const modelNames = new Set<string>();
	for (const node of nodes.values()) if (node.model !== null) modelNames.add(node.model);
	const findings: DocTipoFinding[] = [];
	const pages = [...publishedPageFiles(repoRoot), ...specFiles(repoRoot)];
	let objects = 0;
	for (const file of pages) {
		const examples = fencedObjects(readFileSync(join(repoRoot, file), 'utf8'));
		for (const object of selfShown(examples)) {
			const detail = `${ownFields(object.text).get('tipo')} is the node the example defines, not a field of the records it links`;
			findings.push({ file, line: object.line, problem: 'self_shown', detail });
		}
		for (const object of examples) {
			objects += 1;
			for (const finding of judgeObject(nodes, vendored, modelNames, object)) {
				findings.push({ file, line: object.line, ...finding });
			}
		}
	}
	return { findings, pages: pages.length, objects };
}
