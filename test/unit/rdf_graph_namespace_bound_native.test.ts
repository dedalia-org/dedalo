/**
 * Gate RCY-050 / RCX-083 (delta re-audit 2026-12): RDF graph work is never
 * proportional to the REMOTE document's namespace count, per term.
 *
 * The class: one remote RDF/XML document (tool_import_rdf dereferences any
 * public IRI, 20 MiB a hop) chose K — the number of `xmlns:p` declarations —
 * and every term a query shortened scanned all K (`shortenWith` walked the
 * whole document map). ~1M declarations + a few thousand rdf:type children
 * held the event loop for minutes. Three fixes, one leg each:
 *
 *  A. ATTRIBUTES HAVE A BUDGET — the XML reader charges every attribute to
 *     its OWN budget (XML_MAX_ATTRIBUTES) BEFORE storing it, so one start tag
 *     cannot carry a million declarations (bound `attributes`); the element +
 *     text budget is exactly what it was (no document builds more nodes than
 *     before: 200k elements inside an XML literal read, one more refused).
 *  B. THE DOCUMENT'S DISTINCT PREFIXES ARE BOUNDED — `maxNamespaces`
 *     (rdfGraphMaxNamespaces()), refused before any query (bound
 *     `namespaces`); a re-declared prefix costs nothing.
 *  C. SHORTEN IS AN INDEXED LOOKUP — `types()` over K prefixes × K type IRIs
 *     is linear (assertLinear N vs 4N), and the indexed answer equals the
 *     retired scan (kept verbatim below as the oracle) on seeded maps whose
 *     namespaces nest inside each other.
 *
 * Pure — no database, no media.
 */

import { describe, expect, test } from 'bun:test';
import { isDedaloError } from '../../src/core/errors/index.ts';
import {
	parseRdfGraph,
	RDF_DEFAULT_XMLNS,
	rdfGraphMaxNamespaces,
	type XmlnsMap,
} from '../../src/core/tools/rdf_graph.ts';
import { parseXml, XML_MAX_ATTRIBUTES, XML_MAX_NODES } from '../../src/core/tools/rdf_xml.ts';
import { assertLinear } from '../helpers/linear_timing.ts';

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';

/** The refusal `fn` throws, as {code, bound}; null when it does not throw. */
function refusal(fn: () => unknown): { code: string; bound: unknown } | null {
	try {
		fn();
		return null;
	} catch (error) {
		if (!isDedaloError(error)) throw error;
		return { code: error.code, bound: error.coordinates?.bound };
	}
}

/** `count` distinct prefix declarations, `xmlns:a0="http://ns/0/"` …, none covering `http://t/`. */
function declarations(count: number): string {
	let out = '';
	for (let index = 0; index < count; index += 1) out += ` xmlns:a${index}="http://ns/${index}/"`;
	return out;
}

/** One subject typed `types` times, under `prefixes` distinct declarations on rdf:RDF. */
function namespaceHeavy(prefixes: number, types: number): string {
	let children = '';
	for (let index = 0; index < types; index += 1) {
		children += `<rdf:type rdf:resource="http://t/${index}"/>`;
	}
	return (
		`<rdf:RDF xmlns:rdf="${RDF}"${declarations(prefixes)}>` +
		`<rdf:Description rdf:about="http://s/">${children}</rdf:Description></rdf:RDF>`
	);
}

