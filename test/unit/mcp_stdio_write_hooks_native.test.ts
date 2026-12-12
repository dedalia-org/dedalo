/**
 * THE STDIO MCP PROCESS HOLDS THE WRITE-SIDE HOOKS (RCY-239).
 *
 * `bun run src/ai/mcp/server.ts` is a process of its own. Its write tools reach
 * the record chokepoint, which fires the RAG save/delete seam, the media-ingest
 * seam and the diffusion delete propagation — module-level slots registered at
 * boot. Only `startServer` registered them, so in the stdio process every
 * `fireRagRecordEvent` returned silently: an edit or redaction made through the
 * MCP never queued a re-index and the old text stayed retrievable.
 *
 * Outcome: with every slot cleared, `prepareStdioMcp` (exactly what the entry
 * point runs before connecting the transport) fills all three registrations of
 * `registerWriteProcessHooks`: a record event AND a media-ingest event each land
 * a real `rag_index_queue` marker in the suite database, the media-index ops
 * are registered, and the native diffusion SQL-delete executor is handed to its
 * slot (observed at the registration door, which is stubbed so the executor
 * does not stay registered for later files — the slot has no reader).
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Glob } from 'bun';
import { prepareStdioMcp } from '../../src/ai/mcp/server.ts';
import { ensureRagQueueTable } from '../../src/ai/rag/queue.ts';
import { sql } from '../../src/core/db/postgres.ts';
import * as diffusionDelete from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import {
	getNativeMediaIndexOps,
	registerNativeMediaIndex,
	resetNativeMediaIndexForTests,
} from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import {
	fireMediaIngestEvent,
	registerMediaIngestHook,
} from '../../src/core/media/ingest/ingest_event.ts';
import {
	fireRagRecordEvent,
	registeredRagRecordHook,
	registerRagRecordHook,
} from '../../src/core/section_record/save_event.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { executeSqlDeleteTargets } from '../../src/diffusion/targets/mariadb/delete_record.ts';

/** The boot slots a RECORD or MEDIA write fires into: `prepareStdioMcp` must fill each (outcome leg below); the census at the end derives the boot slots and holds this list exact. */
const WRITE_SIDE = [
	'src/core/section_record/save_event.ts#registerRagRecordHook',
	'src/core/media/ingest/ingest_event.ts#registerMediaIngestHook',
	'src/core/diffusion_bridge/diffusion_delete.ts#registerNativeDiffusionSqlDelete',
	'src/core/diffusion_bridge/diffusion_delete.ts#registerNativeMediaIndex',
];

const SECTION = 'test3';
const RECORD = 946761;
const PRIOR_ENV = {
	rag: process.env.DEDALO_RAG_ENABLED,
	user: process.env.DEDALO_MCP_USER_ID,
};
const priorHook = registeredRagRecordHook();
const priorMediaIndex = getNativeMediaIndexOps();
const INGEST = {
	componentTipo: 'test99',
	sectionTipo: SECTION,
	sectionId: RECORD,
	model: 'component_image',
};

async function clearMarkers(): Promise<void> {
	await sql.unsafe('DELETE FROM rag_index_queue WHERE section_tipo = $1 AND section_id = $2', [
		SECTION,
		RECORD,
	]);
}

async function markers(): Promise<number> {
	const rows = (await sql.unsafe(
		'SELECT count(*)::int AS n FROM rag_index_queue WHERE section_tipo = $1 AND section_id = $2',
		[SECTION, RECORD],
	)) as Array<{ n: number }>;
	return rows[0]?.n ?? 0;
}

beforeAll(async () => {
	await assertTestDatabase('mcp_stdio_write_hooks_native');
	await ensureRagQueueTable();
	await sql.unsafe('DELETE FROM rag_index_queue WHERE section_tipo = $1 AND section_id = $2', [
		SECTION,
		RECORD,
	]);
	process.env.DEDALO_RAG_ENABLED = 'true';
	process.env.DEDALO_MCP_USER_ID = '-1';
	// A fresh process: no slot filled.
	registerRagRecordHook(null);
	registerMediaIngestHook(null);
	resetNativeMediaIndexForTests();
});

