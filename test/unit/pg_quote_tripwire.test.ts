/**
 * PG_QUOTE TRIPWIRE (plan Q5.6, audit P3-27) — Postgres SQL TEXT is quoted in ONE
 * place, `src/core/db/pg_quote.ts`.
 *
 * Where SQL must be text (the psql channel, DDL that takes no bind), a value or a
 * name reaches it through `pgLiteral` / `pgLiteralList` / `pgIdent` /
 * `psqlCopyFile`, which are correct under either `standard_conforming_strings`
 * setting and refuse what cannot be quoted (their round trip:
 * `pg_quote_native.test.ts`). Two legs, both read from the AST:
 *
 *   1. QUOTE DOUBLING — a `.replace` / `.replaceAll` call that doubles a `'` or a
 *      `"` (a one-character regex or string → the doubled string) is a hand-made
 *      quoter. It lives only in pg_quote.ts; anything else is a reasoned entry
 *      of `NOT_POSTGRES` (a different dialect: CSV, MariaDB), counted exactly —
 *      a new site is red, a gone one is stale.
 *   2. HAND-QUOTED SQL TEXT on the psql channel — in every file that ships SQL
 *      text to psql (it calls `runPsql` / `runPsqlScript`, bare or through a
 *      namespace, or NAMES the psql binary: `'psql'`, `` `${bin}/psql` `` — the
 *      superuser host installer, pinned in REQUIRED_CHANNEL), a template literal
 *      that is SQL (it holds an upper-case statement keyword, or psql's `\copy`) may
 *      not interpolate a non-constant value INSIDE an open `'…'` or `"…"` (read
 *      by a small SQL lexer: `--` comments skipped; a dollar-quoted body is SQL
 *      CODE, a DO block, and is read through), nor be a bare `'${x}'` /
 *      `"${x}"` literal, nor a dollar-quoted VALUE `$tag$${x}$tag$` (that one
 *      needs its own delimiter check: `DOLLAR_VALUES`, reasoned). A constant
 *      (an UPPER_SNAKE const initialised by a literal, an imported UPPER_SNAKE
 *      name, a literal) is not a value.
 *   3. NO pg_quote CALL IN A TAGGED TEMPLATE — there every hole is a bind, so the
 *      quoted text would be bound quotes and all.
 *
 * KNOWN LIMITS, stated: a quoter written another way (`split("'").join("''")`, a
 * loop) is not read. Leg 2 reads the PSQL CHANNEL only: SQL text a pool runs by
 * `sql.unsafe(…)` is NOT judged here (measured 2026-12-20: 344 interpolations in
 * ~100 files, mostly validated table names and tipo keys — their identifier holes
 * are sql_confinement's table-brand census; their values are bound or validated
 * by each writer), so a hand-quoted value there is unguarded by this gate. On
 * the channel, a lower-case statement or a keyword-less SQL FRAGMENT
 * (`a = '${v}'`, joined later) is not read as SQL — the engine writes its SQL
 * upper-case, and a case-blind keyword reads prose messages as SQL.
 */

import { describe, expect, test } from 'bun:test';
import { type AstNode, walkAst } from '../helpers/ast_walk.ts';
import {
	ENGINE_SERVER_FLOOR,
	engineServerFiles,
	type PlantedCase,
	parseProgram,
	plantedMismatches,
	SCRIPT_TREE_FLOOR,
	scriptTreeFiles,
} from '../helpers/door_census.ts';

const PG_QUOTE = 'src/core/db/pg_quote.ts';

/** Quote doubling that is not Postgres quoting: the dialect, and why it is right there. */
const NOT_POSTGRES: Readonly<Record<string, { sites: number; reason: string }>> = {
	'src/diffusion/writers/csv.ts': {
		sites: 1,
		reason: 'a CSV field (RFC 4180): a quote inside a quoted field is doubled — no SQL reader',
	},
	'tools/tool_export/server/writers/delimited.ts': {
		sites: 2,
		reason: 'CSV / TSV export cells (RFC 4180 qualifier doubling) — no SQL reader',
	},
	'src/diffusion/targets/mariadb/sql_generator.ts': {
		sites: 1,
		reason:
			'MariaDB dialect: its string escaper doubles the backslash AND the quote (MariaDB reads a backslash as an escape) — a different reader with its own rules, not Postgres text',
	},
};

