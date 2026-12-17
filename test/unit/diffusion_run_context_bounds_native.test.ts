/**
 * RCD-35 review — every per-run collection of the publication RunContext
 * (src/diffusion/resolve/resolver.ts) is CLASSIFIED, and a record-keyed memo is
 * bounded. RCD-35 bounded the three computed-locator caches; termCache,
 * ancestorCache and rootHierarchyParentCache (keyed per distinct target record)
 * stayed plain never-evicted Maps, and nothing flagged the next one added.
 *
 * The rule this gate holds:
 *  - every `Map<` / `Set<` field of RunContext has a posture here — an
 *    unclassified field is red (a new cache must say how it is bounded), a stale
 *    entry is red;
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
import {
	getBoundedRunMemo,
	setBoundedRunMemo,
	textLinkVerdictOf,
} from '../../src/diffusion/resolve/resolver.ts';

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
	sectionLabelCache: { kind: 'ontology_keyed', reason: 'section_tipo keyed' },
	geoPairCache: { kind: 'ontology_keyed', reason: 'text_area tipo keyed' },
	infoItemsCache: { kind: 'lru', reason: 'per record x info component' },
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

function runContextCollectionFields(source: string): string[] {
	const start = source.indexOf('export interface RunContext {');
	expect(start).toBeGreaterThan(-1);
	const end = source.indexOf('\n}\n', start);
	const body = source.slice(start, end);
	const fields: string[] = [];
	for (const match of body.matchAll(/^\t([A-Za-z]+): (?:Map|Set|WeakMap)</gm)) {
		if (match[1] !== undefined) fields.push(match[1]);
	}
	return fields;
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
	const fields = runContextCollectionFields(source);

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
