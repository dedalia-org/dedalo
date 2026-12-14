/**
 * STORE RETENTION TRIPWIRE — every append-only store the engine INSERTs into has
 * a STATED retention rule the engine can EXECUTE (audit 2026-08-26 P2-9;
 * SEC-20, SEC-21, PUB-14).
 *
 * WHAT WENT WRONG. The engine pruned some of its stores and not others, and
 * nothing said which was which. Terminal diffusion jobs went at 7 days, media
 * process files at 30, error reports at 90 — while `matrix_activity` (one row
 * per action, one per DENIED LOGIN, which any unauthenticated caller can cause)
 * and the `dd1758` publication ledger (one row per record per publish run;
 * measured 293 MB for a single 500k-record run) had ZERO prune code anywhere.
 * The job purge even justified its own window by naming the dd1758 ledger as
 * "the durable audit trail" — so the store expected to hold history was the one
 * with no policy for it. All of it inside the database `pg_dump` copies.
 *
 * CENSUS: TOTAL, derived from the tree. Every `INSERT INTO` site of the code a
 * running engine executes — `src/` PLUS every `tools/<tool>/server/` tree (a tool
 * server writes the same Postgres; RCY-389: the census once walked `src/` only,
 * and the site-builder session ledger grew one row per session_start, unseen) —
 * is found by scanning, and the FILE it lives in must be claimed by a registry
 * entry's `writers` — or sit in a shrink-only exemption with a reason. A file
 * classification (rather than a table one) is what makes the census total:
 * two thirds of the sites interpolate their table name, and a gate that could
 * only see literal table names would be blind exactly where the seams are.
 *
 * WHAT THIS GATE CANNOT SEE, AND WHO DOES. It reads the registry: a window here
 * is a window that is DECLARED and wired to a function. Whether that function's
 * statements can actually RUN is an outcome, and outcomes need a database — the
 * session store shipped a `DELETE FROM sessions WHERE expires < ?` against a
 * table with no `expires` column and this gate was green over it. The
 * executability leg therefore lives in the DB-tier sibling
 * `activity_row_bound_native.test.ts`, which calls EVERY registered window prune
 * (dry, plus apply on the scratch session store) and reddens on a statement that
 * throws.
 *
 * MUTATION-VERIFIED: dropping a writer from the registry, replacing a `forever`
 * reason with an empty string, and turning a window policy's prune into a
 * missing function each turn a leg RED.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import { listRetentions, REGISTERED_NAMES } from '../../src/core/retention/registry.ts';
import { engineSourceFilesRelative } from '../helpers/engine_source_corpus.ts';
import { writePathSourceFiles } from '../helpers/write_path_corpus.ts';
import '../../src/core/retention/prune.ts';

/**
 * A TOOL declares its own store's rule (core never names a tool —
 * core_tool_edge_tripwire): every `tools/<tool>/server/retention.ts`, loaded here
 * as the tool's server module loads it (from the write-path corpus, a registered
 * lister). A declaration file it missed leaves
 * its writer unclaimed — the classification leg below goes red.
 */
const TOOL_RETENTION_FILES = writePathSourceFiles()
	.filter((file) => /^tools\/[^/]+\/server\/retention\.ts$/.test(file))
	.sort();
for (const file of TOOL_RETENTION_FILES) await import(join(import.meta.dir, '..', '..', file));

const REPO_ROOT = join(import.meta.dir, '..', '..');

/**
 * SQL only: the statement is spelled in upper case throughout this codebase, and
 * comment lines are skipped, so a docblock that TALKS about inserting (this
 * gate's own header, the registry's) is not mistaken for a writer.
 */
const INSERT_SITE = /INSERT\s+INTO/;
const COMMENT_LINE = /^\s*(?:\/\/|\*|\/\*)/;

interface InsertSite {
	file: string;
	line: number;
}

/** A tool's SERVER tree: code the engine loads and runs (never its js/ client). */
const TOOL_SERVER_FILE = /^tools\/[^/]+\/server\//;

/**
 * The census corpus (RCY-389): the engine (`src/`) plus every tool's server tree,
 * DERIVED from the shared write-path lister — never a walk of this gate's own.
 * `scripts/` is out: a script is an operator's one-off, not a store the running
 * engine appends to.
 */