/** Dollar-quoted VALUES, each with the delimiter check that makes it safe. */
const DOLLAR_VALUES: Readonly<Record<string, { sites: number; reason: string }>> = {
	'src/core/install/seed_build.ts': {
		sites: 1,
		reason:
			'jsonbLiteral: the seed record JSON as `$seed$…$seed$::jsonb`, refusing a value that carries `$seed$` (the one delimiter that could end it)',
	},
};

/** The psql-channel files leg 2 reads: at least this many (anti-vacuity). */
const PSQL_CHANNEL_FLOOR = 15;
/** pg_quote calls inside the psql channel's SQL: at least this many (the migration happened). */
const PG_QUOTE_CALL_FLOOR = 40;

const QUOTE_FUNCTIONS = /^(pgLiteral|pgLiteralList|pgIdent|psqlCopyFile)$/;
/** A statement keyword: the template is SQL text, not a message. */
const SQL_KEYWORD =
	/\b(SELECT|INSERT|UPDATE|DELETE|COPY|CREATE|DROP|ALTER|VALUES|WHERE|SET|TRUNCATE|COMMENT|GRANT|REVOKE|CLUSTER)\b|\\copy\b/;

/** Files that MUST be on the psql channel (the superuser host installer): the channel derivation cannot drop them. */
const REQUIRED_CHANNEL = [
	'src/core/install/host/facts.ts',
	'src/core/install/host/production/database.ts',
	'src/core/install/pg_exec.ts',
] as const;

type Finding = string;

function stringValue(node: AstNode | undefined): string | null {
	if (node === undefined) return null;
	if (node.type === 'StringLiteral') return String(node.value);
	if (node.type === 'TemplateLiteral' && (node.expressions as unknown[]).length === 0)
		return String(((node.quasis as AstNode[])[0]?.value as { cooked: string }).cooked);
	return null;
}

/** The quote character a `.replace(…)` / `.replaceAll(…)` call doubles, or null. */
function doubledQuote(call: AstNode): string | null {
	const callee = call.callee as AstNode;
	if (callee.type !== 'MemberExpression' && callee.type !== 'OptionalMemberExpression') return null;
	const property = callee.property as AstNode;
	if (property.type !== 'Identifier' || !/^(replace|replaceAll)$/.test(String(property.name)))
		return null;
	const [pattern, replacement] = call.arguments as AstNode[];
	let quote: string | null = null;
	if (pattern?.type === 'RegExpLiteral') {
		const source = String(pattern.pattern).replace(/^\\/, '');
		if (source === "'" || source === '"') quote = source;
	} else {
		const text = stringValue(pattern);
		if (text === "'" || text === '"') quote = text;
	}
	if (quote === null) return null;
	return stringValue(replacement) === quote + quote ? quote : null;
}

/** LEG 1: every quote-doubling call, as `file:line`. */
function doublingSites(sources: ReadonlyMap<string, string>): Map<string, string[]> {
	const sites = new Map<string, string[]>();
	for (const [file, source] of sources) {
		walkAst(parseProgram(file, source), [], (node: AstNode) => {
			if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return;
			const quote = doubledQuote(node);
			if (quote === null) return;
			const line = (node.loc as { start: { line: number } } | undefined)?.start.line ?? 0;
			sites.set(file, [...(sites.get(file) ?? []), `${file}:${line} doubles ${quote}`]);
		});
	}
	return sites;
}

function judgeDoubling(
	sources: ReadonlyMap<string, string>,
	exempt: Readonly<Record<string, { sites: number }>> = NOT_POSTGRES,
): Finding[] {
	const findings: Finding[] = [];
	const sites = doublingSites(sources);
	for (const [file, list] of sites) {
		if (file === PG_QUOTE) continue;
		const entry = exempt[file];
		if (entry === undefined) findings.push(...list.map((site) => `${site}: quote by pg_quote`));
		else if (list.length !== entry.sites)
			findings.push(`${file}: ${list.length} doubling site(s), NOT_POSTGRES says ${entry.sites}`);
	}
	for (const file of Object.keys(exempt)) {
		if (!sites.has(file) && sources.has(file)) findings.push(`${file}: stale NOT_POSTGRES entry`);
	}
	return findings;
}

