/**
 * TRIPWIRE — the TS migration lane may touch SHARED rows only as a TAGGED,
 * PINNED seed-defect correction (2026-08-16).
 *
 * WHY THIS EXISTS. `install/db/migrate.ts` is the boot runner for the
 * `dedalo_ts_*` tables this server OWNS. The shared schema — `matrix_*`,
 * `dd_ontology*` — has its own write law: `db/matrix_write.ts` +
 * `ontology/ontology_write.ts`, tx-wrapped and TM-audited, confined by
 * `sql_confinement_tripwire`. That tripwire greps `src/` + `tools/` ONLY, so a
 * `.sql` file under `install/db/migrations/` can UPDATE a shared row at boot
 * outside every chokepoint and no gate notices. `0004_dd560_drop_view_tree.sql`
 * did exactly that — correctly (one row, `@>`-pinned to the exact defective
 * value, no TM by design) — and thereby set a precedent: the NEXT such file
 * might not be pinned, might not be a single row, might not be a correction.
 *
 * THE RULE (stated in migrate.ts's scope header, which this gate reads back so
 * the docs and the gate cannot disagree): shared-schema DML rides the migration
 * lane ONLY as a "SEED-DEFECT CORRECTION on shared rows", and such a statement
 * MUST (1) be an UPDATE — never INSERT / DELETE / TRUNCATE / ALTER / DROP /
 * CREATE on a shared table (a seed is shipped through the ontology, a purge is
 * a tool, a schema change is the installer's); (2) carry the TAG comment
 * `-- SHARED-ROW SEED CORRECTION:` with a reason, in the file; (3) pin its
 * WHERE with a jsonb `@>` containment on the exact defective value, so an
 * operator who has since changed the row (or already fixed it) is never
 * overwritten. Comments are stripped before the DML scan; the tag is looked
 * for in the raw text.
 *
 * THE ONE SCHEMA EXCEPTION (2026-09-27, 0010_tm_role.sql): a "SHARED-SCHEMA
 * ADDITIVE COLUMN". An existing install gets the shared schema through this
 * lane or not at all, so an ALTER on a shared table is admitted ONLY as (a)
 * `ADD COLUMN IF NOT EXISTS <name> <type> [NULL]` — nothing after the type, so
 * no DEFAULT (a rewrite/backfill) and no NOT NULL (a scan) — or (b) `ADD
 * CONSTRAINT <name> CHECK (…) NOT VALID` (no validation scan); in a file
 * tagged `-- SHARED-SCHEMA ADDITIVE COLUMN:` that bounds its lock wait with
 * `SET LOCAL lock_timeout`. Every other ALTER — DROP/RENAME/ALTER COLUMN, a
 * default, a validated constraint, an untagged or unbounded file — stays red.
 *
 * THE SECOND SCHEMA EXCEPTION (2026-11-28, 0016_matrix_pending_task.sql,
 * RCD-24): a "SHARED-SCHEMA NEW MATRIX TABLE". A section the master ontology
 * adds with its own matrix table (dd1604 → dd1618 `matrix_pending_task`) has
 * no other road onto an existing install either. A file tagged
 * `-- SHARED-SCHEMA NEW MATRIX TABLE:` that bounds its lock wait may CREATE a
 * shared table, and is admitted ONLY when EVERY statement of the file is one of:
 * `SET LOCAL lock_timeout`, the seed's own `CREATE SEQUENCE` of a sequence the
 * table's defaults name (spelled `IF NOT EXISTS`), the seed's `CREATE TABLE`
 * (spelled `IF NOT EXISTS`, the seed's constraints inline under the seed's
 * names), the seed's `COMMENT ON TABLE`, the seed's `ALTER SEQUENCE … OWNED
 * BY`. "The seed's" = install/db/seed/schema.sql, statement for statement
 * (whitespace-normalized): a migrated install and a fresh one hold the SAME
 * table. The seed may carry no index or trigger on such a table (the migration
 * could not build it; db_assets declares none). And matrix_pending_task itself
 * is pinned to the EXACT matrix_activity shape (owner ruling: own section_id
 * sequence, never matrix_counter — see the migration header).
 *
 * ANTI-VACUITY: 0004 is pinned as the positive control (it must be found, it
 * must be tagged, its UPDATEs must be `@>`-pinned), and every matcher fires on
 * a synthetic offender.
 *
 * HERMETIC: filesystem reads of tracked files only. No DB, no network.
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';

const REPO = join(import.meta.dir, '..', '..');
const MIGRATIONS_DIR = join(REPO, 'install', 'db', 'migrations');
const RUNNER = join(REPO, 'install', 'db', 'migrate.ts');

/** The tag a shared-row correction file MUST carry (verbatim, a `--` comment). */
const SHARED_ROW_CORRECTION_TAG = '-- SHARED-ROW SEED CORRECTION:';

/** The tag a shared-schema additive-column file MUST carry (verbatim). */
const ADDITIVE_COLUMN_TAG = '-- SHARED-SCHEMA ADDITIVE COLUMN:';

/** The tag a shared-schema new-matrix-table file MUST carry (verbatim). */
const NEW_TABLE_TAG = '-- SHARED-SCHEMA NEW MATRIX TABLE:';

/**
 * CONSTRAINT 4 of the new-table exception (migrate.ts header): every table the
 * lane creates is LEDGERED — its wire-contract entry (engineering/wire_contract/,
 * which must name the table and the migration file) and its WRITER HOME.
 *
 * "One writer" is enforced at RUN TIME, not by this scan (RCD-24 fourth review:
 * four rounds showed a source census of who names the table never converges —
 * barrel re-exports, `export *`, `await import()`). Every matrix_write door
 * refuses the table unless the call carries its CAPABILITY, a Symbol only the
 * writer holds (matrix_write.ts assertWritableTable; the behavioural gate is
 * durable_observer_obligation_native K). What THIS gate claims, and all it
 * claims, is the static half that makes the runtime check mean something: the
 * writer home declares the capability (`const X = Symbol(…)`), registers it for
 * the table (`registerTableWriteCapability(<table>, X)`), and never lets it out —
 * every other use of X is the LAST argument of a call to a door it imports from
 * matrix_write.ts. An export (any form), a return, an assignment, a property, a
 * call to anything else is red. Raw SQL on the table outside the writer homes
 * is sql_confinement_tripwire T2's. A new-table file whose table has no row here
 * is refused, whatever its statements.
 */
