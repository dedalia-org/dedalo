/**
 * TRIPWIRE — ONE hierarchy6 NORMALISER, every reader classified (review of RCZ-157).
 *
 * tld.ts hierarchyTld (TS) and ontology_tipos.ts HIERARCHY_TLD_SQL / hierarchyTldEqualsSql
 * (SQL) are the one reading of a stored hierarchy6 TLD: ASCII spaces trimmed, ASCII
 * letters only, lower-cased (a stored ' Es ' is `es`; 'es\t' is no TLD on either side —
 * the two agree over every BMP code point, MEASURED in hierarchy_generate_native).
 * Two hierarchy1 judges still compared `lower(string->'hierarchy6'…)` untrimmed after
 * RCZ-157 (the dependency report's active-hierarchy probe, the activation's registry
 * lookup): the row the provisioner calls `es` was "no active hierarchy" to one and
 * "absent" to the other. This census makes the next such judge red the day it lands.
 *
 *  A. NO hand-rolled SQL reading of the stored TLD: a case/trim/regexp function over
 *     `string->'hierarchy6'` (literal or `${HIERARCHY_TLD}`, `COALESCE` too) or a
 *     `$.hierarchy6` jsonpath, spelled anywhere but in the exemptions below (each a SEED-COMPILER
 *     source hashed in install/db/dedalo_install.manifest.json, or a build script over
 *     the vendored seed, whose registry rows the compiler writes canonical — a change is
 *     a seed recompile, not a judge fix).
 *  B. EVERY mention of the TLD tipo (`hierarchy6`, `HIERARCHY_TLD`) in the write-path
 *     corpus is in a file classified here at its EXACT count, with what the file does
 *     with it (normalised read / write / engine-minted containment). A new mention is red
 *     until it is classified — and a reader is classified only through the normaliser.
 *  C. A judge COMPARES only through hierarchyTldEqualsSql (the comparand read by the same
 *     grammar — no caller has to have normalised it): the bare HIERARCHY_TLD_SQL is used
 *     nowhere outside its home, and every hierarchyTldEqualsSql site is counted.
 *
 * HONEST LIMIT: lexical. A reader that reaches hierarchy6 through a variable holding the
 * tipo is not seen; the outcome legs (hierarchy_generate_native: the ' Zz ' row read as
 * `zz` by the SQL helper, the active-hierarchy judge and the census) measure the doors.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripComments } from '../helpers/strip_comments.ts';
import {
	REPO_ROOT,
	WRITE_PATH_CORPUS_FLOOR,
	writePathSourceFiles,
} from '../helpers/write_path_corpus.ts';

/** A mention of the TLD tipo: the literal, or the constant (never its SQL twin). */
const MENTION = /\bhierarchy6\b|\bHIERARCHY_TLD\b(?!_SQL)/g;

