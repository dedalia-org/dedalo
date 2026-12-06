/**
 * The EXPLICIT-ID create sites of the engine, DERIVED from source (RCX-079 review fold
 * 72cdbc1a9b #3; gate: test/unit/explicit_id_headroom_census_tripwire.test.ts).
 *
 * A create AT an explicit id raises the section's record counter, irreversibly. When the
 * id is USER INPUT the door must ask `assertExplicitIdHeadroom` (db/explicit_id_guard.ts)
 * before it. This scanner finds every call of a create primitive that passes an id —
 * `createSectionRecord` with a 4th argument that is not `undefined`, or any spread
 * argument (the id may ride in it), and every call of the explicit-id inserts — and names
 * its enclosing top-level declaration (`file#name`), with whether that declaration asks
 * the headroom BEFORE the call. A string or comment is no call (both are blanked first).
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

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
}

/** Comments and string/template bodies blanked to spaces (offsets kept). */
function blankNonCode(source: string): string {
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
			out += quote + source.slice(i + 1, j).replace(/[^\n]/g, ' ') + quote;
			i = j + 1;
			continue;
		}
		out += quote;
		i += 1;
	}
	return out;
}

/** The top-level arguments of the call whose '(' is at `open`. */
function callArguments(code: string, open: number): string[] {
	const args: string[] = [];
	let depth = 0;
	let start = open + 1;
	for (let i = open; i < code.length; i++) {
		const ch = code[i];
		if (ch === '(' || ch === '[' || ch === '{') depth += 1;
		else if (ch === ')' || ch === ']' || ch === '}') {
			depth -= 1;
			if (depth === 0) {
				args.push(code.slice(start, i));
				break;
			}
		} else if (ch === ',' && depth === 1) {
			args.push(code.slice(start, i));
			start = i + 1;
		}
	}
	return args.map((arg) => arg.trim()).filter((arg) => arg !== '');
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

/** Every explicit-id create site in one source text. */
export function explicitIdSitesIn(file: string, source: string): ExplicitIdSite[] {
	const code = blankNonCode(source);
	const sites: ExplicitIdSite[] = [];
	const call = new RegExp(`\\b(${Object.keys(PRIMITIVES).join('|')})\\s*\\(`, 'g');
	for (const match of code.matchAll(call)) {
		const primitive = match[1] as string;
		const at = match.index ?? 0;
		// a declaration of the primitive itself is no call
		if (/(?:function\s+|\.)$/.test(code.slice(Math.max(0, at - 9), at))) continue;
		const idArgument = idArgumentOf(primitive, callArguments(code, at + match[0].length - 1));
		if (idArgument === null) continue;
		const declaration = enclosingDeclaration(code, at);
		sites.push({
			caller: `${file}#${declaration.name}`,
			primitive,
			idArgument: idArgument.replace(/\s+/g, ' '),
			asksHeadroom: /\bassertExplicitIdHeadroom\s*\(/.test(code.slice(declaration.start, at)),
		});
	}
	return sites;
}

function sourceFiles(dir: string): string[] {
	const files: string[] = [];
	for (const name of readdirSync(dir)) {
		if (name === 'node_modules' || name.startsWith('.')) continue;
		const path = join(dir, name);
		if (statSync(path).isDirectory()) files.push(...sourceFiles(path));
		else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) files.push(path);
	}
	return files;
}

/** Every explicit-id create site of the engine (`src/`, `tools/`, `scripts/`). */
export function explicitIdCreateSites(root: string): ExplicitIdSite[] {
	return ['src', 'tools', 'scripts'].flatMap((top) =>
		sourceFiles(join(root, top)).flatMap((path) =>
			explicitIdSitesIn(relative(root, path), readFileSync(path, 'utf8')),
		),
	);
}
