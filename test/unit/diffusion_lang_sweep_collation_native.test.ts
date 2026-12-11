/**
 * THE LANG AUDIT CLASSIFIES BYTE-EXACTLY, ON A REAL MARIADB (RCX-206).
 *
 * A published table's collation is case-insensitive and PAD SPACE on a stock
 * MariaDB, so a `GROUP BY lang` folds `lg-spa`, `LG-SPA` and `lg-spa ` into ONE
 * group under an arbitrary representative: the phantom spellings were either
 * hidden behind the genuine policy value (never listed, so never sweepable) or
 * the genuine rows were reported as phantom. The audit now groups on
 * `BINARY lang` — the same terms as the sweep's `BINARY lang = ?` DELETE — so:
 *
 *   A  the audit lists each phantom spelling with ITS OWN count, and the genuine
 *      `lg-spa` with its own, never as phantom;
 *   S  sweeping exactly the listed phantoms removes exactly their rows, and the
 *      genuine `lg-spa` rows all survive; a second audit lists no phantom.
 *
 * Situation: a scratch table on the lane's suite MariaDB (a suite target
 * database), with the generator's marker anatomy (PRIMARY KEY (section_id, lang))
 * and an explicit PAD SPACE, case-insensitive collation; dropped after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { closeAllTargetPools, getTargetPool } from '../../src/diffusion/targets/mariadb/db.ts';
import {
	auditPublishedLangs,
	type LangSweepDependencies,
	OPERATOR_AUDIT_BUDGET,
	sweepPhantomLangs,
} from '../../src/diffusion/targets/mariadb/lang_sweep.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { requireSuiteMariadb, SUITE_MARIADB_DATABASES } from '../helpers/suite_mariadb.ts';

const TABLE = 'zz_rcx206_langs';
const POLICY = ['lg-spa', 'lg-eng'];
/** section_id → lang, as published (each spelling under its own section ids: the PK folds case). */
const ROWS: [number, string][] = [
	[1, 'lg-spa'],
	[2, 'lg-spa'],
	[3, 'lg-spa'],
	[4, 'LG-SPA'],
	[5, 'LG-SPA'],
	[6, 'lg-spa '],
	[7, 'lg-eng'],
];

describe.if(DB_READY)('the lang audit is byte-exact on a real collation (RCX-206)', () => {
	let database = '';
	let dependencies: LangSweepDependencies;

	async function langsLeft(): Promise<string[]> {
		const rows = (await getTargetPool(database).unsafe(
			`SELECT lang FROM \`${TABLE}\` ORDER BY section_id`,
			[],
		)) as { lang: string }[];
		return rows.map((row) => row.lang);
	}

	beforeAll(async () => {
		const first = SUITE_MARIADB_DATABASES()[0];
		if (first === undefined) throw new Error('the suite declares no MariaDB target database');
		database = first;
		await requireSuiteMariadb(import.meta.path, [database]);
		const pool = getTargetPool(database);
		await pool.unsafe(`DROP TABLE IF EXISTS \`${TABLE}\``, []);
		await pool.unsafe(
			`CREATE TABLE \`${TABLE}\` (
				section_id INT NOT NULL,
				lang VARCHAR(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
				PRIMARY KEY (section_id, lang)
			)`,
			[],
		);
		for (const [sectionId, lang] of ROWS) {
			await pool.unsafe(`INSERT INTO \`${TABLE}\` (section_id, lang) VALUES (?, ?)`, [
				sectionId,
				lang,
			]);
		}
		// Vacuity guard: the collation really folds the spellings (else this gate proves nothing).
		const [folded] = (await pool.unsafe(
			`SELECT COUNT(*) AS n FROM \`${TABLE}\` WHERE lang = 'lg-spa'`,
			[],
		)) as { n: number | bigint }[];
		expect(Number(folded?.n)).toBe(6);
		dependencies = {
			getPool: (name) => getTargetPool(name),
			listTargetDatabases: async () => ({ databases: [database], invalid: [] }),
			listDeclaredTables: async () => new Set([TABLE]),
			policyLangs: () => [...POLICY],
		};
	}, 120_000);

	afterAll(async () => {
		if (database !== '') {
			await getTargetPool(database)
				.unsafe(`DROP TABLE IF EXISTS \`${TABLE}\``, [])
				.catch(() => {});
		}
		await closeAllTargetPools();
	});

	test('A: every spelling is its own entry, with its own count; the genuine value is never phantom', async () => {
		const report = await auditPublishedLangs(OPERATOR_AUDIT_BUDGET, dependencies);
		const table = report.databases
			.find((entry) => entry.database === database)
			?.tables.find((entry) => entry.table === TABLE);
		if (table === undefined) throw new Error(`the audit did not discover ${database}.${TABLE}`);
		const byLang = (entries: { lang: string; rows: number }[]) =>
			Object.fromEntries(entries.map((entry) => [entry.lang, entry.rows]));
		expect(byLang(table.published)).toEqual({
			'lg-spa': 3,
			'LG-SPA': 2,
			'lg-spa ': 1,
			'lg-eng': 1,
		});
		expect(byLang(table.phantom)).toEqual({ 'LG-SPA': 2, 'lg-spa ': 1 });
	}, 60_000);

	test('S: sweeping the listed phantoms removes exactly their rows; the genuine rows survive', async () => {
		const result = await sweepPhantomLangs({ langs: ['LG-SPA', 'lg-spa '] }, dependencies);
		expect(result.errors).toEqual([]);
		expect(result.total_rows).toBe(3);
		expect(await langsLeft()).toEqual(['lg-spa', 'lg-spa', 'lg-spa', 'lg-eng']);
		const after = await auditPublishedLangs(OPERATOR_AUDIT_BUDGET, dependencies);
		const table = after.databases
			.find((entry) => entry.database === database)
			?.tables.find((entry) => entry.table === TABLE);
		expect(table?.phantom).toEqual([]);
	}, 60_000);
});
