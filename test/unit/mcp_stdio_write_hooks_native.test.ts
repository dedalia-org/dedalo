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
 * to call (RCY-239; review fold of e23d00f8dc). A SLOT is a module-scope binding
 * of `src/` or `tools/` (let/const/var, exported or not, or a class) that an
 * EXPORTED callable — a function declaration, an arrow or function expression,
 * a static method, or a name exported through `export { a as b }` — fills from
 * a parameter that can hold something CALLABLE: the binding assigned (`=`,
 * `??=`, `||=`, `&&=`), a property or index of it assigned, or a value put into
 * it (`.set/.add/.push/.unshift/.splice(…)`), with the parameter anywhere in
 * the stored expression (`{ fn: h }` too). "Callable" is read from the
 * parameter's type, resolved through the file's own declarations and imports:
 * a function type, a method, a class, `typeof`, `any`/`unknown`, or a name the
 * derivation cannot resolve (a type parameter, a package type) counts; an
 * untyped parameter counts unless its default is a primitive literal. Data
 * state (a counter, a tile cache, boot facts) holds nothing to call and is not
 * a slot. Its REFERENCES decide what it is:
 *
 * - every reference is a CALL at module scope (not inside an arrow or a
 *   function of its statement), or inside a named callable whose own
 *   references all are: IMPORT-TIME — any process that loads the module holds
 *   it, nothing to boot;
 * - no production reference: a test seam;
 * - otherwise a BOOT slot — including a door passed as a VALUE (stored in a
 *   seam object, handed to a listener): when it runs, nobody knows. Each boot
 *   slot is WRITE_SIDE (a record/media write fires into it, so the stdio list
 *   must fill it — proven by outcome above) or NOT_WRITE_SIDE with its reason.
 *   A boot slot in neither is RED: a new hook nobody decided about is the
 *   RCY-239 defect again, whichever file registers it.
 *
 * Identity is the slot (`file#door`). References resolve through each file's
 * own bindings — named, aliased and dynamic imports, `import * as ns` members,
 * named and star re-exports — never by a bare name. The source is read by a
 * character lexer (comments, strings, nested template literals, regex literals)
 * that closes every file of the corpus at brace depth 0 (asserted).
 *
 * KNOWN LIMITS (stated, not hidden): the reading is textual — a store through
 * an alias of the binding (`const m = map; m.set(k, h)`) or a binding filled
 * by a callable that is not exported is not derived; REACH is a textual call
 * graph (a reference in a dead branch or an arrow nobody calls counts), which
 * the stdio entry backstops with the outcome leg and `startServer` does not,
 * until it calls `registerWriteProcessHooks` (C2, server-boot follow-up).
 */
const ROOT = join(import.meta.dir, '../..');
/** The corpus: every non-test module of the engine, its tools, scripts and installer. */
function readSources(): Map<string, string> {
	const out = new Map<string, string>();
	for (const pattern of ['src/**/*.ts', 'tools/**/*.ts', 'scripts/**/*.ts', 'install/**/*.ts'])
		for (const file of new Glob(pattern).scanSync(ROOT))
			if (!file.includes('node_modules') && !file.endsWith('.test.ts'))
				out.set(file, readFileSync(join(ROOT, file), 'utf8'));
	return out;
}

/**
 * Comments, string bodies, template text and regex bodies blanked (same length,
 * line breaks kept); the code inside `${}` stays code, nested templates included.
 */
