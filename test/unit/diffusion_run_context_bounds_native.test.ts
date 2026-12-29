/**
 * RCD-35 review — every per-run collection of the publication RunContext
 * (src/diffusion/resolve/resolver.ts) is CLASSIFIED, and a record-keyed memo is
 * bounded. RCD-35 bounded the three computed-locator caches; termCache,
 * ancestorCache and rootHierarchyParentCache (keyed per distinct target record)
 * stayed plain never-evicted Maps, and nothing flagged the next one added.
 *
 * The rule this gate holds:
 *  - every Map / Set field of RunContext — optional, readonly, in a union, behind an
 *    alias or one interface down — has a posture here: an unclassified field is red
 *    (a new cache must say how it is bounded), a stale entry is red;
 *  - a RECORD-KEYED memo ('lru') is touched only through getBoundedRunMemo /
 *    setBoundedRunMemo (or a `.has(` probe) — a raw `.get(`/`.set(` is red;
 *  - the ONTOLOGY-keyed ones are bounded by the ontology/plan, not by the
 *    archive, and say so; the run STATE ones are not memos.
 * LocatorRunMemo fields are class-typed (a plain Map does not type-check
 * there) and covered by diffusion_locator_memo.test.ts.
 *
 * Honest limit: the source scan sees `ctx.<field>` spellings in src/diffusion;
 * an alias handed out of the context would escape it — the scan therefore also
 * refuses an 'lru' field appearing in any other position.
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import {
	getBoundedRunMemo,
	sectionLabelAtoms,
	setBoundedRunMemo,
	textLinkVerdictOf,
} from '../../src/diffusion/resolve/resolver.ts';
import { type AstNode, nameOf, walkAst } from '../helpers/ast_walk.ts';

const ROOT = join(import.meta.dir, '../..');
const RESOLVER = join(ROOT, 'src/diffusion/resolve/resolver.ts');

type Posture =
	| { kind: 'lru'; reason: string }
	| { kind: 'clear_at_limit'; reason: string }
	| { kind: 'ontology_keyed'; reason: string }
	| { kind: 'run_state'; reason: string };

const POSTURE: Record<string, Posture> = {
	sectionPlans: {
		kind: 'ontology_keyed',
		reason: 'built once from the plan: one entry per plan section',
	},
	planTables: { kind: 'ontology_keyed', reason: 'built once from the plan: section_tipo -> table' },
	sectionPublishableOverride: {
		kind: 'ontology_keyed',
		reason: 'built once from the plan sections',
	},
	preparedFields: { kind: 'ontology_keyed', reason: 'built once from the plan fields' },
	tableCache: {
		kind: 'lru',
		reason: 'section_tipo of any text mark an editor writes (RCY-063 link verdict) — RCZ-301',
	},
	publicationTipoCache: { kind: 'ontology_keyed', reason: 'section_tipo keyed' },
	parentTipoCache: { kind: 'ontology_keyed', reason: 'section_tipo keyed' },
	recordCache: {
		kind: 'clear_at_limit',
		reason: 'dropped whole above RECORD_CACHE_LIMIT (loadRecords)',
	},
	termCache: { kind: 'lru', reason: 'per distinct thesaurus target record' },
	ancestorCache: { kind: 'lru', reason: 'per distinct thesaurus target record' },
	rootHierarchyParentCache: { kind: 'lru', reason: 'per distinct record' },
	frontierTargetMemo: { kind: 'lru', reason: 'per distinct hop / link target record (RCY-242)' },
	relationIndexConfigCache: { kind: 'ontology_keyed', reason: 'hop tipo x owner section_tipo' },
	typologyElementCache: { kind: 'ontology_keyed', reason: 'section_tipo keyed' },
	sectionLabelCache: {
		kind: 'lru',
		reason: 'section_tipo of any stored locator, a tipo with no node included (RDA-1537)',
	},
	rewriterFns: { kind: 'ontology_keyed', reason: 'the fixed table of parser rewriters' },
	parserCtx: {
		kind: 'ontology_keyed',
		reason: 'its `periodWords`: one entry per publication lang',
	},
	foreignScenesSaid: {
		kind: 'ontology_keyed',
		reason: 'portal x linked section: a key needs a record loaded from a real section',
	},
	svgTagPathMemo: {
		kind: 'clear_at_limit',
		reason: 'its `paths` are dropped at SVG_TAG_MEMO_LIMIT (tag_html.ts)',
	},
	geoPairCache: { kind: 'ontology_keyed', reason: 'text_area tipo keyed' },
	infoItemsCache: { kind: 'lru', reason: 'per record x info component' },
	embeddedRdf: {
		kind: 'ontology_keyed',
		reason: 'one run view per RDF element the plan embeds',
	},
	rdfBaseMemo: {
		kind: 'ontology_keyed',
		reason: 'service type / base component+title keyed (rdf_graph.ts)',
	},
	usedRecords: {
		kind: 'run_state',
		reason: 'PHP is_used twin: the run must remember every emitted record (not a memo)',
	},
	frontier: { kind: 'run_state', reason: 'the work queue, drained level by level (not a memo)' },
};

const COLLECTION = /^(?:Readonly|Weak)?(?:Map|Set)$/;

/** Every interface and type alias declared in these sources, by name. */
function declaredTypes(sources: readonly string[]): Map<string, AstNode> {
	const types = new Map<string, AstNode>();
	for (const source of sources) {
		walkAst(
			parse(source, { sourceType: 'module', plugins: ['typescript'] }).program.body,
			[],
			(node) => {
				if (node.type === 'TSInterfaceDeclaration' || node.type === 'TSTypeAliasDeclaration') {
					types.set(nameOf(node.id), node);
				}
			},
		);
	}
	return types;
}

