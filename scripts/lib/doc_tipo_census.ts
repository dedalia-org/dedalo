/**
 * DOC EXAMPLE TIPO CENSUS (RCY-340) — every tipo a fenced example in `docs/`
 * NAMES, checked against the vendored ontology release
 * (`scripts/lib/vendored_ontology.ts`). Readers copy examples straight into
 * their ontology, so a tipo with the wrong model or in the wrong section is a
 * config that cannot work, published as if it did (dedalo-docs-authoring law).
 *
 * WHAT IS READ: in every PUBLISHED page (`scripts/lib/docs_paths.ts`), inside fenced code blocks, each innermost `{ … }` object (JSON
 * or JS literal). In it, the values of `tipo` / `component_tipo` /
 * `section_tipo` / `model`:
 *   - unknown     — a tipo of a VENDORED TLD that is not a node of the release;
 *   - wrong_model — `model` beside a `tipo`/`component_tipo` that is neither the
 *                   node's stored model nor its runtime alias target;
 *   - wrong_section — an element `tipo` (a component, a grouper, a state_map…
 *                   — any node that is not itself a section; RCY-332) or a path
 *                   step's `component_tipo` beside a `section_tipo` that neither
 *                   owns it nor is a virtual section of the section that does
 *                   (a locator's `component_tipo` is its from-component, never
 *                   judged);
 *   - wrong_grouper — a ddo's `parent_grouper` that is not a grouper node
 *                   (section_group / section_tab …), or a grouper of another
 *                   section than the ddo's own `tipo` (RCY-332: a
 *                   component_filter of one section shown as the group of
 *                   another's fields).
 * A `model` that is no model name of the release (a tool's own name in an RQO
 * source, the generic 'component') is not a claim about the node.
 * A tipo of a TLD the release does not vendor (an install's own TLD, the
 * repo's `test`/`zz*` fixtures) cannot be verified offline and is skipped.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { publishedPageFiles } from './docs_paths.ts';
import {
	loadVendoredOntology,
	owningSection,
	realSection,
	type VendoredNode,
	vendoredTlds,
} from './vendored_ontology.ts';

export type DocTipoProblem = 'unknown' | 'wrong_model' | 'wrong_section' | 'wrong_grouper';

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
	/(?<![A-Za-z0-9_])(["']?)(tipo|component_tipo|section_tipo|model|parent_grouper)\1\s*:\s*["']([A-Za-z0-9_]+)["']/g;
/** `<tld>0` — a TLD's own ontology-record section (dd0, numisdata0), not a node. */
const ONTOLOGY_RECORD_SECTION = /^[a-z]+0$/;

/** The innermost `{…}` objects inside fenced blocks, with the line each starts on. */
export function fencedObjects(markdown: string): { line: number; text: string }[] {
	const out: { line: number; text: string }[] = [];
	const lines = markdown.split('\n');
	let inFence = false;
	let block: string[] = [];
	let blockStart = 0;
	for (const [index, line] of lines.entries()) {
		if (/^\s*(```|~~~)/.test(line)) {
			if (inFence) out.push(...innermost(block.join('\n'), blockStart));
			inFence = !inFence;
			block = [];
			blockStart = index + 2;
			continue;
		}
		if (inFence) block.push(line);
	}
	return out;
}

function innermost(text: string, firstLine: number): { line: number; text: string }[] {
	const out: { line: number; text: string }[] = [];
	const open: number[] = [];
	for (let at = 0; at < text.length; at += 1) {
		const char = text[at];
		if (char === '{') open.push(at);
		else if (char === '}') {
			const start = open.pop();
			if (start === undefined) continue;
			const body = text.slice(start, at + 1);
			if (!body.slice(1, -1).includes('{')) {
				const line = firstLine + (text.slice(0, start).match(/\n/g)?.length ?? 0);
				out.push({ line, text: body });
			}
		}
	}
	return out;
}

/** Judge one object's fields; the findings for it. */
export function judgeObject(
	nodes: ReadonlyMap<string, VendoredNode>,
	vendored: ReadonlySet<string>,
	modelNames: ReadonlySet<string>,
	text: string,
): { problem: DocTipoProblem; detail: string }[] {
	const fields = new Map<string, string>();
	for (const match of text.matchAll(FIELD)) {
		if (!fields.has(match[2] as string)) fields.set(match[2] as string, match[3] as string);
	}
	const isVendored = (tipo: string): boolean =>
		TIPO.test(tipo) && vendored.has(tipo.replace(/\d+$/, ''));
	const out: { problem: DocTipoProblem; detail: string }[] = [];
	for (const key of ['tipo', 'component_tipo', 'section_tipo']) {
		const tipo = fields.get(key);
		if (
			tipo !== undefined &&
			isVendored(tipo) &&
			!ONTOLOGY_RECORD_SECTION.test(tipo) &&
			!nodes.has(tipo)
		) {
			out.push({ problem: 'unknown', detail: `${key} ${tipo} is not a node of the release` });
		}
	}
	const component = fields.get('component_tipo') ?? fields.get('tipo');
	if (component === undefined || !isVendored(component)) return out;
	const node = nodes.get(component);
	if (node === undefined || node.model === null) return out;
	const claimed = fields.get('model');
	if (
		claimed !== undefined &&
		modelNames.has(claimed) &&
		claimed !== node.model &&
		MODEL_ALIASES[node.model] !== claimed
	) {
		out.push({
			problem: 'wrong_model',
			detail: `${component} is ${node.model}, the example says ${claimed}`,
		});
	}
	// A LOCATOR ({section_tipo, section_id, component_tipo}) names the TARGET
	// record's section and the component it was linked FROM — not an ownership
	// pair. Only a `tipo` (a ddo / an RQO source) or a section-less
	// `component_tipo` (a path step) claims the component is in that section.
	out.push(...judgeGrouper(nodes, fields, isVendored));
	const section = fields.get('section_tipo');
	const isLocator = fields.has('component_tipo') && /["']?section_id["']?\s*:/.test(text);
	if (section !== undefined && !isLocator && isVendored(section) && node.model !== 'section') {
		const owner = owningSection(nodes, component);
		if (owner !== null && owner !== section && realSection(nodes, section) !== owner) {
			out.push({
				problem: 'wrong_section',
				detail: `${component} belongs to ${owner}, the example puts it in ${section}`,
			});
		}
	}
	return out;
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

/** The census over every page under `docs/`. */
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
	const pages = publishedPageFiles(repoRoot);
	let objects = 0;
	for (const file of pages) {
		for (const object of fencedObjects(readFileSync(join(repoRoot, file), 'utf8'))) {
			objects += 1;
			for (const finding of judgeObject(nodes, vendored, modelNames, object.text)) {
				findings.push({ file, line: object.line, ...finding });
			}
		}
	}
	return { findings, pages: pages.length, objects };
}
