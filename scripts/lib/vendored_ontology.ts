/**
 * THE VENDORED ONTOLOGY RELEASE, read offline (RCY-340) — the tipo → {stored
 * model, parent, relations} map of `install/import/ontology/<release>/*.copy.gz`,
 * with no database. A docs gate needs the ontology every reader's install will
 * receive, not whatever the suite DB happens to hold (the suite installs only
 * core + `oh`; the manual's examples name `numisdata`, `rsc`, `dd`, `oh` nodes).
 *
 * Row format (a `COPY` of the ontology matrix): column 1 section_id, 2 the
 * TLD's ontology section (`numisdata0`), 4 relation JSON, 5 string JSON. A
 * node's tipo is its TLD (`ontology7`) + section_id; its model is the
 * `ontology43` name of the node `ontology6` points at; its parent is
 * `ontology15`; its relations (a virtual section's real section) `ontology10`;
 * its terms `ontology5`; whether its data is translatable `ontology8`.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { projectRoot } from '../../src/config/env.ts';
import { compareLocators } from '../../src/core/concepts/locator.ts';
import { ONTOLOGY_RELEASE_DIR } from '../../src/core/install/seed_sources.ts';

/** Record 1 of dd64, the yes/no list. */
const YES = { section_tipo: 'dd64', section_id: 1 };

export interface VendoredNode {
	tipo: string;
	/** The STORED model name (no runtime alias applied). Null when the node names none. */
	model: string | null;
	parent: string | null;
	relations: string[];
	/** The node's term in every language it has one (`ontology5`). */
	terms: Readonly<Record<string, string>>;
	/** `ontology8`: does its data vary by language? Null when the node does not say. */
	translatable: boolean | null;
}

interface Locator {
	section_tipo: string;
	section_id: number | string;
}

/** One COPY text field as JSON (\N = null; COPY escapes a backslash as two). */
function copyJson(field: string | undefined): Record<string, unknown> {
	if (field === undefined || field === '\\N') return {};
	return JSON.parse(field.replace(/\\\\/g, '\\')) as Record<string, unknown>;
}

/**
 * The release directory the INSTALLER ships (`ONTOLOGY_RELEASE_DIR`, the seed's
 * one selector — the engine's own `<major>.<minor>`), so this reader judges
 * against exactly the ontology every new install receives, never a second way
 * of choosing it. `repoRoot` re-roots it for a caller on another checkout.
 */
export function vendoredReleaseDir(repoRoot: string): string {
	return join(repoRoot, relative(projectRoot, ONTOLOGY_RELEASE_DIR));
}

/** Every node of the vendored release, by tipo. */
export function loadVendoredOntology(repoRoot: string): Map<string, VendoredNode> {
	const dir = vendoredReleaseDir(repoRoot);
	const rows: {
		sectionId: string;
		sectionTipo: string;
		relation: Record<string, unknown>;
		terms: Record<string, string>;
	}[] = [];
	const tldOf = new Map<string, string>();
	const modelName = new Map<string, string>();
	for (const file of readdirSync(dir).filter((name) => name.endsWith('.copy.gz'))) {
		const text = gunzipSync(readFileSync(join(dir, file))).toString('utf8');
		for (const line of text.split('\n')) {
			if (line === '') continue;
			const columns = line.split('\t');
			const sectionId = columns[0] ?? '';
			const sectionTipo = columns[1] ?? '';
			const strings = copyJson(columns[4]) as Record<
				string,
				{ lang?: string; value?: string }[] | undefined
			>;
			const tld = strings.ontology7?.[0]?.value;
			if (typeof tld === 'string') tldOf.set(sectionTipo, tld);
			const name = strings.ontology43?.[0]?.value;
			if (typeof name === 'string' && typeof tld === 'string') {
				modelName.set(`${tld}${sectionId}`, name);
			}
			const terms = Object.fromEntries(
				(strings.ontology5 ?? []).map((item) => [item.lang ?? '', item.value ?? '']),
			);
			rows.push({ sectionId, sectionTipo, relation: copyJson(columns[3]), terms });
		}
	}
	const tipoOf = (locator: Locator): string =>
		`${tldOf.get(locator.section_tipo) ?? locator.section_tipo.replace(/0$/, '')}${locator.section_id}`;
	const first = (relation: Record<string, unknown>, key: string): Locator | undefined =>
		(relation[key] as Locator[] | undefined)?.[0];
	const nodes = new Map<string, VendoredNode>();
	for (const row of rows) {
		const tipo = `${tldOf.get(row.sectionTipo) ?? row.sectionTipo.replace(/0$/, '')}${row.sectionId}`;
		const modelRef = first(row.relation, 'ontology6');
		const parent = first(row.relation, 'ontology15');
		const translatable = first(row.relation, 'ontology8');
		nodes.set(tipo, {
			tipo,
			model: modelRef === undefined ? null : (modelName.get(tipoOf(modelRef)) ?? null),
			parent: parent === undefined ? null : tipoOf(parent),
			relations: ((row.relation.ontology10 as Locator[] | undefined) ?? []).map(tipoOf),
			terms: row.terms,
			translatable:
				translatable === undefined
					? null
					: compareLocators({ ...translatable }, YES, ['section_tipo', 'section_id']),
		});
	}
	return nodes;
}

/** The TLDs the release vendors (a tipo of any other TLD cannot be verified offline). */
export function vendoredTlds(nodes: ReadonlyMap<string, VendoredNode>): Set<string> {
	const tlds = new Set<string>();
	for (const tipo of nodes.keys()) tlds.add(tipo.replace(/\d+$/, ''));
	return tlds;
}

/** The section a component belongs to: the first `section` up its parent chain. */
export function owningSection(
	nodes: ReadonlyMap<string, VendoredNode>,
	tipo: string,
): string | null {
	let cursor = nodes.get(tipo)?.parent ?? null;
	for (let hops = 0; cursor !== null && hops < 64; hops += 1) {
		const node = nodes.get(cursor);
		if (node === undefined) return null;
		if (node.model === 'section') return node.tipo;
		cursor = node.parent;
	}
	return null;
}

/**
 * A virtual section's real section — its first relation whose model is `section`,
 * followed to the end of the chain (a virtual of a virtual) — else itself.
 */
export function realSection(nodes: ReadonlyMap<string, VendoredNode>, sectionTipo: string): string {
	let current = sectionTipo;
	for (let hops = 0; hops < 16; hops += 1) {
		const next = (nodes.get(current)?.relations ?? []).find(
			(related) => nodes.get(related)?.model === 'section',
		);
		if (next === undefined || next === current) return current;
		current = next;
	}
	return current;
}