afterAll(async () => {
	await sql.unsafe('DELETE FROM rag_index_queue WHERE section_tipo = $1 AND section_id = $2', [
		SECTION,
		RECORD,
	]);
	registerRagRecordHook(priorHook);
	registerMediaIngestHook(null);
	resetNativeMediaIndexForTests();
	if (priorMediaIndex !== null) registerNativeMediaIndex(priorMediaIndex);
	for (const [key, value] of [
		['DEDALO_RAG_ENABLED', PRIOR_ENV.rag],
		['DEDALO_MCP_USER_ID', PRIOR_ENV.user],
	] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

describe('the stdio MCP process registers the write-side hooks (RCY-239)', () => {
	test('before: a cleared process drops a record event and a media-ingest event silently (the defect, made visible)', async () => {
		expect(registeredRagRecordHook()).toBeNull();
		await fireRagRecordEvent({ kind: 'index', sectionTipo: SECTION, sectionId: RECORD });
		await fireMediaIngestEvent(INGEST);
		expect(await markers()).toBe(0);
	});

	test('prepareStdioMcp fills every WRITE_SIDE slot (the derived census below names them)', async () => {
		const sqlDelete = spyOn(diffusionDelete, 'registerNativeDiffusionSqlDelete').mockImplementation(
			() => {},
		);
		const filled: Record<string, boolean> = {};
		try {
			const server = await prepareStdioMcp();
			expect(server).toBeDefined();
			// diffusion delete: the native executor reached its slot's door
			filled['src/core/diffusion_bridge/diffusion_delete.ts#registerNativeDiffusionSqlDelete'] =
				sqlDelete.mock.calls.length === 1 &&
				sqlDelete.mock.calls[0]?.[0] === executeSqlDeleteTargets;
		} finally {
			sqlDelete.mockRestore();
		}
		filled['src/core/diffusion_bridge/diffusion_delete.ts#registerNativeMediaIndex'] =
			getNativeMediaIndexOps() !== null;
		// RAG save/delete hook: a record event lands a marker
		await fireRagRecordEvent({ kind: 'index', sectionTipo: SECTION, sectionId: RECORD });
		filled['src/core/section_record/save_event.ts#registerRagRecordHook'] =
			registeredRagRecordHook() !== null && (await markers()) === 1;
		// RAG media-ingest hook: an upload event lands a marker of its own
		await clearMarkers();
		await fireMediaIngestEvent(INGEST);
		filled['src/core/media/ingest/ingest_event.ts#registerMediaIngestHook'] =
			(await markers()) === 1;
		expect(filled).toEqual(Object.fromEntries(WRITE_SIDE.map((key) => [key, true])));
	});
});

/**
 * THE CENSUS IS DERIVED FROM THE SLOTS, not from the names a boot file happens
 * to call. A SLOT is the RCY-239 shape: a module-level binding of `src/` that an
 * exported door fills from a non-primitive parameter — a `let` assigned from it,
 * or a module-level collection whose VALUE it becomes (`.set(k, p)`, `.add(p)`,
 * `.push(p)`). Its callers decide what it is:
 *
 * - every production call is at module scope (or inside a function that is
 *   itself only called at module scope): IMPORT-TIME — any process that loads
 *   the module holds it, nothing to boot;
 * - no production call: a test seam;
 * - otherwise a BOOT slot: something must call its door before the process
 *   needs it. Each boot slot is WRITE_SIDE (a record/media write fires into it,
 *   so the stdio list must fill it — proven by outcome above) or NOT_WRITE_SIDE
 *   with its reason. A boot slot in neither is RED: a new hook nobody decided
 *   about is the RCY-239 defect again, whichever file registers it.
 *
 * Identity is the slot (`file#door`), and callers are resolved through the
 * importer's own bindings (static, dynamic and aliased imports), never by a
 * bare name. The twin with `startServer` (until it calls
 * `registerWriteProcessHooks` — server-boot follow-up) is the same derivation:
 * both entries must REACH every write-side door through their import graph.
 */
describe('write-side slots, derived from their shape (RCY-239 census)', () => {
	const ROOT = join(import.meta.dir, '../..');
	/** Comments and string bodies blanked, offsets and line breaks kept. */
	const blank = (text: string) => text.replace(/[^\n]/g, ' ');
	const stripped = new Map<string, string>();
	const strip = (raw: string): string => {
		const hit = stripped.get(raw);
		if (hit !== undefined) return hit;
		const out = stripRaw(raw);
		stripped.set(raw, out);
		return out;
	};
	/**
	 * One left-to-right scan: a comment, a string, a template (its `${}` too) or a
	 * regex literal is blanked as a whole, so a brace inside one never moves the
	 * depth count. A `/` starts a regex only where an expression may start.
	 */
	const LEXEME =
		/\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|(?<=(?:^|[(,=:[!&|?{};+\-*%<>~^]|\breturn|\btypeof|\bcase|\byield|\bawait)\s*)\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/gm;
	const stripRaw = (raw: string) =>
		raw.replace(LEXEME, (match) =>
			match.startsWith('//') || match.startsWith('/*')
				? blank(match)
				: `${match[0]}${blank(match.slice(1, -1))}${match.at(-1)}`,
		);
	/** Raw sources (import specifiers are strings, so they are read from these). */
	const readSources = (): Map<string, string> => {
		const out = new Map<string, string>();
		for (const pattern of ['src/**/*.ts', 'tools/**/*.ts', 'scripts/**/*.ts'])
			for (const file of new Glob(pattern).scanSync(ROOT))
				if (!file.includes('node_modules') && !file.endsWith('.test.ts'))
					out.set(file, readFileSync(join(ROOT, file), 'utf8'));
		return out;
	};
	const PRIMITIVE =
		/^(?:string|number|boolean|bigint|symbol|null|undefined)(?:\s*\|\s*(?:string|number|boolean|bigint|symbol|null|undefined))*$/;

	type Slot = { key: string; file: string; door: string; binding: string };
	/** A call of `name`, explicit type arguments included (`createOntologyCache<K, V>()`). */
	const callOf = (name: string, flags = '') =>
		new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\s*(?:<[^;(){}]*?>\\s*)?\\(`, flags);
	type Site = { file: string; index: number; topLevel: boolean };

	const depthAt = (code: string, index: number) => {
		let depth = 0;
		for (let k = 0; k < index; k++) {
			if (code[k] === '{') depth++;
			else if (code[k] === '}') depth--;
		}
		return depth;
	};
	/** Body of the brace block that opens at or after `from` (exclusive end). */
	const blockEnd = (code: string, open: number) => {
		let depth = 0;
		for (let k = open; k < code.length; k++) {
			if (code[k] === '{') depth++;
			else if (code[k] === '}' && --depth === 0) return k + 1;
		}
		return code.length;
	};
	/** Named function declarations of a file, with their body ranges. */
	const functionsOf = (code: string) =>
		[...code.matchAll(/(?<![\w$.])function\s*\*?\s*([\w$]+)\s*(?:<[^>]*>)?\(/g)].map((m) => {
			let k = (m.index as number) + m[0].length;
			for (let depth = 1; k < code.length && depth > 0; k++) {
				if (code[k] === '(') depth++;
				else if (code[k] === ')') depth--;
			}
			const open = code.indexOf('{', k);
			return {
				name: m[1] as string,
				exported: /export\s+(?:async\s+)?$/.test(
					code.slice(Math.max(0, (m.index as number) - 30), m.index),
				),
				params: code.slice((m.index as number) + m[0].length, k - 1),
				start: open,
				end: blockEnd(code, open),
			};
		});

	/** importer → local name → { file, name } (static, dynamic, aliased). */
	const importMemo = new Map<string, Map<string, { file: string; name: string }>>();
	const importsOf = (file: string, raw: string) => {
		const memoKey = `${file}\u0000${raw.length}\u0000${raw}`;
		const hit = importMemo.get(memoKey);
		if (hit !== undefined) return hit;
		const out = new Map<string, { file: string; name: string }>();
		importMemo.set(memoKey, out);
		const resolve = (spec: string) =>
			spec.startsWith('.') ? join(file, '..', spec).replace(/\\/g, '/') : null;
		const bind = (clause: string, target: string | null) => {
			if (target === null) return;
			for (const part of clause.replace(/[{}]/g, '').split(',')) {
				const [name, alias] = part
					.replace(/\btype\b/g, '')
					.split(/\s+as\s+|\s*:\s*/)
					.map((x) => x.trim());
				if (name) out.set(alias || name, { file: target, name });
			}
		};
		for (const m of raw.matchAll(/import\s*(\{[^}]*\})\s*from\s*['"]([^'"]+)['"]/g))
			bind(m[1] as string, resolve(m[2] as string));
		for (const m of raw.matchAll(
			/const\s*(\{[^}]*\})\s*=\s*await\s+import\(\s*['"]([^'"]+)['"]\s*\)/g,
		))
			bind(m[1] as string, resolve(m[2] as string));
		return out;
	};

	const deriveSlots = (sources: Map<string, string>): Slot[] => {
		const slots: Slot[] = [];
		for (const [file, raw] of sources) {
			if (!file.startsWith('src/')) continue;
			const code = strip(raw);
			const lets = [...code.matchAll(/^let\s+([\w$]+)/gm)].map((m) => m[1] as string);
			const collections = [
				...code.matchAll(
					/^const\s+([\w$]+)\b[^=\n]*=\s*(?:new\s+(?:Map|Set|WeakMap|WeakSet)\b|\[)/gm,
				),
			].map((m) => m[1] as string);
			for (const fn of functionsOf(code)) {
				if (!fn.exported) continue;
				const params = [...fn.params.matchAll(/(?:^|,)\s*([\w$]+)\s*\??\s*:\s*([^,=]+)/g)]
					.filter((m) => !PRIMITIVE.test((m[2] as string).trim()))
					.map((m) => m[1] as string);
				const body = code.slice(fn.start, fn.end);
				for (const param of params) {
					for (const binding of lets)
						if (new RegExp(`(?<![\\w$.])${binding}\\s*=\\s*${param}\\b`).test(body))
							slots.push({ key: `${file}#${fn.name}`, file, door: fn.name, binding });
					for (const binding of collections)
						if (
							new RegExp(
								`(?<![\\w$.])${binding}\\.(?:set\\([^;]*,\\s*${param}\\s*\\)|(?:add|push)\\(\\s*${param}\\s*\\))`,
							).test(body)
						)
							slots.push({ key: `${file}#${fn.name}`, file, door: fn.name, binding });
				}
			}
		}
		return [...new Map(slots.map((slot) => [slot.key, slot])).values()];
	};

	/** Production call sites of `name` exported by `owner` (and its own file's calls). */
	const callSites = (sources: Map<string, string>, owner: string, name: string): Site[] => {
		const sites: Site[] = [];
		for (const [file, raw] of sources) {
			const locals =
				file === owner
					? [name]
					: [...importsOf(file, raw)]
							.filter(([, target]) => target.file === owner && target.name === name)
							.map(([local]) => local);
			if (locals.length === 0) continue;
			const code = strip(raw);
			for (const local of locals)
				for (const m of code.matchAll(callOf(local, 'g'))) {
					if (/function\s*\*?\s*$/.test(code.slice(Math.max(0, (m.index as number) - 30), m.index)))
						continue;
					sites.push({
						file,
						index: m.index as number,
						topLevel: depthAt(code, m.index as number) === 0,
					});
				}
		}
		return sites;
	};

	/**
	 * IMPORT-TIME when every production site is module scope, or inside a named
	 * function whose own sites are all import-time (a cache factory a module calls
	 * at load — followed through factories of factories, cycle-guarded).
	 */
	const importTime = (
		sources: Map<string, string>,
		owner: string,
		name: string,
		seen = new Set<string>(),
	): boolean => {
		const key = `${owner}#${name}`;
		if (seen.has(key)) return false; // a cycle is not a load-time path
		const sites = callSites(sources, owner, name);
		const onPath = new Set([...seen, key]);
		return (
			sites.length > 0 &&
			sites.every((site) => {
				if (site.topLevel) return true;
				const enclosing = functionsOf(strip(sources.get(site.file) as string))
					.filter((fn) => fn.start <= site.index && site.index < fn.end)
					.sort((a, b) => b.start - a.start)[0];
				return enclosing !== undefined && importTime(sources, site.file, enclosing.name, onPath);
			})
		);
	};
	const kindOf = (
		sources: Map<string, string>,
		slot: Slot,
	): 'import_time' | 'test_seam' | 'boot' => {
		if (callSites(sources, slot.file, slot.door).length === 0) return 'test_seam';
		return importTime(sources, slot.file, slot.door) ? 'import_time' : 'boot';
	};

	/**
	 * Does function `fn` of `file` REACH `door` of `owner`: its body calls the door
	 * (through the file's own binding of it), or calls a function — of the same
	 * file or imported — that reaches it. A call graph from the ENTRY function, so
	 * a helper that still names the door but is no longer called does not count.
	 */
	const reaches = (
		sources: Map<string, string>,
		file: string,
		fn: string,
		owner: string,
		door: string,
		seen = new Set<string>(),
	): boolean => {
		const key = `${file}#${fn}`;
		const raw = sources.get(file);
		if (seen.has(key) || raw === undefined) return false;
		seen.add(key);
		const code = strip(raw);
		const functions = functionsOf(code);
		const own = functions.find((f) => f.name === fn);
		if (own === undefined) return false;
		const body = code.slice(own.start, own.end);
		const imports = importsOf(file, raw);
		const doorNames =
			file === owner
				? [door]
				: [...imports].filter(([, t]) => t.file === owner && t.name === door).map(([l]) => l);
		if (doorNames.some((name) => callOf(name).test(body))) return true;
		for (const local of functions)
			if (local.name !== fn && callOf(local.name).test(body))
				if (reaches(sources, file, local.name, owner, door, seen)) return true;
		for (const [local, target] of imports)
			if (callOf(local).test(body))
				if (reaches(sources, target.file, target.name, owner, door, seen)) return true;
		return false;
	};

	/** Every OTHER boot slot, with why a write process without the web server does not need it. */
	const NOT_WRITE_SIDE: Record<string, string> = {
		'src/core/concepts/section_id.ts#registerSectionIdCoercionObserver':
			'a /api/v1/counters coercion counter (observability of the web server)',
		'src/core/update/restart.ts#registerGracefulShutdown':
			'web server process lifecycle (SIGTERM drain)',
		'src/core/api/counters.ts#registerOpsGauge':
			'observability gauges served at /api/v1/counters (web server only)',
		'src/core/api/activity.ts#registerActivityProvider':
			'the activity panel’s read-side providers (web server only)',
		'src/core/ontology/retired_property_notice.ts#divertRetiredPropertyNotices':
			'the installer diverts its own notice lines while it runs; a write needs no sink (console is the default)',
		'src/diffusion/targets/mediastore/pub_transitions.ts#registerPubTransitionSink':
			'LATENCY only: forwards a pub/ marker flip to copy-mode publication hosts; a process with no sink (a CLI, the stdio MCP) emits into nothing and the media_copy reconcile recomputes from ground truth (pub_transitions.ts header)',
		'src/core/reconcile/registry.ts#registerReconcile':
			'the maintenance reconcile catalog — every door that runs one calls registerAllReconciles itself',
	};

	const sources = readSources();
	const slots = deriveSlots(sources);
	const kinds = new Map(slots.map((slot) => [slot.key, kindOf(sources, slot)]));
	const boot = slots.filter((slot) => kinds.get(slot.key) === 'boot').map((slot) => slot.key);
	const unclassified = (bootKeys: string[]) =>
		bootKeys.filter((key) => !WRITE_SIDE.includes(key) && NOT_WRITE_SIDE[key] === undefined).sort();

	test('anti-vacuity: the derivation sees the slot shapes and partitions them', () => {
		const keys = slots.map((slot) => slot.key);
		for (const key of WRITE_SIDE) expect(keys).toContain(key);
		expect(slots.length).toBeGreaterThanOrEqual(15);
		const byKind = (kind: string) =>
			slots.filter((slot) => kinds.get(slot.key) === kind).map((slot) => slot.key);
		// controls of the partition: a module-scope listener family, a test-only seam
		expect(byKind('import_time')).toContain(
			'src/core/ontology/cache_invalidation.ts#registerOntologyCacheClearer',
		);
		expect(byKind('import_time')).toContain(
			'src/core/section_record/save_event.ts#registerSectionDataListener',
		);
		expect(byKind('test_seam')).toContain(
			'src/core/security/ssrf_guard.ts#setNat64DiscoveryForTests',
		);
	});

	test('every BOOT slot is classified; every classification is a live boot slot', () => {
		expect(unclassified(boot)).toEqual([]);
		for (const key of [...WRITE_SIDE, ...Object.keys(NOT_WRITE_SIDE)])
			expect({ key, boot: boot.includes(key) }).toEqual({ key, boot: true });
		for (const key of WRITE_SIDE) expect(NOT_WRITE_SIDE[key]).toBeUndefined();
	});

	test('both write processes REACH every write-side door (stdio list and its startServer twin)', () => {
		for (const [file, fn] of [
			['src/write_process_boot.ts', 'registerWriteProcessHooks'],
			['src/server.ts', 'startServer'],
		] as const)
			for (const key of WRITE_SIDE) {
				const [owner, door] = key.split('#') as [string, string];
				const entry = `${file}#${fn}`;
				expect({ entry, key, reached: reaches(sources, file, fn, owner, door) }).toEqual({
					entry,
					key,
					reached: true,
				});
			}
	});

	test('POSITIVE CONTROL: a new slot booted from inside a function is unclassified (value and collection shapes)', () => {
		const planted = new Map(sources);
		planted.set(
			'src/core/zz_planted_slot.ts',
			[
				'type Relay = (x: unknown) => void;',
				'let relay: Relay | null = null;',
				'const sinks: Relay[] = [];',
				'export function registerObserverRelay(next: Relay | null): void { relay = next; }',
				'export function addPlantedSink(sink: Relay): void { sinks.push(sink); }',
				'export function firePlanted(): void { relay?.(1); for (const s of sinks) s(1); }',
			].join('\n'),
		);
		planted.set(
			'src/zz_planted_boot.ts',
			[
				"import { registerObserverRelay as wire, addPlantedSink } from './core/zz_planted_slot.ts';",
				'export function bootPlanted(): void { wire(() => {}); addPlantedSink(() => {}); }',
			].join('\n'),
		);
		const plantedBoot = deriveSlots(planted)
			.filter((slot) => kindOf(planted, slot) === 'boot')
			.map((slot) => slot.key);
		expect(unclassified(plantedBoot)).toEqual([
			'src/core/zz_planted_slot.ts#addPlantedSink',
			'src/core/zz_planted_slot.ts#registerObserverRelay',
		]);
	});

	test('POSITIVE CONTROL: startServer losing one write-side registration is not reached', () => {
		const server = sources.get('src/server.ts') as string;
		expect(server).toMatch(/\binitRagHooks\(\);/);
		const planted = new Map(sources);
		planted.set('src/server.ts', server.replace(/\binitRagHooks\(\);/g, ''));
		expect(
			reaches(
				planted,
				'src/server.ts',
				'startServer',
				'src/core/section_record/save_event.ts',
				'registerRagRecordHook',
			),
		).toBe(false);
	});
});
