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
 * point runs before connecting the transport) fills every registration of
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
import { cacheChannelState, sql, stopCacheChannel } from '../../src/core/db/postgres.ts';
import {
	cancelAccountRuns,
	registerAccountRunCanceller,
} from '../../src/core/diffusion_bridge/account_runs.ts';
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
import {
	registerAccountWorkStopper,
	stopAccountToolWork,
} from '../../src/core/tools/account_work.ts';
import * as toolLoader from '../../src/core/tools/loader.ts';
import * as ownedRunsFacade from '../../src/diffusion/api/owned_runs.ts';
import { executeSqlDeleteTargets } from '../../src/diffusion/targets/mariadb/delete_record.ts';

/** The boot slots a RECORD or MEDIA write fires into: `prepareStdioMcp` must fill each (outcome leg below); the census at the end derives the boot slots and holds this list exact. */
const WRITE_SIDE = [
	'src/core/section_record/save_event.ts#registerRagRecordHook',
	'src/core/media/ingest/ingest_event.ts#registerMediaIngestHook',
	'src/core/diffusion_bridge/diffusion_delete.ts#registerNativeDiffusionSqlDelete',
	'src/core/diffusion_bridge/diffusion_delete.ts#registerNativeMediaIndex',
	'src/core/diffusion_bridge/account_runs.ts#registerAccountRunCanceller',
	'src/core/tools/account_work.ts#registerAccountWorkStopper',
	'src/core/db/cache_channel.ts#startCacheChannel',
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
	await stopCacheChannel();
	await sql.unsafe('DELETE FROM rag_index_queue WHERE section_tipo = $1 AND section_id = $2', [
		SECTION,
		RECORD,
	]);
	registerAccountRunCanceller(null);
	registerAccountWorkStopper(null);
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
		// a revoked account's publication runs: the slot answers through the queue itself
		const ownedRuns = spyOn(ownedRunsFacade, 'cancelRunsOfOwner').mockResolvedValue(7);
		filled['src/core/diffusion_bridge/account_runs.ts#registerAccountRunCanceller'] =
			(await cancelAccountRuns(RECORD)) === 7;
		ownedRuns.mockRestore();
		// what it left running in a tool's own service: the slot asks the loaded tools
		const toolWork = spyOn(toolLoader, 'stopToolWorkOfAccount').mockResolvedValue(3);
		filled['src/core/tools/account_work.ts#registerAccountWorkStopper'] =
			(await stopAccountToolWork(RECORD)) === 3;
		toolWork.mockRestore();
		// RAG save/delete hook: a record event lands a marker
		await fireRagRecordEvent({ kind: 'index', sectionTipo: SECTION, sectionId: RECORD });
		filled['src/core/section_record/save_event.ts#registerRagRecordHook'] =
			registeredRagRecordHook() !== null && (await markers()) === 1;
		// RAG media-ingest hook: an upload event lands a marker of its own
		await clearMarkers();
		await fireMediaIngestEvent(INGEST);
		filled['src/core/media/ingest/ingest_event.ts#registerMediaIngestHook'] =
			(await markers()) === 1;
		// the other processes' cache notices: this process listens (cache_channel_native measures it)
		filled['src/core/db/cache_channel.ts#startCacheChannel'] = cacheChannelState() !== 'off';
		expect(filled).toEqual(Object.fromEntries(WRITE_SIDE.map((key) => [key, true])));
	});
});