/** The name a call's callee ends in: `f(…)` → f, `ns.f(…)` / `ns?.f(…)` → f. */
function calleeName(call: AstNode): string | null {
	const callee = call.callee as AstNode;
	if (callee.type === 'Identifier') return String(callee.name);
	if (callee.type !== 'MemberExpression' && callee.type !== 'OptionalMemberExpression') return null;
	const property = callee.property as AstNode;
	return property.type === 'Identifier' ? String(property.name) : null;
}

/** Does this text NAME the psql binary: `psql`, `…/psql`? */
function namesPsql(text: string | null): boolean {
	return text !== null && (text === 'psql' || text.endsWith('/psql'));
}

/**
 * Does this file ship SQL text to psql? It calls `runPsql` / `runPsqlScript` (bare or
 * through a namespace), or names the psql binary at all — a `'psql'` string, a
 * `` `${bin}/psql` `` template (the host installer's superuser argv).
 */
function usesPsqlChannel(program: AstNode): boolean {
	let uses = false;
	walkAst(program, [], (node: AstNode) => {
		if (uses) return;
		if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
			const name = calleeName(node);
			if (name === 'runPsql' || name === 'runPsqlScript') uses = true;
		} else if (node.type === 'StringLiteral') {
			if (namesPsql(String(node.value))) uses = true;
		} else if (node.type === 'TemplateLiteral') {
			const quasis = node.quasis as AstNode[];
			const last = quasis[quasis.length - 1]?.value as { cooked: string | null } | undefined;
			if (last?.cooked?.endsWith('/psql')) uses = true;
		}
	});
	return uses;
}

/**
 * The file's CONSTANT names: an UPPER_SNAKE `const` initialised by a literal (string,
 * number, expression-less template) or by another constant, and every UPPER_SNAKE
 * name it IMPORTS (a module constant, declared and judged in its own file). An
 * UPPER_SNAKE local bound to a runtime value (`const DB = answers.db`) is a value.
 */
function constantNames(program: AstNode): Set<string> {
	const names = new Set<string>();
	const upper = (name: string) => /^[A-Z][A-Z0-9_]*$/.test(name);
	const declarators: AstNode[] = [];
	walkAst(program, [], (node: AstNode) => {
		if (node.type === 'ImportDeclaration') {
			for (const specifier of node.specifiers as AstNode[]) {
				const local = String((specifier.local as AstNode).name);
				if (upper(local)) names.add(local);
			}
		} else if (node.type === 'VariableDeclaration' && node.kind === 'const') {
			declarators.push(...(node.declarations as AstNode[]));
		}
	});
	const literal = (init: AstNode | null | undefined): boolean =>
		init != null &&
		(/^(StringLiteral|NumericLiteral|BooleanLiteral)$/.test(init.type) ||
			(init.type === 'TemplateLiteral' && (init.expressions as unknown[]).length === 0) ||
			(init.type === 'Identifier' && names.has(String(init.name))) ||
			((init.type === 'TSAsExpression' || init.type === 'TSSatisfiesExpression') &&
				literal(init.expression as AstNode)));
	for (let grew = true; grew; ) {
		grew = false;
		for (const declarator of declarators) {
			const id = declarator.id as AstNode;
			const name = id.type === 'Identifier' ? String(id.name) : '';
			if (!upper(name) || names.has(name) || !literal(declarator.init as AstNode)) continue;
			names.add(name);
			grew = true;
		}
	}
	return names;
}

/** A constant: a constant name (see `constantNames`) or a literal — not a value that could carry a quote. */
function isConstant(expression: AstNode, constants: ReadonlySet<string>): boolean {
	if (expression.type === 'Identifier') return constants.has(String(expression.name));
	return /^(NumericLiteral|BooleanLiteral|NullLiteral)$/.test(expression.type);
}

/** A pg_quote call: `pgLiteral(x)` and its siblings. */
function isQuoteCall(expression: AstNode): boolean {
	const callee = expression.callee as AstNode | undefined;
	return (
		expression.type === 'CallExpression' &&
		callee?.type === 'Identifier' &&
		QUOTE_FUNCTIONS.test(String(callee.name))
	);
}

