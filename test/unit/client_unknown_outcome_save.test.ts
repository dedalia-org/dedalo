/**
 * client_unknown_outcome_save — the client's replay window for an unknown-outcome
 * component save closes BEFORE the server's idempotency ledger forgets the key
 * (RC deep audit RCX-035, lane W12, 2026-12-06).
 *
 * component_common.js holds a save whose outcome is unknown and replays it VERBATIM
 * under its own key (data_manager.replay) — the server's ledger then answers the
 * original's outcome instead of executing it again. That is only true while the
 * ledger still holds the key: past IDEMPOTENCY_TTL_MS (dispatch.ts) the reservation is
 * gone and a replay would EXECUTE — the duplicate this exists to prevent. So the
 * client window must be strictly inside the server TTL, and both are read from their
 * own sources here (a change to either side is measured, not trusted). This proves
 * the AGE half only: the CAPACITY half (a key evicted inside the window by the
 * principal's own cap) is the eviction memory's, gated in client_idempotency_tripwire
 * (RCY-124 leg: the replay is refused replay_unavailable, the record count unchanged).
 *
 * Also: every code the client treats as never-replayable is a real outcome-unknown
 * code of the client classifier (error_dispatch OUTCOME_UNKNOWN_CODES), which
 * client_outcome_unknown_native gates against the real dispatcher.
 * The rendered behaviour is gated in the browser suite
 * (client/dedalo/test/client/js/test_unsaved_guard.js, 'UNKNOWN-OUTCOME SAVE').
 *
 * The replay law has ONE home since RCY-288 (2026-12-11):
 * client/dedalo/core/common/js/unknown_outcome.js — shared by component saves and
 * by every RECORD-CREATING door that is not a component save. Those doors are
 * censused here: a creation rqo (`action: 'create' | 'duplicate' |
 * 'add_new_element' | 'add_child'`) whose request goes out through plain
 * `data_manager.request` is RED — an unknown outcome there is re-executed by the
 * operator's re-click (a NEW key), a second heritage record.
 *
 * DB-less → hermetic tier.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { ToolActionSpec, ToolServerModule } from '../../src/core/tools/module.ts';
import { serveToolClient } from '../helpers/served_tool_client.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');

/** Evaluate a `<name> = <n> * <n> * …` millisecond constant from its source. */
function msConstant(source: string, name: string): number {
	const match = new RegExp(`\\b${name}\\s*=\\s*([0-9_ *]+)`).exec(source);
	if (match === null) throw new Error(`${name} not found`);
	return (match[1] as string)
		.replace(/_/g, '')
		.split('*')
		.map((part) => Number(part.trim()))
		.reduce((a, b) => a * b, 1);
}

function codeSet(source: string, name: string): string[] {
	const start = source.indexOf(`const ${name} = new Set([`);
	if (start < 0) throw new Error(`${name} not found`);
	const body = source.slice(start, source.indexOf('])', start));
	return [...body.matchAll(/'([a-z_.]+)'/g)].map((m) => m[1] as string);
}

describe('unknown-outcome save replay window (RCX-035)', () => {
	const client = read('client/dedalo/core/common/js/unknown_outcome.js');
	const server = read('src/core/api/dispatch.ts');

	test('the client window is strictly inside the server ledger TTL', () => {
		const windowMs = msConstant(client, 'UNKNOWN_SAVE_REPLAY_WINDOW_MS');
		const ttlMs = msConstant(server, 'IDEMPOTENCY_TTL_MS');
		expect(windowMs).toBeGreaterThan(0);
		expect(ttlMs).toBeGreaterThan(0);
		expect(windowMs).toBeLessThan(ttlMs);
	});

	test('never-replayable codes are outcome-unknown codes the classifier knows', () => {
		const nonReplayable = codeSet(client, 'NON_REPLAYABLE_CODES');
		const unknown = codeSet(
			read('client/dedalo/core/common/js/error_dispatch.js'),
			'OUTCOME_UNKNOWN_CODES',
		);
		expect(nonReplayable.length).toBeGreaterThan(0);
		expect(nonReplayable.filter((code) => !unknown.includes(code))).toEqual([]);
		expect(nonReplayable).not.toContain('idempotency.in_progress'); // the leader may still answer
	});
});

