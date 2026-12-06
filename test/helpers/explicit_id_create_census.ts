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
 * The CONFIRMATION's provenance is a TYPE (review fold 0d3bbc764a S2): the confirmation
 * is the branded `LargeRaiseConfirmation` (db/explicit_id_guard.ts) whose only producer
 * is the judge `largeRaiseConfirmed()`; tsc refuses a raw value. What stays lexical here
 * is the brand's integrity — {@link brandCastsIn}: no cast to the brand, no alias of it,
 * no cast written under a confirmation key, outside its one producer.
 *
 * The corpus is the shared write-path lister (`write_path_corpus.ts`: src/ + tools/ +
 * scripts/, test files excluded).
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
 * Whether a gate ASSERTS the refusal of `door`: the string `<door>: section_id` is an
 * argument of a MATCHER chained on `expect(…)` (`.toContain(…)`, `.rejects.toThrow(…)`),
 * in a chain with no `.not`, comments blanked. A comment, a bare string, a negated
 * matcher or `expect`'s own failure-message argument is no assertion (reviews 33e3a9097d
 * S3 #5, 0d3bbc764a S3 #3/#5/#7).
 */
export function doorAssertedIn(gateSource: string, door: string): boolean {
	const code = blankNonCode(gateSource, true);
	const needle = `${door}: section_id`;
	for (const match of code.matchAll(/\bexpect\s*\(/g)) {
		let at = callSpan(code, (match.index ?? 0) + match[0].length - 1).close + 1;
		let matched = '';
		let negated = false;
		// the matcher chain: `.ident` repeated, each optionally called
		for (
			let link = /^\s*\.\s*(\w+)\s*/.exec(code.slice(at));
			link;
			link = /^\s*\.\s*(\w+)\s*/.exec(code.slice(at))
		) {
			at += link[0].length;
			if (link[1] === 'not') negated = true;
			if (code[at] !== '(') continue;
			const span = callSpan(code, at);
			matched += span.args.join(',');
			at = span.close + 1;
		}
		if (!negated && matched.includes(needle)) return true;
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

// ── THE BRAND'S INTEGRITY ─────────────────────────────────────────────────────────

/** The brand's one producer — the only file allowed to cast to it. */
export const BRAND_PRODUCER = 'src/core/tools/large_raise_confirm.ts';
/** The brand's declaration (the door's contract). */
export const BRAND_DECLARATION = 'src/core/db/explicit_id_guard.ts';

const CONFIRMATION_KEY = /\b(?:confirmedLargeRaise|largeRaiseConfirmed)\s*:(?!:)/g;
const BRAND_LAUNDERING: readonly [RegExp, string][] = [
	[/\bas\s+LargeRaiseConfirmation\b/g, 'a cast to the brand'],
	[/<\s*LargeRaiseConfirmation\s*>/g, 'an angle-bracket cast to the brand'],
	[/\btype\s+\w+\s*(?:<[^>]*>)?\s*=[^;]*\bLargeRaiseConfirmation\b/g, 'an alias of the brand'],
	[/\bReturnType\s*<\s*typeof\s+largeRaiseConfirmed\b/g, "an alias of the judge's return type"],
];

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

/**
 * Every way one source text could MINT the brand without the judge: a cast to it, an
 * alias of it (a cast through the alias would not name it), a cast written as the value
 * under a confirmation key (`confirmedLargeRaise: raw as never`). `<file>: <what>` each.
 * The producer's one cast is the only one allowed; the declaration may name the type.
 */
export function brandCastsIn(file: string, source: string): string[] {
	const code = blankNonCode(source);
	const found: string[] = [];
	for (const [pattern, what] of BRAND_LAUNDERING) {
		if (file === BRAND_DECLARATION && what === 'an alias of the brand') continue;
		for (const _ of code.matchAll(pattern)) found.push(`${file}: ${what}`);
	}
	for (const key of code.matchAll(CONFIRMATION_KEY)) {
		const value = expressionAt(code, (key.index ?? 0) + key[0].length);
		if (/\bas\b|<\s*\w+\s*>\s*\w/.test(value))
			found.push(`${file}: a cast under a confirmation key`);
	}
	return found;
}

/** Every brand-minting site of the engine (the producer's one cast included). */
export function brandCasts(): string[] {
	return explicitIdCorpus().flatMap((path) =>
		brandCastsIn(path, readFileSync(join(REPO_ROOT, path), 'utf8')),
	);
}