function retentionCorpus(): string[] {
	return writePathSourceFiles().filter(
		(file) => file.startsWith('src/') || TOOL_SERVER_FILE.test(file),
	);
}

function insertSites(): InsertSite[] {
	const sites: InsertSite[] = [];
	for (const file of retentionCorpus()) {
		const lines = readFileSync(join(REPO_ROOT, file), 'utf8').split('\n');
		lines.forEach((text, index) => {
			if (!COMMENT_LINE.test(text) && INSERT_SITE.test(text)) {
				sites.push({ file, line: index + 1 });
			}
		});
	}
	return sites;
}

/**
 * INSERT sites whose target is NOT an engine-owned store: each entry names why.
 * SHRINK-ONLY — an entry is removed when the site goes, never added without a
 * reason a reader can check against the code.
 */
const NOT_AN_ENGINE_STORE: Readonly<Record<string, string>> = {
	'src/core/install/seed_build.ts':
		'The install seed COMPILER: its INSERTs (the scratch marker, the canonical records, the data-version row) land only in a scratch database it CREATED and MARKED (`dedalo_seed_build_<pid>`), which is dumped and dropped — never an installation store.',
	'src/diffusion/targets/mariadb/sql_generator.ts':
		'GENERATES SQL text for a foreign public MariaDB tier; it inserts into nothing here. The tier is derived and rebuildable by re-publishing (DIFFUSION_SPEC).',
	'src/core/test_data/test_database_marker.ts':
		'Writes the `dedalo_test_marker` row that MAKES a database the suite database. One row, on a disposable fixture DB, never on an installation.',
	'src/core/install/hierarchy_reset_debt.ts':
		'Its one INSERT fills a `pg_temp` table INSIDE the reset’s psql unit (the records the DELETE removes, captured for the unpublish-debt guard): session-scoped, gone at the unit’s end. The debt itself is dd1758 rows written by ledgerUnpublishIntent, whose store carries its own rule.',
	'src/ai/rag/test_rag_db.ts':
		'The suite vector database MARKER row — a test-tier fixture, written only against a database that says it is one.',
};

const sites = insertSites();
const definitions = listRetentions();
const claimedWriters = new Set(definitions.flatMap((definition) => definition.writers));

