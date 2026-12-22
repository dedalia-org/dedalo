/**
 * POSTGRES QUOTING — the ONE place a value or a name is turned into SQL TEXT
 * (plan Q5.6, audit P3-27).
 *
 * The pool never needs this: it binds values (`$1`) and Postgres never parses
 * them. But some statements must be TEXT: the psql channel
 * (`src/core/install/pg_exec.ts` `runPsql` / `runPsqlScript`, the installer, the
 * seed compiler, the restore door), and the DDL that takes no bind parameter
 * (`CREATE DATABASE`, `COMMENT ON`, `DROP INDEX`…). There, quoting a value or a
 * name by hand (`'${x}'`, `x.replace(/'/g, "''")`) is correct only while
 * every reader of the text agrees on how a quote and a backslash are read —
 * which is exactly what the server setting `standard_conforming_strings`
 * changes. These two functions are correct WHATEVER that setting says:
 *
 *   - `pgLiteral(value)` doubles every `'`; when the value holds a backslash it
 *     also doubles every `\` and writes the ESCAPE-STRING form `E'…'`, in which
 *     a backslash is an escape under every setting (libpq PQescapeLiteral's rule).
 *     So no setting can turn a backslash in the value into a quote that ends the
 *     literal.
 *   - `pgIdent(name)` doubles every `"` and wraps the name in `"…"`: a quoted
 *     identifier, kept verbatim (case included), whatever it holds.
 *   - `psqlCopyFile(path)` quotes a FILE NAME for psql's own `\copy … FROM/TO
 *     '<file>'` argument, which psql's lexer — not the server — reads: a doubled
 *     quote is a quote, and nothing else is special there. It refuses a
 *     backslash and a line break outright (no path of ours needs one, and psql's
 *     other backslash commands read a backslash as an escape), so every reading
 *     agrees on the name.
 *
 * All REFUSE a NUL character (Postgres text cannot hold one; a client that
 * cuts the text at the NUL would run something else) and pgIdent refuses the
 * empty name (no such identifier). The refusal is an engine invariant, typed.
 *
 * Gates: `test/unit/pg_quote_native.test.ts` (hostile values round-trip
 * byte-exact through the server under BOTH settings, and through psql);
 * `test/unit/pg_quote_tripwire.test.ts` (no quote-doubling anywhere else; in a
 * psql-channel file no value is hand-quoted into SQL text).
 *
 * A LEAF: it imports only the error type.
 */

import { DedaloError } from '../errors/dedalo_error.ts';

/** Refuse what no quoting can carry: a NUL character. */
function refuseNul(text: string, role: 'literal' | 'identifier'): void {
	if (text.includes('\u0000')) {
		throw new DedaloError('internal.invariant', {
			message: `pg_quote: a SQL ${role} cannot hold a NUL character`,
			coordinates: { role },
		});
	}
}

/**
 * A Postgres string literal for `value`, correct under either
 * `standard_conforming_strings` setting: `'it''s'`, or `E'a\\b'` when the value
 * holds a backslash.
 */
export function pgLiteral(value: string): string {
	refuseNul(value, 'literal');
	const quoted = value.replaceAll("'", "''");
	if (!value.includes('\\')) return `'${quoted}'`;
	return `E'${quoted.replaceAll('\\', '\\\\')}'`;
}

/** A Postgres quoted identifier for `name`: `"name"`, every `"` doubled. */
export function pgIdent(name: string): string {
	refuseNul(name, 'identifier');
	if (name === '') {
		throw new DedaloError('internal.invariant', {
			message: 'pg_quote: an SQL identifier cannot be empty',
			coordinates: { role: 'identifier' },
		});
	}
	return `"${name.replaceAll('"', '""')}"`;
}

/** A comma-separated list of literals (`'a', 'b'`), for `IN (…)` / `ARRAY[…]`. */
export function pgLiteralList(values: readonly string[]): string {
	return values.map(pgLiteral).join(', ');
}

/** psql's `\copy` file argument: `'<path>'`, every `'` doubled (see the header). */
export function psqlCopyFile(path: string): string {
	refuseNul(path, 'literal');
	if (path === '' || /[\\\r\n]/.test(path)) {
		throw new DedaloError('internal.invariant', {
			message: 'pg_quote: a \\copy file name must be non-empty, with no backslash or line break',
			coordinates: { role: 'copy_file' },
		});
	}
	return `'${path.replaceAll("'", "''")}'`;
}
