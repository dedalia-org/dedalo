/**
 * A BIBLIOGRAPHY ACQUISITION CLAIMS THE PUBLICATION CODE ON THE IMPORTERS' LOCK —
 * the sibling of RCD-22 (2026-11-27 RC delta, completeness residual).
 *
 * THE DEFECT. tool_bibliography_acquisition creates rsc205 Publications keyed by
 * their Code (rsc137) under a PRIVATE advisory key, `hashtext('rsc205:code:<id>')`.
 * The mapped importers (MARC21: sample_config ddo_map rsc137 on rsc205; Zotero: the
 * key in rsc137) claim the same identity with
 * `acquireValueClaimLock('rsc205', 'rsc137', <trimmed code>)` — key
 * `claim:rsc205:rsc137:<code>`. Disjoint locks: an acquisition and a concurrent
 * import of one identifier both missed the lookup and both created — two records
 * holding one key, the failure RCD-22 closed inside the import path.
 *
 * THE LAW. The acquisition claims through the SAME primitive with the SAME spelling
 * (`claimPublicationCode`, lib/domain/publication_claim.ts): either door holding the
 * claim makes the other WAIT (pg_blocking_pids identity, not a sleep); another
 * identifier never waits. The wiring half pins that the create path takes that claim
 * and that the importers' shipped configs name the same section + code component.
 *
 * No record is written: the gate measures the lock queue only (rsc205 is not in the
 * suite DB, and the race is decided by the lock, before any write).
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { acquireValueClaimLock, sql, withTransaction } from '../../src/core/db/postgres.ts';
import {
	CODE_TIPO,
	claimPublicationCode,
	PUBLICATION_TIPO,
} from '../../tools/tool_bibliography_acquisition/server/lib/domain/publication_claim.ts';

const ROOT = resolve(import.meta.dir, '../..');
const RUN = `rcd22bib${Date.now().toString(36)}`;
const id = (name: string) => `revistas.example.test/${RUN}-${name}`;

/** The importers' claim of one code (import_execute.ts claimedRecord, after claimOf's trim). */
const importClaim = (code: string) =>
	acquireValueClaimLock(PUBLICATION_TIPO, CODE_TIPO, code.trim());

/** A transaction that holds `claim` until `release()`; `ready` resolves with its pid. */
function holding(claim: () => Promise<void>) {
	let release: () => void = () => {};
	const hold = new Promise<void>((r) => {
		release = r;
	});
	let signal: (pid: number) => void = () => {};
	const ready = new Promise<number>((r) => {
		signal = r;
	});
	const done = withTransaction(async () => {
		const rows = (await sql.unsafe('SELECT pg_backend_pid() AS pid')) as { pid: number }[];
		await claim();
		signal(Number(rows[0]?.pid ?? 0));
		await hold;
	});
	return { ready, release: () => release(), done };
}

/** A transaction that takes `claim`; `acquired` flips once it holds it. */
function contending(claim: () => Promise<void>) {
	const state = { acquired: false };
	const done = withTransaction(async () => {
		await claim();
		state.acquired = true;
	});
	return { state, done };
}

/** Does any backend wait on a lock `pid` holds? (identity, not a sleep) */
async function blockedBy(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const rows = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM pg_stat_activity
			  WHERE wait_event_type = 'Lock' AND $1::int = ANY(pg_blocking_pids(pid))`,
			[String(pid)],
		)) as { n: number }[];
		if ((rows[0]?.n ?? 0) > 0) return true;
		await new Promise((r) => setTimeout(r, 25));
	}
	return false;
}

/** `second` must queue behind `first` (same claim), then acquire once `first` commits. */
async function expectQueued(first: () => Promise<void>, second: () => Promise<void>) {
	const holder = holding(first);
	const pid = await holder.ready;
	expect(pid).toBeGreaterThan(0);
	const contender = contending(second);
	try {
		expect(await blockedBy(pid, 5000)).toBe(true);
		expect(contender.state.acquired).toBe(false);
	} finally {
		holder.release();
	}
	await holder.done;
	await contender.done;
	expect(contender.state.acquired).toBe(true);
}

/** Every `ddo_map` entry anywhere in a tool config (its field map). */
function ddoMapEntries(node: unknown): unknown[] {
	if (Array.isArray(node)) return node.flatMap(ddoMapEntries);
	if (node === null || typeof node !== 'object') return [];
	const own = (node as { ddo_map?: unknown }).ddo_map;
	const entries = Array.isArray(own) ? own : [];
	return [...entries, ...Object.values(node).flatMap(ddoMapEntries)];
}

describe('RCD-22 sibling: the acquisition and the importers share one code claim', () => {
	test('an import holding the code claim makes the acquisition wait', async () => {
		const code = id('import-first');
		await expectQueued(
			() => importClaim(code),
			() => claimPublicationCode(code),
		);
	});

	test('an acquisition holding the code claim makes the import wait', async () => {
		const code = id('acq-first');
		await expectQueued(
			() => claimPublicationCode(code),
			() => importClaim(code),
		);
	});

	test('the spelling is the importers: a padded identifier claims its trimmed code', async () => {
		const code = id('padded');
		await expectQueued(
			() => importClaim(code),
			() => claimPublicationCode(`  ${code}\t`),
		);
	});

	test('contrast: another identifier does not wait', async () => {
		const holder = holding(() => importClaim(id('held')));
		await holder.ready;
		try {
			const contender = contending(() => claimPublicationCode(id('other')));
			await contender.done;
			expect(contender.state.acquired).toBe(true);
		} finally {
			holder.release();
		}
		await holder.done;
	});

	test('the claim is the importers identity: their shipped configs map the code on this section', () => {
		for (const tool of ['tool_import_marc21', 'tool_import_zotero']) {
			const config = JSON.parse(
				readFileSync(resolve(ROOT, `tools/${tool}/sample_config.json`), 'utf8'),
			) as unknown;
			expect(ddoMapEntries(config)).toContainEqual({
				tipo: CODE_TIPO,
				section_tipo: PUBLICATION_TIPO,
			});
		}
	});

	test('wiring: the create path claims the code, under the lock, before its re-check', () => {
		const source = readFileSync(
			resolve(ROOT, 'tools/tool_bibliography_acquisition/server/index.ts'),
			'utf8',
		);
		expect(source).not.toContain(`${PUBLICATION_TIPO}:code:`);
		const body = source.slice(source.indexOf('async function commitOnePublication('));
		const tx = body.indexOf('const coreResult = await withTransaction(async () => {');
		expect(tx).toBeGreaterThan(0);
		const claim = body.indexOf('await claimPublicationCode(identifier);', tx);
		const recheck = body.indexOf('await findExistingPublication(identifier, context);', tx);
		const create = body.indexOf('await createSectionRecord(PUBLICATION_TIPO', tx);
		expect(claim).toBeGreaterThan(tx);
		expect(recheck).toBeGreaterThan(claim);
		expect(create).toBeGreaterThan(recheck);
	});
});