describe('store retention tripwire (audit 2026-08-26 P2-9)', () => {
	test('the census actually scans the tree (corpus floor)', () => {
		// 47 INSERT sites across 26 files when this gate was written. A scan that
		// found none — a moved src/, a broken walk — would pass every other leg
		// vacuously.
		expect(
			sites.length,
			`only ${sites.length} INSERT site(s) found under src/ + tools/*/server/ — the census is not scanning the tree`,
		).toBeGreaterThan(30);
		const files = new Set(sites.map((site) => site.file));
		expect(files.size).toBeGreaterThan(15);
		// It must reach the two stores the audit measured — the matrix DML writer
		// home (where the matrix_activity INSERT lives; activity_log.ts calls it)
		// and the dd1758 ledger's owner.
		expect(files.has('src/core/db/matrix_write.ts')).toBe(true);
		expect(files.has('src/core/diffusion_bridge/diffusion_delete.ts')).toBe(true);
		// …and a TOOL SERVER writer (RCY-389): the site-builder session ownership
		// ledger. A corpus back on src/ alone is red here.
		expect(files.has('tools/tool_sitebuilder/server/session_owner.ts')).toBe(true);
	});

	test('the corpus is src/ plus the tool servers — never a tool client, never scripts/', () => {
		const corpus = retentionCorpus();
		const src = engineSourceFilesRelative().filter((file) => !file.endsWith('.test.ts'));
		expect(src.length).toBeGreaterThan(500);
		expect(src.filter((file) => !corpus.includes(file))).toEqual([]);
		const toolServers = corpus.filter((file) => file.startsWith('tools/'));
		expect(toolServers.length).toBeGreaterThan(20);
		expect(toolServers.every((file) => TOOL_SERVER_FILE.test(file))).toBe(true);
		expect(corpus.some((file) => file.startsWith('scripts/'))).toBe(false);
	});

	test('every INSERT site belongs to a store with a stated retention rule', () => {
		const unclassified = [
			...new Set(
				sites
					.map((site) => site.file)
					.filter((file) => !claimedWriters.has(file) && NOT_AN_ENGINE_STORE[file] === undefined),
			),
		].sort();
		expect(
			unclassified,
			`INSERT site(s) in a store with NO retention rule:\n  ${unclassified.join('\n  ')}\nRegister the store in src/core/retention/prune.ts — a tool's store in its own tools/<tool>/server/retention.ts — (a window with an executable prune, or an explicit reasoned 'forever'), or add a NOT_AN_ENGINE_STORE entry with the reason.`,
		).toEqual([]);
	});

	test('POSITIVE CONTROL: an unclassified writer is flagged', () => {
		const planted = [
			{ file: 'src/core/some_new_subsystem/writer.ts', line: 12 },
			{ file: 'src/core/api/handlers/activity_log.ts', line: 1 },
		];
		const flagged = planted
			.map((site) => site.file)
			.filter((file) => !claimedWriters.has(file) && NOT_AN_ENGINE_STORE[file] === undefined);
		expect(flagged).toEqual(['src/core/some_new_subsystem/writer.ts']);
	});

	test('every registered store states EITHER an executable window OR a reasoned forever', () => {
		expect(definitions.length, 'no retention definitions registered').toBeGreaterThan(5);
		const broken: string[] = [];
		for (const definition of definitions) {
			if (definition.description.trim().length < 20) {
				broken.push(`${definition.name}: no operator description`);
			}
			if (definition.store.trim().length === 0) broken.push(`${definition.name}: no store named`);
			if (definition.writers.length === 0) broken.push(`${definition.name}: no writer declared`);
			if (definition.policy.kind === 'forever') {
				// "Kept forever" is a legitimate rule and an illegitimate default —
				// the difference is exactly whether a reason was written down.
				if (definition.policy.reason.trim().length < 40) {
					broken.push(`${definition.name}: 'forever' with no stated reason`);
				}
				continue;
			}
			// A window is only a rule if the ENGINE can execute it.
			if (typeof definition.policy.prune !== 'function') {
				broken.push(`${definition.name}: window with no executable prune`);
			}
			if (typeof definition.policy.windowDays !== 'function') {
				broken.push(`${definition.name}: window with no configured length`);
			}
			if (definition.policy.configKey.trim().length === 0) {
				broken.push(`${definition.name}: window with no config key`);
			}
		}
		expect(broken, broken.join('\n')).toEqual([]);
	});

	test('the two stores the audit measured carry an EXECUTABLE window', () => {
		for (const name of ['matrix_activity', 'diffusion_publication_ledger', 'error_reports']) {
			const definition = definitions.find((entry) => entry.name === name);
			expect(definition, `store '${name}' is not registered`).toBeDefined();
			expect(definition?.policy.kind, `store '${name}' must carry a window, not 'forever'`).toBe(
				'window',
			);
		}
	});

	// RCX-184: the operator doc of the scheduler must name every window that DELETES
	// at defaults — it once said "nothing to do at defaults" while three did.
	// The SAME rule holds the scheduler module's own header (RCX-184 residue, C8):
	// the catalog doc was corrected while the header kept "does nothing at all".
	const defaultDays = (key: string, live: () => number): number => {
		const entry = CONFIG_CATALOG[key];
		return entry === undefined ? live() : Number(entry.default ?? 0);
	};
	const pruningAtDefaults = () =>
		definitions.filter(
			(d) => d.policy.kind === 'window' && defaultDays(d.policy.configKey, d.policy.windowDays) > 0,
		);
	/** The scheduler module's leading doc comment. */
	const schedulerHeader = (): string => {
		const text = readFileSync(
			join(import.meta.dir, '../../src/core/retention/scheduler.ts'),
			'utf8',
		);
		return text.slice(0, text.indexOf('*/'));
	};
	for (const [where, read] of [
		[
			'the catalog doc of DEDALO_RETENTION_SCHEDULER_ENABLED',
			() => CONFIG_CATALOG.DEDALO_RETENTION_SCHEDULER_ENABLED?.doc ?? '',
		],
		['the scheduler.ts header', schedulerHeader],
	] as const) {
		test(`every window that prunes at defaults is named in ${where}`, () => {
			const doc = read();
			const active = pruningAtDefaults();
			expect(active.length).toBeGreaterThan(0);
			const unnamed = active.filter((d) => !doc.includes(`\`${d.name}\``)).map((d) => d.name);
			expect(unnamed, `named nowhere in ${where}: ${unnamed.join(', ')}`).toEqual([]);
			// …and no sentence claims the pass is a no-op at defaults
			expect(doc).not.toMatch(/does nothing at all|nothing to do at defaults/i);
		});
	}

	test('a tool declares only its OWN stores: every writer of a tools/<tool>/server/retention.ts rule lives in that tool', () => {
		// Anti-vacuity: the site-builder session table is declared by its tool.
		expect(TOOL_RETENTION_FILES).toContain('tools/tool_sitebuilder/server/retention.ts');
		const tools = new Set(TOOL_RETENTION_FILES.map((file) => file.split('/')[1]));
		const foreign = definitions.flatMap((definition) => {
			const owners = new Set(
				definition.writers.filter((w) => w.startsWith('tools/')).map((w) => w.split('/')[1]),
			);
			const core = definition.writers.filter((w) => !w.startsWith('tools/'));
			// a definition naming a tool's writer must be that tool's only, with no core writer
			return owners.size === 0 ||
				(owners.size === 1 && core.length === 0 && tools.has([...owners][0] ?? ''))
				? []
				: [`${definition.name}: ${definition.writers.join(', ')}`];
		});
		expect(foreign).toEqual([]);
	});

	test('REGISTERED_NAMES is the closed set the catalog produces', () => {
		const registered = definitions.map((definition) => definition.name).sort();
		const declared = [...REGISTERED_NAMES].sort();
		expect(registered).toEqual(declared);
	});
});

