/**
 * HOW A STATEMENT NAMES A TABLE — one pattern for the censuses that count the readers of a
 * table in source text (tm_history_visibility_tripwire, tm_epoch_tripwire). Each used to
 * spell its own, bare name only, so a reader written `FROM "matrix_time_machine"` — an
 * ordinary spelling here — was in neither (RDA-1544).
 *
 * Accepted between the clause and the name: ONLY, a schema, quotes (escaped too, inside a
 * JS string). NOT seen: a name built by concatenation, or received from another module.
 */

/** `ONLY "public".` and the opening quote: everything Postgres allows before the name. */
const BEFORE_NAME = String.raw`\s+(?:ONLY\s+)?(?:\\?"?public\\?"?\.)?\\?"?`;

/** Statements `<clause> <table>`; `clauses` is a regex source (`FROM|JOIN`). Global, any case. */
export function tableStatements(clauses: string, table: string): RegExp {
	return new RegExp(`${clauses}${BEFORE_NAME}${table}(?!\\w)`, 'gi');
}

/** The same through an INTERPOLATED identifier: `FROM "${t}"`, `JOIN public.${t}`. */
export function interpolatedStatements(clauses: string): RegExp {
	return new RegExp(String.raw`${clauses}${BEFORE_NAME}\$\{[^}]+\}`, 'gi');
}

/** One table read in every spelling a census must count, for its planted cases. */
export const spelledReads = (table: string): string[] => [
	`q(\`SELECT 1 FROM ${table}\`)`,
	`q(\`SELECT 1 FROM "${table}" WHERE a = $1\`)`,
	`q("SELECT 1 FROM \\"${table}\\"")`,
	`q(\`SELECT 1 FROM public.${table} t\`)`,
	`q(\`SELECT 1 FROM "public"."${table}"\`)`,
	`q(\`SELECT 1 FROM x JOIN ONLY "${table}" t ON true\`)`,
];
