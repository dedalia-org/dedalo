/**
 * THE READ-DECLARATION CENSUS (W7 review 2 #7/#8/#13) — every `dbExecute` call in the API
 * declares what it reads back (db/pool.ts ReadDeclaration): `{ columns, table }` for a ROW READ, which
 * is probed and refused before it is sent when it would not fit the request's budget, or
 * `'bounded'`, which is NOT probed. `'bounded'` is self-declared, so it is enumerated HERE: one
 * entry per enclosing function, its exact count and the reason its answer is bounded IN BYTES by
 * the statement's own shape. A site not listed, a count that moved, or a call whose declaration
 * is neither form is red.
 *
 * It is ALSO the gate of the restricted passages (RESTRICTED_TERMS, src/restricted): a row read is
 * blanked inside dbExecute, by the `table` it declares, so a way out that reads any other way
 * would serve hidden text. Two more are therefore red: a statement sent past dbExecute, and a
 * condition or an order over a column of a published table built without asking which cells are
 * hidden (hiddenCells).
 *
 * SHRINK-ONLY: an entry may be removed when its site becomes a row read or disappears. Adding
 * one is a review decision — "LIMIT 1" or "one row by id" is NOT a reason (one row can carry a
 * 50 MB transcription); only an aggregate, schema metadata, a constant, or a capped list of
 * short columns is.
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const PACKAGE_ROOT = join(import.meta.dir, '..');
const SRC = join(PACKAGE_ROOT, 'src');

/** `<file>#<enclosing function>` → [count, reason]. */
const BOUNDED_SITES: Record<string, [number, string]> = {
	'src/db/query-builder.ts#executeQuery': [1, 'COUNT(*) of the list — one aggregate row.'],
	'src/routes/health.ts#probeDatabases': [1, 'SELECT 1 — a constant.'],
	'src/services/search.service.ts#fulltextSearch': [
		1,
		'COUNT(*) of the search — one aggregate row.',
	],
	'src/services/schema.service.ts#fetchAllTables': [
		2,
		'INFORMATION_SCHEMA TABLES and COLUMNS — schema metadata (names, types, estimates), never published data.',
	],
	'src/services/schema.service.ts#fetchTableColumns': [
		1,
		'INFORMATION_SCHEMA COLUMNS of one table — schema metadata.',
	],
	'src/services/schema.service.ts#getTable': [1, 'COUNT(*) of one table — one aggregate row.'],
	'src/services/schema.service.ts#fetchRecordKeys': [
		1,
		'INFORMATION_SCHEMA STATISTICS of one table — schema metadata.',
	],
	'src/services/resolve.service.ts#fetchLastMatches': [
		1,
		'the per-id tally of a non-unique resolve target (owner ruling 2026-12-06): GROUP BY the bound ids — at most MAX_RESOLVE_ROWS (50) aggregate rows of the bound value, a count and a section_id, whatever the column cardinality.',
	],
	'src/services/schema.service.ts#fetchFulltextColumns': [
		1,
		'INFORMATION_SCHEMA STATISTICS of one table — schema metadata.',
	],
	'src/services/av-indexation.service.ts#getTermsForLocator': [
		1,
		'at most MAX_TERMS (10) rows of term_id + term — the indexation cells never leave the database (JSON_TABLE match in SQL).',
	],
};

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sourceFiles(path);
		return entry.name.endsWith('.ts') ? [path] : [];
	});
}

/** The source with comments blanked (offsets kept), so a comment never counts as a call. */
function withoutComments(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
		.replace(/^\s*\/\/.*$/gm, (line) => ' '.repeat(line.length));
}

/** The argument text of the call opening at `open` (the index of its `(`), balanced. */
function callArguments(source: string, open: number): string {
	let depth = 0;
	for (let index = open; index < source.length; index++) {
		const char = source[index];
		if (char === '(') depth++;
		if (char === ')' && --depth === 0) return source.slice(open + 1, index);
	}
	throw new Error(`unbalanced call at offset ${open}`);
}