/**
 * RCX-188 census (W8 review2 #2) — `sessionWallClockCutoff` (db_timestamp.ts)
 * states that EVERY age-window predicate converts its bound instant there. The
 * event tables stamp `"timestamp" timestamp without time zone DEFAULT now()`:
 * session wall clock. A raw `"timestamp" < $1` bound to an ISO instant drops the
 * `Z` and prunes hours early on a session west of UTC. So every comparison of a
 * `timestamp` column against a placeholder (`$n` or `${…}`) under the engine
 * corpus must route that placeholder through `sessionWallClockCutoff(`, or sit
 * in the exemption list with the reason its bound is ALREADY session wall clock.
 */
/**
 * A placeholder: `$n` or `${…}` (one level of nested braces), with an optional
 * `::type` cast. Captured so the converter can be seen inside it.
 */
const PLACEHOLDER = String.raw`(\$\{(?:[^{}]|\{[^{}]*\})*\}|\$\d+)(?:::[a-z ]+?\b)?`;
const COLUMN = String.raw`(?:"timestamp"|\btimestamp\b)`;
const OPERATOR = '(?:<=|>=|<|>)';
/**
 * The three shapes a bound comparison takes (W8b #2): column-op-placeholder,
 * placeholder-op-column (reversed operands), and `column BETWEEN p AND p`.
 * Every captured group is one placeholder operand = one site.
 */
const TIMESTAMP_COMPARISONS: readonly RegExp[] = [
	new RegExp(String.raw`${COLUMN}\s*${OPERATOR}\s*${PLACEHOLDER}`, 'gi'),
	new RegExp(String.raw`${PLACEHOLDER}\s*${OPERATOR}\s*${COLUMN}`, 'gi'),
	new RegExp(String.raw`${COLUMN}\s+BETWEEN\s+${PLACEHOLDER}\s+AND\s+${PLACEHOLDER}`, 'gi'),
];

/**
 * file → { count, reason }. COUNT-EXACT and SHRINK-ONLY: a second raw site in an
 * exempt file is red, and so is a vanished one (stale entry).
 */
const WALL_CLOCK_BOUND_EXEMPT: Readonly<Record<string, { count: number; reason: string }>> = {
	'src/core/db/time_machine.ts': {
		count: 1,
		reason:
			'slotHasTimeMachineRowSince binds `dbTimestamp(since)::timestamp` — the SAME wall-clock string writer that stamps TM rows, so both sides are one clock; no instant is compared.',
	},
};

/** Every placeholder operand of a timestamp comparison, per non-comment line. */
function comparisonOperands(text: string): string[] {
	const operands: string[] = [];
	for (const line of text.split('\n')) {
		if (COMMENT_LINE.test(line)) continue;
		for (const shape of TIMESTAMP_COMPARISONS) {
			for (const m of line.matchAll(shape)) {
				for (const operand of m.slice(1)) if (operand !== undefined) operands.push(operand);
			}
		}
	}
	return operands;
}