type QuoteState = { quote: 'none' | "'" | '"'; comment: boolean };

/** Advance the lexer over one quasi: `'…'`, `"…"`, `--` comments; `$tag$` bodies read through. */
function lex(text: string, state: QuoteState): void {
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (state.comment) {
			if (char === '\n') state.comment = false;
		} else if (state.quote !== 'none') {
			if (char === state.quote) state.quote = 'none';
		} else if (char === '-' && text[index + 1] === '-') {
			state.comment = true;
		} else if (char === "'" || char === '"') {
			state.quote = char;
		}
	}
}

/** LEG 2 over one psql-channel file: the hand-quoted values, the dollar values, the pg_quote calls. */
function psqlFileFindings(
	file: string,
	program: AstNode,
): { handQuoted: Finding[]; dollarValues: number; quoteCalls: number } {
	const handQuoted: Finding[] = [];
	let dollarValues = 0;
	let quoteCalls = 0;
	const constants = constantNames(program);
	walkAst(program, [], (node: AstNode) => {
		if (node.type !== 'TemplateLiteral') return;
		const quasis = (node.quasis as AstNode[]).map(
			(quasi) => (quasi.value as { cooked: string | null }).cooked ?? '',
		);
		const expressions = node.expressions as AstNode[];
		const bareLiteral =
			quasis.length === 2 &&
			((quasis[0] === "'" && quasis[1] === "'") || (quasis[0] === '"' && quasis[1] === '"'));
		const dollarValue = quasis.some((quasi, index) => {
			const open = /\$[A-Za-z_]*\$$/.exec(quasi);
			return open !== null && (quasis[index + 1] ?? '').startsWith(open[0]);
		});
		if (!bareLiteral && !dollarValue && !SQL_KEYWORD.test(quasis.join(' '))) return;
		const state: QuoteState = { quote: 'none', comment: false };
		expressions.forEach((expression, index) => {
			lex(quasis[index] as string, state);
			if (isQuoteCall(expression)) quoteCalls++;
			const line = (expression.loc as { start: { line: number } } | undefined)?.start.line ?? 0;
			const dollarOpen = /\$[A-Za-z_]*\$$/.exec(quasis[index] as string);
			if (dollarOpen !== null && (quasis[index + 1] as string).startsWith(dollarOpen[0])) {
				if (!isConstant(expression, constants)) dollarValues++;
				return;
			}
			if (state.comment || state.quote === 'none' || isConstant(expression, constants)) return;
			handQuoted.push(
				`${file}:${line}: a value inside ${state.quote}…${state.quote} — use pg_quote`,
			);
		});
	});
	return { handQuoted, dollarValues, quoteCalls };
}

interface ChannelVerdict {
	findings: Finding[];
	psqlFiles: number;
	quoteCalls: number;
	/** The psql-channel files, by path. */
	channel: Set<string>;
}

function judgePsqlChannel(
	sources: ReadonlyMap<string, string>,
	dollarExempt: Readonly<Record<string, { sites: number }>> = DOLLAR_VALUES,
): ChannelVerdict {
	const findings: Finding[] = [];
	let psqlFiles = 0;
	let quoteCalls = 0;
	const channel = new Set<string>();
	const seenDollar = new Set<string>();
	for (const [file, source] of sources) {
		const program = parseProgram(file, source);
		if (!usesPsqlChannel(program)) continue;
		psqlFiles++;
		channel.add(file);
		const verdict = psqlFileFindings(file, program);
		findings.push(...verdict.handQuoted);
		quoteCalls += verdict.quoteCalls;
		const entry = dollarExempt[file];
		if (verdict.dollarValues > 0) seenDollar.add(file);
		if (verdict.dollarValues !== (entry?.sites ?? 0)) {
			findings.push(
				`${file}: ${verdict.dollarValues} dollar-quoted value(s), DOLLAR_VALUES says ${entry?.sites ?? 0}`,
			);
		}
	}
	for (const file of Object.keys(dollarExempt)) {
		if (!seenDollar.has(file) && sources.has(file))
			findings.push(`${file}: stale DOLLAR_VALUES entry`);
	}
	return { findings, psqlFiles, quoteCalls, channel };
}

