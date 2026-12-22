/**
 * pg_quote ROUND TRIP (plan Q5.6) — the quoting `src/core/db/pg_quote.ts` writes is
 * READ BACK by the real readers, byte for byte, for hostile input:
 *
 *   - a literal through the server, over the pool, and through psql's own lexer
 *     under BOTH `standard_conforming_strings` settings (the setting that decides
 *     what a backslash in '…' means — the reason the module exists);
 *   - an identifier through the server (the result column is named exactly so);
 *   - a `\copy` file name through psql (the file lands under exactly that name);
 *   - the refusals (NUL, an empty identifier, a `\copy` name psql would misread).
 *
 * Read-only against the suite database (SELECTs only); the `\copy` target is a
 * scratch directory removed after.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pgIdent, pgLiteral, pgLiteralList, psqlCopyFile } from '../../src/core/db/pg_quote.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { connFromConfig, runPsqlScript } from '../../src/core/install/pg_exec.ts';

/** A TYPED refusal: an `internal.invariant` DedaloError whose message matches — never a stray TypeError. */
function expectRefused(run: () => unknown, message: RegExp): void {
	let thrown: unknown = null;
	try {
		run();
	} catch (error) {
		thrown = error;
	}
	expect(isDedaloError(thrown) ? thrown.code : thrown).toBe('internal.invariant');
	expect(String((thrown as Error).message)).toMatch(message);
}

/** Values that end, escape or re-open a literal under one reading or another. */
const HOSTILE: readonly string[] = [
	'',
	"'",
	"''",
	'\\',
	"\\'",
	"a\\'; SELECT 'pwned",
	"'; DROP TABLE matrix; --",
	'$$',
	'$q$ x $q$',
	':USER',
	":'DBNAME'",
	"E'\\x41'",
	'tab\there\nnewline\r',
	'ñ € 😀 \u200b',
	'%s %I %L',
	'\\\\x00 \\0 \\n',
];

const hex = (text: string): string => Buffer.from(text, 'utf8').toString('hex');

describe('pgLiteral', () => {
	test('the plain form doubles quotes; a backslash selects the escape-string form', () => {
		expect(pgLiteral('a')).toBe("'a'");
		expect(pgLiteral("it's")).toBe("'it''s'");
		expect(pgLiteral('a\\b')).toBe("E'a\\\\b'");
		expect(pgLiteral("a\\'b")).toBe("E'a\\\\''b'");
		expect(pgLiteralList(['a', "b'"])).toBe("'a', 'b'''");
	});

	test('a NUL is refused, typed', () => {
		expectRefused(() => pgLiteral('a\u0000b'), /NUL/);
	});

	test('the server reads every hostile value back exactly (pool)', async () => {
		for (const value of HOSTILE) {
			const rows = (await sql.unsafe(`SELECT ${pgLiteral(value)}::text AS v`, [])) as {
				v: string;
			}[];
			expect({ value, read: rows[0]?.v }).toEqual({ value, read: value });
		}
	});

	for (const setting of ['on', 'off'] as const) {
		test(`psql and the server read every hostile value back exactly — standard_conforming_strings=${setting}`, async () => {
			const script = [
				`SET standard_conforming_strings = ${setting};`,
				...HOSTILE.map((value) => `SELECT encode(convert_to(${pgLiteral(value)}, 'UTF8'), 'hex');`),
			].join('\n');
			const run = await runPsqlScript(connFromConfig(), script, { flags: ['-tA'] });
			expect(run.exitCode, run.stderr).toBe(0);
			const lines = run.stdout.split('\n').filter((line) => line !== 'SET');
			expect(lines).toEqual(HOSTILE.map(hex));
		});
	}
});

describe('pgIdent', () => {
	test('quotes doubled; empty and NUL refused', () => {
		expect(pgIdent('matrix')).toBe('"matrix"');
		expect(pgIdent('a"b')).toBe('"a""b"');
		expectRefused(() => pgIdent(''), /empty/);
		expectRefused(() => pgIdent('a\u0000'), /NUL/);
	});

	test('the server names the column exactly the hostile identifier', async () => {
		for (const name of ['a"b', 'Select', 'x y', 'ñ', '"', '--', "it's", '\\']) {
			const rows = (await sql.unsafe(`SELECT 1 AS ${pgIdent(name)}`, [])) as Record<
				string,
				unknown
			>[];
			expect({ name, columns: Object.keys(rows[0] ?? {}) }).toEqual({ name, columns: [name] });
		}
	});
});

describe('psqlCopyFile', () => {
	const scratch = mkdtempSync(join(tmpdir(), 'pg-quote-copy-'));
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));

	test("psql writes the file under exactly the quoted name ('…' doubled, spaces kept)", async () => {
		const path = join(scratch, "it's a 'file' $x$ :USER.txt");
		const run = await runPsqlScript(
			connFromConfig(),
			`\\copy (SELECT 'ok') TO ${psqlCopyFile(path)}`,
			{ flags: ['-tA'] },
		);
		expect(run.exitCode, run.stderr).toBe(0);
		expect(readFileSync(path, 'utf8')).toBe('ok\n');
	});

	test('a name psql would read differently is refused, typed', () => {
		for (const path of ['', 'a\\b', 'a\nb', 'a\rb', 'a\u0000b']) {
			expectRefused(() => psqlCopyFile(path), /./);
		}
	});
});
