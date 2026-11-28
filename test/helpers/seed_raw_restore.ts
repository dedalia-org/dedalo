/**
 * THE RAW SEED PRIMITIVES — restore an install seed into a scratch database the
 * CALLING gate created, and read one-column psql rows back. Split from
 * seed_contract.ts (the seed CONTENT contract, which walks the migrations
 * directory) so a gate that only needs a scratch restore does not reach a corpus
 * walk it never floors (census_derivation_tripwire). seed_contract.ts re-exports
 * both for its own callers.
 */

import { expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { type DbConnDescriptor, runPsql, runPsqlScript } from '../../src/core/install/pg_exec.ts';

/**
 * One-column `-tA` rows (a failed query fails the gate with psql's sentence). The SQL
 * rides psql's STDIN through THE door (pg_exec runPsqlScript), never argv — the census
 * below is past Linux's 128 KiB cap on one argv string (E2BIG at posix_spawn;
 * seed_section_id_int_clean_native (d)).
 */
export async function column(conn: DbConnDescriptor, query: string): Promise<string[]> {
	const run = await runPsqlScript(conn, query, { flags: ['-tA'] });
	expect(run.exitCode, run.stderr).toBe(0);
	return run.stdout === '' ? [] : run.stdout.split('\n');
}

/**
 * Restore a seed into an EMPTY database exactly as written (no migrations, no engine).
 * The plain SQL lands in a PRIVATE directory (mkdtemp: a fresh, unguessable 0700 dir)
 * removed with its contents after — never a predictable name in the shared tmpdir,
 * where a planted symlink would redirect the write onto another file.
 */
export async function restoreSeedRaw(conn: DbConnDescriptor, seedPath: string): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), 'dedalo_seed_contract_'));
	try {
		const plain = join(dir, 'seed.sql');
		writeFileSync(plain, gunzipSync(readFileSync(seedPath)), { flag: 'wx', mode: 0o600 });
		const run = await runPsql(conn, ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', plain]);
		expect(run.exitCode, run.stderr).toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