function stripCode(raw: string): string {
	const out = raw.split('');
	const blankRange = (from: number, to: number) => {
		for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
	};
	// stack: 'b' = a brace opened in code, 't' = a `${` inside a template
	const stack: string[] = [];
	let last = ''; // last significant code token (char or word)
	const regexAfter =
		/^(?:[(,=:[!&|?{};+\-*%<>~^]|return|typeof|case|yield|await|in|of|delete|void|throw|new|else|do|)$/;
	let i = 0;
	const n = raw.length;
	const template = (from: number): number => {
		// from = index just after the opening backtick; returns index after the closing one,
		// or the index of `${` (code resumes, the caller pushes 't')
		let k = from;
		while (k < n) {
			const c = raw[k];
			if (c === '\\') {
				blankRange(k, k + 2);
				k += 2;
				continue;
			}
			if (c === '`') return k + 1;
			if (c === '$' && raw[k + 1] === '{') return -(k + 2) - 1; // encoded: code resumes at k+2
			if (c !== '\n') out[k] = ' ';
			k++;
		}
		return n;
	};
	const enterTemplate = (from: number) => {
		const r = template(from);
		if (r < 0) {
			stack.push('t');
			i = -(r + 1);
			last = '{';
		} else {
			i = r;
			last = 'x';
		}
	};
	while (i < n) {
		const c = raw[i] as string;
		const d = raw[i + 1];
		if (c === '/' && d === '/') {
			const end = raw.indexOf('\n', i);
			const stop = end === -1 ? n : end;
			blankRange(i, stop);
			i = stop;
			continue;
		}
		if (c === '/' && d === '*') {
			const end = raw.indexOf('*/', i + 2);
			const stop = end === -1 ? n : end + 2;
			blankRange(i, stop);
			i = stop;
			continue;
		}
		if (c === "'" || c === '"') {
			let k = i + 1;
			while (k < n && raw[k] !== c && raw[k] !== '\n') k += raw[k] === '\\' ? 2 : 1;
			blankRange(i + 1, Math.min(k, n));
			i = k + 1;
			last = 'x';
			continue;
		}
		if (c === '`') {
			enterTemplate(i + 1);
			continue;
		}
		if (c === '{') {
			stack.push('b');
			last = '{';
			i++;
			continue;
		}
		if (c === '}') {
			const top = stack.pop();
			if (top === 't') {
				enterTemplate(i + 1);
				continue;
			}
			last = '}';
			i++;
			continue;
		}
		if ((c === '/' && regexAfter.test(last === '}' ? '}' : last)) || (c === '/' && last === '}')) {
			// regex literal: to the closing slash outside a class
			let k = i + 1;
			let inClass = false;
			while (k < n && raw[k] !== '\n') {
				const r = raw[k];
				if (r === '\\') {
					k += 2;
					continue;
				}
				if (r === '[') inClass = true;
				else if (r === ']') inClass = false;
				else if (r === '/' && !inClass) break;
				k++;
			}
			if (k < n && raw[k] === '/') {
				blankRange(i + 1, k);
				i = k + 1;
				while (i < n && /[a-z]/.test(raw[i] as string)) i++;
				last = 'x';
				continue;
			}
		}
		if (/[\w$]/.test(c)) {
			let k = i;
			while (k < n && /[\w$]/.test(raw[k] as string)) k++;
			last = raw.slice(i, k);
			if (!/^(?:return|typeof|case|yield|await|in|of|delete|void|throw|new|else|do)$/.test(last))
				last = 'x';
			i = k;
			continue;
		}
		if (!/\s/.test(c)) last = c === ')' || c === ']' ? 'x' : c;
		i++;
	}
	return out.join('');
}

// ───────────────────────── structure of one file ─────────────────────────

type Callable = {
	name: string; // `fn`, or `Class.method` for a static method
	exportedAs: string[]; // the names other modules import it by
	params: string; // raw text of the parameter list
	start: number; // body start (the `{`, or the first char of an expression body)
	end: number; // exclusive
	staticOf?: string; // class name when a static method (`this` is the class)
	classStart?: number;
	classEnd?: number;
};
type FileInfo = {
	file: string;
	raw: string;
	code: string;
	depth: Int32Array; // brace depth BEFORE each index
	stmt: Int32Array; // start of the depth-0 statement holding each index
	bindings: Map<string, number>; // module-scope binding → declaration index
	callables: Callable[];
};

const matchClose = (code: string, open: number, o: string, c: string): number => {
	let depth = 0;
	for (let k = open; k < code.length; k++) {
		if (code[k] === o) depth++;
		else if (code[k] === c && --depth === 0) return k + 1;
	}
	return code.length;
};

/** After a parameter list's `)`: skip a return type, find the body. */
const bodyAfter = (code: string, close: number, arrow: boolean): { start: number; end: number } => {
	let k = close;
	let paren = 0;
	let angle = 0;
	for (; k < code.length; k++) {
		const ch = code[k];
		if (ch === '(' || ch === '[') paren++;
		else if (ch === ')' || ch === ']') paren--;
		else if (ch === '<') angle++;
		else if (ch === '>' && code[k - 1] !== '=') angle = Math.max(0, angle - 1);
		if (paren > 0 || angle > 0) continue;
		if (arrow && ch === '=' && code[k + 1] === '>') {
			k += 2;
			while (/\s/.test(code[k] ?? '')) k++;
			if (code[k] === '{') return { start: k, end: matchClose(code, k, '{', '}') };
			return { start: k, end: expressionEnd(code, k) };
		}
		if (ch === '{') {
			let p = k - 1;
			while (p > close && /\s/.test(code[p] as string)) p--;
			const prev = code[p];
			if (p > close && /[:|&<,]/.test(prev as string)) {
				k = matchClose(code, k, '{', '}') - 1; // a type literal: skip it
				continue;
			}
			if (arrow) continue; // `{` before `=>` is a type
			return { start: k, end: matchClose(code, k, '{', '}') };
		}
		if (ch === ';') break;
	}
	return { start: close, end: close };
};

/** An expression body ends at `;`/`,` of its own level, or where its level closes. */
const expressionEnd = (code: string, from: number): number => {
	let depth = 0;
	for (let k = from; k < code.length; k++) {
		const ch = code[k] as string;
		if ('([{'.includes(ch)) depth++;
		else if (')]}'.includes(ch)) {
			if (depth === 0) return k;
			depth--;
		} else if ((ch === ';' || ch === ',') && depth === 0) return k;
	}
	return code.length;
};

const infoMemo = new Map<string, FileInfo>();
function fileInfo(file: string, raw: string): FileInfo {
	const memoKey = `${file}\u0000${raw}`;
	const hit = infoMemo.get(memoKey);
	if (hit !== undefined) return hit;
	const code = stripCode(raw);
	const depth = new Int32Array(code.length + 1);
	const stmt = new Int32Array(code.length + 1);
	let d = 0;
	let p = 0;
	let start = 0;
	for (let k = 0; k < code.length; k++) {
		depth[k] = d;
		stmt[k] = start;
		const ch = code[k];
		if (ch === '{') d++;
		else if (ch === '}') {
			d--;
			if (d === 0 && p === 0) start = k + 1;
		} else if (ch === '(' || ch === '[') p++;
		else if (ch === ')' || ch === ']') p--;
		else if (ch === ';' && d === 0 && p === 0) start = k + 1;
	}
	depth[code.length] = d;
	stmt[code.length] = start;

	const bindings = new Map<string, number>();
	for (const m of code.matchAll(
		/(?<![\w$.])(?:export\s+)?(?:declare\s+)?(?:(?:let|const|var)|(?:abstract\s+)?class)\s+([\w$]+)/g,
	))
		if (depth[m.index as number] === 0) bindings.set(m[1] as string, m.index as number);

	// names exported through `export { a, b as c }` (no `from`)
	const listed = new Map<string, string[]>();
	for (const m of code.matchAll(/(?<![\w$.])export\s*(?:type\s*)?\{([^}]*)\}(?!\s*from)/g)) {
		if (/^export\s*type/.test(m[0])) continue;
		for (const part of (m[1] as string).split(',')) {
			const [local, alias] = part
				.replace(/^\s*type\s+/, '')
				.split(/\s+as\s+/)
				.map((x) => x.trim());
			if (!local) continue;
			listed.set(local, [...(listed.get(local) ?? []), alias || local]);
		}
	}

	const callables: Callable[] = [];
	const add = (
		name: string,
		exported: boolean,
		paramsOpen: number,
		arrow: boolean,
		extra: Partial<Callable> = {},
	) => {
		const close = matchClose(code, paramsOpen, '(', ')');
		const body = bodyAfter(code, close, arrow);
		callables.push({
			name,
			exportedAs: [...(exported ? [name] : []), ...(listed.get(name) ?? [])],
			params: code.slice(paramsOpen + 1, close - 1),
			start: body.start,
			end: body.end,
			...extra,
		});
	};
	// function declarations (any depth: an enclosing function of a call site)
	for (const m of code.matchAll(
		/(?<![\w$.])(export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([\w$]+)\s*(?:<[^(]*?>)?\s*\(/g,
	))
		add(
			m[2] as string,
			m[1] !== undefined && depth[m.index as number] === 0,
			(m.index as number) + m[0].length - 1,
			false,
		);
	// const/let/var NAME = (async) arrow | function expression
	for (const m of code.matchAll(
		/(?<![\w$.])(export\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=;]*?)?=\s*(?:async\s+)?(?:function\s*\*?\s*[\w$]*\s*(?:<[^(]*?>)?\s*(\()|(?:<[^(=]*?>\s*)?(\()|([\w$]+)\s*=>)/g,
	)) {
		const name = m[2] as string;
		const exported = m[1] !== undefined && depth[m.index as number] === 0;
		if (m[5] !== undefined) {
			// `x => body`: a single untyped parameter
			const arrowAt = (m.index as number) + m[0].length - 2;
			let k = arrowAt + 2;
			while (/\s/.test(code[k] ?? '')) k++;
			const end = code[k] === '{' ? matchClose(code, k, '{', '}') : expressionEnd(code, k);
			callables.push({
				name,
				exportedAs: [...(exported ? [name] : []), ...(listed.get(name) ?? [])],
				params: m[5],
				start: k,
				end,
			});
			continue;
		}
		const open = (m.index as number) + m[0].length - 1;
		const isFunction = m[3] !== undefined;
		if (!isFunction) {
			// `(…)` must be an arrow's parameter list, not a call / parenthesised value
			const close = matchClose(code, open, '(', ')');
			if (
				!/^\s*(?::[^;{]*?)?=>|^\s*:\s*[^;=]*?=>/.test(
					code.slice(close, close + 400).replace(/\{[^{}]*\}/g, 'T'),
				)
			)
				continue;
		}
		add(name, exported, open, !isFunction);
	}
	// static methods of module-scope classes
	for (const m of code.matchAll(
		/(?<![\w$.])(export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([\w$]+)[^{]*\{/g,
	)) {
		if (depth[m.index as number] !== 0) continue;
		const cls = m[2] as string;
		const open = (m.index as number) + m[0].length - 1;
		const classEnd = matchClose(code, open, '{', '}');
		const inner = code.slice(open, classEnd);
		for (const s of inner.matchAll(
			/(?<![\w$.])static\s+(?:async\s+)?\*?\s*([\w$]+)\s*(?:<[^(]*?>)?\s*\(/g,
		)) {
			const at = open + (s.index as number);
			if (depth[at] !== 1) continue;
			add(`${cls}.${s[1]}`, m[1] !== undefined || listed.has(cls), at + s[0].length - 1, false, {
				staticOf: cls,
				classStart: open,
				classEnd,
			});
		}
	}
	const info: FileInfo = { file, raw, code, depth, stmt, bindings, callables };
	infoMemo.set(memoKey, info);
	return info;
}

// ───────────────────────── imports, exports, references ─────────────────────────

type Target = { file: string; name: string };

const resolveSpec = (sources: Map<string, string>, from: string, spec: string): string | null => {
	if (!spec.startsWith('.')) return null;
	const base = join(from, '..', spec).replace(/\\/g, '/');
	for (const candidate of [base, `${base}.ts`, base.replace(/\.js$/, '.ts'), `${base}/index.ts`])
		if (sources.has(candidate)) return candidate;
	return null;
};

/** Where `name` exported by `file` is DEFINED (named and star re-exports followed). */
const exportMemo = new Map<string, Target | null>();
function definitionOf(
	sources: Map<string, string>,
	file: string,
	name: string,
	seen = new Set<string>(),
): Target | null {
	const key = `${file}#${name}`;
	if (exportMemo.has(key)) return exportMemo.get(key) as Target | null;
	if (seen.has(key)) return null;
	seen.add(key);
	const raw = sources.get(file);
	if (raw === undefined) return null;
	const info = fileInfo(file, raw);
	let out: Target | null = null;
	const own = info.callables.find((c) => c.exportedAs.includes(name));
	if (own !== undefined) out = { file, name: own.name };
	else if (
		new RegExp(
			`(?<![\\w$.])export\\s+(?:declare\\s+)?(?:let|const|var|(?:abstract\\s+)?class|type|interface|enum)\\s+${name.replace(/\$/g, '\\$')}\\b`,
		).test(info.code)
	)
		out = { file, name };
	else {
		for (const m of raw.matchAll(/export\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
			for (const part of (m[1] as string).split(',')) {
				const [inner, alias] = part
					.replace(/^\s*type\s+/, '')
					.split(/\s+as\s+/)
					.map((x) => x.trim());
				if ((alias || inner) === name && inner) {
					const target = resolveSpec(sources, file, m[2] as string);
					if (target !== null) out = definitionOf(sources, target, inner, seen);
				}
			}
			if (out !== null) break;
		}
		if (out === null)
			for (const m of raw.matchAll(/export\s*\*\s*from\s*['"]([^'"]+)['"]/g)) {
				const target = resolveSpec(sources, file, m[1] as string);
				if (target === null) continue;
				out = definitionOf(sources, target, name, seen);
				if (out !== null) break;
			}
	}
	exportMemo.set(key, out);
	return out;
}

type Imports = { named: Map<string, Target>; namespaces: Map<string, string> };
const importMemo = new Map<string, Imports>();
/** An importer's own bindings: named (aliased, dynamic) → definition; namespace → file. */
function importsOf(sources: Map<string, string>, file: string, raw: string): Imports {
	const memoKey = `${file}\u0000${raw}`;
	const hit = importMemo.get(memoKey);
	if (hit !== undefined) return hit;
	const named = new Map<string, Target>();
	const namespaces = new Map<string, string>();
	const bind = (clause: string, target: string | null) => {
		if (target === null) return;
		for (const part of clause.replace(/[{}]/g, '').split(',')) {
			const [name, alias] = part
				.replace(/^\s*type\s+/, '')
				.split(/\s+as\s+|\s*:\s*/)
				.map((x) => x.trim());
			if (!name) continue;
			const definition = definitionOf(sources, target, name);
			if (definition !== null) named.set(alias || name, definition);
		}
	};
	for (const m of raw.matchAll(
		/import\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?(\{[^}]*\})\s*from\s*['"]([^'"]+)['"]/g,
	))
		bind(m[1] as string, resolveSpec(sources, file, m[2] as string));
	for (const m of raw.matchAll(
		/(?:const|let)\s*(\{[^}]*\})\s*=\s*await\s+import\(\s*['"]([^'"]+)['"]\s*\)/g,
	))
		bind(m[1] as string, resolveSpec(sources, file, m[2] as string));
	for (const m of raw.matchAll(/import\s*\*\s*as\s+([\w$]+)\s+from\s*['"]([^'"]+)['"]/g)) {
		const target = resolveSpec(sources, file, m[2] as string);
		if (target !== null) namespaces.set(m[1] as string, target);
	}
	for (const m of raw.matchAll(
		/(?:const|let)\s+([\w$]+)\s*=\s*await\s+import\(\s*['"]([^'"]+)['"]\s*\)/g,
	)) {
		const target = resolveSpec(sources, file, m[2] as string);
		if (target !== null) namespaces.set(m[1] as string, target);
	}
	const out = { named, namespaces };
	importMemo.set(memoKey, out);
	return out;
}

type Site = { file: string; index: number; call: boolean };

/** `(`, `?.(` or explicit type arguments then `(` follow `from` (a CALL of what precedes). */
const callFollows = (code: string, from: number): boolean => {
	let k = from;
	while (/\s/.test(code[k] ?? '')) k++;
	if (code[k] === '<') {
		let depth = 0;
		let braces = 0;
		for (; k < code.length; k++) {
			const ch = code[k];
			if (ch === '<') depth++;
			else if (ch === '>' && code[k - 1] !== '=' && --depth === 0) break;
			else if (ch === '{') braces++;
			else if (ch === '}') braces--;
			else if (ch === ';' && braces === 0) return false;
		}
		k++;
		while (/\s/.test(code[k] ?? '')) k++;
	}
	if (code[k] === '?' && code[k + 1] === '.') k += 2;
	return code[k] === '(';
};
const esc = (s: string) => s.replace(/[$.]/g, (c) => `\\${c}`);

/** Index ranges of import/export clauses (their names are not references). */
const clauseRanges = (info: FileInfo): Array<[number, number]> =>
	[
		...info.raw.matchAll(
			/(?:^|;|\n)\s*(?:import\b[^;]*?\bfrom\s*['"][^'"]*['"]|export\s*(?:type\s*)?\{[^}]*\}(?:\s*from\s*['"][^'"]*['"])?|export\s*\*\s*from\s*['"][^'"]*['"])/g,
		),
	].map((m) => [m.index as number, (m.index as number) + m[0].length]);

/**
 * Every production reference to `name` defined in `owner`: a CALL, or a VALUE
 * reference (passed, stored, aliased — its later calls are unknown). Resolved
 * through each file's own bindings: named and dynamic imports (aliased),
 * namespace members (`ns.door`), re-exports. Declarations, import/export
 * clauses, object keys, member names of something else and `typeof` are not references.
 */
function referencesOf(sources: Map<string, string>, owner: string, name: string): Site[] {
	return [...sources.keys()].flatMap((file) => referencesIn(sources, file, owner, name));
}
function referencesIn(
	sources: Map<string, string>,
	file: string,
	owner: string,
	name: string,
): Site[] {
	const sites: Site[] = [];
	const [cls, member] = name.includes('.') ? (name.split('.') as [string, string]) : [null, name];
	{
		const raw = sources.get(file) as string;
		const info = fileInfo(file, raw);
		const { named, namespaces } = importsOf(sources, file, raw);
		const spellings: string[] = [];
		if (cls === null) {
			if (file === owner) spellings.push(esc(name));
			for (const [local, t] of named)
				if (t.file === owner && t.name === name) spellings.push(esc(local));
			for (const [ns, t] of namespaces)
				if (t === owner) spellings.push(`${esc(ns)}\\s*\\.\\s*${esc(name)}`);
		} else {
			if (file === owner) spellings.push(`${esc(cls)}\\s*\\.\\s*${esc(member)}`);
			for (const [local, t] of named)
				if (t.file === owner && t.name === cls)
					spellings.push(`${esc(local)}\\s*\\.\\s*${esc(member)}`);
			for (const [ns, t] of namespaces)
				if (t === owner)
					spellings.push(`${esc(ns)}\\s*\\.\\s*${esc(cls)}\\s*\\.\\s*${esc(member)}`);
		}
		if (spellings.length === 0) return sites;
		const clauses = clauseRanges(info);
		const pattern = new RegExp(`(?<![\\w$.])(?:${spellings.join('|')})(?![\\w$])`, 'g');
		for (const m of info.code.matchAll(pattern)) {
			const at = m.index as number;
			const after = info.code.slice(at + m[0].length, at + m[0].length + 200);
			const before = info.code.slice(Math.max(0, at - 40), at);
			if (clauses.some(([a, b]) => a <= at && at < b)) continue;
			if (/(?:function\s*\*?|(?:const|let|var|class)|typeof|static(?:\s+async)?)\s*$/.test(before))
				continue;
			if (/^\s*\??:(?!:)/.test(after) && /[{,]\s*$/.test(before)) continue; // object key / param annotation
			if (cls === null && file === owner) {
				// a method or property of the same name elsewhere is not this function
				if (
					/^\s*(?:<[^;(){}]*?>\s*)?\([^)]*\)\s*(?::[^{;]*)?\{/.test(after) &&
					/(?:^|[\s;{}])\s*$/.test(before) &&
					!/[=(,:?]\s*$/.test(before)
				) {
					// `name(…) {` at a class/object member position: a declaration
					if ((info.depth[at] ?? 0) > 0 && !/\bfunction\s*$/.test(before)) continue;
				}
			}
			const call = callFollows(info.code, at + m[0].length);
			sites.push({ file, index: at, call });
		}
	}
	return sites;
}

// ───────────────────────── slots ─────────────────────────

const PRIMITIVE =
	/^(?:string|number|boolean|bigint|symbol|null|undefined|true|false|'[^']*'|"[^"]*"|\d+)(?:\s*\|\s*(?:string|number|boolean|bigint|symbol|null|undefined|true|false|'[^']*'|"[^"]*"|\d+))*$/;

const splitTop = (text: string, sep: string): string[] => {
	const parts: string[] = [];
	let depth = 0;
	let from = 0;
	for (let k = 0; k < text.length; k++) {
		const ch = text[k] as string;
		if ('([{<'.includes(ch)) depth++;
		else if (')]}>'.includes(ch) && !(ch === '>' && text[k - 1] === '=')) depth--;
		else if (ch === sep && depth === 0) {
			parts.push(text.slice(from, k));
			from = k + 1;
		}
	}
	parts.push(text.slice(from));
	return parts;
};

/** The `=` of a parameter's default (not `=>`, `==`, `<=`…), at its own level; -1 when none. */
const defaultAt = (piece: string): number => {
	let depth = 0;
	for (let k = 0; k < piece.length; k++) {
		const ch = piece[k] as string;
		if ('([{<'.includes(ch)) depth++;
		else if (')]}'.includes(ch) || (ch === '>' && piece[k - 1] !== '=')) depth--;
		else if (
			ch === '=' &&
			depth === 0 &&
			!'=>'.includes(piece[k + 1] ?? '') &&
			!'=!<>'.includes(piece[k - 1] ?? '')
		)
			return k;
	}
	return -1;
};

/** Parameter names a door can store (every name a pattern binds; a param typed as a primitive stores no hook). */
const storableParams = (params: string, holdsCallable: (type: string) => boolean): string[] => {
	const names: string[] = [];
	for (const piece of splitTop(params, ',')) {
		const eq = defaultAt(piece);
		const head = eq === -1 ? piece : piece.slice(0, eq);
		const fallback = eq === -1 ? '' : piece.slice(eq + 1).trim();
		const [pattern = '', ...typed] = splitTop(head, ':');
		const type = typed.join(':').trim();
		if (type === '' && /^(?:-?\d[\d_.]*|'\s*'|"\s*"|true|false|null|undefined)$/.test(fallback))
			continue; // a primitive default
		if (type !== '' && (PRIMITIVE.test(type) || !holdsCallable(type))) continue;
		for (const m of pattern.matchAll(/[\w$]+/g)) if (m[0] !== 'this') names.push(m[0]);
	}
	return names;
};

/** Types that hold no callable by themselves (their arguments are judged on their own). */
const INERT_TYPES = new Set(
	'string number boolean bigint symbol null undefined void never object true false readonly keyof unique infer extends is asserts in out Array ReadonlyArray Record Partial Required Readonly Pick Omit Exclude Extract NonNullable Map ReadonlyMap Set ReadonlySet WeakMap WeakSet Iterable Date RegExp Uint8Array Uint16Array Uint32Array Int8Array Int16Array Int32Array Float32Array Float64Array ArrayBuffer SharedArrayBuffer Buffer Error URL Blob'.split(
		' ',
	),
);
const typeMemo = new Map<string, boolean>();
/**
 * Can a value of this type be CALLED, or carry something callable (a function
 * type, a method, a class instance, `typeof` a value, an unresolved name)?
 * Named types resolve through the file's own declarations and imports; an
 * unresolvable name (a type parameter, a package type) is assumed callable.
 */
function typeHoldsCallable(
	sources: Map<string, string>,
	file: string,
	type: string,
	seen = new Set<string>(),
): boolean {
	if (/=>|\bFunction\b|\bnew\s*\(|\btypeof\b|\bany\b|\bunknown\b/.test(type)) return true;
	if (/[\w$\]]\s*\??\s*(?:<[^<>]*>)?\s*\([^()]*\)\s*:/.test(type)) return true; // a method signature
	const raw = sources.get(file) as string;
	const info = fileInfo(file, raw);
	for (const m of type.matchAll(/(?<![\w$.'"])([A-Za-z_$][\w$]*)(?![\w$])(?!\s*\??:)/g)) {
		const name = m[1] as string;
		if (INERT_TYPES.has(name)) continue;
		const key = `${file}#${name}`;
		if (seen.has(key)) continue;
		seen.add(key);
		if (typeMemo.has(key)) {
			if (typeMemo.get(key)) return true;
			continue;
		}
		const verdict = namedTypeHoldsCallable(sources, info, name, seen);
		typeMemo.set(key, verdict);
		if (verdict) return true;
	}
	return false;
}
const namedTypeHoldsCallable = (
	sources: Map<string, string>,
	info: FileInfo,
	name: string,
	seen: Set<string>,
): boolean => {
	const decl = new RegExp(
		`(?<![\\w$.])(?:export\\s+)?(?:declare\\s+)?(type|interface|(?:abstract\\s+)?class|enum)\\s+${esc(name)}\\b`,
	).exec(info.code);
	if (decl !== null) {
		const kind = decl[1] as string;
		if (kind.endsWith('class')) return true;
		if (kind === 'enum') return false;
		const from = decl.index + decl[0].length;
		if (kind === 'interface') {
			const open = info.code.indexOf('{', from);
			return typeHoldsCallable(
				sources,
				info.file,
				info.code.slice(from, matchClose(info.code, open, '{', '}')),
				seen,
			);
		}
		const eq = info.code.indexOf('=', from);
		let end = eq + 1;
		for (let depth = 0; end < info.code.length; end++) {
			const ch = info.code[end] as string;
			if ('([{'.includes(ch)) depth++;
			else if (')]}'.includes(ch)) depth--;
			else if (ch === ';' && depth === 0) break;
		}
		// the type's own parameters (`type Box<T> = …`) are not unresolved names
		const own = (info.code.slice(from, eq).match(/[A-Za-z_$][\w$]*/g) ?? []).filter(
			(p) => !INERT_TYPES.has(p),
		);
		const body = own.reduce(
			(text, p) => text.replace(new RegExp(`(?<![\\w$.])${esc(p)}(?![\\w$])`, 'g'), 'string'),
			info.code.slice(eq + 1, end),
		);
		return typeHoldsCallable(sources, info.file, body, seen);
	}
	const imported = importsOf(sources, info.file, info.raw).named.get(name);
	if (imported !== undefined) {
		const key = `${imported.file}#${imported.name}`;
		if (imported.file === info.file && imported.name === name) return true;
		return typeHoldsCallable(
			sources,
			imported.file,
			imported.name,
			new Set([...seen].filter((k) => k !== key)),
		);
	}
	return true; // a type parameter or a package type: assume it can be called
};

type Slot = { key: string; file: string; door: string; binding: string; shape: string };

function deriveSlots(sources: Map<string, string>, roots = ['src/', 'tools/']): Slot[] {
	const slots = new Map<string, Slot>();
	for (const [file, raw] of sources) {
		if (!roots.some((root) => file.startsWith(root))) continue;
		const info = fileInfo(file, raw);
		if (info.bindings.size === 0) continue;
		for (const fn of info.callables) {
			if (fn.exportedAs.length === 0 || fn.end <= fn.start) continue;
			const params = storableParams(fn.params, (type) => typeHoldsCallable(sources, file, type));
			if (params.length === 0) continue;
			const body = info.code.slice(fn.start, fn.end);
			const holds = new RegExp(`(?<![\\w$.])(?:${params.map(esc).join('|')})(?![\\w$])`);
			const locals = new Set([
				...[...body.matchAll(/(?<![\w$.])(?:const|let|var)\s+([\w$]+)/g)].map(
					(m) => m[1] as string,
				),
				...params,
			]);
			const bases: Array<[string, string]> = [...info.bindings.keys()]
				.filter((b) => !locals.has(b))
				.map((b) => [b, esc(b)]);
			if (fn.staticOf !== undefined) bases.push([fn.staticOf, 'this']);
			for (const [binding, base] of bases) {
				const shapes: Array<[string, RegExp]> = [
					['assign', new RegExp(`(?<![\\w$.])${base}\\s*(?:=|\\?\\?=|\\|\\|=|&&=)(?![=>])`, 'g')],
					[
						'property',
						new RegExp(
							`(?<![\\w$.])${base}(?:\\??\\.[\\w$]+|\\[[^\\]]*\\])+\\s*(?:=|\\?\\?=|\\|\\|=|&&=)(?![=>])`,
							'g',
						),
					],
					[
						'collection',
						new RegExp(
							`(?<![\\w$.])${base}(?:\\??\\.[\\w$]+|\\[[^\\]]*\\])*\\??\\.(?:set|add|push|unshift|splice)\\s*\\(`,
							'g',
						),
					],
				];
				for (const [shape, re] of shapes)
					for (const m of body.matchAll(re)) {
						const from = (m.index as number) + m[0].length;
						const rhs =
							shape === 'collection'
								? body.slice(from, matchClose(body, from - 1, '(', ')') - 1)
								: body.slice(from, expressionEnd(body, from));
						if (!holds.test(rhs)) continue;
						for (const door of fn.exportedAs) {
							const key = `${file}#${door}`;
							if (!slots.has(key)) slots.set(key, { key, file, door, binding, shape });
						}
					}
			}
		}
	}
	return [...slots.values()];
}

// ───────────────────────── kinds ─────────────────────────

/** A reference at module scope that is not inside a function of its statement. */
const atLoad = (info: FileInfo, index: number): boolean =>
	info.depth[index] === 0 &&
	!/=>|(?<![\w$.])function\b/.test(info.code.slice(info.stmt[index], index));

/** The innermost NAMED callable whose body holds `index`. */
const enclosingOf = (info: FileInfo, index: number): Callable | undefined =>
	info.callables
		.filter((fn) => fn.start <= index && index < fn.end)
		.sort((a, b) => b.start - a.start)[0];

function importTime(
	sources: Map<string, string>,
	owner: string,
	name: string,
	path = new Set<string>(),
): boolean {
	const key = `${owner}#${name}`;
	if (path.has(key)) return false;
	const sites = referencesOf(sources, owner, name);
	const onPath = new Set([...path, key]);
	return (
		sites.length > 0 &&
		sites.every((site) => {
			if (!site.call) return false; // a value reference: called when, nobody knows
			const info = fileInfo(site.file, sources.get(site.file) as string);
			if (atLoad(info, site.index)) return true;
			const enclosing = enclosingOf(info, site.index);
			// a static method's caller is `Class.method`
			return enclosing !== undefined && importTime(sources, site.file, enclosing.name, onPath);
		})
	);
}

type Kind = 'import_time' | 'test_seam' | 'boot';
function kindOf(sources: Map<string, string>, slot: Slot): Kind {
	const callableName =
		fileInfo(slot.file, sources.get(slot.file) as string).callables.find((c) =>
			c.exportedAs.includes(slot.door),
		)?.name ?? slot.door;
	if (referencesOf(sources, slot.file, callableName).length === 0) return 'test_seam';
	return importTime(sources, slot.file, callableName) ? 'import_time' : 'boot';
}

// ───────────────────────── reach ─────────────────────────

/** The callable a module exports under `exported` (its local name may differ). */
const callableOf = (sources: Map<string, string>, file: string, exported: string): string =>
	fileInfo(file, sources.get(file) as string).callables.find((c) => c.exportedAs.includes(exported))
		?.name ?? exported;

/**
 * Does callable `fn` of `file` REACH `door` of `owner`: its body references the
 * door (through the file's own bindings: named, aliased, dynamic, namespace,
 * re-exported), or references a callable — of the same file or imported — that
 * reaches it. A call graph from the ENTRY function, so a helper that still names
 * the door but is no longer used does not count. TEXTUAL: a reference in a dead
 * branch or an arrow nobody calls counts (the stdio entry is backstopped by the
 * outcome leg; `startServer` is not, until it calls `registerWriteProcessHooks`).
 */
function reaches(
	sources: Map<string, string>,
	file: string,
	fn: string,
	owner: string,
	door: string,
	seen = new Set<string>(),
): boolean {
	const key = `${file}#${fn}`;
	const raw = sources.get(file);
	if (seen.has(key) || raw === undefined) return false;
	seen.add(key);
	const info = fileInfo(file, raw);
	const own = info.callables.find((c) => c.name === fn);
	if (own === undefined) return false;
	const inBody = (index: number) => own.start <= index && index < own.end;
	if (referencesIn(sources, file, owner, door).some((site) => inBody(site.index))) return true;
	const body = info.code.slice(own.start, own.end);
	const named = (spelling: string) => new RegExp(`(?<![\\w$.])${spelling}(?![\\w$])`).test(body);
	for (const local of info.callables)
		if (local.name !== fn && named(esc(local.name).replace(/\\\./, '\\s*\\.\\s*')))
			if (reaches(sources, file, local.name, owner, door, seen)) return true;
	const { named: imports, namespaces } = importsOf(sources, file, raw);
	for (const [local, target] of imports)
		if (named(esc(local))) {
			const callable = callableOf(sources, target.file, target.name);
			if (reaches(sources, target.file, callable, owner, door, seen)) return true;
			// a class imported whole: its static methods
			for (const c of fileInfo(target.file, sources.get(target.file) as string).callables)
				if (
					c.staticOf === target.name &&
					named(`${esc(local)}\\s*\\.\\s*${esc(c.name.split('.')[1] as string)}`)
				)
					if (reaches(sources, target.file, c.name, owner, door, seen)) return true;
		}
	for (const [ns, target] of namespaces)
		for (const m of body.matchAll(new RegExp(`(?<![\\w$.])${esc(ns)}\\s*\\.\\s*([\\w$]+)`, 'g'))) {
			const definition = definitionOf(sources, target, m[1] as string);
			if (definition === null) continue;
			const callable = callableOf(sources, definition.file, definition.name);
			if (reaches(sources, definition.file, callable, owner, door, seen)) return true;
		}
	return false;
}

describe('write-side slots, derived from their shape (RCY-239 census)', () => {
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
			'LATENCY only: forwards a pub/ marker flip to copy-mode publication hosts; a process with no sink (a CLI, the stdio MCP) emits into nothing and the media_copy reconcile recomputes from ground truth (pub_transitions.ts header) — but only where the reconcile scheduler runs (DEDALO_RECONCILE_SCHEDULER_ENABLED): with it off, an unpublish made through the stdio MCP stays on a copy-mode host until a reconcile is run by hand (server.ts warns at boot)',
		'src/core/reconcile/registry.ts#registerReconcile':
			'the maintenance reconcile catalog — every door that runs one calls registerAllReconciles itself',
		'src/core/update/boot_state.ts#refreshLegacyPasswordNotice':
			'the boot’s legacy-password counter, re-run by /health’s recount (web server only); a record write never reads it',
	};

	const sources = readSources();
	const slots = deriveSlots(sources);
	const kinds = new Map(slots.map((slot) => [slot.key, kindOf(sources, slot)]));
	const boot = slots.filter((slot) => kinds.get(slot.key) === 'boot').map((slot) => slot.key);
	const unclassified = (bootKeys: string[]) =>
		bootKeys.filter((key) => !WRITE_SIDE.includes(key) && NOT_WRITE_SIDE[key] === undefined).sort();

	test('anti-vacuity: the lexer closes every file, the derivation sees the slot shapes and partitions them', () => {
		expect(sources.size).toBeGreaterThanOrEqual(1000);
		const unbalanced = [...sources]
			.filter(([file, raw]) => {
				const info = fileInfo(file, raw);
				return info.code.length !== raw.length || info.depth[raw.length] !== 0;
			})
			.map(([file]) => file);
		expect(unbalanced).toEqual([]);
		const keys = slots.map((slot) => slot.key);
		for (const key of WRITE_SIDE) expect(keys).toContain(key);
		expect(slots.length).toBeGreaterThanOrEqual(15);
		const byKind = (kind: string) =>
			slots.filter((slot) => kinds.get(slot.key) === kind).map((slot) => slot.key);
		// controls of the partition: a module-scope listener family (one called
		// inside a cache factory the modules call at load), a test-only seam
		expect(byKind('import_time')).toContain(
			'src/core/ontology/cache_invalidation.ts#registerOntologyCacheClearer',
		);
		expect(byKind('import_time')).toContain(
			'src/core/section_record/save_event.ts#registerSectionDataListener',
		);
		expect(byKind('test_seam')).toContain(
			'src/core/install/dev_trust.ts#useScratchTrustEnvironment',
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
				const reached = reaches(sources, file, fn, owner, callableOf(sources, owner, door));
				expect({ entry, key, reached }).toEqual({ entry, key, reached: true });
			}
	});

	test('POSITIVE CONTROL: every shape of a new boot slot is unclassified; data state and a load-time call are not', () => {
		const planted = new Map(sources);
		planted.set(
			'src/core/zz_planted_slot.ts',
			[
				'type Relay = (x: unknown) => void;',
				'type Row = { readonly id: number; readonly label: string };',
				'let relay: Relay | null = null;',
				'const sinks: Relay[] = [];',
				'export let exported: Relay | null = null;',
				'const hooks: { fn: Relay | null } = { fn: null };',
				'let once: Relay | undefined;',
				'const table = new Map<string, { fn: Relay }>();',
				'const rows = new Map<string, Row>();',
				'export function registerObserverRelay(next: Relay | null): void { relay = next; }',
				'export function addPlantedSink(sink: Relay): void { sinks.push(sink); }',
				'export const registerArrow = (next: Relay): { ok: true } => { relay = next; return { ok: true }; };',
				'export function setHookProp(next) { hooks.fn = next; }',
				'export function setOnce(next: Relay): void { once ??= next; }',
				'export function setExported({ fn }: { fn: Relay }): void { exported = fn; }',
				"function hiddenDoor(next: Relay): void { table.set('k', { fn: next }); }",
				'export { hiddenDoor as addTableEntry };',
				'export class PlantedRegistry { static hook: Relay | null = null; static register(next: Relay): void { this.hook = next; } }',
				'export function recordVerdictSink(next: Relay): void { relay = next; }',
				'export function registerNs(next: Relay): void { relay = next; }',
				'export function registerViaListener(next: Relay): void { relay = next; }',
				'export function registerReexported(next: Relay): void { relay = next; }',
				'export function registerAtLoad(next: Relay): void { relay = next; }',
				'export function rememberRow(key: string, row: Row, weight = 1): void { rows.set(key, row); }',
				'export function fire(): void { relay?.(1); for (const s of sinks) s(1); hooks.fn?.(1); once?.(1); exported?.(1); table.get(`k`)?.fn(1); PlantedRegistry.hook?.(1); }',
			].join('\n'),
		);
		planted.set(
			'src/core/zz_planted_index.ts',
			"export { registerReexported } from './zz_planted_slot.ts';",
		);
		planted.set(
			'src/zz_planted_boot.ts',
			[
				"import { registerObserverRelay as wire, addPlantedSink, registerArrow, setHookProp, setOnce, setExported, addTableEntry, PlantedRegistry, recordVerdictSink, registerViaListener, registerAtLoad, rememberRow } from './core/zz_planted_slot.ts';",
				"import * as P from './core/zz_planted_slot.ts';",
				"import { registerReexported } from './core/zz_planted_index.ts';",
				'export const seams = { record: recordVerdictSink };',
				"process.once('beforeExit', () => registerViaListener(() => {}));",
				'registerAtLoad(() => {});',
				'export function bootPlanted(): void { wire(() => {}); addPlantedSink(() => {}); registerArrow(() => {}); setHookProp(() => {}); setOnce(() => {}); setExported({ fn: () => {} }); addTableEntry(() => {}); PlantedRegistry.register(() => {}); P.registerNs(() => {}); registerReexported(() => {}); rememberRow(`k`, { id: 1, label: `x` }); }',
			].join('\n'),
		);
		planted.set(
			'tools/tool_zz/server/zz_slot.ts',
			[
				'type Relay = () => void;',
				'let toolRelay: Relay | null = null;',
				'export function registerToolRelay(next: Relay): void { toolRelay = next; }',
				'export function fireTool(): void { toolRelay?.(); }',
			].join('\n'),
		);
		planted.set(
			'tools/tool_zz/server/index.ts',
			[
				"import { registerToolRelay } from './zz_slot.ts';",
				'export function bootTool(): void { registerToolRelay(() => {}); }',
			].join('\n'),
		);
		const before = new Set(slots.map((slot) => slot.key));
		const fresh = deriveSlots(planted).filter((slot) => !before.has(slot.key));
		const freshBoot = fresh
			.filter((slot) => kindOf(planted, slot) === 'boot')
			.map((slot) => slot.key);
		const S = 'src/core/zz_planted_slot.ts#';
		expect(unclassified(freshBoot)).toEqual(
			[
				`${S}PlantedRegistry.register`, // class static, `this.hook = next`
				`${S}addPlantedSink`, // collection
				`${S}addTableEntry`, // `export { hiddenDoor as addTableEntry }`, `.set(k, { fn })`
				`${S}recordVerdictSink`, // passed as a VALUE at load
				`${S}registerArrow`, // arrow export with an object return type
				`${S}registerNs`, // called through `import * as P`
				`${S}registerObserverRelay`, // aliased import
				`${S}registerReexported`, // reached through a re-export
				`${S}registerViaListener`, // inside a module-scope arrow
				`${S}setExported`, // destructured parameter, `export let`
				`${S}setHookProp`, // untyped parameter, property store
				`${S}setOnce`, // `??=`
				'tools/tool_zz/server/zz_slot.ts#registerToolRelay', // tools/
			].sort(),
		);
		const freshKeys = fresh.map((slot) => slot.key);
		expect(freshKeys).not.toContain(`${S}rememberRow`); // data: holds nothing to call
		expect(kindOf(planted, fresh.find((slot) => slot.key === `${S}registerAtLoad`) as Slot)).toBe(
			'import_time',
		);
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