interface NewTableLedger {
	wc: string;
	writer: string;
}
const NEW_TABLE_LEDGER: Readonly<Record<string, NewTableLedger>> = {
	matrix_pending_task: {
		wc: 'WC-2026-11-28-durable-observer-obligations',
		writer: 'src/core/section_record/pending_task_store.ts',
	},
};

/** The matrix_write door that records a table's capability. */
const REGISTER_CAPABILITY = 'registerTableWriteCapability';

/** A Babel AST node, as far as the walk needs it. */
type AstNode = { type: string; [key: string]: unknown };

const isAstNode = (value: unknown): value is AstNode =>
	typeof value === 'object' && value !== null && typeof (value as AstNode).type === 'string';

/** Every node of `root` with its parent (pre-order). */
function walkAst(root: AstNode, visit: (node: AstNode, parent: AstNode | null) => void): void {
	const stack: [AstNode, AstNode | null][] = [[root, null]];
	while (stack.length > 0) {
		const [node, parent] = stack.pop() as [AstNode, AstNode | null];
		visit(node, parent);
		for (const [key, value] of Object.entries(node)) {
			if (key === 'loc' || key === 'start' || key === 'end' || key.endsWith('Comments')) continue;
			for (const child of Array.isArray(value) ? value : [value]) {
				if (isAstNode(child)) stack.push([child, node]);
			}
		}
	}
}

/** The local names `source` imports from db/matrix_write.ts. */
function matrixWriteImports(program: AstNode): Set<string> {
	const names = new Set<string>();
	for (const statement of program.body as AstNode[]) {
		if (statement.type !== 'ImportDeclaration') continue;
		if (!String((statement.source as { value: string }).value).endsWith('db/matrix_write.ts'))
			continue;
		for (const specifier of statement.specifiers as AstNode[]) {
			if (specifier.type === 'ImportSpecifier')
				names.add((specifier.local as { name: string }).name);
		}
	}
	return names;
}