/** A HAND-ROLLED SQL reading of the stored TLD: a fold/trim/regexp function over it, or a jsonpath. */
const UNTRIMMED =
	/\b(?:lower|upper|btrim|trim|ltrim|rtrim|regexp_replace)\(\s*(?:COALESCE\(\s*)?\(?\s*(?:string|data)->'(?:hierarchy6|\$\{HIERARCHY_TLD\})'|\$\.hierarchy6\b/g;

/** A bare use of the SQL reading (a judge must compare through hierarchyTldEqualsSql). */
const BARE_SQL = /\bHIERARCHY_TLD_SQL\b/g;
/** A judge comparing the stored TLD. */
const EQUALS_SQL = /\bhierarchyTldEqualsSql\(/g;

/** Import statements carry the name without reading anything. */
const IMPORTS = /\bimport\s+(?:type\s+)?\{[^}]*\}\s*from\s*'[^']*';/g;

function measure(source: string): {
	mentions: number;
	untrimmed: number;
	bare: number;
	equals: number;
} {
	const body = stripComments(source).replace(IMPORTS, '');
	return {
		mentions: (body.match(MENTION) ?? []).length,
		untrimmed: (body.match(UNTRIMMED) ?? []).length,
		bare: (body.match(BARE_SQL) ?? []).length,
		equals: (body.match(EQUALS_SQL) ?? []).length,
	};
}

/** The one home of the SQL reading (it defines HIERARCHY_TLD_SQL and the comparing door). */
const SQL_HOME = 'src/core/ontology/ontology_tipos.ts';

/** Every judge comparing the stored TLD, at its exact count. */
const EQUALS_SITES: Readonly<Record<string, number>> = {
	'src/core/ontology/dependency_report.ts': 1, // hasActiveHierarchy
	'src/core/install/hierarchy_activate.ts': 1, // findHierarchyByTld
	'src/core/ontology/teardown_scope.ts': 1, // anotherRegistryRowDeclaresTld
	'src/core/ts_object/term_resolver.ts': 1, // getMainLang
	// The ontology35 registry: its hierarchy6 is an ordinary saveable field (RDA-360).
	'src/core/ts_object/search.ts': 1, // getMainOrder
	'src/core/ontology/ontology_write.ts': 1, // getOntologyMainFromTld
	'src/core/ontology/ontology_delete.ts': 1, // the teardown's row lock
	'src/core/ontology/hierarchy_provision.ts': 1, // the provisioning's row lock
	'src/core/ontology/hierarchy_state.ts': 1, // lockTeardownRows
	'src/core/test_data/synthetic_hierarchy_fixture.ts': 2, // the fixture teardown (select + delete)
};

const SEED_SOURCE =
	'SEED-COMPILER source (hashed in install/db/dedalo_install.manifest.json): it reads the vendored seed registry, written canonical by the compiler itself; changing it is a seed recompile (bun run seed:build), not a judge fix';

/** Files allowed an untrimmed SQL judge — SHRINK-ONLY, each with WHY. */
const UNTRIMMED_EXEMPT: Readonly<Record<string, { count: number; reason: string }>> = {
	'src/core/install/seed_build.ts': { count: 1, reason: SEED_SOURCE },
	'scripts/seed_build_child.ts': { count: 1, reason: SEED_SOURCE },
	'scripts/seed_bootstrap_extract.ts': {
		count: 1,
		reason:
			'build-time bootstrap over a SCRATCH copy of the vendored seed (an allowlist delete), never an installation’s registry; its rows are the seed’s canonical ones',
	},
};

/** Every file that mentions the TLD tipo, at its exact count, with what it does with it. */
const READERS: Readonly<Record<string, { mentions: number; role: string }>> = {
	'src/core/ontology/ontology_tipos.ts': {
		mentions: 3,
		role: 'the definitions: HIERARCHY_TLD and its SQL normaliser',
	},
	'src/core/ontology/hierarchy_state.ts': {
		mentions: 6,
		role: 'every judge reads through hierarchyTld; one detail sentence names the tipo',
	},
	'src/core/ontology/hierarchy_provision.ts': {
		mentions: 2,
		role: 'Generate reads through hierarchyTld; one error sentence names the tipo',
	},
	'src/core/ontology/hierarchy_census.ts': {
		mentions: 2,
		role: 'rowKeys reads through hierarchyTld; one reason sentence names the tipo',
	},
	'src/core/ontology/ontology_delete.ts': {
		mentions: 1,
		role: 'readRegistryTld reads through hierarchyTld',
	},
	'src/core/ontology/ontology_state.ts': {
		mentions: 1,
		role: 'listProjectedTlds reads every registered TLD through hierarchyTld',
	},
	'src/core/ontology/data_io.ts': {
		mentions: 1,
		role: 'the export of the registry reads through hierarchyTld',
	},
	'src/core/ontology/ontology_write.ts': {
		mentions: 2,
		role: 'two writes of the minted value; getMainTld reads through hierarchyTld',
	},
	'src/core/area_maintenance/widgets/root_profile_grants.ts': {
		mentions: 2,
		role: 'the registry SELECT returns the raw value; grantsByHierarchy reads it through hierarchyTld',
	},
	'src/core/area_maintenance/widgets/export_hierarchy.ts': {
		mentions: 2,
		role: 'the active-registry SELECT returns the raw value; exportableTipos reads it through hierarchyTld',
	},
	'src/core/install/hierarchy_activate.ts': {
		mentions: 2,
		role: 'two WRITES of the value activation mints (its lookup judges through hierarchyTldEqualsSql)',
	},
	'src/core/install/seed_build.ts': {
		mentions: 3,
		role: SEED_SOURCE,
	},
	'scripts/seed_build_child.ts': { mentions: 1, role: SEED_SOURCE },
	'scripts/seed_bootstrap_extract.ts': {
		mentions: 1,
		role: 'build-time bootstrap over a scratch copy of the vendored seed',
	},
	'src/core/test_data/test_corpus/ensure.ts': {
		mentions: 1,
		role: 'suite fixture WRITE of a canonical TLD (marked suite DB only)',
	},
};

describe('hierarchy6 reader census (one normaliser)', () => {
	const measured = writePathSourceFiles().map((file) => ({
		file,
		...measure(readFileSync(join(REPO_ROOT, file), 'utf8')),
	}));

	test('the classifier is honest: a planted untrimmed judge and a planted reader are seen', () => {
		const judge = measure(
			"sql`SELECT 1 FROM m WHERE lower(string->'hierarchy6'->0->>'value') = ${tld}`;",
		);
		expect(judge).toEqual({ mentions: 1, untrimmed: 1, bare: 0, equals: 0 });
		const viaConstant = measure("q(`… AND lower(string->'${HIERARCHY_TLD}'->0->>'value') = $2`);");
		expect(viaConstant).toEqual({ mentions: 1, untrimmed: 1, bare: 0, equals: 0 });
		// btrim alone is the review-pass-2 split (U+0020 only); a jsonpath is a reading too
		const btrimmed = measure("q(`… AND lower(btrim(string->'hierarchy6'->0->>'value')) = $2`);");
		expect(btrimmed.untrimmed).toBe(1);
		const jsonpath = measure("q(`string @? ('$.hierarchy6[*].value ? (@ like_regex …)')`);");
		expect(jsonpath.untrimmed).toBe(1);
		const bare = measure('q(`… AND ${HIERARCHY_TLD_SQL} = $2`);');
		expect(bare).toEqual({ mentions: 0, untrimmed: 0, bare: 1, equals: 0 });
		const door = measure("q(`… AND ${hierarchyTldEqualsSql('$2')}`);");
		expect(door).toEqual({ mentions: 0, untrimmed: 0, bare: 0, equals: 1 });
		const imported = measure("import { HIERARCHY_TLD } from './ontology_tipos.ts';");
		expect(imported).toEqual({ mentions: 0, untrimmed: 0, bare: 0, equals: 0 });
	});

	test('A. no untrimmed SQL judge outside the seed-source exemptions', () => {
		expect(measured.length).toBeGreaterThanOrEqual(WRITE_PATH_CORPUS_FLOOR);
		const drift = measured
			.filter((row) => row.untrimmed !== (UNTRIMMED_EXEMPT[row.file]?.count ?? 0))
			.map(
				(row) =>
					`${row.file}: ${row.untrimmed} hand-rolled SQL reading(s) of hierarchy6, allowed ${UNTRIMMED_EXEMPT[row.file]?.count ?? 0} — compare through hierarchyTldEqualsSql`,
			);
		expect(drift).toEqual([]);
		for (const [file, entry] of Object.entries(UNTRIMMED_EXEMPT)) {
			expect(entry.reason.length, `${file} carries no real reason`).toBeGreaterThan(60);
		}
	});

	test('B. every mention of the TLD tipo is in a classified file, at its exact count', () => {
		const mentioning = measured.filter((row) => row.mentions > 0);
		expect(mentioning.length).toBeGreaterThanOrEqual(10);
		const drift = mentioning
			.filter((row) => READERS[row.file]?.mentions !== row.mentions)
			.map(
				(row) =>
					`${row.file}: ${row.mentions} mention(s), classified ${READERS[row.file]?.mentions ?? 'NOT AT ALL'}`,
			);
		expect(drift).toEqual([]);
		const files = new Set(mentioning.map((row) => row.file));
		expect(Object.keys(READERS).filter((file) => !files.has(file))).toEqual([]);
	});

	test('C. a judge compares only through hierarchyTldEqualsSql; the bare SQL reading stays home', () => {
		const bare = measured
			.filter((row) => row.bare > 0 && row.file !== SQL_HOME)
			.map(
				(row) =>
					`${row.file}: ${row.bare} bare HIERARCHY_TLD_SQL — compare through hierarchyTldEqualsSql`,
			);
		expect(bare).toEqual([]);
		const equals = Object.fromEntries(
			measured
				.filter((row) => row.equals > 0 && row.file !== SQL_HOME)
				.map((row) => [row.file, row.equals]),
		);
		expect(Object.keys(equals).length).toBeGreaterThanOrEqual(4);
		expect(equals).toEqual(EQUALS_SITES);
	});
});