/**
 * LEG 3: a pg_quote call inside a TAGGED template (`` sql`…${pgLiteral(x)}…` ``) is
 * red — there every hole is a BIND, so the quoted text (quotes included) is bound
 * as the value: a `::jsonb` slot stores a string scalar (the double-encode trap).
 */
function judgeTaggedQuoting(sources: ReadonlyMap<string, string>): Finding[] {
	const findings: Finding[] = [];
	for (const [file, source] of sources) {
		if (file === PG_QUOTE) continue;
		walkAst(parseProgram(file, source), [], (node: AstNode) => {
			if (node.type !== 'TaggedTemplateExpression') return;
			const quasi = node.quasi as AstNode;
			for (const expression of quasi.expressions as AstNode[]) {
				if (!isQuoteCall(expression)) continue;
				const line = (expression.loc as { start: { line: number } } | undefined)?.start.line ?? 0;
				findings.push(
					`${file}:${line}: a pg_quote call in a tagged template is BOUND, not text — bind the raw value`,
				);
			}
		});
	}
	return findings;
}

const engine = engineServerFiles();
const scripts = scriptTreeFiles();
const sources = new Map([...engine, ...scripts].map(({ file, source }) => [file, source]));

describe('pg_quote (Q5.6): Postgres SQL text is quoted in one place', () => {
	test('the corpus is floored (engine server tree + scripts)', () => {
		expect(engine.length).toBeGreaterThanOrEqual(ENGINE_SERVER_FLOOR);
		expect(scripts.length).toBeGreaterThanOrEqual(SCRIPT_TREE_FLOOR);
		expect(sources.has(PG_QUOTE)).toBe(true);
	});

	test('leg 1: no quote doubling outside pg_quote.ts but the reasoned other dialects, counted exactly', () => {
		expect(judgeDoubling(sources)).toEqual([]);
		// Non-vacuity: the census reads pg_quote's own doubling.
		expect((doublingSites(sources).get(PG_QUOTE) ?? []).length).toBeGreaterThanOrEqual(2);
	});

	test('leg 2: no value hand-quoted into psql-channel SQL text', () => {
		const verdict = judgePsqlChannel(sources);
		expect(verdict.findings).toEqual([]);
		expect(verdict.psqlFiles).toBeGreaterThanOrEqual(PSQL_CHANNEL_FLOOR);
		expect(verdict.quoteCalls).toBeGreaterThanOrEqual(PG_QUOTE_CALL_FLOOR);
		// The derivation cannot drop the superuser host installer (or the psql door itself).
		expect(REQUIRED_CHANNEL.filter((file) => !verdict.channel.has(file))).toEqual([]);
	});

	test('leg 3: no pg_quote call inside a tagged (bound) template', () => {
		expect(judgeTaggedQuoting(sources)).toEqual([]);
	});

	test('every table entry is reasoned', () => {
		for (const [file, entry] of [
			...Object.entries(NOT_POSTGRES),
			...Object.entries(DOLLAR_VALUES),
		]) {
			expect({ file, reasoned: entry.reason.length > 20 }).toEqual({ file, reasoned: true });
		}
	});

	test('POSITIVE CONTROLS: planted quoters and hand-quoted psql SQL are red; pg_quote calls are clean', () => {
		const psql = "import { runPsqlScript } from './pg_exec.ts';\n";
		const cases: PlantedCase[] = [
			{
				name: 'a regex quote doubler outside pg_quote is red',
				files: {
					'src/core/x.ts': `export const q = (v: string) => \`'\${v.replace(/'/g, "''")}'\`;`,
				},
				expect: 'red',
			},
			{
				name: 'a replaceAll identifier quoter is red',
				files: { 'src/core/x.ts': `export const q = (v: string) => v.replaceAll('"', '""');` },
				expect: 'red',
			},
			{
				name: 'a replace that is not a doubling is clean',
				files: { 'src/core/x.ts': `export const q = (v: string) => v.replace(/'/g, "\\\\'");` },
				expect: 'clean',
			},
			{
				name: 'psql SQL with a value inside quotes is red',
				files: { 'src/core/x.ts': `${psql}runPsqlScript(c, \`SELECT 1 WHERE a = '\${name}'\`);` },
				expect: 'red',
			},
			{
				name: 'psql SQL with a value inside a quoted identifier is red',
				files: { 'src/core/x.ts': `${psql}runPsqlScript(c, \`DROP DATABASE "\${name}"\`);` },
				expect: 'red',
			},
			{
				name: 'a value hand-quoted inside a DO body is red',
				files: {
					'src/core/x.ts': `${psql}runPsqlScript(c, \`DO $d$ BEGIN PERFORM 1 WHERE a = '\${v}'; END $d$\`);`,
				},
				expect: 'red',
			},
			{
				name: 'a bare hand-made literal in a psql file is red',
				files: {
					'src/core/x.ts': `${psql}runPsqlScript(c, \`SELECT 1 WHERE a IN (\${xs.map((x) => \`'\${x}'\`)})\`);`,
				},
				expect: 'red',
			},
			{
				name: 'a hand-quoted psql `\\copy` file argument is red',
				files: { 'src/core/x.ts': `${psql}runPsqlScript(c, \`\\\\copy t (a) FROM '\${p}'\`);` },
				expect: 'red',
			},
			{
				name: 'a `\\copy` file argument through psqlCopyFile is clean',
				files: {
					'src/core/x.ts': `${psql}runPsqlScript(c, \`\\\\copy t (a) FROM \${psqlCopyFile(p)}\`);`,
				},
				expect: 'clean',
			},
			{
				name: 'an unchecked dollar-quoted value is red',
				files: { 'src/core/x.ts': `${psql}runPsqlScript(c, \`SELECT $v$\${json}$v$::jsonb\`);` },
				expect: 'red',
			},
			{
				name: 'pg_quote calls, constants and SQL fragments are clean',
				files: {
					'src/core/x.ts': `${psql}const PREFIX = 'p';\nrunPsqlScript(c, \`SELECT \${cols} FROM \${pgIdent(t)} WHERE a = \${pgLiteral(v)} AND b LIKE '\${PREFIX}%' AND n = \${count} -- it's\n\`);`,
				},
				expect: 'clean',
			},
			{
				name: 'the host installer argv shape (`${bin}/psql` + stdin SQL) is on the channel: red',
				files: {
					'src/core/x.ts': `export const step = (bin: string, role: string) => ({ argv: [\`\${bin}/psql\`, '-v'], stdin: \`CREATE ROLE "\${role}" LOGIN;\` });`,
				},
				expect: 'red',
			},
			{
				name: 'a namespace call `pg.runPsqlScript` puts the file on the channel: red',
				files: {
					'src/core/x.ts': `import * as pg from './pg_exec.ts';\npg.runPsqlScript(c, \`SELECT 1 WHERE a = '\${name}'\`);`,
				},
				expect: 'red',
			},
			{
				name: 'an UPPER_SNAKE local bound to a runtime value is a value: red',
				files: {
					'src/core/x.ts': `${psql}const DB_NAME = answers.db;\nrunPsqlScript(c, \`SELECT 1 WHERE d = '\${DB_NAME}'\`);`,
				},
				expect: 'red',
			},
			{
				name: 'an UPPER_SNAKE literal constant and an imported constant are constants: clean',
				files: {
					'src/core/x.ts': `${psql}import { MARK } from './m.ts';\nconst T = 'x' as const;\nrunPsqlScript(c, \`SELECT 1 WHERE d = '\${T}' AND m = '\${MARK}'\`);`,
				},
				expect: 'clean',
			},
			{
				name: 'a pg_quote call inside a tagged template is red (it is a BIND there)',
				files: {
					'src/core/x.ts': `export const r = () => sql\`UPDATE matrix_test SET data = \${pgLiteral(x)}::jsonb\`;`,
				},
				expect: 'red',
			},
			{
				name: 'the same quoting in a file that is not on the psql channel is leg 2-clean',
				files: { 'src/core/x.ts': `export const s = \`SELECT 1 WHERE a = '\${name}'\`;` },
				expect: 'clean',
			},
		];
		const judge = (planted: ReadonlyMap<string, string>): Finding[] => [
			...judgeDoubling(planted, {}),
			...judgePsqlChannel(planted, {}).findings,
			...judgeTaggedQuoting(planted),
		];
		expect(plantedMismatches(cases, judge)).toEqual([]);
	});
});