/** The top-level `const NAME = '<table>'` names of a module (the table's constant, if any). */
function tableConstants(program: AstNode, table: string): Set<string> {
	const names = new Set<string>();
	for (const statement of program.body as AstNode[]) {
		const declaration =
			statement.type === 'ExportNamedDeclaration'
				? (statement.declaration as AstNode | null)
				: statement;
		if (declaration?.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue;
		for (const declarator of declaration.declarations as AstNode[]) {
			const init = declarator.init as AstNode | null;
			const id = declarator.id as AstNode;
			if (id.type === 'Identifier' && init?.type === 'StringLiteral' && init.value === table)
				names.add(id.name as string);
		}
	}
	return names;
}

/**
 * The capability verdict of one writer home (see {@link NEW_TABLE_LEDGER}): the
 * module source is parsed, never pattern-matched.
 */
function writerViolations(file: string, table: string, writer: string, source: string): string[] {
	let program: AstNode;
	try {
		program = (
			parse(source, { sourceType: 'module', plugins: ['typescript'] }) as unknown as AstNode
		).program as AstNode;
	} catch (error) {
		return [`${file}: writer home '${writer}' does not parse: ${String(error)}`];
	}
	// the capability: a TOP-LEVEL, UNEXPORTED `const X = Symbol(…)`
	const declared: string[] = [];
	for (const statement of program.body as AstNode[]) {
		if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const') continue;
		for (const declarator of statement.declarations as AstNode[]) {
			const init = declarator.init as AstNode | null;
			const callee = init?.type === 'CallExpression' ? (init.callee as AstNode) : null;
			const id = declarator.id as AstNode;
			if (id.type === 'Identifier' && callee?.type === 'Identifier' && callee.name === 'Symbol')
				declared.push(id.name as string);
		}
	}
	if (declared.length !== 1) {
		return [
			`${file}: writer home '${writer}' declares ${declared.length} top-level unexported \`const … = Symbol(…)\` capabilities — exactly one`,
		];
	}
	const capability = declared[0] as string;
	const doors = matrixWriteImports(program);
	const tableNames = tableConstants(program, table);
	const violations: string[] = [];
	let registered = 0;
	walkAst(program, (node, parent) => {
		if (node.type !== 'Identifier' || node.name !== capability || parent === null) return;
		if (parent.type === 'VariableDeclarator' && parent.id === node) return; // the declaration
		const call = parent.type === 'CallExpression' ? parent : null;
		const callee = call?.callee as AstNode | undefined;
		const args = (call?.arguments as AstNode[] | undefined) ?? [];
		const isLastArgument = args.at(-1) === node;
		if (callee?.type === 'Identifier' && doors.has(callee.name as string) && isLastArgument) {
			if (callee.name !== REGISTER_CAPABILITY) return; // a door call carrying it
			const named = args[0];
			const forTable =
				(named?.type === 'StringLiteral' && named.value === table) ||
				(named?.type === 'Identifier' && tableNames.has(named.name as string));
			if (forTable && args.length === 2) registered += 1;
			else
				violations.push(
					`${file}: '${writer}' registers ${capability} for something that is not '${table}'`,
				);
			return;
		}
		const line = (node.loc as { start: { line: number } } | undefined)?.start.line;
		violations.push(
			`${file}: '${writer}':${line} lets ${capability} out (${parent.type}) — it may only be the LAST argument of a matrix_write door call`,
		);
	});
	if (registered !== 1) {
		violations.push(
			`${file}: '${writer}' registers ${capability} for '${table}' ${registered} time(s) through ${REGISTER_CAPABILITY} — exactly once`,
		);
	}
	return violations;
}

/** Constraint 4 for one created table (see {@link NEW_TABLE_LEDGER}). */
function ledgerViolations(
	file: string,
	table: string,
	ledger: Readonly<Record<string, NewTableLedger>>,
	writerSource?: string,
): string[] {
	const entry = ledger[table];
	if (entry === undefined) {
		return [
			`${file}: new table '${table}' has no NEW_TABLE_LEDGER row (its WC entry + writer home)`,
		];
	}
	const read = (path: string): string | null => {
		try {
			return readFileSync(join(REPO, path), 'utf8');
		} catch {
			return null;
		}
	};
	const violations: string[] = [];
	const wc = read(join('engineering', 'wire_contract', `${entry.wc}.md`));
	if (wc === null || !wc.includes(table) || !wc.includes(file)) {
		violations.push(`${file}: '${entry.wc}' is missing or does not name '${table}' and '${file}'`);
	}
	const writer = writerSource ?? read(entry.writer);
	if (writer === null) {
		violations.push(`${file}: writer home '${entry.writer}' is missing`);
		return violations;
	}
	violations.push(...writerViolations(file, table, entry.writer, writer));
	return violations;
}

/** The seed schema a new-table file is judged against, statement for statement. */
const SEED_SCHEMA = join(REPO, 'install', 'db', 'seed', 'schema.sql');

/** The shared-schema tables the TS-owned lane does not own. */
const SHARED_TABLE = String.raw`(?:public\.)?(?:matrix_[a-z0-9_]*|matrix|dd_ontology[a-z0-9_]*)`;

/**
 * The optional words PostgreSQL allows between a DDL/DML verb and its table:
 * `IF EXISTS`, `IF NOT EXISTS`, `ONLY`.
 *
 * (!) These are load-bearing, not tidiness. The first version of this gate
 * spelled the infix only inside `CREATE TABLE`, so it matched
 * `ALTER TABLE matrix_time_machine` but NOT `ALTER TABLE IF EXISTS
 * matrix_time_machine`, `ALTER TABLE ONLY matrix_time_machine`, or
 * `DROP TABLE IF EXISTS matrix_time_machine` — three spellings of the exact
 * statements it exists to forbid, and the third DROPS a shared table. Measured
 * 2026-08-31 by running the gate's own regex over each spelling.
 */
const TABLE_INFIX = String.raw`(?:\s+(?:IF\s+NOT\s+EXISTS|IF\s+EXISTS|ONLY))?`;

/**
 * Statements that are NEVER a correction on a shared table.
 *
 * MERGE AND COPY ADDED 2026-08-31 (P2-21 / GATE-33). Postgres MERGE both
 * inserts and updates shared rows, and in MERGE syntax `UPDATE SET` is never
 * followed by a table name — so BOTH matchers here scored zero on a MERGE
 * statement, verified by replaying them verbatim. The runner executes raw file
 * text through `sql.unsafe` inside a transaction, so a MERGE migration would
 * run at boot OUTSIDE matrix_write, ontology_write, the TM audit and every tag
 * constraint. COPY is the same shape: a bulk load straight into a shared table.
 */
const FORBIDDEN_DML = new RegExp(
	String.raw`\b(INSERT\s+INTO|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?|ALTER\s+TABLE|DROP\s+TABLE|CREATE\s+TABLE|MERGE\s+INTO|COPY)${TABLE_INFIX}\s+"?${SHARED_TABLE}"?\b`,
	'gi',
);
/**
 * INDEX DDL ON A SHARED TABLE (update audit 2026-10-29, U-23). A full-heap index
 * build on a shared table belongs to the ONLINE class (`-- ONLINE MIGRATION:`,
 * install/db/online_migration.ts — `CREATE INDEX CONCURRENTLY`, post-listen);
 * in a boot file it holds the socket closed past the systemd watchdog, which
 * migrate.ts's header said this gate prevented while no matcher looked.
 */
const SHARED_INDEX_DDL = new RegExp(
	String.raw`\b(CREATE\s+(?:UNIQUE\s+)?INDEX\b[^;]*?\bON(?:\s+ONLY)?\s+"?(?:public"?\."?)?${SHARED_TABLE}"?\b|REINDEX\s+(?:TABLE|INDEX)\b)`,
	'gi',
);

/** The tag of an ONLINE file (install/db/online_migration.ts) — the one home of shared index DDL. */
const ONLINE_TAG = '-- ONLINE MIGRATION:';

/**
 * Boot files that built shared indexes BEFORE the online class existed. Frozen
 * history (an applied file is never edited — migrations.lock.json pins it), so
 * the exemption is named, never a pattern; the list only shrinks.
 */
const BOOT_INDEX_GRANDFATHERED: Readonly<Record<string, string>> = {
	'0006_declared_indexes.sql':
		'sealed before the ONLINE class (2026-09-27): its bytes cannot move lanes, so the boot runner SUPERSEDES it (install/db/migrate.ts SUPERSEDED_BY_ONLINE, E10): pending, it is recorded WITHOUT running and its ONLINE twin 0017_declared_indexes_online.sql builds the same indexes CONCURRENTLY post-listen (gate migration_online_twin_native)',
};

/** The one admissible shape: an UPDATE, whose statement text is then inspected. */
const SHARED_UPDATE = new RegExp(String.raw`\bUPDATE${TABLE_INFIX}\s+"?${SHARED_TABLE}"?\b`, 'gi');

/** `ALTER TABLE [IF EXISTS] <shared>` — the head both admissible additive shapes share. */
const ALTER_SHARED_HEAD = String.raw`^ALTER\s+TABLE(?:\s+IF\s+EXISTS)?\s+"?${SHARED_TABLE}"?\s+`;

/**
 * The admissible additive shapes, matched against ONE whole statement (from
 * `ALTER` to its `;`). Anchored at both ends: anything after the type (DEFAULT,
 * NOT NULL, GENERATED, REFERENCES, a second action after a comma) fails.
 */
const ADDITIVE_SHAPES: readonly RegExp[] = [
	new RegExp(
		String.raw`${ALTER_SHARED_HEAD}ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+"?[a-z_][a-z0-9_]*"?\s+[a-z][a-z0-9_]*(?:\s*\(\s*\d+\s*\))?(?:\s+NULL)?\s*$`,
		'i',
	),
	new RegExp(
		String.raw`${ALTER_SHARED_HEAD}ADD\s+CONSTRAINT\s+"?[a-z_][a-z0-9_]*"?\s+CHECK\s*\([^;]*\)\s+NOT\s+VALID\s*$`,
		'i',
	),
];

/** Whether an ALTER hit is an admissible additive statement in an admissible file. */
function isAdmittedAdditive(raw: string, body: string, index: number, verb: string): boolean {
	if (!/^ALTER/i.test(verb)) return false;
	if (!raw.includes(ADDITIVE_COLUMN_TAG)) return false;
	if (!/\bSET\s+LOCAL\s+lock_timeout\b/i.test(body)) return false;
	const statement = statementFrom(body, index).trim();
	return ADDITIVE_SHAPES.some((shape) => shape.test(statement));
}

/** Whitespace-normalized statement text (runs collapse; none around `(`, `)`, `,`). */
function normalizeStatement(text: string): string {
	return text
		.replace(/\s+/g, ' ')
		.replace(/\s*([(),])\s*/g, '$1')
		.trim();
}

/** A regex-safe literal. */
function escapeRegex(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** What the seed declares for ONE table, as the normalized statements a new-table file must spell. */
interface SeedTableShape {
	/** `CREATE TABLE IF NOT EXISTS public.<t> (<columns>, CONSTRAINT …)` — null when the seed has no such table. */
	create: string | null;
	/** The column lines of the seed's CREATE TABLE, verbatim order (normalized). */
	columns: string[];
	/** `CONSTRAINT <name> <definition>` per seed constraint, seed order. */
	constraints: string[];
	/** Sequence name → `CREATE SEQUENCE IF NOT EXISTS public.<seq> …` for every sequence the defaults name. */
	sequences: Map<string, string>;
	/** The seed's `COMMENT ON TABLE` and `ALTER SEQUENCE … OWNED BY` statements on the table. */
	extras: string[];
	/** Index / trigger DDL the seed puts on the table (a migrated install could not have it). */
	assets: string[];
}

/** Parse the seed's declaration of `table` (pure over the seed text, so probes reuse it). */
function seedTableShape(seed: string, table: string): SeedTableShape {
	const name = escapeRegex(table);
	const createMatch = new RegExp(String.raw`CREATE TABLE public\.${name} \(\n([\s\S]*?)\n\);`).exec(
		seed,
	);
	const columns = (createMatch?.[1] ?? '')
		.split(',\n')
		.map((line) => normalizeStatement(line))
		.filter((line) => line !== '');
	const constraints = [
		...seed.matchAll(
			new RegExp(
				String.raw`ALTER TABLE ONLY public\.${name}\n\s+ADD CONSTRAINT (\S+) ([^;]+);`,
				'g',
			),
		),
	].map((hit) => normalizeStatement(`CONSTRAINT ${hit[1]} ${hit[2]}`));
	const sequences = new Map<string, string>();
	for (const hit of (createMatch?.[1] ?? '').matchAll(/nextval\('public\.([a-z0-9_]+)'/g)) {
		const sequence = hit[1] ?? '';
		const body = new RegExp(
			String.raw`CREATE SEQUENCE public\.${escapeRegex(sequence)}\n([^;]*);`,
		).exec(seed);
		if (body !== null) {
			sequences.set(
				sequence,
				normalizeStatement(`CREATE SEQUENCE IF NOT EXISTS public.${sequence} ${body[1]}`),
			);
		}
	}
	const extras = [
		...seed.matchAll(new RegExp(String.raw`COMMENT ON TABLE public\.${name} IS '[^']*';`, 'g')),
		...seed.matchAll(
			new RegExp(
				String.raw`ALTER SEQUENCE public\.[a-z0-9_]+ OWNED BY public\.${name}\.[a-z_]+;`,
				'g',
			),
		),
	].map((hit) => normalizeStatement(hit[0].replace(/;$/, '')));
	const assets = [
		...seed.matchAll(
			new RegExp(
				String.raw`CREATE (?:UNIQUE )?(?:INDEX|TRIGGER) [^;]*\bON public\.${name}\b[^;]*;`,
				'g',
			),
		),
	].map((hit) => hit[0]);
	const create =
		createMatch === null
			? null
			: `CREATE TABLE IF NOT EXISTS public.${table}(${[...columns, ...constraints].join(',')})`;
	return { create, columns, constraints, sequences, extras, assets };
}

/** The tables a new-table file CREATEs (comment-stripped body). */
function createdTables(body: string): string[] {
	return [
		...body.matchAll(/\bCREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(?:public\.)?([a-z0-9_]+)/gi),
	].map((hit) => hit[1] ?? '');
}

/** Every normalized statement a tagged new-table file may hold, for the tables it creates. */
function admissibleNewTableStatements(
	seed: string,
	tables: readonly string[],
): {
	admissible: Set<string>;
	violations: string[];
} {
	const admissible = new Set<string>();
	const violations: string[] = [];
	for (const table of tables) {
		const shape = seedTableShape(seed, table);
		if (shape.create === null) {
			violations.push(`creates '${table}', which install/db/seed/schema.sql does not declare`);
			continue;
		}
		if (shape.assets.length > 0) {
			violations.push(
				`the seed puts index/trigger DDL on '${table}' that the boot lane cannot build: ${shape.assets.join(' | ')}`,
			);
		}
		admissible.add(normalizeStatement(shape.create));
		for (const statement of [...shape.sequences.values(), ...shape.extras])
			admissible.add(statement);
	}
	return { admissible, violations };
}

/**
 * Judge a file tagged as a NEW MATRIX TABLE: every statement is admissible (see
 * the header). Returns the tables it may create and the violations (both empty
 * for an untagged file — the ordinary matchers then judge it).
 */
function judgeNewTableFile(
	file: string,
	raw: string,
	body: string,
	seed: string,
	ledger: Readonly<Record<string, NewTableLedger>>,
): { tables: string[]; violations: string[] } {
	if (!raw.includes(NEW_TABLE_TAG)) return { tables: [], violations: [] };
	const tables = createdTables(body);
	const { admissible, violations } = admissibleNewTableStatements(seed, tables);
	const named = violations.map((violation) => `${file}: ${violation}`);
	for (const table of tables) named.push(...ledgerViolations(file, table, ledger));
	if (tables.length === 0) named.push(`${file}: tagged '${NEW_TABLE_TAG}' but creates no table`);
	if (!/\bSET\s+LOCAL\s+lock_timeout\b/i.test(body)) {
		named.push(`${file}: a new-table file must bound its lock wait (SET LOCAL lock_timeout)`);
	}
	for (const statement of body.split(';').map((part) => normalizeStatement(part))) {
		if (
			statement === '' ||
			/^SET LOCAL lock_timeout='[^']+'$/i.test(statement.replace(/ = /, '='))
		) {
			continue;
		}
		if (!admissible.has(statement)) {
			named.push(
				`${file}: '${statement.slice(0, 100)}' is not the seed's own statement for the table it creates`,
			);
		}
	}
	return { tables: named.length === 0 ? tables : [], violations: named };
}

/** Strip `--` line comments (the only comment form these files use). */
function stripSqlComments(sql: string): string {
	return sql
		.split('\n')
		.map((line) => line.replace(/--.*$/, ''))
		.join('\n');
}

/** The statement text from an UPDATE match to its terminating `;`. */
function statementFrom(sql: string, index: number): string {
	const end = sql.indexOf(';', index);
	return end === -1 ? sql.slice(index) : sql.slice(index, end);
}

interface FileVerdict {
	file: string;
	sharedUpdates: number;
	/** ALTERs admitted as shared-schema additive statements. */
	additives: number;
	/** Tables admitted as shared-schema new matrix tables. */
	newTables: string[];
	violations: string[];
}

/** Judge ONE migration file's text against the rule. Pure, so the anti-vacuity probes reuse it. */
function judgeMigration(
	file: string,
	raw: string,
	seed: string = readFileSync(SEED_SCHEMA, 'utf8'),
	ledger: Readonly<Record<string, NewTableLedger>> = NEW_TABLE_LEDGER,
): FileVerdict {
	const body = stripSqlComments(raw);
	const newTable = judgeNewTableFile(file, raw, body, seed, ledger);
	const violations: string[] = [...newTable.violations];
	let additives = 0;
	for (const hit of body.matchAll(FORBIDDEN_DML)) {
		if (isAdmittedAdditive(raw, body, hit.index ?? 0, hit[1] ?? '')) {
			additives += 1;
			continue;
		}
		if (isAdmittedNewTable(newTable.tables, hit[0], hit[1] ?? '')) continue;
		violations.push(
			`${file}: '${hit[0].trim()}' — only an UPDATE may correct a shared row, and only a tagged, lock-bounded ADD COLUMN IF NOT EXISTS (nullable, no default) or ADD CONSTRAINT … NOT VALID may extend a shared table`,
		);
	}
	if (!raw.includes(ONLINE_TAG) && BOOT_INDEX_GRANDFATHERED[file] === undefined) {
		for (const hit of body.matchAll(SHARED_INDEX_DDL)) {
			violations.push(
				`${file}: '${hit[0].replace(/\s+/g, ' ').slice(0, 80)}' — index DDL on a shared table belongs in an ONLINE file ('${ONLINE_TAG}'), never a boot migration`,
			);
		}
	}
	const updates = [...body.matchAll(SHARED_UPDATE)];
	if (updates.length > 0 && !raw.includes(SHARED_ROW_CORRECTION_TAG)) {
		violations.push(
			`${file}: updates a shared table but carries no '${SHARED_ROW_CORRECTION_TAG}' tag`,
		);
	}
	for (const hit of updates) {
		const statement = statementFrom(body, hit.index ?? 0);
		if (!/\bWHERE\b/i.test(statement) || !statement.includes('@>')) {
			violations.push(
				`${file}: '${hit[0].trim()}' has no \`@>\`-pinned WHERE — a correction must name the exact defective value`,
			);
		}
	}
	return { file, sharedUpdates: updates.length, additives, newTables: newTable.tables, violations };
}

/** A CREATE TABLE hit naming a table its tagged file was admitted to create. */
function isAdmittedNewTable(tables: readonly string[], hit: string, verb: string): boolean {
	if (!/^CREATE\s+TABLE$/i.test(verb.trim())) return false;
	const table = /([a-z0-9_]+)"?\s*$/i.exec(hit.trim())?.[1] ?? '';
	return tables.includes(table);
}

function migrationFiles(): string[] {
	return readdirSync(MIGRATIONS_DIR)
		.filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
		.sort();
}

describe('migration shared-row tripwire — install/db/migrations/*.sql', () => {
	const verdicts = migrationFiles().map((file) =>
		judgeMigration(file, readFileSync(join(MIGRATIONS_DIR, file), 'utf8')),
	);

	test('anti-vacuity: the positive control 0004 is scanned and IS a shared-row correction', () => {
		const control = verdicts.find((v) => v.file === '0004_dd560_drop_view_tree.sql');
		expect(control).toBeDefined();
		expect(control?.sharedUpdates).toBeGreaterThanOrEqual(2);
		expect(verdicts.length).toBeGreaterThanOrEqual(4);
	});

	test('anti-vacuity: the positive control 0010 is scanned and IS an admitted additive column', () => {
		const control = verdicts.find((v) => v.file === '0010_tm_role.sql');
		expect(control).toBeDefined();
		expect(control?.additives).toBe(2);
		expect(control?.violations).toEqual([]);
	});

	test('every shared-row DML is a TAGGED, `@>`-pinned UPDATE', () => {
		expect(verdicts.flatMap((v) => v.violations)).toEqual([]);
	});

	test('the runner header names the allowed class with the SAME tag the gate requires', () => {
		const header = readFileSync(RUNNER, 'utf8');
		expect(header).toContain(SHARED_ROW_CORRECTION_TAG);
		expect(header).toContain('seed-defect correction');
		expect(header).toContain(ADDITIVE_COLUMN_TAG.replace('-- ', ''));
		expect(header).toContain('shared-schema additive column');
		expect(header).toContain(NEW_TABLE_TAG.replace('-- ', ''));
		expect(header).toContain('shared-schema new matrix table');
	});

	test('anti-vacuity: the positive control 0016 is scanned and IS an admitted new matrix table', () => {
		const control = verdicts.find((v) => v.file === '0016_matrix_pending_task.sql');
		expect(control).toBeDefined();
		expect(control?.newTables).toEqual(['matrix_pending_task']);
		expect(control?.violations).toEqual([]);
	});

	test('matrix_pending_task is the EXACT matrix_activity shape in the seed (own sequence, never matrix_counter)', () => {
		const seed = readFileSync(SEED_SCHEMA, 'utf8');
		const pending = seedTableShape(seed, 'matrix_pending_task');
		const activity = seedTableShape(seed, 'matrix_activity');
		expect(activity.columns.length).toBeGreaterThan(10);
		// ONE named difference: the row id. E9 (owner ruling 2026-12-13) widened
		// matrix_activity.id to bigint (0019, online); 0016 is frozen at integer and
		// a store of a handful of transient rows never nears the int4 ceiling.
		const asPending = (line: string): string =>
			line
				.replaceAll('matrix_activity', 'matrix_pending_task')
				.replace("'dd542'", "'dd1604'")
				.replace(/^id bigint DEFAULT/, 'id integer DEFAULT');
		expect(activity.columns[0]).toStartWith('id bigint DEFAULT');
		expect(pending.columns).toEqual(activity.columns.map(asPending));
		expect(pending.constraints).toEqual(activity.constraints.map(asPending));
		// the section_id default is the table's OWN sequence (the activity lane)
		expect(pending.columns).toContain(
			"section_id integer DEFAULT nextval('public.matrix_pending_task_section_id_seq'::regclass)",
		);
		expect([...pending.sequences.keys()].sort()).toEqual([
			'matrix_pending_task_id_seq',
			'matrix_pending_task_section_id_seq',
		]);
		expect(pending.assets).toEqual([]);
	});

	test('anti-vacuity: the new-table exception admits ONLY the seed statements of the table', () => {
		const raw = readFileSync(join(MIGRATIONS_DIR, '0016_matrix_pending_task.sql'), 'utf8');
		const variants: [string, string][] = [
			['untagged', raw.replace(NEW_TABLE_TAG, '-- NOTE:')],
			['no lock_timeout', raw.replace(/SET LOCAL lock_timeout = '5s';/, '')],
			['column dropped', raw.replace('    meta jsonb,\n', '')],
			['column type changed', raw.replace('misc jsonb,', 'misc json,')],
			[
				'counter allocation (no section_id default)',
				raw.replace(/section_id integer DEFAULT nextval\([^)]*\)/, 'section_id integer'),
			],
			[
				'constraint renamed',
				raw.replace('CONSTRAINT matrix_pending_task_pkey', 'CONSTRAINT probe_pkey'),
			],
			[
				'constraint dropped',
				raw.replace(
					/,\n\s+CONSTRAINT matrix_pending_task_section_id_section_tipo_key UNIQUE \(section_id, section_tipo\)/,
					'',
				),
			],
			['sequence differs', raw.replace('CACHE 1;\n\nCREATE TABLE', 'CACHE 5;\n\nCREATE TABLE')],
			['extra statement', `${raw}\nALTER TABLE matrix_pending_task ADD COLUMN probe integer;`],
			['extra index', `${raw}\nCREATE INDEX probe_idx ON matrix_pending_task (section_id);`],
			['other table created', raw.replaceAll('matrix_pending_task', 'matrix_probe_table')],
			['without IF NOT EXISTS', raw.replace('CREATE TABLE IF NOT EXISTS', 'CREATE TABLE')],
		];
		for (const [label, text] of variants) {
			expect(text, `variant '${label}' did not change the file`).not.toBe(raw);
			const judged = judgeMigration('9999_probe.sql', text);
			expect(judged.violations.length, `admitted: ${label}`).toBeGreaterThan(0);
		}
		// constraint 4: an unledgered table, a WC entry that does not name it, a writer home that does not
		const zero = '0016_matrix_pending_task.sql';
		const ledgered = NEW_TABLE_LEDGER.matrix_pending_task as NewTableLedger;
		for (const [label, ledger] of [
			['no ledger row', {}],
			['WC entry missing', { matrix_pending_task: { ...ledgered, wc: 'WC-1999-01-01-probe' } }],
			[
				'WC entry names another table',
				{ matrix_pending_task: { ...ledgered, wc: 'WC-2026-11-28-username-unique-on-save' } },
			],
			[
				'writer home names another table',
				{ matrix_pending_task: { ...ledgered, writer: 'src/core/db/postgres.ts' } },
			],
		] as [string, Record<string, NewTableLedger>][]) {
			const judged = judgeMigration(zero, raw, readFileSync(SEED_SCHEMA, 'utf8'), ledger);
			expect(judged.violations.length, `admitted: ${label}`).toBeGreaterThan(0);
		}
		// the writer holds its capability and never lets it out: the shipped store is clean
		const writerPath = ledgered.writer;
		const store = readFileSync(join(REPO, writerPath), 'utf8');
		expect(
			writerViolations(zero, 'matrix_pending_task', writerPath, store),
			'the shipped writer home',
		).toEqual([]);
		const CAP = 'PENDING_TASK_WRITE_CAPABILITY';
		const declaration = /const PENDING_TASK_WRITE_CAPABILITY = Symbol\([^)]*\);/;
		expect(store, 'FLOOR: the store declares its capability').toMatch(declaration);
		const leaks: readonly (readonly [string, string])[] = [
			['exported at its declaration', store.replace(declaration, (d) => `export ${d}`)],
			['an export specifier', `${store}\nexport { ${CAP} };`],
			['an aliased export specifier', `${store}\nexport { ${CAP} as handle };`],
			['a default export', `${store}\nexport default ${CAP};`],
			['returned by a function', `${store}\nexport function handle() { return ${CAP}; }`],
			['an arrow body', `${store}\nexport const handle = () => ${CAP};`],
			['a property of an exported object', `${store}\nexport const box = { ${CAP} };`],
			// a leak onto globalThis — spelled as a call so mock_isolation's assignment scan
			// (a real global stub needs teardown) does not read this probe TEXT as one
			['assigned onto globalThis', `${store}\nObject.assign(globalThis, { c: ${CAP} });`],
			[
				'handed to a non-door callback',
				`${store}\nexport function give(f: (s: symbol) => void) { f(${CAP}); }`,
			],
			[
				'a door call, not as the last argument',
				`${store}\nvoid deleteMatrixRecord(PENDING_TASK_TABLE, ${CAP} as never, 1);`,
			],
			[
				'registered a second time',
				`${store}\nregisterTableWriteCapability(PENDING_TASK_TABLE, ${CAP});`,
			],
			[
				'registered for another table',
				store.replace(
					'registerTableWriteCapability(PENDING_TASK_TABLE,',
					"registerTableWriteCapability('matrix_activity',",
				),
			],
			['never registered', store.replace(/^registerTableWriteCapability\(.*\);$/m, '')],
			[
				'no capability declared',
				store.replace(declaration, '').replace(/^registerTableWriteCapability\(.*\);$/m, ''),
			],
			['a second capability', `${store}\nconst OTHER_CAPABILITY = Symbol('x');`],
		];
		for (const [label, source] of leaks) {
			expect(source, `FLOOR: the probe '${label}' changed the source`).not.toBe(store);
			expect(
				writerViolations(zero, 'matrix_pending_task', writerPath, source).length,
				`admitted: ${label}`,
			).toBeGreaterThan(0);
		}
		// not over-broad: a comment naming it, or a door call carrying it last, is clean
		for (const source of [
			`${store}\n// ${CAP} never leaves this module`,
			`${store}\nexport const settle = (id: number) => deleteMatrixRecord(PENDING_TASK_TABLE, 'dd1604', id, ${CAP});`,
		]) {
			expect(writerViolations(zero, 'matrix_pending_task', writerPath, source)).toEqual([]);
		}
		// the whole ledger judges the writer too (a leaked store refuses the migration file)
		expect(
			ledgerViolations(
				zero,
				'matrix_pending_task',
				NEW_TABLE_LEDGER,
				`${store}\nexport { ${CAP} };`,
			).length,
		).toBeGreaterThan(0);
		// a seed that puts an index on the table refuses the file too
		const seed = readFileSync(SEED_SCHEMA, 'utf8');
		const indexed = `${seed}\nCREATE INDEX probe_idx ON public.matrix_pending_task USING btree (section_id);\n`;
		expect(judgeMigration('9999_probe.sql', raw, indexed).violations.length).toBeGreaterThan(0);
		expect(judgeMigration('0016_matrix_pending_task.sql', raw).violations).toEqual([]);
	});

	test('anti-vacuity: the additive-column exception admits ONLY its exact shape', () => {
		const head = `${ADDITIVE_COLUMN_TAG} probe\nSET LOCAL lock_timeout = '5s';\n`;
		const admitted = judgeMigration(
			'9999_probe.sql',
			`${head}ALTER TABLE matrix_time_machine ADD COLUMN IF NOT EXISTS probe smallint NULL;\n` +
				'ALTER TABLE matrix_time_machine ADD CONSTRAINT probe_check CHECK (probe IN (1, 2)) NOT VALID;',
		);
		expect(admitted.violations).toEqual([]);
		expect(admitted.additives).toBe(2);
		for (const offender of [
			// a default rewrites/backfills; NOT NULL scans; the rest are not additive
			'ALTER TABLE matrix_time_machine ADD COLUMN IF NOT EXISTS probe smallint DEFAULT 0;',
			'ALTER TABLE matrix_time_machine ADD COLUMN IF NOT EXISTS probe smallint NOT NULL;',
			'ALTER TABLE matrix_time_machine ADD COLUMN probe smallint;',
			'ALTER TABLE matrix_time_machine ADD COLUMN IF NOT EXISTS probe smallint, DROP COLUMN data;',
			'ALTER TABLE matrix_time_machine DROP COLUMN IF EXISTS bulk_process_temp;',
			'ALTER TABLE matrix_time_machine ALTER COLUMN lang TYPE text;',
			'ALTER TABLE matrix_time_machine RENAME COLUMN lang TO language;',
			'ALTER TABLE matrix_time_machine ADD CONSTRAINT probe_check CHECK (probe IN (1, 2));',
		]) {
			const judged = judgeMigration('9999_probe.sql', `${head}${offender}`);
			expect(judged.violations.length, `admitted: ${offender}`).toBeGreaterThan(0);
		}
		const clean = 'ALTER TABLE matrix_time_machine ADD COLUMN IF NOT EXISTS probe smallint NULL;';
		const untagged = judgeMigration('9999_probe.sql', `SET LOCAL lock_timeout = '5s';\n${clean}`);
		expect(untagged.violations.length, 'an untagged additive file').toBeGreaterThan(0);
		const unbounded = judgeMigration('9999_probe.sql', `${ADDITIVE_COLUMN_TAG} probe\n${clean}`);
		expect(unbounded.violations.length, 'a file with no lock_timeout').toBeGreaterThan(0);
	});

	test('anti-vacuity: shared index DDL is red in a boot file, admitted in an ONLINE one, named exemptions only', () => {
		for (const offender of [
			'CREATE INDEX IF NOT EXISTS probe_idx ON matrix_time_machine (section_id);',
			'CREATE UNIQUE INDEX probe_idx ON public."dd_ontology" (tipo);',
			'CREATE INDEX probe_idx ON ONLY matrix (id);',
			'REINDEX TABLE matrix_activity;',
		]) {
			expect(judgeMigration('9999_probe.sql', offender).violations.length, offender).toBe(1);
		}
		const ownTable = judgeMigration(
			'9999_probe.sql',
			'CREATE INDEX probe_idx ON dedalo_ts_probe (id);',
		);
		expect(ownTable.violations).toEqual([]);
		const online = judgeMigration(
			'9999_probe.sql',
			`${ONLINE_TAG} probe
CREATE INDEX CONCURRENTLY IF NOT EXISTS probe_idx ON matrix_time_machine (section_id);`,
		);
		expect(online.violations).toEqual([]);
		for (const file of Object.keys(BOOT_INDEX_GRANDFATHERED)) {
			const raw = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
			expect(
				judgeMigration('9999_probe.sql', raw).violations.length,
				`${file} still builds a shared index`,
			).toBeGreaterThan(0);
		}
	});

	test('every repo path a migration names exists — a sealed wrong one is an erratum naming the true path (RCX-193)', () => {
		// A migration is sha-sealed: a wrong path in its comment cannot be edited, so
		// it is listed here WITH the path that is true, and that one must exist.
		const SEALED_ERRATA: Readonly<Record<string, string>> = {
			'0016_matrix_pending_task.sql src/core/db/pending_task_store.ts':
				'src/core/section_record/pending_task_store.ts',
		};
		const exists = (path: string) => {
			try {
				readFileSync(join(REPO, path));
				return true;
			} catch {
				return false;
			}
		};
		const named: string[] = [];
		const missing: string[] = [];
		for (const file of migrationFiles()) {
			const raw = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
			for (const [path] of raw.matchAll(
				/\b(?:src|install|scripts|tools|engineering)\/[\w./-]*\w\.(?:ts|sql|md|json)\b/g,
			)) {
				named.push(path);
				const erratum = SEALED_ERRATA[`${file} ${path}`];
				if (erratum !== undefined) {
					if (exists(path) || !exists(erratum))
						missing.push(`${file}: erratum ${path} → ${erratum} is stale`);
				} else if (!exists(path)) {
					missing.push(`${file}: names ${path}, which does not exist`);
				}
			}
		}
		expect(named.length).toBeGreaterThan(3); // anti-vacuity: the migrations do name files
		expect(missing).toEqual([]);
	});

	test('anti-vacuity: each matcher fires on a synthetic offender', () => {
		const untagged = judgeMigration(
			'9999_probe.sql',
			"UPDATE public.dd_ontology SET properties = '{}' WHERE tipo = 'x' AND properties @> '{}';",
		);
		expect(untagged.violations.some((v) => v.includes("no '-- SHARED-ROW SEED CORRECTION:'"))).toBe(
			true,
		);
		const unpinned = judgeMigration(
			'9999_probe.sql',
			`${SHARED_ROW_CORRECTION_TAG} probe\nUPDATE matrix_ontology SET misc = '{}' WHERE section_id = 1;`,
		);
		expect(unpinned.violations.some((v) => v.includes('@>'))).toBe(true);
		const forbidden = judgeMigration(
			'9999_probe.sql',
			`${SHARED_ROW_CORRECTION_TAG} probe\nDELETE FROM matrix_test WHERE section_id = 1;\nINSERT INTO dd_ontology (tipo) VALUES ('x');`,
		);
		expect(forbidden.violations.length).toBe(2);

		// THE SHAPE THAT SCORED ZERO ON BOTH MATCHERS (P2-21 / GATE-33). A MERGE
		// inserts AND updates shared rows, and its `UPDATE SET` carries no table
		// name — so neither FORBIDDEN_DML nor SHARED_UPDATE saw it, and the
		// migration would have run at boot outside every write guard.
		const merged = judgeMigration(
			'9999_probe.sql',
			`${SHARED_ROW_CORRECTION_TAG} probe\nMERGE INTO dd_ontology t USING (SELECT 'x' AS tipo) s\n` +
				"ON t.tipo = s.tipo WHEN MATCHED THEN UPDATE SET properties = '{}'\n" +
				'WHEN NOT MATCHED THEN INSERT (tipo) VALUES (s.tipo);',
		);
		expect(
			merged.violations.length,
			'a MERGE into a shared table must be refused — it both inserts and updates',
		).toBeGreaterThan(0);

		// COPY: a bulk load straight into a shared table, equally inert before.
		const copied = judgeMigration(
			'9999_probe.sql',
			`${SHARED_ROW_CORRECTION_TAG} probe\nCOPY dd_ontology (tipo) FROM STDIN;`,
		);
		expect(copied.violations.length, 'a COPY into a shared table must be refused').toBeGreaterThan(
			0,
		);
		// A comment naming a table is not DML.
		const prose = judgeMigration(
			'9999_probe.sql',
			'-- talks about UPDATE matrix_ontology only\nSELECT 1;',
		);
		expect(prose.violations).toEqual([]);
		// THE EVADING SPELLINGS (2026-08-31). Each of these was GREEN against the
		// first version of this gate: the optional word between the verb and the
		// table pushed the table name out of the match. The third one DROPS a
		// shared table.
		for (const evasion of [
			'ALTER TABLE IF EXISTS matrix_time_machine ADD COLUMN generation integer;',
			'ALTER TABLE ONLY matrix_time_machine ADD COLUMN generation integer;',
			'DROP TABLE IF EXISTS matrix_time_machine;',
			'TRUNCATE TABLE ONLY matrix_ontology;',
			'DELETE FROM ONLY matrix_test WHERE section_id = 1;',
		]) {
			const judged = judgeMigration(
				'9999_probe.sql',
				`${SHARED_ROW_CORRECTION_TAG} probe\n${evasion}`,
			);
			expect(judged.violations.length, `not refused: ${evasion}`).toBeGreaterThan(0);
		}
		// ...and an UPDATE spelled with the same infix is still held to the
		// tag + `@>` pin rather than slipping past as "not a shared write".
		const infixUpdate = judgeMigration(
			'9999_probe.sql',
			"UPDATE ONLY matrix_ontology SET misc = '{}' WHERE section_id = 1;",
		);
		expect(infixUpdate.violations.length).toBeGreaterThan(0);

		// The clean shape passes.
		const clean = judgeMigration(
			'9999_probe.sql',
			`${SHARED_ROW_CORRECTION_TAG} probe\nUPDATE public.dd_ontology SET properties = properties - 'x' WHERE tipo = 'y' AND properties @> '{"x": 1}'::jsonb;`,
		);
		expect(clean.violations).toEqual([]);
	});
});