/** The last named function declared before `offset` — the site's key. */
function enclosingFunction(source: string, offset: number): string {
	const names = [...source.slice(0, offset).matchAll(/function\s+(\w+)\s*[<(]/g)];
	return names.at(-1)?.[1] ?? '<module>';
}

interface Site {
	key: string;
	declaration: 'bounded' | 'columns' | 'unknown';
	text: string;
}

function census(): Site[] {
	const sites: Site[] = [];
	for (const file of sourceFiles(SRC)) {
		const source = withoutComments(readFileSync(file, 'utf8'));
		const rel = relative(PACKAGE_ROOT, file);
		for (const match of source.matchAll(/\bdbExecute\s*(?:<[^>]*>)?\s*\(/g)) {
			const offset = match.index as number;
			// The definition itself is not a call.
			if (/function\s+$/.test(source.slice(Math.max(0, offset - 20), offset))) continue;
			const args = callArguments(source, offset + match[0].length - 1);
			const declaration = /,\s*'bounded'\s*,?\s*$/.test(args)
				? 'bounded'
				: /,\s*\{\s*columns\b[\s\S]*\btable\b[\s\S]*\}\s*,?\s*$/.test(args)
					? 'columns'
					: 'unknown';
			sites.push({
				key: `${rel}#${enclosingFunction(source, offset)}`,
				declaration,
				text: args.slice(-80),
			});
		}
	}
	return sites;
}

describe("every dbExecute declares its read; every 'bounded' site is enumerated with its reason", () => {
	const sites = census();

	test('the census found the calls (anti-vacuity: both forms present)', () => {
		expect(sites.filter((site) => site.declaration === 'bounded').length).toBeGreaterThanOrEqual(9);
		expect(sites.filter((site) => site.declaration === 'columns').length).toBeGreaterThanOrEqual(7);
	});

	test('no call declares its read in any other form (a variable hides it from this census)', () => {
		const unknown = sites.filter((site) => site.declaration === 'unknown');
		expect(unknown.map((site) => `${site.key}: …${site.text}`)).toEqual([]);
	});

	test("the 'bounded' sites are EXACTLY the enumerated ones", () => {
		const counted = new Map<string, number>();
		for (const site of sites.filter((entry) => entry.declaration === 'bounded'))
			counted.set(site.key, (counted.get(site.key) ?? 0) + 1);
		const drift: string[] = [];
		for (const [key, count] of counted) {
			const listed = BOUNDED_SITES[key];
			if (listed === undefined)
				drift.push(`${key}: ${count} unlisted 'bounded' read(s) — a row read declares { columns }`);
			else if (listed[0] !== count)
				drift.push(`${key}: ${count} 'bounded' read(s), the entry says ${listed[0]}`);
		}
		for (const key of Object.keys(BOUNDED_SITES))
			if (!counted.has(key))
				drift.push(`${key}: listed but no longer 'bounded' — remove the entry (shrink-only)`);
		expect(drift).toEqual([]);
	});

	test('every entry carries a reason that is not "one row"', () => {
		for (const [key, [, reason]] of Object.entries(BOUNDED_SITES)) {
			expect(reason.length, key).toBeGreaterThan(10);
			expect(reason, key).not.toMatch(/LIMIT 1|one row(?! of)/i);
		}
	});
});

/** Every code line of src/ that matches, as `file: line`. */
function codeLines(pattern: RegExp): string[] {
	return sourceFiles(SRC).flatMap((file) =>
		withoutComments(readFileSync(file, 'utf8'))
			.split('\n')
			.filter((line) => pattern.test(line))
			.map((line) => `${relative(PACKAGE_ROOT, file)}: ${line.trim()}`),
	);
}

describe('no way past the blanking of the restricted passages', () => {
	test('only db/pool.ts holds a connection or sends a statement', () => {
		const senders = codeLines(/\.unsafe\(|\.reserve\(|new SQL\(|\bgetPool\(|\brunBounded\(/);
		expect(senders.length).toBeGreaterThan(4);
		expect(senders.filter((line) => !line.startsWith('src/db/pool.ts:'))).toEqual([]);
	});

	test('dbExecute blanks every row read before it returns it', () => {
		const pool = withoutComments(readFileSync(join(SRC, 'db/pool.ts'), 'utf8'));
		const body = pool.slice(pool.indexOf('export async function dbExecute'));
		expect(body.slice(0, body.indexOf('return rows as T'))).toMatch(
			/if \(read !== 'bounded'\) await withholdRestricted\(db, rows, read\);/,
		);
	});

	/** Every WHERE over a published table, and what it may compare without asking which cells are hidden. */
	const WHERE_SITES: Record<string, string> = {
		'src/restricted/passages.ts#readTermRows': 'the restriction itself: term_id, and the schema',
		'src/restricted/passages.ts#readSectionTables': 'the publication_schema row, by its id',
		'src/restricted/withheld.ts#scanTable': 'the schema',
		'src/restricted/withheld.ts#scanSql': 'the marks, no word of the client',
		'src/db/column-formats.ts#readPublicationSchemaData': 'the publication_schema row, by its id',
		'src/db/query-builder.ts#executeQuery': 'GUARDED',
		'src/services/schema.service.ts#fetchAllTables': 'the schema',
		'src/services/schema.service.ts#fetchTableColumns': 'the schema',
		'src/services/schema.service.ts#fetchRecordKeys': 'the schema',
		'src/services/schema.service.ts#fetchFulltextColumns': 'the schema',
		'src/services/av-indexation.service.ts#getSpeakers':
			'the relation cell against the record id, no word of the client',
		'src/services/av-indexation.service.ts#termsForLocatorSql':
			'the indexation cell against the locator, no word of a text',
		'src/services/resolve.service.ts#fetchRowsByIds': 'GUARDED',
		'src/services/resolve.service.ts#fetchLastMatches': 'GUARDED',
		'src/services/search.service.ts#fulltextSearch': 'GUARDED',
		'src/services/search.service.ts#fetchRecordText': 'section_id and lang, keys',
	};

	test('every statement with a condition is listed; those over a chosen column ask first', () => {
		const found = new Map<string, string>();
		for (const file of sourceFiles(SRC)) {
			const source = withoutComments(readFileSync(file, 'utf8'));
			for (const match of source.matchAll(/\bWHERE\b|\bHAVING\b/g)) {
				const name = enclosingFunction(source, match.index);
				const from = source.lastIndexOf(`function ${name}`, match.index);
				const next = source.slice(from + 9).search(/\n(?:export )?(?:async )?function /);
				const body = source.slice(from, next === -1 ? undefined : from + 9 + next);
				found.set(`${relative(PACKAGE_ROOT, file)}#${name}`, body);
			}
		}
		expect([...found.keys()].sort()).toEqual(Object.keys(WHERE_SITES).sort());
		for (const [site, reason] of Object.entries(WHERE_SITES)) {
			if (reason === 'GUARDED')
				expect(found.get(site), site).toMatch(/hiddenCells\(|askableCell\(|searchOf\(/);
		}
	});
});