describe('A. attributes are charged to their own reader budget (RCY-050)', () => {
	/**
	 * The element + text ceiling as it stood before RCY-050, written as a NUMBER
	 * on purpose: raising the reader's ceiling is an owner decision, so a raise
	 * (of XML_MAX_NODES or of the graph's per-triple scale) must edit this line
	 * deliberately — it cannot ride in on a constant the gate reads back.
	 */
	const NODE_CEILING = 200_000;

	const attrs = Array.from({ length: 50 }, (_, i) => ` a${i}="x"`).join('');

	test('one tag with more attributes than the budget is refused, bound attributes', () => {
		expect(refusal(() => parseXml(`<e${attrs}/>`, { maxAttributes: 49 }))).toEqual({
			code: 'tool.rdf_graph_too_large',
			bound: 'attributes',
		});
		// at the budget: read, every attribute stored
		const read = parseXml(`<e${attrs}/>`, { maxAttributes: 50 });
		expect(Object.keys((read.children[0] as { attrs: object }).attrs)).toHaveLength(50);
	});

	test('attributes do not spend the node budget (nor nodes the attribute budget)', () => {
		expect(parseXml(`<e${attrs}/>`, { maxNodes: 1, maxAttributes: 50 }).children).toHaveLength(1);
		expect(parseXml('<e/>'.repeat(20), { maxNodes: 20, maxAttributes: 0 }).children).toHaveLength(
			20,
		);
	});

	test('a start tag carrying more declarations than XML_MAX_ATTRIBUTES is refused before the graph exists', () => {
		const text = `<rdf:RDF xmlns:rdf="${RDF}"${' xmlns:a="x"'.repeat(XML_MAX_ATTRIBUTES)}/>`;
		expect(refusal(() => parseRdfGraph(text, { maxNamespaces: Number.POSITIVE_INFINITY }))).toEqual(
			{ code: 'tool.rdf_graph_too_large', bound: 'attributes' },
		);
	});

	test('the element + text budget is not raised: XML_MAX_NODES attribute-free elements read, one more refused', () => {
		// rdf:RDF + rdf:Description + the literal property = 3 nodes, then `count` <a/>
		const literal = (count: number) =>
			`<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="http://ex/"><rdf:Description rdf:about="http://s/">` +
			`<ex:p rdf:parseType="Literal">${'<a/>'.repeat(count)}</ex:p></rdf:Description></rdf:RDF>`;
		// the reader's own default is no looser either (parseXml without a graph)
		expect(XML_MAX_NODES).toBeLessThanOrEqual(NODE_CEILING);
		expect(refusal(() => parseRdfGraph(literal(NODE_CEILING - 3)))).toBeNull();
		expect(refusal(() => parseRdfGraph(literal(NODE_CEILING - 2)))).toEqual({
			code: 'tool.rdf_graph_too_large',
			bound: 'nodes',
		});
	});
});

describe('B. the document namespace count is bounded (RCY-050)', () => {
	test('one prefix past maxNamespaces is refused, bound namespaces; the bound itself is read', () => {
		// rdf + 8 declared = 9 distinct prefixes: read at a bound of 9
		expect(refusal(() => parseRdfGraph(namespaceHeavy(8, 1), { maxNamespaces: 9 }))).toBeNull();
		// rdf + 9 declared = 10: refused at 9
		expect(refusal(() => parseRdfGraph(namespaceHeavy(9, 1), { maxNamespaces: 9 }))).toEqual({
			code: 'tool.rdf_graph_too_large',
			bound: 'namespaces',
		});
	});

	test('a RE-declared prefix is not counted again', () => {
		const child = '<ex:v xmlns:ex="http://other/">1</ex:v>'.repeat(500);
		const text = `<rdf:RDF xmlns:rdf="${RDF}" xmlns:ex="http://ex/"><rdf:Description rdf:about="http://s/">${child}</rdf:Description></rdf:RDF>`;
		const graph = parseRdfGraph(text, { maxNamespaces: 2 });
		expect(graph.triples).toHaveLength(500);
		expect(graph.namespaces.ex).toBe('http://ex/');
	});

	test(`the default bound (${rdfGraphMaxNamespaces()}) refuses one more distinct prefix`, () => {
		// rdf + (max - 1) declared = max: read; one more: refused
		expect(refusal(() => parseRdfGraph(namespaceHeavy(rdfGraphMaxNamespaces() - 1, 1)))).toBeNull();
		expect(refusal(() => parseRdfGraph(namespaceHeavy(rdfGraphMaxNamespaces(), 1)))).toEqual({
			code: 'tool.rdf_graph_too_large',
			bound: 'namespaces',
		});
	});
});