// ---------------------------------------------------------------------------
// RCY-288: every record-creating door sends through request_once
// ---------------------------------------------------------------------------

const CREATING_ACTION = /\baction\s*:\s*['"](create|duplicate|add_new_element|add_child)['"]/g;
const TRANSPORT =
	/\b(request_once|data_manager\.request|data_manager\.request_stream|tool_request|fetch)\s*\(/g;

/**
 * Every creation rqo in `source` and the transport that first follows it —
 * BEFORE the next creation rqo: a door whose own send went elsewhere (a
 * wrapper, a bare fetch) must not borrow the next door's request_once.
 */
function creationSends(
	source: string,
): Array<{ action: string; via: string | null; line: number }> {
	const out: Array<{ action: string; via: string | null; line: number }> = [];
	const rqos = [...source.matchAll(CREATING_ACTION)].filter((match) => {
		const at = match.index ?? 0;
		const lineStart = source.lastIndexOf('\n', at) + 1;
		const prefix = source.slice(lineStart, at).trim();
		// doc comments and line comments are prose, not requests
		return !(prefix.startsWith('*') || prefix.startsWith('//'));
	});
	for (const [i, match] of rqos.entries()) {
		const at = match.index ?? 0;
		const bound = rqos[i + 1]?.index ?? source.length;
		TRANSPORT.lastIndex = at;
		const found = TRANSPORT.exec(source);
		const next = found && (found.index ?? 0) < bound ? found : null;
		out.push({
			action: match[1] as string,
			via: next ? (next[1] as string) : null,
			line: source.slice(0, at).split('\n').length,
		});
	}
	return out;
}

/** The next CALL of request_once from `from` (awaited, or handed on by an arrow), or -1. */
function nextRequestOnce(source: string, from: number): number {
	const call = /(?:\bawait |=> )(?=request_once\()/g;
	call.lastIndex = from;
	return call.exec(source) === null ? -1 : call.lastIndex;
}

function browserJsFiles(): string[] {
	const roots = [join(REPO_ROOT, 'client', 'dedalo', 'core'), join(REPO_ROOT, 'tools')];
	const files: string[] = [];
	const walk = (dir: string): void => {
		for (const name of readdirSync(dir)) {
			if (name === 'node_modules' || name === 'test' || name === 'server' || name === 'lib')
				continue;
			const path = join(dir, name);
			const st = statSync(path);
			if (st.isDirectory()) walk(path);
			else if (name.endsWith('.js') && !name.endsWith('.min.js')) files.push(path);
		}
	};
	for (const root of roots) walk(root);
	return files;
}

describe('record-creating doors never re-execute an unknown outcome (RCY-288)', () => {
	test('every creation rqo in the browser client goes out through request_once', () => {
		const offenders: string[] = [];
		let seen = 0;
		for (const file of browserJsFiles()) {
			const source = readFileSync(file, 'utf8');
			for (const send of creationSends(source)) {
				seen++;
				if (send.via !== 'request_once') {
					offenders.push(
						`${relative(REPO_ROOT, file)}:${send.line} action '${send.action}' via ${send.via ?? 'nothing'}`,
					);
				}
			}
		}
		// the census is not vacuous: the portal/select '+', section New/Duplicate,
		// ts add_child, notes, references, dataframe, graph, presets, tool doors
		expect(seen).toBeGreaterThanOrEqual(14);
		expect(offenders).toEqual([]);
	});

	test('planted controls: a plain request is caught, a request_once is not, prose is skipped', () => {
		const red = creationSends(
			"const rqo = {action:'create', source}\nawait data_manager.request({body:rqo})",
		);
		expect(red).toEqual([{ action: 'create', via: 'data_manager.request', line: 1 }]);
		const green = creationSends(
			"const rqo = {action : 'add_new_element'}\nawait request_once('k', {body:rqo})",
		);
		expect(green.map((s) => s.via)).toEqual(['request_once']);
		expect(creationSends("* sends action: 'create' to the API\n// action:'duplicate'")).toEqual([]);
		// a door sent through a wrapper does not borrow the NEXT door's request_once
		const borrowed = creationSends(
			"const a = {action:'create'}\nawait self.send_create(a)\nconst b = {action:'duplicate'}\nawait request_once('k', {body:b})",
		);
		expect(borrowed.map((s) => s.via)).toEqual([null, 'request_once']);
		expect(creationSends("const a = {action:'create'}\nawait fetch(url, {body:a})")[0]?.via).toBe(
			'fetch',
		);
	});

	// SPELLING PIN, not the outcome: request_once stamps a retries:1 door anyway
	// (Math.max(2, …)), and THAT is gated by test_unsaved_guard ('a door asking
	// retries:1 is stamped anyway'). This only keeps the portal door from asking
	// for the pre-ledger single attempt it used to.
	test('the portal add_new_element door no longer asks retries:1 (spelling pin)', () => {
		const portal = read('client/dedalo/core/component_portal/js/component_portal.js');
		const body = portal.slice(
			portal.indexOf('const add_new_element_locked'),
			portal.indexOf('//end add_new_element_locked'),
		);
		expect(body).toContain('request_once(');
		expect(body).not.toMatch(/retries\s*:\s*1\b/);
	});
});

// RCZ-288: a TOOL creates records from one click too, and its action names no creation
// rqo, so the census above never saw it: the imports went out unkeyed (`retries: 1`)
// and their buttons re-armed on a lost answer — a second click ran the import again.
// Derived from the CALLS, per ACTION: an action creates when its handler reaches a create
// primitive, by name, through the tool's own functions and the `src/` ones, to a fixpoint
// (a hand-written list of primitives missed the hierarchy provisioner).
const CREATE_PRIMITIVES = [
	'createSectionRecord',
	'duplicateSectionRecord',
	'insertMatrixRecordWithCounter',
	'toolAddNewElementAccess', // what a tool must mint for a save's `add_new_element`
	'importMappedRecords',
];
/** Functions that reach a primitive without making their callers creators. */
const NOT_A_CREATION: Readonly<Record<string, string>> = {
	applyAddNewElement:
		"the save's `add_new_element` action: refused to a tool without the minted access (a primitive above), so a tool that only saves a value never creates",
	saveUserActivity: 'the daily statistics row, one per user and day whoever asks',
};

/** A top-level function, declared or held by a const. */
const DECLARED =
	/^(?:export )?(?:(?:async )?function\*? |const (?=\w+(?:: [^=]+)? = (?:async )?(?:\(|function)))(\w+)/;

/** function name → the names it calls, over the top-level functions of `source`. */
function callsByFunction(source: string, into: Map<string, Set<string>>): void {
	const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');
	let current: Set<string> | null = null;
	for (const line of code.split('\n')) {
		const declared = DECLARED.exec(line);
		if (declared !== null) {
			current = into.get(declared[1] as string) ?? new Set();
			into.set(declared[1] as string, current);
		}
		for (const call of line.slice(declared?.[0].length ?? 0).matchAll(/(\w+)\(/g)) {
			current?.add(call[1] as string);
		}
		if (/^\S.*;$|^}$/.test(line)) current = null;
	}
}

/** Every function name that reaches a create primitive. */
function creatorNames(calls: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
	const creators = new Set(CREATE_PRIMITIVES);
	for (let grew = true; grew; ) {
		grew = false;
		for (const [name, called] of calls) {
			if (creators.has(name) || name in NOT_A_CREATION) continue;
			if ([...called].some((callee) => creators.has(callee))) {
				creators.add(name);
				grew = true;
			}
		}
	}
	return creators;
}

/** The tool's own functions over the engine's: a name the tool declares is the tool's. */
function callsOfTool(
	sources: readonly string[],
	engine: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, ReadonlySet<string>> {
	const own = new Map<string, Set<string>>();
	for (const source of sources) callsByFunction(source, own);
	return new Map<string, ReadonlySet<string>>([...engine, ...own]);
}

/** The actions whose handler reaches a creator: a declared function by name, or inline. */
function creatingActions(
	apiActions: ToolServerModule['apiActions'],
	calls: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
	const creators = creatorNames(calls);
	return Object.entries(apiActions)
		.filter(([, { handler }]) => {
			if (calls.has(handler.name)) return creators.has(handler.name);
			// written in place, or returned by its builder under its own name; a wrapper's
			// closure hides what it calls
			if (!handler.name) throw new Error('unreadable handler');
			return namesCalled(handler.toString()).some((name) => creators.has(name));
		})
		.map(([action]) => action)
		.sort();
}

const namesCalled = (source: string): string[] =>
	[...source.matchAll(/(\w+)\(/g)].map((call) => call[1] as string);

/**
 * engine creator → times the tool's source names it, imports and types apart. Whatever the
 * shape (a reference, a method, a wrapper's closure the action view cannot follow), a
 * creation added to a tool moves this count.
 */
function creatorUses(
	sources: readonly string[],
	engine: ReadonlyMap<string, ReadonlySet<string>>,
): Record<string, number> {
	const creators = creatorNames(engine);
	const own = callsOfTool(sources, new Map());
	const uses: Record<string, number> = {};
	for (const source of sources) {
		const code = source
			.replace(/\/\*[\s\S]*?\*\//g, '')
			.replace(/(^|\s)\/\/[^\n]*/g, '$1')
			.replace(/^import [^;]*;$|const \{[^}]*\} = await import\(/gm, '');
		for (const [, isType, name] of code.matchAll(/(\btypeof )?\b(\w+)\b/g)) {
			if (isType !== undefined || !creators.has(name as string) || own.has(name as string))
				continue;
			uses[name as string] = (uses[name as string] ?? 0) + 1;
		}
	}
	return uses;
}

/**
 * `uses`: creatorUses of the tool. `actions`: action → how a lost answer is kept from creating twice: `'once'` (the client sends it
 * through request_once) or the reason it needs no key. A new creating action, or
 * another creation in one already here, is red until it is judged.
 */
interface ToolDoor {
	readonly uses: Readonly<Record<string, number>>;
	readonly actions: Readonly<Record<string, 'once' | { exempt: string }>>;
}
const RUN_RECORD = 'creates its own run record (dd800) only; ';
const LOCKS =
	'stamped, and an unknown outcome LOCKS the panel: only the operator’s explicit decision re-arms it (test_acquisition_commit_honesty)';
const TOOL_DOORS: Readonly<Record<string, ToolDoor>> = {
	tool_import_dedalo_csv: {
		uses: { createSectionRecord: 1, executeCsvImport: 1 },
		actions: { import_files: 'once' },
	},
	tool_import_files: {
		uses: { createBulkProcessRecord: 1, createSectionRecord: 3, toolAddNewElementAccess: 1 },
		actions: { import_files: 'once' },
	},
	tool_import_marc21: { uses: { importMappedRecords: 1 }, actions: { import_files: 'once' } },
	tool_import_rdf: {
		uses: { createBulkProcessRecord: 1, createSectionRecord: 1 },
		actions: { get_rdf_data: 'once' },
	},
	tool_import_zotero: { uses: { importMappedRecords: 1 }, actions: { import_files: 'once' } },
	tool_posterframe: {
		uses: { toolAddNewElementAccess: 1 },
		actions: { create_identifying_image: 'once' },
	},
	tool_bibliography_acquisition: {
		uses: { createBulkProcessRecord: 1, createSectionRecord: 3 },
		actions: { commit_publications: { exempt: LOCKS } },
	},
	tool_numisdata_acquisition: {
		uses: { createBulkProcessRecord: 1, createSectionRecord: 3, toolAddNewElementAccess: 1 },
		actions: { commit_lots: { exempt: LOCKS } },
	},
	tool_propagate_component_data: {
		uses: { createSectionRecord: 1 },
		actions: {
			propagate_component_data: {
				exempt: `${RUN_RECORD}the same values written twice are the same`,
			},
		},
	},
	tool_time_machine: {
		uses: { createSectionRecord: 1 },
		actions: {
			bulk_revert_process: {
				exempt: `${RUN_RECORD}a restore repeated restores the same state`,
			},
		},
	},
	tool_update_cache: {
		uses: { createSectionRecord: 1 },
		actions: {
			update_cache: { exempt: `${RUN_RECORD}a cache rebuilt twice is the same cache` },
		},
	},
	tool_hierarchy: {
		uses: { ensureHierarchy: 1, rebuildHierarchy: 1 },
		actions: {
			generate_virtual_section: {
				exempt:
					'converges: the virtual sections and the root term are found before they are created; the forced rebuild deletes the hierarchy’s ontology before it provisions it again, so a second run replaces, it never adds',
			},
		},
	},
	tool_ontology: {
		uses: { syncOntologyActivation: 2 },
		actions: {
			set_records_in_dd_ontology: {
				exempt: 'settles the main node of a TLD: found, or created once',
			},
		},
	},
	tool_ontology_parser: {
		uses: { rebuildOntologies: 1 },
		actions: {
			regenerate_ontologies: {
				exempt: 'settles the same main nodes: found, or created once',
			},
		},
	},
};

/** The transport that sends each `create_source(x, '<action>')` of a source text. */
function toolSends(source: string, action: string): Array<string | null> {
	const sites = source.matchAll(
		new RegExp(`create_source\\(\\s*\\w+\\s*,\\s*'${action}'\\s*\\)`, 'g'),
	);
	return [...sites].map((site) => {
		TRANSPORT.lastIndex = site.index ?? 0;
		return TRANSPORT.exec(source)?.[1] ?? null;
	});
}

describe('a tool that creates records from a click sends it once (RCZ-288)', () => {
	const toolsRoot = join(REPO_ROOT, 'tools');
	const sourcesUnder = (dir: string, ext: string): string[] =>
		existsSync(dir)
			? readdirSync(dir, { recursive: true })
					.map(String)
					.filter((name) => name.endsWith(ext) && !name.includes('node_modules'))
					.map((name) => readFileSync(join(dir, name), 'utf8'))
			: [];

	test('every tool action that creates records has a row', async () => {
		const calls = new Map<string, Set<string>>();
		for (const source of sourcesUnder(join(REPO_ROOT, 'src'), '.ts')) {
			callsByFunction(source, calls);
		}
		for (const name of Object.keys(NOT_A_CREATION)) expect(calls.has(name)).toBe(true);
		const found: Record<string, { uses: Record<string, number>; actions: string[] }> = {};
		let judged = 0;
		for (const name of readdirSync(toolsRoot)) {
			const entry = join(toolsRoot, name, 'server', 'index.ts');
			if (!existsSync(entry)) continue;
			const { tool } = (await import(entry)) as { tool: ToolServerModule };
			const sources = sourcesUnder(join(toolsRoot, name, 'server'), '.ts');
			judged += Object.keys(tool.apiActions).length;
			const actions = creatingActions(tool.apiActions, callsOfTool(sources, calls));
			const uses = creatorUses(sources, calls);
			if (actions.length > 0 || Object.keys(uses).length > 0) found[name] = { uses, actions };
		}
		expect(judged).toBeGreaterThan(50);
		expect(found).toEqual(
			Object.fromEntries(
				Object.entries(TOOL_DOORS).map(([name, door]) => [
					name,
					{ uses: door.uses, actions: Object.keys(door.actions).sort() },
				]),
			),
		);
	});

	test('planted control: a creation behind two wrappers is reached, an exempt door is not', () => {
		const calls = new Map<string, Set<string>>();
		callsByFunction(
			[
				'export async function zzOuter(',
				'	input: { id: number },',
				'): Promise<void> {',
				'	await zzInner(input);',
				'}',
				'function zzInner(input) {',
				'	return createSectionRecord(input);',
				'}',
				'function zzReader() {',
				'	// createSectionRecord(',
				'	return readRecord();',
				'}',
				'function applyAddNewElement() {',
				'	return createSectionRecord();',
				'}',
				'function zzSaver() {',
				'	return applyAddNewElement();',
				'}',
			].join('\n'),
			calls,
		);
		const creators = creatorNames(calls);
		expect(['zzOuter', 'zzInner', 'zzReader', 'zzSaver'].filter((n) => creators.has(n))).toEqual([
			'zzOuter',
			'zzInner',
		]);
	});

	for (const [tool, door] of Object.entries(TOOL_DOORS)) {
		for (const [action, how] of Object.entries(door.actions)) {
			if (how !== 'once') continue;
			test(`${tool}: ${action} goes out through request_once`, () => {
				const sends = sourcesUnder(join(toolsRoot, tool, 'js'), '.js').flatMap((source) =>
					toolSends(source, action),
				);
				expect(sends).toEqual(['request_once']);
			});
		}
	}

	test('planted control: a second action behind the tool’s own wrapper is caught; a namesake is the tool’s', () => {
		const engine = new Map([['findOrCreate', new Set(['createSectionRecord'])]]);
		const own = `async function commitOne(item) {
	await createSectionRecord(item);
}
async function quickAdd(request) {
	await commitOne(request);
}
function findOrCreate(plan) {
	return plan;
}
function previewPlan(request) {
	return findOrCreate(request);
}
const heldByConst = async (request) => {
	await commitOne(request);
};`;
		const action = (handler: unknown) => ({ handler }) as unknown as ToolActionSpec;
		const actions = {
			quick_add: action({ name: 'quickAdd' }),
			preview: action({ name: 'previewPlan' }),
			held: action({ name: 'heldByConst' }),
			inline: action({ name: 'handler', toString: () => 'async (r) => commitOne(r)' }),
		};
		const calls = callsOfTool([own], engine);
		expect(creatingActions(actions, calls)).toEqual(['held', 'inline', 'quick_add']);
		expect(() => creatingActions({ wrapped: action({ name: '' }) }, calls)).toThrow('unreadable');
	});

	test('planted control: a creation is counted whatever its shape; a namesake, a type or a comment is not', () => {
		const engine = new Map([['findOrCreate', new Set(['createSectionRecord'])]]);
		const source = `import { createSectionRecord } from './create_record.ts';
// createSectionRecord(
const { createSectionRecord } = await import('./create_record.ts');
interface Seams { create: typeof createSectionRecord }
function findOrCreate(plan) {
	return plan;
}
await Promise.all(items.map(createSectionRecord));
class Run {
	commit(item) { return createSectionRecord(item); }
}
const steps = { commit: (item) => createSectionRecord(item) };
findOrCreate(steps);`;
		expect(creatorUses([source], engine)).toEqual({ createSectionRecord: 3 });
	});

	test('planted control: an unkeyed import is caught', () => {
		const old =
			"const source = create_source(self, 'import_files')\ndata_manager.request({retries: 1})";
		expect(toolSends(old, 'import_files')).toEqual(['data_manager.request']);
	});
});

// RCY-288 residual: a replayed creation may answer an EARLIER record (the
// ledger's idempotent_replay), marked `earlier_creation` by request_once. A door
// that renders its creation answer as the component's CURRENT state
// (`tmp_api_response`) would show the field as it stood minutes ago — so every
// such door reads the mark. Outcome for the portal door: test_component_portal
// ('answered by an EARLIER creation re-reads'); this census holds the rest.
describe('a creation answer rendered as state re-reads when it is the earlier record', () => {
	test('every request_once door that feeds tmp_api_response reads earlier_creation', () => {
		const offenders: string[] = [];
		let doors = 0;
		for (const file of browserJsFiles()) {
			const source = readFileSync(file, 'utf8');
			let from = 0;
			for (;;) {
				const at = nextRequestOnce(source, from);
				if (at < 0) break;
				from = at + 1;
				// the door's own function: up to the next top-level //end marker
				const end = source.indexOf('//end ', at);
				const door = source.slice(at, end < 0 ? undefined : end);
				const feeds = door.match(/tmp_api_response\s*:\s*([^\n,}]+)/);
				if (!feeds) continue;
				doors++;
				// two sound shapes: the feed itself is chosen by the mark, or the door
				// has already RETURNED on the mark before it feeds anything
				const before_feed = door.slice(0, feeds.index);
				const returned_on_mark =
					/\bif \(is_earlier_creation\(api_response\)\) \{\n(?:(?!\n\t\})[\s\S])*\n\t\treturn\b/.test(
						before_feed,
					);
				if (!returned_on_mark && !/earlier_creation/.test(feeds[1] as string)) {
					offenders.push(
						`${relative(REPO_ROOT, file)}:${source.slice(0, at).split('\n').length} tmp_api_response: ${(feeds[1] as string).trim()}`,
					);
				}
			}
		}
		// not vacuous: the portal and the select '+'
		expect(doors).toBeGreaterThanOrEqual(2);
		expect(offenders).toEqual([]);
	});
});

// RCY-288 review: a door that goes on to WRITE this gesture's data into the
// created record (graph nexus, presets, layouts, notes, frames, tag notes) wrote
// it into the EARLIER record — one the operator may have catalogued since —
// under a notice saying nothing new was created. Every request_once door reads
// the mark (is_earlier_creation / earlier_creation) between its call and its
// function's end, or is a SHOW door named here with its reason: it only opens or
// shows the record, which the notice names as the earlier attempt's.
const SHOW_ONLY_DOORS: Readonly<Record<string, string>> = {
	'ts.add_child':
		'shows the term under its parent; its one writing caller (drag_and_drop on_drop → cataloguing) reads the mark itself (leg below)',
	'import_csv.import_files': 'follows the job the answer names; writes nothing itself',
	'import_files.import_files': 'follows the process the answer names; writes nothing itself',
	'import_marc21.import_files': 'shows the outcome of the run; writes nothing itself',
	'import_zotero.import_files': 'shows the report of the run; writes nothing itself',
	'import_rdf.get_rdf_data': 'shows the report of the run; writes nothing itself',
	'posterframe.create_identifying_image': 'the image is in its portal; writes nothing itself',
};

describe('no door writes into an earlier creation', () => {
	test('every request_once door reads the mark, or is a named show-only door', () => {
		const offenders: string[] = [];
		const seenShow = new Set<string>();
		let doors = 0;
		for (const file of browserJsFiles()) {
			const source = readFileSync(file, 'utf8');
			let from = 0;
			for (;;) {
				const at = nextRequestOnce(source, from);
				if (at < 0) break;
				from = at + 1;
				doors++;
				const key = source.slice(at).match(/^request_once\(\s*'([a-z0-9_.]+)\|/)?.[1] ?? '?';
				const end = source.indexOf('//end ', at);
				const door = source.slice(at, end < 0 ? undefined : end);
				if (
					/\bis_earlier_creation\(|\bearlier_creation\b|\bbelongs_to_another_attempt\(/.test(door)
				)
					continue;
				if (key in SHOW_ONLY_DOORS) {
					seenShow.add(key);
					continue;
				}
				offenders.push(
					`${relative(REPO_ROOT, file)}:${source.slice(0, at).split('\n').length} ${key}`,
				);
			}
		}
		// not vacuous: every creating door of the client (14 at the time of writing)
		expect(doors).toBeGreaterThanOrEqual(14);
		expect(offenders).toEqual([]);
		// the exemptions are exact: a show door that starts reading the mark (or
		// disappears) leaves the list
		expect([...seenShow].sort()).toEqual(Object.keys(SHOW_ONLY_DOORS).sort());
	});

	// section.create_section / duplicate_section hand their caller an id. By default it
	// is a record THIS call created (test_unsaved_guard.js drives them); a caller that
	// asks for the earlier one only opens it (RCZ-206: tool_identify wrote into it).
	test('only doors that open the record ask a section for an earlier one', () => {
		const askers = browserJsFiles()
			.filter((file) => /\bshow_earlier\s*:\s*true\b/.test(readFileSync(file, 'utf8')))
			.map((file) => relative(REPO_ROOT, file));
		expect(askers.sort()).toEqual([
			'client/dedalo/core/section/js/section.js', // New, Duplicate: navigate to it
			'client/dedalo/core/ts_object/js/render_ts_line.js', // shows the copy in its branch
		]);
	});

	test('the thesaurus drop reads the mark BEFORE it hands the term to the cataloguing write', () => {
		const dnd = read('client/dedalo/core/ts_object/js/drag_and_drop.js');
		const body = dnd.slice(dnd.indexOf('await self.add_child('), dnd.indexOf('//end on_drop'));
		const guard = body.indexOf('is_earlier_creation(response)');
		const publish = body.indexOf('event_manager.publish(`ts_add_child_');
		expect(guard).toBeGreaterThan(-1);
		expect(publish).toBeGreaterThan(guard);
	});
});

// RCY-288 owner ruling (2026-12-13): the AUTOMATIC settle of a lost answer may
// find that the earlier attempt DID create the record. A door whose result is
// VISIBLE in place (the portal/select '+' links a record into the field, the
// thesaurus '+' adds a term under its parent) must then show it — the notice
// names a record the operator can see — so it hands request_once its own
// refresh (`on_settled`). Opening doors (section New/Duplicate) and two-step
// writing doors show nothing in place.
const REFRESHING_DOORS: Readonly<Record<string, string>> = {
	'portal.add_new_element': 'client/dedalo/core/component_portal/js/component_portal.js',
	'select.add_new_element': 'client/dedalo/core/component_select/js/component_select.js',
	'ts.add_child': 'client/dedalo/core/ts_object/js/ts_object.js',
};

describe('a door showing its creation in place refreshes when the settle finds it', () => {
	for (const [key, file] of Object.entries(REFRESHING_DOORS)) {
		test(`${key} passes on_settled to request_once`, () => {
			const source = read(file);
			const at = source.indexOf(`'${key}|`);
			expect(at, `${key} door found`).toBeGreaterThan(-1);
			// the door's options object follows its key: a FUNCTION, never null
			const options = source.slice(at, at + 800);
			expect(source.lastIndexOf('request_once(', at)).toBeGreaterThan(at - 200);
			expect(options).toMatch(/\bon_settled\s*:\s*\(\w*\)\s*=>/);
		});
	}
});

describe('a term move whose answer was lost', () => {
	type Term = { ts_id: string; section_tipo: string; section_id: number };
	const TS = 'core/ts_object/js';
	const term = (section_id: number): Term => ({
		ts_id: `test52_${section_id}`,
		section_tipo: 'test52',
		section_id,
	});
	const ids = (level: { children_data: { ar_children_data: Term[] } }) =>
		level.children_data.ar_children_data.map((el) => el.section_id);

	test('a term held past the loaded page is not drawn under the parent it left (RDF-53)', async () => {
		const globals = globalThis as unknown as Record<string, unknown>;
		const before = ['get_label', 'SHOW_DEBUG'].map((key) => [key, globals[key]] as const);
		Object.assign(globals, { get_label: {}, SHOW_DEBUG: false });
		const told: string[] = [];
		const served = serveToolClient(
			[],
			{
				common: function common() {},
				event_manager: { publish: (_: string, { type }: { type: string }) => told.push(type) },
				outcome_unknown: () => true,
				bound_sqo_limit: (limit: number) => limit,
			},
			[`${TS}/ts_object.js`, `${TS}/sibling_order.js`, 'core/common/js/api_error.js'],
		);
		try {
			const { ts_object } = await served.load(`${TS}/ts_object.js`);
			const { ApiError } = await served.load('core/common/js/api_error.js');
			// what the server holds, by parent; each level loaded one page of 2
			const stored: Record<number, Term[]> = {
				1: [term(11), term(12), term(13), term(99)],
				2: [term(21), term(22), term(23)],
			};
			const level = (section_id: number, waiting: Term[]) =>
				Object.assign(Object.create(ts_object.prototype), {
					...term(section_id),
					status: 'rendered',
					children_container: {},
					children_data: {
						ar_children_data: [...(stored[section_id] ?? []).slice(0, 2), ...waiting],
						pagination: { total: stored[section_id]?.length, limit: 2, offset: 0 },
						out_of_place: waiting.map((el) => `${el.section_tipo}_${el.section_id}`),
					},
					get_children_data: async ({ pagination }: { pagination: { limit: number } }) => ({
						ar_children_data: (stored[section_id] ?? []).slice(0, pagination.limit),
						pagination: { ...pagination, total: stored[section_id]?.length },
					}),
					async update_children_state(
						this: { children_data: unknown },
						options: { children_data: unknown },
					) {
						this.children_data = options.children_data;
						return true;
					},
				});
			const old_parent = level(1, [term(99)]);
			const target = level(2, []);
			expect(ids(old_parent), 'held after the loaded page').toEqual([11, 12, 99]);
			target.update_parent_data = async () => {
				stored[2]?.push(...(stored[1]?.splice(3) ?? []));
				return { ok: false, error: new ApiError({ code: 'client.timeout' }) };
			};
			await target.swap_parent({
				moving_instance: term(99),
				old_parent_instance: old_parent,
			});
			expect(told).toEqual(['warning']);
			expect(ids(old_parent)).toEqual([11, 12]);
			expect(ids(target)).toEqual([21, 22]);
			expect(old_parent.children_data.out_of_place).toEqual([]);
			// an add still keeps what waits past the loaded page (RDA-1220)
			const searched = level(2, [term(99)]);
			await searched.reload_children_after_add();
			expect(ids(searched)).toEqual([21, 22, 99]);
		} finally {
			rmSync(served.root, { recursive: true, force: true });
			for (const [key, value] of before) {
				if (value === undefined) Reflect.deleteProperty(globals, key);
				else globals[key] = value;
			}
		}
	});
});
