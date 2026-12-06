/**
 * The EXPLICIT-ID create sites of the engine, DERIVED from source (RCX-079 review fold
 * 72cdbc1a9b #3, fold 17be5efb3e..79bfb54068 #5/#13; gate:
 * test/unit/explicit_id_headroom_census_tripwire.test.ts).
 *
 * A create AT an explicit id raises the section's record counter, irreversibly. When the
 * id is USER INPUT the door must ask `assertExplicitIdHeadroom` (db/explicit_id_guard.ts)
 * before it. This scanner finds every call of a create primitive that passes an id —
 * `createSectionRecord` with a 4th argument that is not `undefined`, or any spread
 * argument (the id may ride in it), and every call of the explicit-id inserts — whether
 * called bare, as a member (`ns.createSectionRecord(`, a namespace import included) or
 * through an `as` alias (`import { createSectionRecord as mint }`), and names its
 * enclosing top-level declaration (`file#name`), with whether that declaration asks the
 * headroom BEFORE the call and the `door:` strings it asks under. A string or comment is
 * no call (both are blanked first).
 *
 * The second census is the CONFIRMATION's provenance: every value written under a
 * `confirmedLargeRaise:` / `largeRaiseConfirmed:` key must come from the judge
 * (`largeRaiseConfirmed(principal, requested)` — a global admin's `true` only), never
 * from a raw request option. See {@link confirmationWritesIn}.
 *
 * The corpus is the shared write-path lister (`write_path_corpus.ts`: src/ + tools/ +
 * scripts/, test files excluded).
 */

import { readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { REPO_ROOT, writePathSourceFiles } from './write_path_corpus.ts';

/** The primitives, and the argument index of the id (null: the primitive IS explicit-id). */
const PRIMITIVES: Record<string, number | null> = {
	createSectionRecord: 3,
	insertMatrixRecordWithExplicitId: null,
	insertMatrixRecordIfAbsent: null,
	insertExplicitIdRow: null,
};

export interface ExplicitIdSite {
	/** `relative/file.ts#declaration` */
	caller: string;
	primitive: string;
	/** The id argument as source text (`...spread` when it may ride in a spread). */
	idArgument: string;
	/** The declaration calls assertExplicitIdHeadroom before this call. */
	asksHeadroom: boolean;
	/** The `door:` strings of those headroom calls (the door the refusal names). */
	doors: string[];
}

/** Comments — and, unless `keepStrings`, string/template bodies — blanked to spaces (offsets kept). */
function blankNonCode(source: string, keepStrings = false): string {
	let out = '';
	let i = 0;
	while (i < source.length) {
		const two = source.slice(i, i + 2);
		if (two === '//') {
			const end = source.indexOf('\n', i);
			const stop = end === -1 ? source.length : end;
			out += ' '.repeat(stop - i);
			i = stop;
			continue;
		}
		if (two === '/*') {
			const end = source.indexOf('*/', i + 2);
			const stop = end === -1 ? source.length : end + 2;
			out += source.slice(i, stop).replace(/[^\n]/g, ' ');
			i = stop;
			continue;
		}
		const quote = source[i] as string;
		if (quote === "'" || quote === '"' || quote === '`') {
			let j = i + 1;
			while (j < source.length && source[j] !== quote) j += source[j] === '\\' ? 2 : 1;
			const body = source.slice(i + 1, j);
			out += quote + (keepStrings ? body : body.replace(/[^\n]/g, ' ')) + quote;
			i = j + 1;
			continue;
		}
		out += quote;
		i += 1;
	}
	return out;
}

/** The top-level arguments of the call whose '(' is at `open`, with the closing offset. */
function callSpan(code: string, open: number): { args: string[]; close: number } {
	const args: string[] = [];
	let depth = 0;
	let start = open + 1;
	let close = code.length;
	for (let i = open; i < code.length; i++) {
		const ch = code[i];
		if (ch === '(' || ch === '[' || ch === '{') depth += 1;
		else if (ch === ')' || ch === ']' || ch === '}') {
			depth -= 1;
			if (depth === 0) {
				args.push(code.slice(start, i));
				close = i;
				break;
			}
		} else if (ch === ',' && depth === 1) {
			args.push(code.slice(start, i));
			start = i + 1;
		}
	}
	return { args: args.map((arg) => arg.trim()).filter((arg) => arg !== ''), close };
}

/** The id argument a call passes, or null when it passes none. */
function idArgumentOf(primitive: string, args: string[]): string | null {
	const index = PRIMITIVES[primitive];
	const spread = args.find((arg) => arg.startsWith('...'));
	if (index === null || index === undefined) return args[2] ?? '?';
	const id = args[index];
	if (id !== undefined && id !== 'undefined') return id;
	return spread ?? null;
}

/** The top-level declaration enclosing `offset` (the last column-0 declaration before it). */
function enclosingDeclaration(code: string, offset: number): { name: string; start: number } {
	const head = code.slice(0, offset);
	const pattern =
		/^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?\s+(\w+)|(?:const|let)\s+(\w+)|class\s+(\w+))/gm;
	let found = { name: '<module>', start: 0 };
	for (const match of head.matchAll(pattern)) {
		found = { name: match[1] ?? match[2] ?? match[3] ?? '<module>', start: match.index ?? 0 };
	}
	return found;
}

