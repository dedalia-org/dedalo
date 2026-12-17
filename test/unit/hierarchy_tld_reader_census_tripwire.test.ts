/**
 * TRIPWIRE — ONE hierarchy6 NORMALISER, every reader classified (review of RCZ-157).
 *
 * tld.ts hierarchyTld (TS) and ontology_tipos.ts HIERARCHY_TLD_SQL (SQL) are the one
 * reading of a stored hierarchy6 TLD: trimmed, lower-cased (a stored ' Es ' is `es`).
 * Two hierarchy1 judges still compared `lower(string->'hierarchy6'…)` untrimmed after
 * RCZ-157 (the dependency report's active-hierarchy probe, the activation's registry
 * lookup): the row the provisioner calls `es` was "no active hierarchy" to one and
 * "absent" to the other. This census makes the next such judge red the day it lands.
 *
 *  A. NO untrimmed SQL judge: `lower(string->'hierarchy6'…)` / `lower(COALESCE(string->
 *     'hierarchy6'…` spelled anywhere but in the exemptions below (each a SEED-COMPILER
 *     source hashed in install/db/dedalo_install.manifest.json, or a build script over
 *     the vendored seed, whose registry rows the compiler writes canonical — a change is
 *     a seed recompile, not a judge fix).
 *  B. EVERY mention of the TLD tipo (`hierarchy6`, `HIERARCHY_TLD`) in the write-path
 *     corpus is in a file classified here at its EXACT count, with what the file does
 *     with it (normalised read / write / engine-minted containment). A new mention is red
 *     until it is classified — and a reader is classified only through the normaliser.
 *
 * HONEST LIMIT: lexical. A reader that reaches hierarchy6 through a variable holding the
 * tipo is not seen; the outcome legs (hierarchy_generate_native: the ' Zz ' row read as
 * `zz` by the SQL helper, the active-hierarchy judge and the census) measure the doors.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HIERARCHY_TLD, HIERARCHY_TLD_SQL } from '../../src/core/ontology/ontology_tipos.ts';
import { stripComments } from '../helpers/strip_comments.ts';
import {
	REPO_ROOT,
	WRITE_PATH_CORPUS_FLOOR,
	writePathSourceFiles,
} from '../helpers/write_path_corpus.ts';

/** A mention of the TLD tipo: the literal, or the constant (never its SQL twin). */
const MENTION = /\bhierarchy6\b|\bHIERARCHY_TLD\b(?!_SQL)/g;

/** An UNTRIMMED SQL judge over the stored TLD. */
const UNTRIMMED = /lower\(\s*(?:COALESCE\(\s*)?string->'(?:hierarchy6|\$\{HIERARCHY_TLD\})'/g;

/** Import statements carry the name without reading anything. */
const IMPORTS = /\bimport\s+(?:type\s+)?\{[^}]*\}\s*from\s*'[^']*';/g;

function measure(source: string): { mentions: number; untrimmed: number } {
	const body = stripComments(source).replace(IMPORTS, '');
	return {
		mentions: (body.match(MENTION) ?? []).length,
		untrimmed: (body.match(UNTRIMMED) ?? []).length,
	};
}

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

const ENGINE_MINTED =
	'exact containment on an ontology35 registry row: its hierarchy6 is ENGINE-MINTED, normalised at mint (ontology_registry_mint_tld_normalized_native), and the probe keeps the GIN index; the TLD compared is normalised first';

/** Every file that mentions the TLD tipo, at its exact count, with what it does with it. */
const READERS: Readonly<Record<string, { mentions: number; role: string }>> = {
	'src/core/ontology/ontology_tipos.ts': {
		mentions: 3,
		role: 'the definitions: HIERARCHY_TLD and its SQL normaliser',
	},
	'src/core/ontology/hierarchy_state.ts': {
		mentions: 7,
		role: 'every judge reads through hierarchyTld; one detail sentence names the tipo; one engine-minted ontology35 containment (lockTeardownRows)',
	},
	'src/core/ontology/hierarchy_provision.ts': {
		mentions: 3,
		role: `Generate reads through hierarchyTld; one error sentence names the tipo; ${ENGINE_MINTED}`,
	},
	'src/core/ontology/hierarchy_census.ts': {
		mentions: 2,
		role: 'rowKeys reads through hierarchyTld; one reason sentence names the tipo',
	},
	'src/core/ontology/ontology_delete.ts': {
		mentions: 2,
		role: `readRegistryTld reads through hierarchyTld; ${ENGINE_MINTED}`,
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
		mentions: 3,
		role: `two writes of the minted value; getMainTld reads an ENGINE-MINTED ontology35 row (lower-cased); ${ENGINE_MINTED}`,
	},
	'src/core/area_maintenance/widgets/export_hierarchy.ts': {
		mentions: 2,
		role: 'the active-registry SELECT returns the raw value; exportableTipos reads it through hierarchyTld',
	},
	'src/core/install/hierarchy_activate.ts': {
		mentions: 2,
		role: 'two WRITES of the value activation mints (its lookup judges through HIERARCHY_TLD_SQL)',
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
	'src/core/ts_object/search.ts': {
		mentions: 1,
		role: ENGINE_MINTED,
	},
};

describe('hierarchy6 reader census (one normaliser)', () => {
	const measured = writePathSourceFiles().map((file) => ({
		file,
		...measure(readFileSync(join(REPO_ROOT, file), 'utf8')),
	}));

	test('the SQL normaliser emits the trimmed, lower-cased reading of the stored TLD', () => {
		expect(HIERARCHY_TLD).toBe('hierarchy6');
		expect(HIERARCHY_TLD_SQL).toBe("lower(btrim(string->'hierarchy6'->0->>'value'))");
	});

	test('the classifier is honest: a planted untrimmed judge and a planted reader are seen', () => {
		const judge = measure(
			"sql`SELECT 1 FROM m WHERE lower(string->'hierarchy6'->0->>'value') = ${tld}`;",
		);
		expect(judge).toEqual({ mentions: 1, untrimmed: 1 });
		const viaConstant = measure("q(`… AND lower(string->'${HIERARCHY_TLD}'->0->>'value') = $2`);");
		expect(viaConstant).toEqual({ mentions: 1, untrimmed: 1 });
		const normalised = measure('q(`… AND ${HIERARCHY_TLD_SQL} = $2`);');
		expect(normalised).toEqual({ mentions: 0, untrimmed: 0 });
		const imported = measure("import { HIERARCHY_TLD } from './ontology_tipos.ts';");
		expect(imported).toEqual({ mentions: 0, untrimmed: 0 });
	});

	test('A. no untrimmed SQL judge outside the seed-source exemptions', () => {
		expect(measured.length).toBeGreaterThanOrEqual(WRITE_PATH_CORPUS_FLOOR);
		const drift = measured
			.filter((row) => row.untrimmed !== (UNTRIMMED_EXEMPT[row.file]?.count ?? 0))
			.map(
				(row) =>
					`${row.file}: ${row.untrimmed} untrimmed lower(string->'hierarchy6'…) judge(s), allowed ${UNTRIMMED_EXEMPT[row.file]?.count ?? 0} — compare through HIERARCHY_TLD_SQL`,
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
});