/** Raw (unconverted) comparison sites in one source text. */
function rawTimestampComparisons(text: string): number {
	return comparisonOperands(text).filter((o) => !o.includes('sessionWallClockCutoff')).length;
}

function convertedTimestampComparisons(text: string): number {
	return comparisonOperands(text).filter((o) => o.includes('sessionWallClockCutoff')).length;
}

/** Files whose raw-site count differs from their exempt count (0 when not exempt). */
function offendersOf(files: readonly { file: string; text: string }[]): string[] {
	return files.flatMap(({ file, text }) => {
		const raw = rawTimestampComparisons(text);
		const exempt = WALL_CLOCK_BOUND_EXEMPT[file]?.count ?? 0;
		return raw > exempt ? [`${file}: ${raw} raw (exempt ${exempt})`] : [];
	});
}

describe('age-window cutoffs compare in the column clock (RCX-188 census)', () => {
	const corpus = engineSourceFilesRelative().map((file) => ({
		file,
		text: readFileSync(join(REPO_ROOT, file), 'utf8'),
	}));

	test('planted controls: a raw bound comparison is seen, a converted one is not', () => {
		expect(rawTimestampComparisons('WHERE "timestamp" < $1')).toBe(1);
		expect(rawTimestampComparisons('WHERE timestamp >= ${cutoff}')).toBe(1);
		expect(rawTimestampComparisons('WHERE "timestamp" < ${sessionWallClockCutoff(\'$1\')}')).toBe(
			0,
		);
		expect(
			convertedTimestampComparisons('WHERE "timestamp" < ${sessionWallClockCutoff(\'$1\')}'),
		).toBe(1);
	});

	test('planted controls: reversed operands and BETWEEN are seen (W8b #2)', () => {
		expect(rawTimestampComparisons('WHERE $1 > "timestamp"')).toBe(1);
		expect(rawTimestampComparisons('WHERE ${cutoff} >= "timestamp"')).toBe(1);
		expect(rawTimestampComparisons('WHERE $1::timestamptz > timestamp')).toBe(1);
		expect(rawTimestampComparisons('WHERE "timestamp" BETWEEN $1 AND $2')).toBe(2);
		expect(rawTimestampComparisons('WHERE "timestamp" BETWEEN ${a} AND ${f({ b: 1 })}')).toBe(2);
		expect(rawTimestampComparisons('WHERE ${sessionWallClockCutoff(cutoff)} > "timestamp"')).toBe(
			0,
		);
		expect(
			convertedTimestampComparisons('WHERE ${sessionWallClockCutoff(cutoff)} > "timestamp"'),
		).toBe(1);
		// not a timestamp column: no site
		expect(rawTimestampComparisons('WHERE $1 > created_at AND section_id < $2')).toBe(0);
	});

	test('planted control: a second raw site in an exempt file is an offender', () => {
		const file = 'src/core/db/time_machine.ts';
		const live = corpus.find((c) => c.file === file)?.text ?? '';
		expect(offendersOf([{ file, text: live }])).toEqual([]);
		const planted = `${live}\nconst q = \`DELETE FROM matrix_time_machine WHERE "timestamp" < $1\`;\n`;
		expect(offendersOf([{ file, text: planted }])).toEqual([`${file}: 2 raw (exempt 1)`]);
	});

	test('anti-vacuity: the two RCX-188 prunes are seen converted (floor 2)', () => {
		const converted = corpus.reduce((n, { text }) => n + convertedTimestampComparisons(text), 0);
		expect(converted).toBeGreaterThanOrEqual(2);
	});

	test('no raw timestamp-vs-placeholder comparison beyond the count-exact exemptions', () => {
		expect(offendersOf(corpus)).toEqual([]);
	});

	test('every exemption is live at its exact count and reasoned', () => {
		for (const [file, { count, reason }] of Object.entries(WALL_CLOCK_BOUND_EXEMPT)) {
			const entry = corpus.find((c) => c.file === file);
			expect(entry, `${file} left the corpus`).toBeDefined();
			expect(rawTimestampComparisons(entry?.text ?? '')).toBe(count);
			expect(count).toBeGreaterThan(0);
			expect(reason.length).toBeGreaterThan(20);
		}
	});
});