// --- C. shorten ---------------------------------------------------------------

/**
 * THE RETIRED SCAN, verbatim in behaviour (the differential oracle): for each
 * map in order, the longest namespace covering the IRI — the first prefix in
 * entry order among equal ones.
 */
function oracleShorten(iri: string, maps: readonly XmlnsMap[]): string {
	for (const map of maps) {
		let best: [string, string] | null = null;
		for (const [prefix, ns] of Object.entries(map)) {
			const covers = prefix !== '' && ns !== '' && iri.startsWith(ns);
			if (covers && (best === null || ns.length > best[1].length)) best = [prefix, ns];
		}
		if (best !== null) return `${best[0]}:${iri.slice(best[1].length)}`;
	}
	return iri;
}

/** Deterministic PRNG (mulberry32) so a failure replays. */
function prng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** A short string over a 3-letter alphabet: namespaces drawn this way nest in each other often. */
function word(random: () => number, maxLength: number): string {
	const length = Math.floor(random() * maxLength);
	let out = '';
	for (let index = 0; index < length; index += 1) out += 'abc'[Math.floor(random() * 3)];
	return out;
}

function randomMap(random: () => number, size: number): Record<string, string> {
	const map: Record<string, string> = {};
	for (let index = 0; index < size; index += 1) {
		// a prefix drawn twice keeps its last value; namespaces often share a stem
		map[`p${Math.floor(random() * size)}`] = `h:${word(random, 7)}`;
	}
	return map;
}

function escapeAttr(text: string): string {
	return text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}

describe('C. shorten is an indexed lookup (RCY-050 / RCX-083)', () => {
	test('types() over K prefixes × K type IRIs is linear', () => {
		assertLinear(
			'rdf types over a namespace-heavy document',
			(n) => parseRdfGraph(namespaceHeavy(n, n), { maxNamespaces: Number.POSITIVE_INFINITY }),
			(graph) => graph.types('http://s/'),
			250,
			24_000,
		);
	});

	test('the indexed answer equals the retired scan (seeded nesting namespaces, caller + document + defaults)', () => {
		const random = prng(0x5eed);
		for (let round = 0; round < 60; round += 1) {
			const docMap = randomMap(random, 1 + Math.floor(random() * 40));
			const callerMap = Object.freeze(randomMap(random, Math.floor(random() * 12)));
			const decls = Object.entries(docMap)
				.filter(([, ns]) => ns !== '')
				.map(([prefix, ns]) => ` xmlns:${prefix}="${escapeAttr(ns)}"`)
				.join('');
			const graph = parseRdfGraph(`<rdf:RDF xmlns:rdf="${RDF}"${decls}/>`);
			const maps = [callerMap, graph.namespaces, RDF_DEFAULT_XMLNS];
			for (let probe = 0; probe < 80; probe += 1) {
				const iri = random() < 0.1 ? `${RDF}${word(random, 4)}` : `h:${word(random, 9)}`;
				expect(graph.shorten(iri, callerMap)).toBe(oracleShorten(iri, maps));
				expect(graph.shorten(iri)).toBe(oracleShorten(iri, [{}, ...maps.slice(1)]));
			}
		}
	});

	test('several prefixes of ONE namespace: the first declared wins, as before', () => {
		const graph = parseRdfGraph(
			`<rdf:RDF xmlns:rdf="${RDF}" xmlns:zz="http://n/" xmlns:aa="http://n/" xmlns:long="http://n/x/"/>`,
		);
		expect(graph.shorten('http://n/x/y')).toBe('long:y');
		expect(graph.shorten('http://n/q')).toBe('zz:q');
		expect(graph.shorten('http://n/')).toBe('zz:');
		expect(graph.shorten('http://elsewhere/')).toBe('http://elsewhere/');
		expect(graph.shorten(`${RDF}type`)).toBe('rdf:type');
	});
});