/**
 * THE CENSUS IS DERIVED FROM THE SLOTS, not from the names a boot file happens
 * to call (RCY-239; review folds of e23d00f8dc). A SLOT is a module-scope
 * binding of `src/` or `tools/` (every declarator of a let/const/var, exported
 * or not, or a class) that an EXPORTED callable fills — a function declaration
 * (`export default` too), an arrow or function expression, a static method, a
 * method of a module-scope object literal or of a class singleton
 * (`new C<…>()`, `Object.freeze(new C())`, `export default new C()`, the class
 * declared here or imported; `this` = the binding; private methods are no
 * door), or a name exported through `export { a as b }` — from a value that
 * can hold something CALLABLE: a parameter, or a local that carries one
 * (`const guarded = (x) => next(x)`, `function guarded(x) { next(x) }`,
 * `for (const h of hooks)`, `const { onSave } = opts` — the value itself, not a
 * member of it, not a result computed by calling it). Filled = the binding
 * assigned (`=`, `??=`, `||=`, `&&=`), a property or index of it assigned, the
 * value handed to a storing method of it (`set` — the value, not the key —
 * `add/push/unshift/splice/on/once/addListener/subscribe/register/…`), or the
 * binding the target of `Object.assign`/`defineProperty`/`Reflect.set` — where
 * what is stored IS the held value, a spread of it, a wrapper around it, or a
 * member read off it whose declared type can hold a callable (unread = yes),
 * whole or as a field of a stored record (`set(id, meta.onTerminal)`,
 * `push({ fn: opts.onSave })`; `{ action: input.label }` with `label: string`
 * is data).
 * A door that hands the value to a callable of its own file that stores it
 * (an unexported helper, followed through helpers of helpers) fills it too.
 * "Callable" is read from the parameter's type, resolved through the file's own
 * declarations and imports: a function type, a method, a class, `typeof`,
 * `any`/`unknown`, or a name the derivation cannot resolve (a type parameter, a
 * package type) counts; an untyped parameter counts unless its default is a
 * primitive literal. Data state (a counter, a tile cache, boot facts) holds
 * nothing to call and is not a slot. Its REFERENCES decide what it is:
 *
 * - every reference is a CALL made at module load — at module scope, not inside
 *   an arrow or function of its statement and not behind a guard (`if (…)`,
 *   `&&`, `?`), or inside a named callable (not in a deferred arrow of it, not
 *   in a block a condition or loop opens, not after an early `return`/`throw`)
 *   whose own references all are — in a module that BOTH write processes load
 *   at start (the static import closure of `src/ai/mcp/server.ts` and of
 *   `src/server.ts`, its edges read by Bun's own transpiler with
 *   `trimUnusedImports`, so an import used only as a TYPE is no edge, exactly
 *   as Bun erases it at run time): IMPORT-TIME, nothing to boot. A load-time call in a module only one entry imports (a side-effect
 *   wiring module) fills the slot in that process alone — that is RCY-239
 *   itself, so it is NOT import-time;
 * - no production reference: a test seam;
 * - otherwise a BOOT slot — including a door passed as a VALUE (a seam object,
 *   a listener): when it runs, nobody knows. Each boot slot is WRITE_SIDE (a
 *   record/media write fires into it, so the stdio list must fill it — proven
 *   by outcome above), SELF_REGISTERED (every reference is a load-time call in
 *   some module, which registers its OWN state — checked mechanically, the
 *   ownership by the reason), or NOT_WRITE_SIDE with its reason. A boot slot in
 *   none is RED: a new hook nobody decided about is the RCY-239 defect again,
 *   whichever file registers it.
 *
 * Identity is the slot (`file#door`). References resolve through each file's
 * own bindings — named, default, aliased and dynamic imports (destructured,
 * `.then(({ door }) =>`), `import * as ns` members, named and star re-exports;
 * a file that dynamic-imports the owner in any other shape
 * (`(await import(spec)).door`) counts every `.door` it mentions — never by a
 * bare name. The source is read by a character lexer (comments, strings, nested
 * template literals, regex literals) that closes every file of the corpus at
 * brace depth 0 (asserted).
 *
 * KNOWN LIMITS (stated, not hidden): the reading is textual — a store through
 * an alias of the BINDING (`const m = map; m.set(k, h)`), through a storing
 * method outside the list above, through an object-literal setter
 * (`set onSave(h)`), or of a member read off a held value carried through a
 * local (`const f = opts.onSave`) is not derived, nor a store made by a helper
 * in another module; a member's type is read only from an inline object type
 * or an interface/type alias of the same file; a SELF_REGISTERED
 * family admits any new load-time caller (a wiring module that registers a
 * foreign hook through it passes); REACH is a
 * textual call graph (a reference in a dead branch or an arrow nobody calls
 * counts), which the stdio entry backstops with the outcome leg; `startServer`
 * reaches the doors THROUGH `registerWriteProcessHooks` (C2, 2026-12-13 — its
 * inline twins removed), proven by the positive control that drops a
 * registration from the one list.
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
	/** Set when the body lives in another module (a singleton of an imported class). */
	bodyFile?: string;
	/** An instance method of a module-scope class (`Class#method`): a door only through a singleton. */
	instanceOf?: string;
	privateMember?: boolean;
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
	/** `binding = new C()` whose class C is not declared in this file (resolved through imports later). */
	foreignSingletons: Array<{ binding: string; exported: boolean; cls: string }>;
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
		/(?<![\w$.])(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([\w$]+)/g,
	))
		if (depth[m.index as number] === 0) bindings.set(m[1] as string, m.index as number);
	// every declarator of a module-scope `let a = …, b = …;` statement
	for (const m of code.matchAll(/(?<![\w$.])(?:export\s+)?(?:declare\s+)?(?:let|const|var)\s+/g)) {
		const at = m.index as number;
		if (depth[at] !== 0) continue;
		const from = at + m[0].length;
		let end = from;
		for (let level = 0; end < code.length; end++) {
			const ch = code[end] as string;
			if ('([{'.includes(ch)) level++;
			else if (')]}'.includes(ch)) level--;
			else if (ch === ';' && level === 0) break;
		}
		for (const piece of splitTop(code.slice(from, end), ',')) {
			const name = /^\s*([\w$]+)/.exec(piece)?.[1];
			if (name !== undefined) bindings.set(name, at);
		}
	}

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
		/(?<![\w$.])(export\s+(default\s+)?)?(?:async\s+)?function\s*\*?\s*([\w$]+)\s*(?:<[^(]*?>)?\s*\(/g,
	)) {
		const exported = m[1] !== undefined && depth[m.index as number] === 0;
		add(m[3] as string, exported, (m.index as number) + m[0].length - 1, false);
		// `export default function f` is imported as `default`, never as `f`
		if (exported && m[2] !== undefined)
			(callables.at(-1) as Callable).exportedAs = [
				'default',
				...(listed.get(m[3] as string) ?? []),
			];
	}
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
		for (const s of inner.matchAll(
			/([{;}]\s*)((?:(?:public|private|protected|readonly|override|async)\s+)*)(?:\*\s*)?(#?[\w$]+)\s*(?:<[^(]*?>)?\s*\(/g,
		)) {
			const at = open + (s.index as number) + (s[1] as string).length;
			const name = s[3] as string;
			if (depth[at] !== 1 || /^(?:if|for|while|switch|catch|return|constructor|super)$/.test(name))
				continue;
			const paramsOpen = open + (s.index as number) + s[0].length - 1;
			const close2 = matchClose(code, paramsOpen, '(', ')');
			if (!/^\s*(?::[^;{]*?)?\{|^\s*:/.test(code.slice(close2, close2 + 200))) continue;
			add(`${cls}#${name}`, false, paramsOpen, false, {
				instanceOf: cls,
				privateMember: /\b(?:private|protected)\b/.test(s[2] as string) || name.startsWith('#'),
			});
		}
	}
	// methods of a module-scope object literal (`export const hooks = { register(h) {…}, set: (h) => … }`)
	// and of a class singleton (`export const registry = new Registry()`): `binding.method`, `this` = the binding
	const isArrowParams = (open: number) => {
		const close = matchClose(code, open, '(', ')');
		return /^\s*(?::[^;{]*?)?=>/.test(code.slice(close, close + 400).replace(/\{[^{}]*\}/g, 'T'));
	};
	const KEYWORDS =
		/^(?:if|for|while|switch|catch|return|function|constructor|super|new|typeof|await|get|set)$/;
	const foreignSingletons: FileInfo['foreignSingletons'] = [];
	for (const m of code.matchAll(
		/(?<![\w$.])(?:(export\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=;]*?)?=|(export\s+default))\s*(?:(\{)|(?:Object\s*\.\s*freeze\s*\(\s*)?new\s+([\w$]+)\s*(?:<[^;(]*?>\s*)?\()/g,
	)) {
		if (depth[m.index as number] !== 0) continue;
		const binding = m[3] !== undefined ? 'default' : (m[2] as string);
		const exported = m[1] !== undefined || m[3] !== undefined || listed.has(binding);
		let open: number;
		let close: number;
		if (m[4] !== undefined) {
			open = (m.index as number) + m[0].length - 1;
			close = matchClose(code, open, '{', '}');
		} else {
			const cls = new RegExp(`(?<![\\w$.])class\\s+${m[5]}\\b[^{]*\\{`).exec(code);
			if (cls === null || depth[cls.index] !== 0) {
				foreignSingletons.push({ binding, exported, cls: m[5] as string });
				continue;
			}
			open = cls.index + cls[0].length - 1;
			close = matchClose(code, open, '{', '}');
		}
		const inner = code.slice(open, close);
		const member = (name: string, paramsOpen: number, arrow: boolean) =>
			add(`${binding}.${name}`, exported, paramsOpen, arrow, { staticOf: binding });
		for (const s of inner.matchAll(
			/([{,;}]\s*)((?:(?:public|private|protected|readonly|override|async)\s+)*)(?:\*\s*)?(#?[\w$]+)\s*(?:<[^(]*?>)?\s*\(/g,
		)) {
			const at = open + (s.index as number) + (s[1] as string).length;
			const name = s[3] as string;
			if (depth[at] !== 1 || KEYWORDS.test(name) || /static\s*$/.test(code.slice(at - 10, at)))
				continue;
			const paramsOpen = open + (s.index as number) + s[0].length - 1;
			const close2 = matchClose(code, paramsOpen, '(', ')');
			if (!/^\s*(?::[^;{]*?)?\{|^\s*:/.test(code.slice(close2, close2 + 200))) continue; // a call, not a method
			member(name, paramsOpen, false);
			// a private method is no door: nothing outside the class can call it
			if (/\b(?:private|protected)\b/.test(s[2] as string) || name.startsWith('#'))
				(callables.at(-1) as Callable).exportedAs = [];
		}
		for (const s of inner.matchAll(
			/([{,;}]\s*)([\w$]+)\s*(?::|=(?!=))\s*(?:async\s+)?(?:function\s*\*?\s*[\w$]*\s*(\()|(\()|([\w$]+)\s*=>)/g,
		)) {
			const at = open + (s.index as number) + (s[1] as string).length;
			if (depth[at] !== 1) continue;
			const name = s[2] as string;
			const paramsOpen = open + (s.index as number) + s[0].length - 1;
			if (s[3] !== undefined) member(name, paramsOpen, false);
			else if (s[4] !== undefined && isArrowParams(paramsOpen)) member(name, paramsOpen, true);
			else if (s[5] !== undefined) {
				let k = paramsOpen + 1;
				while (/\s/.test(code[k] ?? '')) k++;
				const end = code[k] === '{' ? matchClose(code, k, '{', '}') : expressionEnd(code, k);
				callables.push({
					name: `${binding}.${name}`,
					exportedAs: exported ? [`${binding}.${name}`] : [],
					params: s[5],
					start: k,
					end,
					staticOf: binding,
				});
			}
		}
	}
	const info: FileInfo = { file, raw, code, depth, stmt, bindings, callables, foreignSingletons };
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
const exportMemos = new WeakMap<Map<string, string>, Map<string, Target | null>>();
function definitionOf(
	sources: Map<string, string>,
	file: string,
	name: string,
	seen = new Set<string>(),
): Target | null {
	const key = `${file}#${name}`;
	const exportMemo = exportMemos.get(sources) ?? new Map<string, Target | null>();
	exportMemos.set(sources, exportMemo);
	if (exportMemo.has(key)) return exportMemo.get(key) as Target | null;
	if (seen.has(key)) return null;
	seen.add(key);
	const raw = sources.get(file);
	if (raw === undefined) return null;
	const info = fileInfo(file, raw);
	let out: Target | null = null;
	const own = info.callables.find((c) => c.exportedAs.includes(name));
	if (own !== undefined) out = { file, name: own.name };
	else if (name === 'default' && /(?<![\w$.])export\s+default\b/.test(info.code))
		out = { file, name };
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
const importMemos = new WeakMap<Map<string, string>, Map<string, Imports>>();
/** An importer's own bindings: named (aliased, dynamic) → definition; namespace → file. */
function importsOf(sources: Map<string, string>, file: string, raw: string): Imports {
	const importMemo = importMemos.get(sources) ?? new Map<string, Imports>();
	importMemos.set(sources, importMemo);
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
	for (const m of raw.matchAll(
		/import\s+(?!type\b)([\w$]+)\s*(?:,\s*\{[^}]*\})?\s*from\s*['"]([^'"]+)['"]/g,
	)) {
		const target = resolveSpec(sources, file, m[2] as string);
		const definition = target === null ? null : definitionOf(sources, target, 'default');
		if (definition !== null) named.set(m[1] as string, definition);
	}
	for (const m of raw.matchAll(
		/import\(\s*['"]([^'"]+)['"]\s*\)\s*\.then\(\s*(?:async\s*)?\(\s*(\{[^}]*\})/g,
	))
		bind(m[2] as string, resolveSpec(sources, file, m[1] as string));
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
		// a file that dynamic-imports the owner (`(await import(spec)).door`, any shape):
		// every mention of the door's name is a reference (a call or a value)
		const loose = [...raw.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)].some((d) => {
			const target = resolveSpec(sources, file, d[1] as string);
			if (
				target === null ||
				info.code.slice(d.index as number, (d.index as number) + 6) !== 'import'
			)
				return false;
			const definition = definitionOf(sources, target, cls ?? name);
			return definition !== null && definition.file === owner;
		});
		if (loose && file !== owner) spellings.push(`(?<=\\.\\s*)${esc(cls === null ? name : member)}`);
		if (spellings.length === 0) return sites;
		const clauses = clauseRanges(info);
		const pattern = new RegExp(
			`(?:${spellings.map((spelling) => (spelling.startsWith('(?<=') ? spelling : `(?<![\\w$.])${spelling}`)).join('|')})(?![\\w$])`,
			'g',
		);
		for (const m of info.code.matchAll(pattern)) {
			const at = m.index as number;
			const after = info.code.slice(at + m[0].length, at + m[0].length + 200);
			const before = info.code.slice(Math.max(0, at - 40), at);
			if (clauses.some(([a, b]) => a <= at && at < b)) continue;
			if (/(?:function\s*\*?|(?:const|let|var|class)|typeof|static(?:\s+async)?)\s*$/.test(before))
				continue;
			if (/^\s*\??:(?!:)/.test(after) && /[{,]\s*$/.test(before)) continue; // object key / param annotation
			if (
				/^\s*[,}]/.test(after) &&
				/[{,]\s*$/.test(before) &&
				/^[^;]*?\}\s*\)?\s*(?:=\s*await\s+import\(|=>|\)\s*=>)/.test(after)
			)
				continue; // a destructuring pattern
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
const typeMemo = new WeakMap<Map<string, string>, Map<string, boolean>>();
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
	const memo = typeMemo.get(sources) ?? new Map<string, boolean>();
	typeMemo.set(sources, memo);
	for (const m of type.matchAll(/(?<![\w$.'"])([A-Za-z_$][\w$]*)(?![\w$])/g)) {
		const name = m[1] as string;
		if (INERT_TYPES.has(name)) continue;
		// a property KEY (`{ readonly fn: X }`) is not a type; `C ? Handler : null` is
		const at = m.index as number;
		if (
			/^\s*\??:/.test(type.slice(at + name.length)) &&
			/(?:^|[{;,]|\breadonly)\s*$/.test(type.slice(0, at))
		)
			continue;
		const key = `${file}#${name}`;
		if (seen.has(key)) continue;
		seen.add(key);
		if (memo.get(key) === true) return true;
		// only a TRUE verdict is memoized: a false one reached while a cycle was cut is order-dependent
		const verdict = namedTypeHoldsCallable(sources, info, name, seen);
		if (verdict) {
			memo.set(key, true);
			return true;
		}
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

/** Methods that STORE their argument in what they are called on (collections, emitters, registries). */
const STORES =
	'set|add|push|unshift|splice|on|once|addListener|prependListener|prependOnceListener|addEventListener|subscribe|register|append|insert|put|store|enqueue|attach|use';

type Slot = { key: string; file: string; door: string; binding: string; shape: string };

type Store = { binding: string; shape: string };

/** Parameter names by POSITION (every name a pattern binds). */
const positionalParams = (params: string): string[][] =>
	params.trim() === ''
		? []
		: splitTop(params, ',').map((piece) => {
				const eq = defaultAt(piece);
				const [pattern = ''] = splitTop(eq === -1 ? piece : piece.slice(0, eq), ':');
				return [...pattern.matchAll(/[\w$]+/g)].map((m) => m[0]).filter((n) => n !== 'this');
			});

/** `name` as a value (a spread `...name` included), not a member of something else. */
const heldPattern = (held: Iterable<string>, flags = '') =>
	new RegExp(`(?<![\\w$])(?<![^.]\\.)(?:${[...held].map(esc).join('|')})(?![\\w$])`, flags);

/**
 * The declared type of `member` in a parameter's type — an inline object type,
 * or an interface / object type alias of the same file. `'()'` for a method;
 * null when it cannot be read (the caller then assumes it holds a callable).
 */
const memberTypeOf = (info: FileInfo, type: string, member: string): string | null => {
	let body = type.trim();
	if (!body.startsWith('{')) {
		const name = /^([\w$]+)\s*(?:<[\s\S]*>)?$/.exec(body)?.[1];
		if (name === undefined) return null;
		const decl = new RegExp(
			`(?<![\\w$.])(?:interface\\s+${esc(name)}(?![\\w$])[^{;]*|type\\s+${esc(name)}(?![\\w$])[^=;]*=\\s*)\\{`,
		).exec(info.code);
		if (decl === null) return null;
		const open = decl.index + decl[0].length - 1;
		body = info.code.slice(open, matchClose(info.code, open, '{', '}'));
	}
	let depth = 0;
	for (let k = 0; k < body.length; k++) {
		const ch = body[k] as string;
		if ('{[(<'.includes(ch)) depth++;
		else if ('}])>'.includes(ch) && body[k - 1] !== '=') depth--;
		if (depth !== 1 || !/[{;,\n]/.test(ch)) continue;
		const m = new RegExp(`^\\s*(?:readonly\\s+)?${esc(member)}\\s*\\??\\s*([:(<])`).exec(
			body.slice(k + 1),
		);
		if (m === null) continue;
		if (m[1] !== ':') return '()';
		const from = k + 1 + m[0].length;
		let end = from;
		for (let level = 0; end < body.length; end++) {
			const c = body[end] as string;
			if ('{[(<'.includes(c)) level++;
			else if ('}])>'.includes(c) && body[end - 1] !== '=') {
				if (level === 0) break;
				level--;
			} else if (level === 0 && /[;,\n]/.test(c)) break;
		}
		return body.slice(from, end).trim();
	}
	return null;
};

/** Can `root.member` hold a callable, read from the declared type of the parameter `root`? Unread = yes. */
const memberHoldsOf =
	(sources: Map<string, string>, home: FileInfo, params: string) =>
	(root: string, member: string): boolean => {
		let type: string | undefined;
		for (const piece of splitTop(params, ',')) {
			const eq = defaultAt(piece);
			const [pattern = '', ...typed] = splitTop(eq === -1 ? piece : piece.slice(0, eq), ':');
			if (pattern.replace(/[\s?]/g, '') === root && typed.length > 0) type = typed.join(':').trim();
		}
		const memberType = type === undefined ? null : memberTypeOf(home, type, member);
		if (memberType === null || memberType === '()') return true;
		return !PRIMITIVE.test(memberType) && typeHoldsCallable(sources, home.file, memberType);
	};

/**
 * Does `fn` store a value it holds (its parameters `initial`, and every local
 * that carries one) into a module binding — directly, or by handing it to a
 * callable of the same file that does (`helpers`: callable → parameter
 * position → what it stores)? The first store found, or null.
 */
function storeIn(
	info: FileInfo,
	fn: Callable,
	initial: string[],
	helpers: Map<string, Map<number, Store>>,
	bindings: Map<string, number>,
	memberHolds: (root: string, member: string) => boolean = () => true,
): Store | null {
	if (initial.length === 0) return null;
	const body = info.code.slice(fn.start, fn.end);
	// a local that takes a held value (`const guarded = (x) => next(x)`, `function guarded(x) { next(x) }`,
	// `for (const h of hooks)`, `const { onSave } = opts`) holds it too
	const held = new Set(initial);
	for (let grew = true; grew; ) {
		grew = false;
		const mentionsHeld = (text: string) => heldPattern(held).test(text);
		const take = (names: string) => {
			for (const id of names.matchAll(/[\w$]+/g))
				if (!held.has(id[0])) {
					held.add(id[0]);
					grew = true;
				}
		};
		for (const m of body.matchAll(
			/(?<![\w$.])(?:(?:const|let|var)\s+([\w$]+|\{[^}]*\}|\[[^\]]*\])\s*(?::[^=;]*?)?=(?![=>])|for\s*\(\s*(?:const|let|var)\s+([\w$]+|\{[^}]*\}|\[[^\]]*\])\s+of\b)/g,
		)) {
			const from = (m.index as number) + m[0].length;
			const init = body.slice(from, expressionEnd(body, from));
			// a wrapper function around a held value holds it; a value COMPUTED by calling one does not
			const wrapper = /^\s*(?:async\s+)?(?:function\b|\([^()]*\)\s*(?::[^=]*)?=>|[\w$]+\s*=>)/.test(
				init,
			);
			// carried = the held value itself, outside any call's parentheses (`opts`, `{ fn: next }`,
			// `[next]`, `[...hooks]`, `next ?? noop`) — not a member of it, not an argument of a computation
			const carried = [
				...init.matchAll(
					new RegExp(`${heldPattern(held).source}(?!\\s*(?:\\?\\.|!?\\.|\\[|\\())`, 'g'),
				),
			].some((h) => {
				let parens = 0;
				for (let k = 0; k < (h.index as number); k++)
					if (init[k] === '(') parens++;
					else if (init[k] === ')') parens--;
				return parens === 0;
			});
			if (wrapper ? mentionsHeld(init) : carried) take((m[1] ?? m[2]) as string);
		}
		for (const m of body.matchAll(/(?<![\w$.])function\s*\*?\s*([\w$]+)\s*(?:<[^(]*?>)?\s*\(/g)) {
			const open = (m.index as number) + m[0].length - 1;
			const inner = bodyAfter(body, matchClose(body, open, '(', ')'), false);
			if (mentionsHeld(body.slice(inner.start, inner.end))) take(m[1] as string);
		}
	}
	const holds = heldPattern(held);
	const isHeldValue = (arg: string) =>
		[
			...arg.matchAll(
				new RegExp(`${heldPattern(held).source}(?!\\s*(?:\\?\\.|!?\\.|\\[|\\())`, 'g'),
			),
		].length > 0;
	/** What a store puts away holds a held value: the value itself or a member read off it (`next`, `{ fn: next }`, `...hooks`, `meta.onTerminal`), or a wrapper around one — never a result computed by calling one. */
	const stored = (value: string): boolean =>
		splitTop(value, ',').some((part) => {
			const text = part.trim();
			// a member read off a held value counts when it IS the stored value or a field of a
			// record stored (`set(id, meta.onTerminal)`, `{ fn: opts.onSave }`) AND its declared type
			// can hold a callable (`{ action: input.label }` with `label: string` is data)
			const member = new RegExp(
				`^(${heldPattern(held).source})\\s*!?\\??\\.\\s*([\\w$]+)(?:\\??\\.[\\w$]+)*$`,
			).exec(text);
			if (member !== null) return memberHolds(member[1] as string, member[2] as string);
			if (text.startsWith('{') && matchClose(text, 0, '{', '}') === text.length)
				return splitTop(text.slice(1, -1), ',').some((field) => {
					const entry = field.trim();
					if (entry.startsWith('...')) return stored(entry.slice(3));
					const method = /^(?:async\s+)?\*?\s*[\w$]+\s*\(/.exec(entry);
					if (method !== null) return holds.test(entry);
					const colon = splitTop(entry, ':');
					return stored(colon.length > 1 ? colon.slice(1).join(':') : entry);
				});
			if (/^(?:async\s+)?(?:function\b|\([^()]*\)\s*(?::[^=]*)?=>|[\w$]+\s*=>)/.test(text))
				return holds.test(text);
			return [
				...text.matchAll(
					new RegExp(`${heldPattern(held).source}(?!\\s*(?:\\?\\.|!?\\.|\\[|\\())`, 'g'),
				),
			].some((h) => {
				let parens = 0;
				for (let n = 0; n < (h.index as number); n++)
					if (text[n] === '(') parens++;
					else if (text[n] === ')') parens--;
				return parens === 0;
			});
		});
	// a held value handed to a same-file callable that stores that parameter
	for (const m of body.matchAll(/(?<![\w$.])([\w$]+)\s*(?:<[^;(){}]*?>\s*)?\(/g)) {
		const stores = helpers.get(m[1] as string);
		if (stores === undefined || m[1] === fn.name) continue;
		const open = (m.index as number) + m[0].length - 1;
		const args = splitTop(body.slice(open + 1, matchClose(body, open, '(', ')') - 1), ',');
		for (const [position, store] of stores) if (isHeldValue(args[position] ?? '')) return store;
	}
	// calls whose FIRST argument is the binding (`Object.assign(hooks, next)`)
	const pairedCalls = [
		...body.matchAll(
			/(?<![\w$.])(?:Object\s*\.\s*(?:assign|defineProperty|defineProperties)|Reflect\s*\.\s*(?:set|defineProperty))\s*\(/g,
		),
	]
		.map((m) => {
			const open = (m.index as number) + m[0].length - 1;
			return splitTop(body.slice(open + 1, matchClose(body, open, '(', ')') - 1), ',').map((a) =>
				a.trim(),
			);
		})
		.filter((args) => args.slice(1).some((a) => stored(a)));
	const locals = new Set([
		...[...body.matchAll(/(?<![\w$.])(?:const|let|var)\s+([\w$]+)/g)].map((m) => m[1] as string),
		...held,
	]);
	const bases: Array<[string, string]> = [...bindings.keys()]
		.filter((b) => !locals.has(b))
		.map((b) => [b, esc(b)]);
	if (fn.staticOf !== undefined) bases.push([fn.staticOf, 'this']);
	for (const [binding, base] of bases) {
		if (!new RegExp(`(?<![\\w$.])${base}(?![\\w$])`).test(body)) continue;
		const whole = new RegExp(`^${base}(?:\\??\\.[\\w$]+|\\[[^\\]]*\\])*$`);
		if (pairedCalls.some((args) => whole.test(args[0] ?? '')))
			return { binding, shape: 'argument' };
		const shapes: Array<[string, RegExp]> = [
			['assign', new RegExp(`(?<![\\w$.])${base}\\s*(?:=|\\?\\?=|\\|\\|=|&&=)(?![=>])`, 'g')],
			[
				'property',
				new RegExp(
					`(?<![\\w$.])${base}(?:\\??\\.[\\w$]+|\\[[^\\]]*\\])+\\s*(?:=|\\?\\?=|\\|\\|=|&&=)(?![=>])`,
					'g',
				),
			],
			// a storing method takes the value in (a collection, an emitter, a registry object)
			[
				'collection',
				new RegExp(
					`(?<![\\w$.])${base}(?:\\??\\.[\\w$]+|\\[[^\\]]*\\])*\\??\\.(?:${STORES})\\s*\\(`,
					'g',
				),
			],
		];
		for (const [shape, re] of shapes)
			for (const m of body.matchAll(re)) {
				const from = (m.index as number) + m[0].length;
				const args =
					shape === 'collection'
						? splitTop(body.slice(from, matchClose(body, from - 1, '(', ')') - 1), ',')
						: [];
				// `.set(key, value)`: the key is not what is stored
				const rhs =
					shape === 'collection'
						? (/\.set\s*\($/.test(m[0]) ? args.slice(1) : args).join(',')
						: body.slice(from, expressionEnd(body, from));
				if (stored(rhs)) return { binding, shape };
			}
	}
	return null;
}

function deriveSlots(sources: Map<string, string>, roots = ['src/', 'tools/']): Slot[] {
	const slots = new Map<string, Slot>();
	for (const [file, raw] of sources) {
		if (!roots.some((root) => file.startsWith(root))) continue;
		const info = fileInfo(file, raw);
		// a singleton of an IMPORTED class: its methods are doors of this module, bodies in the class's
		const virtual: Callable[] = [];
		const methodName = (method: Callable) => method.name.split('#').slice(1).join('#');
		for (const single of info.foreignSingletons) {
			const target = importsOf(sources, file, raw).named.get(single.cls);
			if (target === undefined) continue;
			const owner = fileInfo(target.file, sources.get(target.file) as string);
			for (const method of owner.callables)
				if (method.instanceOf === target.name)
					virtual.push({
						...method,
						name: `${single.binding}.${methodName(method)}`,
						exportedAs:
							single.exported && method.privateMember !== true
								? [`${single.binding}.${methodName(method)}`]
								: [],
						staticOf: single.binding,
						instanceOf: undefined,
						bodyFile: target.file,
					});
		}
		if (info.bindings.size === 0 && virtual.length === 0) continue;
		// what every callable of the file stores, by parameter position (followed through helpers)
		const helpers = new Map<string, Map<number, Store>>();
		for (let round = 0, grew = true; grew && round < 6; round++) {
			grew = false;
			for (const fn of info.callables) {
				if (fn.end <= fn.start || fn.instanceOf !== undefined) continue;
				positionalParams(fn.params).forEach((names, position) => {
					if (helpers.get(fn.name)?.has(position)) return;
					const store = storeIn(
						info,
						fn,
						names,
						helpers,
						info.bindings,
						memberHoldsOf(sources, info, fn.params),
					);
					if (store === null) return;
					helpers.set(fn.name, (helpers.get(fn.name) ?? new Map()).set(position, store));
					grew = true;
				});
			}
		}
		for (const fn of [...info.callables, ...virtual]) {
			if (fn.exportedAs.length === 0 || fn.end <= fn.start) continue;
			const home =
				fn.bodyFile === undefined
					? info
					: fileInfo(fn.bodyFile, sources.get(fn.bodyFile) as string);
			const params = storableParams(fn.params, (type) =>
				typeHoldsCallable(sources, home.file, type),
			);
			// a foreign class's own module bindings are not this module's: only `this` (the singleton)
			const memberHolds = memberHoldsOf(sources, home, fn.params);
			const store = storeIn(
				home,
				fn,
				params,
				fn.bodyFile === undefined ? helpers : new Map(),
				fn.bodyFile === undefined ? info.bindings : new Map(),
				memberHolds,
			);
			if (store === null) continue;
			for (const door of fn.exportedAs) {
				const key = `${file}#${door}`;
				if (!slots.has(key)) slots.set(key, { key, file, door, ...store });
			}
		}
	}
	return [...slots.values()];
}

// ───────────────────────── kinds ─────────────────────────

/** Is `index` inside an arrow or function expression that starts after `from` (deferred: runs when called, not now)? */
const deferredWithin = (code: string, from: number, index: number): boolean => {
	for (const m of code.slice(from, index).matchAll(/=>|(?<![\w$.])function\b/g)) {
		const at = from + (m.index as number);
		let start: number;
		let end: number;
		if (m[0] === '=>') {
			start = at + 2;
			while (/\s/.test(code[start] ?? '')) start++;
			end = code[start] === '{' ? matchClose(code, start, '{', '}') : expressionEnd(code, start);
		} else {
			const open = code.indexOf('(', at);
			const body = bodyAfter(code, matchClose(code, open, '(', ')'), false);
			start = body.start;
			end = body.end;
		}
		if (start <= index && index < end) return true;
	}
	return false;
};

/** A guard in front of a call in its own statement (`if (x) f()`, `x && f()`, `x ? f() : g()`, `x?.f()`). */
const CONDITIONAL = /(?<![\w$.])(?:if|else|while|for|switch|case|catch|do)\b|&&|\|\||\?/;

/** A reference at module scope, not inside a function of its statement, not behind a guard. */
const atLoad = (info: FileInfo, index: number): boolean =>
	info.depth[index] === 0 &&
	!deferredWithin(info.code, info.stmt[index] ?? 0, index) &&
	!CONDITIONAL.test(info.code.slice(info.stmt[index] ?? 0, index));

/**
 * A call made EVERY time `fn` runs: not deferred, not inside a block that a
 * condition or loop opens (`if (…) {`, `else {`, `for (…) {` — an object
 * literal's braces are no block), not behind a guard in its own statement.
 */
const unconditionalIn = (info: FileInfo, fn: Callable, index: number): boolean => {
	const code = info.code;
	if (deferredWithin(code, fn.start, index)) return false;
	const bodyStart = code[fn.start] === '{' ? fn.start + 1 : fn.start;
	// an early exit before it (`if (!x) return;`) makes it conditional too
	for (const exit of code.slice(bodyStart, index).matchAll(/(?<![\w$.])(?:return|throw)(?![\w$])/g))
		if (!deferredWithin(code, fn.start, bodyStart + (exit.index as number))) return false;
	let statementFrom = bodyStart;
	for (let k = index - 1, level = 0; k >= bodyStart; k--) {
		const ch = code[k] as string;
		if (')]}'.includes(ch)) level++;
		else if ('([{'.includes(ch)) {
			if (level > 0) {
				level--;
				continue;
			}
			if (ch !== '{') continue;
			const before = code.slice(Math.max(bodyStart, k - 12), k);
			if (/(?:\)|\belse|\bdo|=>)\s*$/.test(before)) return false; // a guarded or looping block
			if (/(?:[=(,[:?]|\breturn|\byield)\s*$/.test(before)) continue; // an object literal
			if (statementFrom === bodyStart) statementFrom = k + 1;
		} else if (ch === ';' && level === 0 && statementFrom === bodyStart) statementFrom = k + 1;
	}
	const from = Math.max(statementFrom, code.lastIndexOf(';', index - 1) + 1);
	return !CONDITIONAL.test(code.slice(from, index).replace(/\{[^{}]*$/, ''));
};

/**
 * Modules a process loads at start: the static import closure of its entry,
 * edges read by BUN'S OWN transpiler — `trimUnusedImports` erases exactly the
 * imports Bun erases at runtime (bindings used only as types; no
 * verbatimModuleSyntax), comments and strings are no clauses, and
 * `scanImports` keeps the static kind only (a dynamic `import()` loads later,
 * when it runs).
 */
const transpiler = new Bun.Transpiler({ loader: 'ts', trimUnusedImports: true });
const edgeMemo = new Map<string, string[]>();
const staticEdges = (raw: string): string[] => {
	const hit = edgeMemo.get(raw);
	if (hit !== undefined) return hit;
	const out = transpiler
		.scanImports(transpiler.transformSync(raw))
		.filter((edge) => edge.kind === 'import-statement' || edge.kind === 'require-call')
		.map((edge) => edge.path);
	edgeMemo.set(raw, out);
	return out;
};
const closureMemo = new WeakMap<Map<string, string>, Map<string, Set<string>>>();
function loadClosure(sources: Map<string, string>, entry: string): Set<string> {
	const perSources = closureMemo.get(sources) ?? new Map<string, Set<string>>();
	closureMemo.set(sources, perSources);
	const hit = perSources.get(entry);
	if (hit !== undefined) return hit;
	const seen = new Set<string>();
	const queue = [entry];
	while (queue.length > 0) {
		const file = queue.pop() as string;
		const raw = sources.get(file);
		if (raw === undefined || seen.has(file)) continue;
		seen.add(file);
		for (const spec of staticEdges(raw)) {
			const target = resolveSpec(sources, file, spec);
			if (target !== null && !seen.has(target)) queue.push(target);
		}
	}
	perSources.set(entry, seen);
	return seen;
}

/** Both write processes: the stdio MCP entry and the web server. */
const WRITE_ENTRIES = ['src/ai/mcp/server.ts', 'src/server.ts'];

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
	anyModule = false,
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
			// at load: only where EVERY write process loads the calling module (a side-effect wiring
			// module imported by one entry fills the slot in that process alone — RCY-239 itself)
			if (atLoad(info, site.index))
				return (
					anyModule || WRITE_ENTRIES.every((entry) => loadClosure(sources, entry).has(site.file))
				);
			const enclosing = enclosingOf(info, site.index);
			if (enclosing === undefined || !unconditionalIn(info, enclosing, site.index)) return false;
			// a static method's caller is `Class.method`
			return importTime(sources, site.file, enclosing.name, onPath, anyModule);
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
 * outcome leg; `startServer` reaches them through `registerWriteProcessHooks`).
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

/**
 * A module's callables plus its top-level DATA (`const DEPS = { sweep: … }`, a registry's
 * `definition.run`): what a command's entry code can run. A top-level callable starts at its
 * statement, so a dependency it takes as a parameter's DEFAULT counts too.
 */
const unitMemo = new Map<FileInfo, Unit[]>();
type Unit = Pick<Callable, 'name' | 'start' | 'end'>;
function unitsOf(info: FileInfo): Unit[] {
	const hit = unitMemo.get(info);
	if (hit !== undefined) return hit;
	const units: Unit[] = info.callables.map((c) => ({
		name: c.name,
		start: info.depth[c.start] === 0 ? (info.stmt[c.start] ?? c.start) : c.start,
		end: c.end,
	}));
	const names = new Set(units.map((unit) => unit.name));
	const data = /(?<![\w$.])(?:const|let)\s+([\w$]+)\s*(?::[^=;]*)?=(?![=>])/g;
	for (const m of info.code.matchAll(data)) {
		const start = m.index + m[0].length;
		const name = m[1] as string;
		if (info.depth[m.index] === 0 && !names.has(name))
			units.push({ name, start, end: expressionEnd(info.code, start) });
	}
	unitMemo.set(info, units);
	return units;
}

/** The names some code mentions, called or passed on. An import alone runs nothing it names. */
const mentionedIn = (code: string): Set<string> =>
	new Set(code.replace(/^import\b(?!\s*\()[^;]*;/gm, '').match(/[\w$]+/g) ?? []);

/**
 * Does running module `entry` REACH `door` of `owner`? The whole module's code is the start,
 * and every unit it names is followed — wider than `reaches`: a registry's definition reached
 * as data counts, because its `run` is what the command calls.
 */
function moduleReaches(
	sources: Map<string, string>,
	entry: string,
	owner: string,
	door: string,
): boolean {
	const seen = new Set<string>();
	const queue: { file: string; start: number; end: number }[] = [
		{ file: entry, start: 0, end: Number.POSITIVE_INFINITY },
	];
	for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
		const { file, start, end } = next;
		const raw = sources.get(file) as string;
		const info = fileInfo(file, raw);
		const inside = (index: number) => start <= index && index < end;
		if (referencesIn(sources, file, owner, door).some((site) => inside(site.index))) return true;
		const mentioned = mentionedIn(info.code.slice(start, end));
		const follow = (target: string, name: string) => {
			const key = `${target}#${name}`;
			if (seen.has(key) || !sources.has(target)) return;
			seen.add(key);
			const units = unitsOf(fileInfo(target, sources.get(target) as string));
			for (const unit of units)
				if (unit.name === name || unit.name.startsWith(`${name}.`))
					queue.push({ file: target, start: unit.start, end: unit.end });
		};
		for (const unit of unitsOf(info)) if (mentioned.has(unit.name)) follow(file, unit.name);
		const { named, namespaces } = importsOf(sources, file, raw);
		for (const [local, target] of named)
			if (mentioned.has(local)) follow(target.file, callableOf(sources, target.file, target.name));
		for (const [ns, target] of namespaces)
			if (mentioned.has(ns)) for (const name of mentioned) follow(target, name);
	}
	return false;
}

const RECORD_EVENT = ['src/core/section_record/save_event.ts', 'fireRagRecordEvent'] as const;
const WRITE_HOOKS = ['src/write_process_boot.ts', 'registerWriteProcessHooks'] as const;

/** Every module a process starts from: the repo's scripts, and a module that runs when invoked. */
const processEntries = (sources: Map<string, string>): string[] =>
	[...sources]
		.filter(([file, raw]) => /^scripts\/[^/]+\.ts$/.test(file) || /import\.meta\.main/.test(raw))
		.map(([file]) => file);

/** The processes that write records with the hooks unregistered. */
const unregisteredWriters = (sources: Map<string, string>): string[] =>
	processEntries(sources).filter(
		(entry) =>
			moduleReaches(sources, entry, ...RECORD_EVENT) &&
			!moduleReaches(sources, entry, ...WRITE_HOOKS),
	);

describe('write-side slots, derived from their shape (RCY-239 census)', () => {
	/** Every OTHER boot slot, with why a write process without the web server does not need it. */
	const NOT_WRITE_SIDE: Record<string, string> = {
		'src/core/concepts/section_id.ts#registerSectionIdCoercionObserver':
			'a /api/v1/counters coercion counter (observability of the web server)',
		'src/core/update/restart.ts#registerGracefulShutdown':
			'web server process lifecycle (SIGTERM drain)',
		'src/core/api/counter_store.ts#registerOpsGauge':
			'observability gauges served at /api/v1/counters (web server only)',
		'src/core/api/activity.ts#registerActivityProvider':
			'the activity panel’s read-side providers (web server only)',
		'src/core/ontology/retired_property_notice.ts#divertRetiredPropertyNotices':
			'the installer diverts its own notice lines while it runs; a write needs no sink (console is the default)',
		'src/diffusion/targets/mediastore/pub_transitions.ts#registerPubTransitionSink':
			'LATENCY only: forwards a pub/ marker flip to copy-mode publication hosts; a process with no sink (a CLI, the stdio MCP) emits into nothing and the media_copy reconcile recomputes from ground truth (pub_transitions.ts header) — but only where the reconcile scheduler runs (DEDALO_RECONCILE_SCHEDULER_ENABLED): with it off, an unpublish made through the stdio MCP stays on a copy-mode host until a reconcile is run by hand (server.ts warns at boot)',
		'src/core/reconcile/registry.ts#registerReconcile':
			'the maintenance reconcile catalog — every door that runs a reconcile registers the catalog first (registerAllReconciles, or its own definition: declared_order_reconcile.ts)',
		'src/core/update/boot_state.ts#refreshLegacyPasswordNotice':
			'the boot’s legacy-password counter, re-run by /health’s recount (web server only); a record write never reads it',
		'src/core/media/jobs.ts#mediaJobs.submit':
			'a job worker the SUBMITTING request hands over and the manager runs at once — filled by the caller that needs it, never at boot',
		'src/core/retention/registry.ts#registerRetention':
			'the retention catalog: prune.ts registers it at its own load, and its only runner (retention/scheduler.ts, web server) imports prune.ts first; a record write reads no retention definition',
	};
	/**
	 * Families where EVERY reference is a load-time call in some module (checked
	 * below, any module) that registers the invalidation or processors of its OWN
	 * state (the reason): a process that never loaded the module holds no state
	 * of it to keep — so the stdio list has nothing to fill.
	 */
	const SELF_REGISTERED: Record<string, string> = {
		'src/core/ontology/cache_invalidation.ts#registerOntologyCacheClearer':
			'each module registers the clearer of its own ontology cache (directly, or through the cache factories) when it loads',
		'src/core/ontology/cache_invalidation.ts#registerOntologyCacheSizer':
			'createOntologyCache registers the size of the cache it creates, at the creating module’s load (the unknown-tipo gates’ measure); a record write never reads it',
		'src/core/section_record/save_event.ts#registerSectionDataListener':
			'each module registers the invalidation of its own section-data cache when it loads',
		'src/core/tools/cache.ts#registerToolCacheReset':
			'each tools module registers the reset of its own cache when it loads',
		'src/core/tools/import_files_match.ts#registerFileProcessor':
			'tool_import_files registers its processors when its server module loads, and only that module asks for them (getFileProcessor)',
	};

	const sources = readSources();
	const slots = deriveSlots(sources);
	const kinds = new Map(slots.map((slot) => [slot.key, kindOf(sources, slot)]));
	const boot = slots.filter((slot) => kinds.get(slot.key) === 'boot').map((slot) => slot.key);
	const decided = (key: string) =>
		WRITE_SIDE.includes(key) ||
		NOT_WRITE_SIDE[key] !== undefined ||
		SELF_REGISTERED[key] !== undefined;
	const unclassified = (bootKeys: string[]) => bootKeys.filter((key) => !decided(key)).sort();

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
		// both write processes load a real module graph
		// (Bun's own transpiler counted 406 and 641 modules at 44111d6289; the stdio
		// graph measured 395 after plan Q2 made core reach the AI peer lazily, so its
		// RAG/agent half is no longer in the static closure)
		expect(loadClosure(sources, 'src/ai/mcp/server.ts').size).toBeGreaterThanOrEqual(380);
		expect(loadClosure(sources, 'src/server.ts').size).toBeGreaterThanOrEqual(600);
		const byKind = (kind: string) =>
			slots.filter((slot) => kinds.get(slot.key) === kind).map((slot) => slot.key);
		// controls of the partition: a lookup the resolver's own closure fills at
		// load, a test-only seam, a self-registered family that is NOT import-time
		// (some of its modules load in one process only)
		expect(byKind('import_time')).toContain(
			'src/core/ontology/resolver.ts#registerComponentModelFieldsLookup',
		);
		expect(byKind('test_seam')).toContain(
			'src/core/install/dev_trust.ts#useScratchTrustEnvironment',
		);
		expect(byKind('boot')).toContain(
			'src/core/ontology/cache_invalidation.ts#registerOntologyCacheClearer',
		);
	}, 60_000);

	test('every BOOT slot is classified; every classification is a live boot slot', () => {
		expect(unclassified(boot)).toEqual([]);
		const lists = [WRITE_SIDE, Object.keys(NOT_WRITE_SIDE), Object.keys(SELF_REGISTERED)];
		for (const key of lists.flat()) {
			expect({ key, boot: boot.includes(key) }).toEqual({ key, boot: true });
			expect({ key, lists: lists.filter((list) => list.includes(key)).length }).toEqual({
				key,
				lists: 1,
			});
		}
	});

	test('a SELF_REGISTERED family is only ever called at some module’s load', () => {
		for (const key of Object.keys(SELF_REGISTERED)) {
			const [owner, door] = key.split('#') as [string, string];
			const loadOnly = importTime(
				sources,
				owner,
				callableOf(sources, owner, door),
				new Set(),
				true,
			);
			expect({ key, loadOnly }).toEqual({ key, loadOnly: true });
		}
	}, 60_000);

	test('both write processes REACH every write-side door (the one list, and startServer through it)', () => {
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

	/** Entries whose code reaches the record event and that register nothing, with why. */
	const NO_HOOKS: Record<string, string> = {
		'scripts/client_test_runner.ts': 'the browser suite: writes only to the marked suite database',
		'scripts/tool_viewport_check.ts': 'the phone suite: writes only to the marked suite database',
		'scripts/test_db_setup.ts': 'builds the suite database, before any server of it',
		'scripts/seed_build_child.ts': 'compiles the install seed in a scratch database',
		'scripts/install_main.ts':
			'a fresh installation: its index is empty, and turning semantic search on later queues every record (the rag_index reconcile)',
		'scripts/migrate_v6_config.ts':
			'moves tool settings into dd996 before the engine first serves the database: nothing is indexed yet',
		'scripts/ontology_recover.ts':
			'its apply re-projects dd_ontology, no record; and it refuses while any other connection holds the database, which the RAG queue would open',
		'scripts/restore.ts':
			'its post-restore plan applies counters and media markers only, no record text; a queue connection would hold the database it is about to replace',
	};

	test('every process that writes records registers the write-side hooks (RDA-1594, RDA-1613)', () => {
		expect(unregisteredWriters(sources).sort()).toEqual(Object.keys(NO_HOOKS).sort());
		// controls: the web server and the stdio MCP write; a report-only script does not
		for (const entry of ['src/server.ts', 'src/ai/mcp/server.ts', 'scripts/archive.ts'])
			expect(moduleReaches(sources, entry, ...RECORD_EVENT), entry).toBe(true);
		expect(moduleReaches(sources, 'scripts/changelog.ts', ...RECORD_EVENT)).toBe(false);
		// a command that drops the call is named, however its write door is handed over
		const planted = new Map(sources);
		for (const file of ['scripts/archive.ts', 'scripts/lib/observer_reconcile_cli.ts'])
			planted.set(
				file,
				(sources.get(file) as string).replaceAll('await registerCliWriteHooks();', ''),
			);
		for (const entry of ['scripts/archive.ts', 'scripts/observer_reconcile.ts']) {
			const registers = moduleReaches(planted, entry, ...WRITE_HOOKS);
			expect({ entry, registers }).toEqual({ entry, registers: false });
			expect(moduleReaches(planted, entry, ...RECORD_EVENT), entry).toBe(true);
		}
	}, 300_000);

	test('POSITIVE CONTROL: every shape of a new boot slot is unclassified; data state and a load-time call in both closures are not', () => {
		const planted = new Map(sources);
		const S = 'src/core/zz_planted_slot.ts';
		planted.set(
			S,
			[
				'type Relay = (x: unknown) => void;',
				'type Row = { readonly id: number; readonly label: string };',
				'type Cyc = { next: Cyc2 }; type Cyc2 = { back: Cyc; fn: Relay };',
				'type Pick2<C> = C extends true ? Relay : null;',
				'let relay: Relay | null = null;',
				'let first = null, second: Relay | null = null;',
				'const sinks: Relay[] = [];',
				'export let exported: Relay | null = null;',
				'const hooks: { fn: Relay | null } = { fn: null };',
				'let once: Relay | undefined;',
				'const table = new Map<string, { fn: Relay }>();',
				'const rows = new Map<string, Row>();',
				'const merged: { onSave?: Relay } = {};',
				'const bus = { on(_e: string, _h: Relay): void {} };',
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
				'export function registerWired(next: Relay): void { relay = next; }',
				'export function registerInClosure(next: Relay): void { relay = next; }',
				'export function registerDeferredInLoad(next: Relay): void { relay = next; }',
				'export function registerDynamic(next: Relay): void { relay = next; }',
				'export function registerThen(next: Relay): void { relay = next; }',
				'export function registerGuarded(next: Relay): void { const guarded: Relay = (x) => { try { next(x); } catch {} }; relay = guarded; }',
				'export function registerEach(list: readonly Relay[]): void { for (const h of list) sinks.push(h); }',
				'export function registerDestructured(options: { onSave: Relay }): void { const { onSave } = options; relay = onSave; }',
				'export function configureMerged(next: Partial<{ onSave: Relay }>): void { Object.assign(merged, next); }',
				"export function onPlantedWrite(h: Relay): void { bus.on('write', h); }",
				'export const plantedHooks = { register(next: Relay): void { relay = next; } };',
				'class PlantedReg { private h: Relay | null = null; register(next: Relay): void { this.h = next; } private keep(next: Relay): void { this.h = next; } }',
				'export const plantedReg = new PlantedReg();',
				'export function registerSecond(next: Relay): void { second = next; }',
				'export function judgeCyc2(next: Cyc2): void { exported = next as never; }', // judged FIRST: the cycle is cut at Cyc
				'export function registerCyclic(next: Cyc): void { relay = next.next.fn; exported = next as never; }',
				'export function registerConditional(next: Pick2<true>): void { relay = next; }',
				'export default function registerDefault(next: Relay): void { relay = next; }',
				'export function rememberRow(key: string, row: Row, weight = 1): void { rows.set(key, row); }',
				"import { ForeignReg } from './zz_planted_reg.ts';",
				'export const importedReg = new ForeignReg();', // a singleton of an IMPORTED class
				'class GReg<T> { h: T | null = null; register(next: T): void { this.h = next; } }',
				'export const genericReg = new GReg<Relay>();', // generic arguments
				'export function registerSpread(list: readonly Relay[]): void { sinks.push(...list); }',
				'export function registerNestedWrapper(next: Relay): void { function guarded(x: unknown): void { next(x); } relay = guarded; }',
				'function keep(h: Relay): void { relay = h; }',
				'export function registerViaHelper(next: Relay): void { keep(next); }', // the store is in an unexported helper
				'const nested = { sub: {} as { fn?: Relay } };',
				"export function configureNested(next: { fn: Relay }): void { Object.assign(nested['sub'], next); }",
				'export function registerTypeWired(next: Relay): void { relay = next; }',
				'export function registerGuardedAtLoad(next: Relay): void { relay = next; }',
				'export function registerMember(meta: { onTerminal: Relay; id: number }): void { relay = meta.onTerminal; }', // whole member
				'const records: Array<{ fn: Relay; name: string }> = [];',
				'export function registerRecord(opts: { onSave: Relay; name: string }): void { records.push({ fn: opts.onSave, name: opts.name }); }',
				'const labels = new Map<string, { action: string }>();',
				"export function rememberLabel(input: { run: Relay; label: 'a' | 'b' }): void { labels.set('k', { action: input.label }); }", // data member: no slot
				'export function registerEarlyReturn(next: Relay): void { relay = next; }',
				'export function registerViaSpreadModule(next: Relay): void { relay = next; }',
				'export function registerViaAndModule(next: Relay): void { relay = next; }',
				'export function registerTupleWire(next: Relay): void { relay = next; }',
				'export function registerAfterComment(next: Relay): void { relay = next; }',
				'export function registerInBlock(next: Relay): void { relay = next; }',
				'export function fire(): void { relay?.(1); for (const s of sinks) s(1); hooks.fn?.(1); once?.(1); exported?.(1); table.get(`k`)?.fn(1); PlantedRegistry.hook?.(1); second?.(1); merged.onSave?.(1); }',
			].join('\n'),
		);
		planted.set(
			'src/core/zz_planted_index.ts',
			"export { registerReexported } from './zz_planted_slot.ts';",
		);
		planted.set(
			'src/zz_planted_boot.ts',
			[
				"import registerDefault, { registerObserverRelay as wire, addPlantedSink, registerArrow, setHookProp, setOnce, setExported, addTableEntry, PlantedRegistry, recordVerdictSink, registerViaListener, registerGuarded, registerEach, registerDestructured, configureMerged, onPlantedWrite, plantedHooks, plantedReg, registerSecond, registerCyclic, registerConditional, rememberRow, importedReg, genericReg, registerSpread, registerNestedWrapper, registerViaHelper, configureNested, registerMember, registerRecord, rememberLabel } from './core/zz_planted_slot.ts';",
				"import frozenReg from './core/zz_planted_default.ts';",
				"import * as P from './core/zz_planted_slot.ts';",
				"import { registerReexported } from './core/zz_planted_index.ts';",
				'export const seams = { record: recordVerdictSink };',
				'setTimeout(() => registerViaListener(() => {}), 0);',
				'export async function bootPlanted(): Promise<void> {',
				'  wire(() => {}); addPlantedSink(() => {}); registerArrow(() => {}); setHookProp(() => {}); setOnce(() => {});',
				'  setExported({ fn: () => {} }); addTableEntry(() => {}); PlantedRegistry.register(() => {}); P.registerNs(() => {});',
				'  registerReexported(() => {}); registerGuarded(() => {}); registerEach([() => {}]); registerDestructured({ onSave: () => {} });',
				'  configureMerged({ onSave: () => {} }); onPlantedWrite(() => {}); plantedHooks.register(() => {}); plantedReg.register(() => {});',
				'  registerSecond(() => {}); registerCyclic({} as never); registerConditional(() => {}); registerDefault(() => {});',
				"  (await import('./core/zz_planted_slot.ts')).registerDynamic(() => {});",
				"  void import('./core/zz_planted_slot.ts').then(({ registerThen }) => registerThen(() => {}));",
				'  importedReg.register(() => {}); genericReg.register(() => {}); registerSpread([() => {}]); registerNestedWrapper(() => {}); registerViaHelper(() => {}); configureNested({ fn: () => {} });',
				"  frozenReg.register(() => {}); registerMember({ onTerminal: () => {}, id: 1 }); registerRecord({ onSave: () => {}, name: 'x' }); rememberLabel({ run: () => {}, label: 'a' });",
				'  rememberRow(`k`, { id: 1, label: `x` });',
				'}',
			].join('\n'),
		);
		// a side-effect wiring module only the web server imports: fills the slot there alone
		planted.set(
			'src/zz_planted_wiring.ts',
			"import { registerWired } from './core/zz_planted_slot.ts';\nregisterWired(() => {});",
		);
		planted.set(
			'src/server.ts',
			`${sources.get('src/server.ts')}\nimport './zz_planted_wiring.ts';\n`,
		);
		// a load-time call in a module BOTH write processes load: import-time — and a deferred
		// arrow inside a load-time function of that same module: not
		const shared = 'src/core/db/postgres.ts';
		planted.set(
			shared,
			`${sources.get(shared)}\nimport { registerInClosure, registerDeferredInLoad, registerGuardedAtLoad, registerInBlock } from '../zz_planted_slot.ts';\nimport { TypeWireCfg } from '../../zz_planted_typewire.ts';\nimport { registerEarlyReturn } from '../zz_planted_slot.ts';\nfunction wireEarly(): void { if (!process.env.ZZ_PLANTED) return; registerEarlyReturn(() => {}); }\nwireEarly();\nimport { zzSpreadList } from '../zz_planted_spread.ts';\nexport const zzSpreadAll = [...zzSpreadList];\nimport { zzAndFlag } from '../zz_planted_and.ts';\nexport const zzAnd = process.env.ZZ_PLANTED !== undefined && zzAndFlag;\nimport { TupleCfg } from '../zz_planted_tuple.ts';\nexport let zzTuple: [TupleCfg, number] | null = null;\n/**\n * re-exported here with its siblings\n */\nexport { zzCommented } from '../zz_planted_commented.ts';\nexport function zzTypeUse(config: TypeWireCfg): TypeWireCfg { return config; }\nif (process.env.ZZ_PLANTED) registerGuardedAtLoad(() => {});\nfunction wireMaybe(): void { if (process.env.ZZ_PLANTED) { registerInBlock(() => {}); } }\nwireMaybe();\nregisterInClosure(() => {});\nfunction wireWhenServing(): void { setTimeout(() => registerDeferredInLoad(() => {}), 0); }\nwireWhenServing();\n`,
		);
		// a class in its own module (singletons of it live elsewhere), a frozen default singleton, and a
		// wiring module the shared module imports for a TYPE only (Bun erases that import: never loaded)
		planted.set(
			'src/core/zz_planted_reg.ts',
			'type Relay = (x: unknown) => void;\nexport class ForeignReg { private h: Relay | null = null; register(next: Relay): void { this.h = next; } fire(): void { this.h?.(1); } }',
		);
		planted.set(
			'src/core/zz_planted_default.ts',
			"import { ForeignReg } from './zz_planted_reg.ts';\nexport default Object.freeze(new ForeignReg());",
		);
		// a module the shared one re-exports right after a comment that says "re-exported …"
		// (a word in a comment is no import clause: the real edge must survive it)
		planted.set(
			'src/core/zz_planted_commented.ts',
			"import { registerAfterComment } from './zz_planted_slot.ts';\nexport const zzCommented = 1;\nregisterAfterComment(() => {});",
		);
		// modules the shared one uses as VALUES only through a spread and `&&` (loaded: import-time),
		// and one it uses as a type inside a tuple (erased: boot)
		planted.set(
			'src/core/zz_planted_spread.ts',
			"import { registerViaSpreadModule } from './zz_planted_slot.ts';\nexport const zzSpreadList = [1];\nregisterViaSpreadModule(() => {});",
		);
		planted.set(
			'src/core/zz_planted_and.ts',
			"import { registerViaAndModule } from './zz_planted_slot.ts';\nexport const zzAndFlag = true;\nregisterViaAndModule(() => {});",
		);
		planted.set(
			'src/core/zz_planted_tuple.ts',
			"import { registerTupleWire } from './zz_planted_slot.ts';\nexport class TupleCfg {}\nregisterTupleWire(() => {});",
		);
		planted.set(
			'src/zz_planted_typewire.ts',
			"import { registerTypeWired } from './core/zz_planted_slot.ts';\nexport class TypeWireCfg {}\nregisterTypeWired(() => {});",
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
		const door = (name: string) => `${S}#${name}`;
		expect(unclassified(freshBoot)).toEqual(
			[
				door('PlantedRegistry.register'), // class static, `this.hook = next`
				door('addPlantedSink'), // collection
				door('addTableEntry'), // `export { hiddenDoor as addTableEntry }`, `.set(k, { fn })`
				door('configureMerged'), // `Object.assign(merged, next)`
				door('default'), // `export default function`, default import
				door('onPlantedWrite'), // `bus.on('write', h)`
				door('plantedHooks.register'), // method of an exported object literal
				door('plantedReg.register'), // method of a class singleton, `this.h = next`
				door('recordVerdictSink'), // passed as a VALUE at load
				door('registerArrow'), // arrow export with an object return type
				door('registerConditional'), // conditional type `C ? Relay : null`
				door('registerCyclic'), // cyclic types (judged after another door used them)
				door('registerDeferredInLoad'), // deferred arrow inside a load-time function
				door('registerDestructured'), // `const { onSave } = options`
				door('registerDynamic'), // `(await import(spec)).door`
				door('registerEach'), // `for (const h of list) sinks.push(h)`
				door('registerGuarded'), // wrapped in a local guard before it is stored
				door('registerNs'), // called through `import * as P`
				door('registerObserverRelay'), // aliased import
				door('registerReexported'), // reached through a re-export
				door('registerSecond'), // second declarator of `let a = …, b = …`
				door('registerThen'), // `import(spec).then(({ door }) => …)`
				door('registerViaListener'), // inside a module-scope arrow
				door('registerWired'), // load-time call in a module only the web server imports
				door('setExported'), // destructured parameter, `export let`
				door('setHookProp'), // untyped parameter, property store
				door('setOnce'), // `??=`
				door('registerEarlyReturn'), // after an early `return` of a load-time function
				door('registerMember'), // `relay = meta.onTerminal`
				door('registerRecord'), // `push({ fn: opts.onSave, name })`
				door('registerTupleWire'), // its module is imported for a tuple TYPE only
				door('configureNested'), // `Object.assign(nested['sub'], next)`
				door('genericReg.register'), // singleton `new GReg<Relay>()`
				door('importedReg.register'), // singleton of an imported class
				door('registerGuardedAtLoad'), // `if (…) door(h)` at module scope
				door('registerInBlock'), // inside an `if` block of a load-time function
				door('registerNestedWrapper'), // wrapped by a nested function declaration
				door('registerSpread'), // `sinks.push(...list)`
				door('registerTypeWired'), // its wiring module is imported for a type only
				door('registerViaHelper'), // stored by an unexported helper it hands the value to
				'src/core/zz_planted_default.ts#default.register', // `export default Object.freeze(new C())`
				'tools/tool_zz/server/zz_slot.ts#registerToolRelay', // tools/
			].sort(),
		);
		const freshKeys = fresh.map((slot) => slot.key);
		expect(freshKeys).not.toContain(door('rememberRow')); // data: holds nothing to call
		expect(freshKeys).not.toContain(door('plantedReg.keep')); // a private method is no door
		expect(freshKeys).not.toContain(door('rememberLabel')); // stores a data member (`label: 'a' | 'b'`)
		for (const name of ['registerViaSpreadModule', 'registerViaAndModule'])
			expect({
				name,
				kind: kindOf(planted, fresh.find((slot) => slot.key === door(name)) as Slot),
			}).toEqual({ name, kind: 'import_time' });
		expect(
			kindOf(planted, fresh.find((slot) => slot.key === door('registerInClosure')) as Slot),
		).toBe('import_time');
		expect(
			kindOf(planted, fresh.find((slot) => slot.key === door('registerAfterComment')) as Slot),
		).toBe('import_time');
	}, 300_000);

	// THE ONE LIST: a registration dropped from write_process_boot.ts leaves
	// startServer unreached — so startServer holds no twin of its own (an inline
	// registration there would still reach the door and turn this red).
	test('POSITIVE CONTROL: a registration dropped from the ONE list leaves startServer unreached', () => {
		const list = sources.get('src/write_process_boot.ts') as string;
		expect(list).toMatch(/\binitRagHooks\(\);/);
		const planted = new Map(sources);
		planted.set('src/write_process_boot.ts', list.replace(/\binitRagHooks\(\);/g, ''));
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