/**
 * The names a file calls each primitive by: the primitive itself plus every `as` alias
 * (`import { p as q }`, `export { p as q }`). A namespace import needs no entry: its
 * calls are member calls, which the scanner counts.
 */
function calledNames(code: string): Map<string, string> {
	const names = new Map<string, string>();
	for (const primitive of Object.keys(PRIMITIVES)) {
		names.set(primitive, primitive);
		for (const alias of code.matchAll(new RegExp(`\\b${primitive}\\s+as\\s+(\\w+)`, 'g'))) {
			names.set(alias[1] as string, primitive);
		}
	}
	return names;
}

/**
 * Whether a gate ASSERTS the refusal of `door`: the string `<door>: section_id` sits in an
 * argument of an `expect(…)` call or of a matcher chained on it (`.toContain(…)`,
 * `.rejects.toThrow(…)`), comments blanked — a comment or a bare string naming it is no
 * assertion (review 33e3a9097d S3 #5).
 */
export function doorAssertedIn(gateSource: string, door: string): boolean {
	const code = blankNonCode(gateSource, true);
	const needle = `${door}: section_id`;
	for (const match of code.matchAll(/\bexpect\s*\(/g)) {
		let span = callSpan(code, (match.index ?? 0) + match[0].length - 1);
		let text = span.args.join(',');
		// the matcher chain: `.ident` repeated, each optionally called
		let at = span.close + 1;
		for (
			let link = /^\s*\.\s*(\w+)\s*/.exec(code.slice(at));
			link;
			link = /^\s*\.\s*(\w+)\s*/.exec(code.slice(at))
		) {
			at += link[0].length;
			if (code[at] !== '(') continue;
			span = callSpan(code, at);
			text += span.args.join(',');
			at = span.close + 1;
		}
		if (text.includes(needle)) return true;
	}
	return false;
}

/** The `door:` strings of the headroom calls in `[from, to)` (read from the RAW source). */
function headroomDoors(source: string, code: string, from: number, to: number): string[] {
	const doors: string[] = [];
	const ask = /\bassertExplicitIdHeadroom\s*\(/g;
	ask.lastIndex = from;
	for (let match = ask.exec(code); match !== null && match.index < to; match = ask.exec(code)) {
		const span = callSpan(code, match.index + match[0].length - 1);
		const raw = source.slice(match.index, span.close);
		for (const door of raw.matchAll(/\bdoor\s*:\s*(['"`])([^'"`]+)\1/g)) {
			doors.push(door[2] as string);
		}
	}
	return doors;
}

/** Every explicit-id create site in one source text. */
export function explicitIdSitesIn(file: string, source: string): ExplicitIdSite[] {
	const code = blankNonCode(source);
	const names = calledNames(code);
	const sites: ExplicitIdSite[] = [];
	const call = new RegExp(`\\b(${[...names.keys()].join('|')})\\s*\\(`, 'g');
	for (const match of code.matchAll(call)) {
		const primitive = names.get(match[1] as string) as string;
		const at = match.index ?? 0;
		// a declaration of the primitive itself is no call (a member call IS one)
		if (/function\*?\s+$/.test(code.slice(Math.max(0, at - 12), at))) continue;
		const span = callSpan(code, at + match[0].length - 1);
		const idArgument = idArgumentOf(primitive, span.args);
		if (idArgument === null) continue;
		const declaration = enclosingDeclaration(code, at);
		const doors = headroomDoors(source, code, declaration.start, at);
		sites.push({
			caller: `${file}#${declaration.name}`,
			primitive,
			idArgument: idArgument.replace(/\s+/g, ' '),
			asksHeadroom: /\bassertExplicitIdHeadroom\s*\(/.test(code.slice(declaration.start, at)),
			doors,
		});
	}
	return sites;
}

/** The engine's source files (the shared write-path lister), repo-relative. */
export function explicitIdCorpus(): string[] {
	return writePathSourceFiles();
}

/** Every explicit-id create site of the engine (`src/`, `tools/`, `scripts/`). */
export function explicitIdCreateSites(): ExplicitIdSite[] {
	return explicitIdCorpus().flatMap((path) =>
		explicitIdSitesIn(path, readFileSync(join(REPO_ROOT, path), 'utf8')),
	);
}

// ── THE CONFIRMATION'S PROVENANCE ────────────────────────────────────────────────

export interface ConfirmationWrite {
	/** `relative/file.ts#declaration` */
	caller: string;
	/** The value expression written under the key, whitespace-collapsed. */
	value: string;
	/** null: the value comes from the judge; else why it does not. */
	refusal: string | null;
}

const CONFIRMATION_KEY = /\b(?:confirmedLargeRaise|largeRaiseConfirmed)\s*:(?!:)/g;
const JUDGE_CALL = /^largeRaiseConfirmed\s*\(/;
const JUDGE_MODULE = 'src/core/tools/large_raise_confirm.ts';
/** A read of a judged field (`x.largeRaiseConfirmed`, `=== true` allowed); group 1 = the receiver. */
const JUDGED_FIELD = /^([\w.?]+?)\??\.largeRaiseConfirmed(?:\s*===\s*true)?$/;

/**
 * The ONLY judged-field reads the census accepts (review 33e3a9097d S2):
 * `file#declaration:receiver` → the confirmation write that STAMPS that field (itself a
 * census write, judged — the gate checks it). Any other receiver (`ctx.options.x`,
 * `body.x`, a raw request) is refused: a field is judged because one named site stamps
 * it with the judge's output, never because of its name.
 */
export const JUDGED_FIELD_READS: Readonly<Record<string, string>> = {
	// CsvExecuteRequest.largeRaiseConfirmed — stamped by the csv tool's importFiles
	// (`largeRaiseConfirmed: largeRaiseConfirmed(ctx.principal, …)`)
	'src/core/tools/import_csv_execute.ts#executeCsvImport:request':
		'tools/tool_import_dedalo_csv/server/index.ts#importFiles',
	// AddressedRecord.address.largeRaiseConfirmed — stamped by withRaiseConfirmation, fed
	// by `largeRaiseConfirmed(principal, options.confirmLargeRaise)`
	'src/core/tools/import_execute.ts#addressedTarget:address':
		'src/core/tools/import_execute.ts#withRaiseConfirmation',
};

/** The judge as a file sees it: imported from its module, no local declaration shadowing it. */
function judgeImportedIn(file: string, source: string, code: string): boolean {
	if (/(?:\bfunction\*?|\b(?:const|let|var|class))\s+largeRaiseConfirmed\b/.test(code))
		return false;
	for (const imp of code.matchAll(/\bimport\s*(?:type\s*)?\{([^}]*)\}\s*from\s*(['"])/g)) {
		const names = (imp[1] as string).split(',').map((name) => name.trim());
		if (!names.includes('largeRaiseConfirmed')) continue;
		const pathStart = (imp.index ?? 0) + imp[0].length;
		const path = source.slice(pathStart, source.indexOf(imp[2] as string, pathStart));
		if (normalize(join(dirname(file), path)) === JUDGE_MODULE) return true;
	}
	return false;
}

interface JudgeScope {
	file: string;
	code: string;
	judgeImported: boolean;
}
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const MAX_HOPS = 4;

/** The expression starting at `from`, up to the first top-level `,` `;` `}` `)` `]`. */
function expressionAt(code: string, from: number): string {
	let depth = 0;
	for (let i = from; i < code.length; i++) {
		const ch = code[i];
		if (ch === '(' || ch === '[' || ch === '{') depth += 1;
		else if (ch === ')' || ch === ']' || ch === '}') {
			if (depth === 0) return code.slice(from, i).trim();
			depth -= 1;
		} else if ((ch === ',' || ch === ';') && depth === 0) return code.slice(from, i).trim();
	}
	return code.slice(from).trim();
}

/** The parameter names of the top-level function declared at `start`. */
function parametersOf(code: string, start: number): string[] {
	const open = code.indexOf('(', start);
	if (open === -1) return [];
	return callSpan(code, open).args.map((param) => (param.match(/^[\w$]+/) ?? [''])[0]);
}

/**
 * Judge a value expression: from the judge (a `largeRaiseConfirmed(` call or a read of a
 * judged field), or a PARAMETER of its enclosing declaration whose every call in the same
 * file passes a judged value at that position (recursively, at most MAX_HOPS).
 */
function judgeValue(scope: JudgeScope, value: string, at: number, hops: number): string | null {
	const { code } = scope;
	const declaration = enclosingDeclaration(code, at);
	if (JUDGE_CALL.test(value)) {
		if (!scope.judgeImported)
			return `largeRaiseConfirmed is not the judge imported from ${JUDGE_MODULE}`;
		if (parametersOf(code, declaration.start).includes('largeRaiseConfirmed')) {
			return `largeRaiseConfirmed is shadowed by a parameter of ${declaration.name}`;
		}
		return null;
	}
	const field = JUDGED_FIELD.exec(value);
	if (field) {
		const read = `${scope.file}#${declaration.name}:${field[1]}`;
		return read in JUDGED_FIELD_READS ? null : `${read} is not a stamped judged field`;
	}
	if (!IDENTIFIER.test(value)) return `not the judge's output: ${value}`;
	if (hops >= MAX_HOPS) return `parameter chain longer than ${MAX_HOPS}: ${value}`;
	const index = parametersOf(code, declaration.start).indexOf(value);
	if (index === -1) return `${value} is not a parameter of ${declaration.name}`;
	// an exported declaration has callers in other files this census does not judge
	if (/^export\b/.test(code.slice(declaration.start))) {
		return `${declaration.name}(${value}) is exported: its callers in other files are not judged`;
	}
	// its calls: every `name(` that is not its own `function name(` declaration
	const calls = [...code.matchAll(new RegExp(`\\b${declaration.name}\\s*\\(`, 'g'))].filter(
		(call) => !/function\*?\s+$/.test(code.slice(Math.max(0, (call.index ?? 0) - 12), call.index)),
	);
	if (calls.length === 0) return `${declaration.name}(${value}) has no call in its file`;
	for (const call of calls) {
		const span = callSpan(code, (call.index ?? 0) + call[0].length - 1);
		const passed = span.args[index];
		if (passed === undefined) return `${declaration.name} called without ${value}`;
		const verdict = judgeValue(scope, passed.replace(/\s+/g, ' '), call.index ?? 0, hops + 1);
		if (verdict !== null) return `${declaration.name}(${value}) ← ${verdict}`;
	}
	return null;
}

/** Every value written under a confirmation key in one source text (type annotations skipped). */
export function confirmationWritesIn(file: string, source: string): ConfirmationWrite[] {
	const code = blankNonCode(source);
	const scope: JudgeScope = { file, code, judgeImported: judgeImportedIn(file, source, code) };
	const writes: ConfirmationWrite[] = [];
	for (const key of code.matchAll(CONFIRMATION_KEY)) {
		const at = key.index ?? 0;
		const value = expressionAt(code, at + key[0].length).replace(/\s+/g, ' ');
		if (value === 'boolean' || value === '') continue; // a type annotation, not a write
		writes.push({
			caller: `${file}#${enclosingDeclaration(code, at).name}`,
			value,
			refusal: judgeValue(scope, value, at, 0),
		});
	}
	return writes;
}

/** Every confirmation write of the engine. */
export function confirmationWrites(): ConfirmationWrite[] {
	return explicitIdCorpus().flatMap((path) =>
		confirmationWritesIn(path, readFileSync(join(REPO_ROOT, path), 'utf8')),
	);
}