/** The members of an interface or an object type, by name. */
function membersOf(declared: AstNode | undefined): [string, unknown][] {
	const holder = (declared?.body ?? declared?.typeAnnotation) as AstNode | undefined;
	const members = (holder?.body ?? holder?.members ?? []) as AstNode[];
	return members
		.filter((member) => member.type === 'TSPropertySignature')
		.map((member) => [
			nameOf(member.key),
			(member.typeAnnotation as AstNode | undefined)?.typeAnnotation,
		]);
}

/** Is this type a collection: itself, in a union, behind an alias, or a direct member of its interface? */
function holdsCollection(type: unknown, types: Map<string, AstNode>, nested = false): boolean {
	const node = type as AstNode | undefined;
	if (node?.type === 'TSUnionType' || node?.type === 'TSIntersectionType') {
		return (node.types as unknown[]).some((part) => holdsCollection(part, types, nested));
	}
	if (node?.type !== 'TSTypeReference') return false;
	const name = nameOf(node.typeName);
	if (COLLECTION.test(name)) return true;
	const declared = types.get(name);
	if (declared?.type === 'TSTypeAliasDeclaration') {
		if (holdsCollection(declared.typeAnnotation, types, nested)) return true;
	}
	return !nested && membersOf(declared).some(([, member]) => holdsCollection(member, types, true));
}

function runContextCollectionFields(types: Map<string, AstNode>): string[] {
	return membersOf(types.get('RunContext'))
		.filter(([, type]) => holdsCollection(type, types))
		.map(([name]) => name);
}

function diffusionSources(dir = join(ROOT, 'src/diffusion')): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) out.push(...diffusionSources(path));
		else if (name.endsWith('.ts')) out.push(path);
	}
	return out;
}

describe('RunContext per-run collections (RCD-35 review)', () => {
	const source = readFileSync(RESOLVER, 'utf8');
	const fields = runContextCollectionFields(
		declaredTypes(
			[
				...diffusionSources(),
				join(ROOT, 'src/core/components/component_text_area/tag_html.ts'),
			].map((file) => readFileSync(file, 'utf8')),
		),
	);

	test('RDA-1537: a collection is seen in every spelling a field can take', () => {
		const planted = declaredTypes([
			`interface RunContext {
				plain: Map<string, string>;
				optional?: Set<string>;
				readonly fixed: ReadonlyMap<string, string>;
				readonly weak?: WeakSet<object>;
				maybe: Map<string, string> | undefined;
				aliased: Alias;
				holder: Holder;
				list: string[];
				bounded: LocatorRunMemo<string>;
			}
			type Alias = ReadonlySet<string>;
			interface Holder { readonly paths: Map<string, string>; }`,
		]);
		expect(runContextCollectionFields(planted)).toEqual([
			'plain',
			'optional',
			'fixed',
			'weak',
			'maybe',
			'aliased',
			'holder',
		]);
	});

	test('A: every Map/Set field is classified, no stale classification', () => {
		expect(fields.length).toBeGreaterThanOrEqual(15);
		expect(fields.filter((field) => POSTURE[field] === undefined)).toEqual([]);
		expect(Object.keys(POSTURE).filter((field) => !fields.includes(field))).toEqual([]);
	});

	test('B: an lru field is read and written only through the bounded doors', () => {
		const lru = Object.entries(POSTURE)
			.filter(([, posture]) => posture.kind === 'lru')
			.map(([field]) => field);
		expect(lru.length).toBeGreaterThanOrEqual(4);
		const offenders: string[] = [];
		const writes = new Map<string, number>(lru.map((field) => [field, 0]));
		for (const file of diffusionSources()) {
			const text = readFileSync(file, 'utf8');
			for (const field of lru) {
				for (const match of text.matchAll(
					new RegExp(`(\\S{0,20})ctx\\.${field}\\b(\\S{0,6})`, 'g'),
				)) {
					const before = match[1] ?? '';
					const after = match[2] ?? '';
					if (before.endsWith('setBoundedRunMemo(')) {
						writes.set(field, (writes.get(field) ?? 0) + 1);
						continue;
					}
					if (before.endsWith('getBoundedRunMemo(') || after.startsWith('.has(')) continue;
					offenders.push(`${file.slice(ROOT.length + 1)}: ${match[0]}`);
				}
			}
		}
		expect(offenders).toEqual([]);
		// Non-vacuity: each lru field is actually written through the bounded door.
		for (const field of lru) expect(writes.get(field) ?? 0).toBeGreaterThanOrEqual(1);
	});

	test('C: clear_at_limit field keeps its clear', () => {
		expect(source).toContain(
			'if (ctx.recordCache.size > RECORD_CACHE_LIMIT) ctx.recordCache.clear();',
		);
	});

	test('E (RCZ-301): N distinct invented text-mark section_tipos keep tableCache within the run bound', async () => {
		const LIMIT = 25;
		const ctx = {
			plan: { langPolicy: { langs: ['lg-eng'] }, sections: [] },
			options: {},
			frontierTargetMemo: new Map(),
			sectionPublishableOverride: new Map(),
			publicationTipoCache: new Map(),
			recordCache: new Map(),
			tableCache: new Map<string, string | null>(),
			cacheLimit: LIMIT,
		};
		const verdict = textLinkVerdictOf(ctx as never);
		for (let i = 0; i < LIMIT * 4; i++) {
			// a dangling address is legal: the link is dropped (fail closed), the memo stays bounded
			expect(await verdict(`zzrunctx301_invented_${i}`, 1)).toBe(false);
		}
		expect(ctx.tableCache.size).toBe(LIMIT); // floor + bound: it filled, it never grew past
		expect(ctx.tableCache.has(`zzrunctx301_invented_${LIMIT * 4 - 1}`)).toBe(true);
	});

	test('RDA-1537: links to sections that do not exist keep sectionLabelCache within the run bound', async () => {
		const LIMIT = 5;
		const ctx = { sectionLabelCache: new Map(), cacheLimit: LIMIT };
		const links = Array.from({ length: LIMIT * 4 }, (_, i) => ({
			sectionTipo: `zzrunctx1537_invented_${i}`,
			sectionId: 1,
		}));
		// beside them, a section that has a name: it publishes, they add nothing
		const atoms = await sectionLabelAtoms(
			ctx,
			[...links, { sectionTipo: 'test3', sectionId: 1 }] as never,
			'test3',
			undefined,
		);
		expect(atoms.length).toBeGreaterThan(0);
		const named = ctx.sectionLabelCache.get('test3') as Record<string, string>;
		expect(atoms.map((atom) => (atom as { value?: unknown }).value)).toEqual(Object.values(named));
		expect(ctx.sectionLabelCache.size).toBe(LIMIT);
	});

	test('D: the bounded door holds its limit and keeps a stored undefined/null as a hit', () => {
		const map = new Map<string, number | null | undefined>();
		for (let i = 0; i < 100; i++) setBoundedRunMemo(map, `test3_${i}`, i, 10);
		expect(map.size).toBe(10);
		expect(getBoundedRunMemo(map, 'test3_0')).toBeUndefined();
		expect(getBoundedRunMemo(map, 'test3_99')).toBe(99);
		setBoundedRunMemo(map, 'none', null, 10);
		expect(getBoundedRunMemo(map, 'none')).toBeNull();
		setBoundedRunMemo(map, 'absent_term', undefined, 10);
		expect(map.has('absent_term')).toBe(true);
	});
});
