/**
 * THE ARCHIVE RESTORE JUDGES A USERS ROW LIKE THE SAVE CHOKEPOINT DOES —
 * TS-native write-path contract (RC-delta residual, round-4 critic;
 * WC-2026-11-28-username-unique-on-save addendum).
 *
 * The restore writes each archived row VERBATIM (insertMatrixRecordWithExplicitId
 * + updateMatrixRecord{rawTextPassthrough}) — it never passes record_write's
 * persist* entries, so the chokepoint's §3l username rule (username_rule.ts
 * assertUsernamesFree) and §3j root-password rule (root_password_guard.ts) never
 * judged it. A restored dd128 row could make a dd132 collision AT REST (login
 * fails closed on it: a lockout) and `--on-existing-record overwrite` could
 * rewrite root's password. The restore now asks the same two rules, under the
 * row's lock, inside its transaction.
 *
 * Pinned (outcomes):
 *   U1 a restored BIRTH whose username another dd128 record holds is refused
 *      (`resource.conflict`), nothing written: the row absent, no TM row;
 *   U2 an OVERWRITE that puts back a username another record took since is
 *      refused, the live name unchanged — judged against the LIVE image;
 *   U3 controls land: the same birth with no holder; an overwrite that keeps the
 *      record's own name, though another record holds it at rest (a name it
 *      stores is no new claim);
 *   U4 an overwrite of ROOT's record (dd128/-1) carrying another password is
 *      refused (`record.root_password_write_refused`), root's row byte-identical
 *      (read INSIDE the always-rolled-back transaction, before the rollback);
 *   U5 the names are judged on the archive's FINAL image: two lines claiming one
 *      fresh name (two births; a birth + an overwrite) are refused, every row
 *      absent / unchanged, no TM row; distinct names land both; a consistent
 *      SWAP of two names (5:X/6:Y → 5:Y/6:X) lands;
 *   U6 two CONCURRENT restores adding the same two fresh names in opposite line
 *      order (interleave forced by a held claim lock, pg_blocking_pids): the one
 *      queued first lands, the other is refused `resource.conflict` and leaves
 *      nothing — never a deadlock (40P01): the claim locks are taken sorted,
 *      section-wide, before any probe.
 *
 * Situation: scratch dd128 records on the marked suite database (dd128 is
 * seed-shipped; no `test` twin), usernames `rcdar_*` unique per run. The archive is
 * an extract of dd128 TRIMMED to the lines a case needs (digest + count rewritten),
 * so no restore ever touches a record the gate does not own — root's line is only
 * offered with a changed password, inside an always-rolled-back transaction. Swept.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractArchive } from '../../src/core/archive/extract.ts';
import {
	type ArchiveManifest,
	type ArchiveRecordLine,
	MANIFEST_FILE,
	sha256File,
} from '../../src/core/archive/manifest.ts';
import { restoreArchive } from '../../src/core/archive/restore.ts';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
import { acquireValueClaimLock, sql, withTransaction } from '../../src/core/db/postgres.ts';
import { ensureRecordGenerationTable } from '../../src/core/db/record_generation.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { resetMediaRoot } from '../helpers/media_scratch_root.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const RUN = `${process.pid}_${Date.now() % 100_000}`;
const USERS = 'dd128';
const TABLE = 'matrix_users';
const NAME = 'dd132';
const SCRATCH = scratchDir('archive_username');
const FULL = join(SCRATCH, 'full');
let mediaRoot = '';
let archiveCount = 0;
const ROLLBACK = new Error('U4 rollback sentinel');

const ownedIds: number[] = [];
const usernames: string[] = [];

function newUsername(tag: string): string {
	const name = `rcdar_${tag}_${RUN}`;
	usernames.push(name);
	return name;
}

const nameItems = (value: string) => [{ id: 1, lang: 'lg-nolan', value }];

/** A scratch user (raw insert: the situation, not the door under test). */
async function scratchUser(username: string): Promise<number> {
	const id = await insertMatrixRecordWithCounter(TABLE, USERS, {
		string: { [NAME]: nameItems(username) },
		data: { label: username, section_tipo: USERS, created_by_user_id: -1 },
	});
	ownedIds.push(id);
	return id;
}

async function setName(id: number, username: string): Promise<void> {
	await sql.unsafe(
		`UPDATE matrix_users SET string = jsonb_set(string, '{dd132}', $2::text::jsonb)
		  WHERE section_tipo = 'dd128' AND section_id = $1`,
		[id, JSON.stringify(nameItems(username))],
	);
}

async function deleteUser(id: number): Promise<void> {
	await sql.unsafe(`DELETE FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`, [
		id,
	]);
}

/** The stored row's `string` column as text (null = no row). */
async function storedString(id: number): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT string::text AS v FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`,
		[id],
	)) as { v: string | null }[];
	return rows.length === 0 ? null : (rows[0]?.v ?? 'NULL');
}

async function tmRows(id: number): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = 'dd128' AND section_id = $1`,
		[id],
	)) as { n: number }[];
	return Number(rows[0]?.n ?? -1);
}

/**
 * A copy of the full dd128 extract holding only the lines of `ids` (each passed
 * through `edit`), the records digest and count rewritten so the archive verifies.
 */
function trimmedArchive(
	ids: readonly number[],
	edit: (line: ArchiveRecordLine) => ArchiveRecordLine = (line) => line,
): string {
	archiveCount += 1;
	const dir = join(SCRATCH, `trim_${archiveCount}`);
	cpSync(FULL, dir, { recursive: true });
	const manifest = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8')) as ArchiveManifest;
	const section = manifest.sections.find((entry) => entry.section_tipo === USERS);
	if (section === undefined) throw new Error('the extract carries no dd128 section');
	const file = join(dir, section.file);
	const kept = readFileSync(file, 'utf8')
		.split('\n')
		.filter((raw) => raw !== '')
		.map((raw) => JSON.parse(raw) as ArchiveRecordLine)
		.filter((line) => ids.includes(line.section_id))
		.map(edit);
	expect(kept.map((line) => line.section_id).sort()).toEqual([...ids].sort());
	writeFileSync(file, `${kept.map((line) => JSON.stringify(line)).join('\n')}\n`);
	section.record_count = kept.length;
	section.sha256 = sha256File(file);
	writeFileSync(join(dir, MANIFEST_FILE), JSON.stringify(manifest, null, '\t'));
	return dir;
}

/** `run` must throw the typed refusal `code`. */
async function expectRefused(run: () => Promise<unknown>, code: string): Promise<void> {
	let caught: unknown = null;
	try {
		await run();
	} catch (error) {
		caught = error;
	}
	expect(isDedaloError(caught) ? caught.code : String(caught)).toBe(code);
}

// The users section is a SECURITY section: restored only when named (RCX-185, U0).
const restore = (archiveDir: string, onExistingRecord: 'refuse' | 'overwrite' = 'refuse') =>
	restoreArchive({
		archiveDir,
		userId: -1,
		mediaRoot,
		onExistingRecord,
		securitySections: [USERS],
	});

// U1/U3 birth subject, U2/U3 overwrite subject — archived under their own names.
let birthId = 0;
let birthName = '';
let overwriteId = 0;
let overwriteName = '';
// U5 subjects: two births, a birth + an overwrite, a swapping pair.
let pairBirthA = 0;
let pairBirthB = 0;
let mixedBirth = 0;
let mixedOver = 0;
let swapA = 0;
let swapB = 0;
let swapNameA = '';
let swapNameB = '';
// U0 subject: a users row restored without the operator naming the section.
let securityId = 0;
// U6 subjects: archive A overwrites raceIds[0..1], archive B raceIds[2..3].
const raceIds: number[] = [];

/** How many backends wait on a lock `pid` holds (identity, not a sleep). */
async function waitersOn(pid: number): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM pg_stat_activity
		  WHERE wait_event_type = 'Lock' AND $1::int = ANY(pg_blocking_pids(pid))`,
		[String(pid)],
	)) as { n: number }[];
	return Number(rows[0]?.n ?? 0);
}

/** Poll until `n` backends wait on `pid`'s locks (false on timeout). */
async function untilWaiters(pid: number, n: number, timeoutMs = 10_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if ((await waitersOn(pid)) >= n) return true;
		await new Promise((r) => setTimeout(r, 25));
	}
	return false;
}

/** A transaction holding the claim lock of `name` until released; answers its backend pid. */
function holdClaim(name: string) {
	let signal: (pid: number) => void = () => {};
	let release: () => void = () => {};
	const ready = new Promise<number>((resolve) => {
		signal = resolve;
	});
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const done = withTransaction(async () => {
		const rows = (await sql.unsafe('SELECT pg_backend_pid() AS pid')) as { pid: number }[];
		await acquireValueClaimLock(USERS, NAME, name);
		signal(Number(rows[0]?.pid ?? 0));
		await held;
	});
	return { ready, release: () => release(), done };
}

/** An archive line whose dd132 is `name` (the rest of its columns verbatim). */
function withName(line: ArchiveRecordLine, name: string): ArchiveRecordLine {
	const string = JSON.parse(line.columns.string ?? '{}') as Record<string, unknown>;
	string[NAME] = nameItems(name);
	return { ...line, columns: { ...line.columns, string: JSON.stringify(string) } };
}

beforeAll(async () => {
	await assertTestDatabase('archive_restore_username_rule_native');
	rmSync(SCRATCH, { recursive: true, force: true });
	mediaRoot = resetMediaRoot(join(SCRATCH, 'media_root'));
	birthName = newUsername('birth');
	birthId = await scratchUser(birthName);
	overwriteName = newUsername('over');
	overwriteId = await scratchUser(overwriteName);
	pairBirthA = await scratchUser(newUsername('pairA'));
	pairBirthB = await scratchUser(newUsername('pairB'));
	mixedBirth = await scratchUser(newUsername('mixB'));
	mixedOver = await scratchUser(newUsername('mixO'));
	swapNameA = newUsername('swapA');
	swapA = await scratchUser(swapNameA);
	swapNameB = newUsername('swapB');
	swapB = await scratchUser(swapNameB);
	for (let i = 0; i < 4; i += 1) raceIds.push(await scratchUser(newUsername(`race${i}`)));
	securityId = await scratchUser(newUsername('security'));
	await extractArchive({ sectionTipos: [USERS], outDir: FULL, mediaRoot });
}, 60_000);

afterAll(async () => {
	await ensureRecordGenerationTable();
	for (const id of ownedIds) {
		await deleteUser(id);
		await sql.unsafe(
			`DELETE FROM matrix_time_machine WHERE section_tipo = 'dd128' AND section_id = $1`,
			[id],
		);
		await sql.unsafe(
			`DELETE FROM dedalo_ts_record_generation WHERE section_tipo = 'dd128' AND section_id = $1`,
			[id],
		);
	}
	rmSync(SCRATCH, { recursive: true, force: true });
});

describe('the archive restore asks the save chokepoint’s users-row rules', () => {
	test('U0 an archive carrying the users section is refused unless the operator NAMES it (RCX-185), nothing written', async () => {
		const archive = trimmedArchive([securityId]);
		await deleteUser(securityId);
		for (const securitySections of [undefined, [], ['dd234']]) {
			await expectRefused(
				() => restoreArchive({ archiveDir: archive, userId: -1, mediaRoot, securitySections }),
				'archive.refused',
			);
			expect(await storedString(securityId)).toBeNull();
			expect(await tmRows(securityId)).toBe(0);
		}
		// control: named, the same archive lands.
		const outcome = await restore(archive);
		expect(outcome.records.inserted).toBe(1);
		expect(await storedString(securityId)).not.toBeNull();
	}, 60_000);

	test('U1 a restored birth onto a taken username is refused, nothing written', async () => {
		const archive = trimmedArchive([birthId]);
		await deleteUser(birthId);
		const holder = await scratchUser(birthName); // took the name since the extract
		await expectRefused(() => restore(archive), 'resource.conflict');
		expect(await storedString(birthId)).toBeNull();
		expect(await tmRows(birthId)).toBe(0);
		// control (U3): the holder renamed away → the same birth lands
		await setName(holder, newUsername('moved'));
		const outcome = await restore(archive);
		expect(outcome.records.inserted).toBe(1);
		expect(await storedString(birthId)).toContain(birthName);
	}, 60_000);

	test('U2 an overwrite that puts back a name taken since is refused (judged on the LIVE image)', async () => {
		const archive = trimmedArchive([overwriteId]);
		const renamed = newUsername('renamed');
		await setName(overwriteId, renamed);
		await scratchUser(overwriteName); // the holder: took the name since the extract
		const before = await storedString(overwriteId);
		const tmBefore = await tmRows(overwriteId);
		await expectRefused(() => restore(archive, 'overwrite'), 'resource.conflict');
		expect(await storedString(overwriteId)).toBe(before);
		expect(await tmRows(overwriteId)).toBe(tmBefore);
		// control (U3): a name the record STORES is no new claim — back on its own
		// name, the overwrite lands EVEN THOUGH the holder still holds it (a
		// collision at rest, made raw: not this write's to refuse — login fails
		// closed on it). Only the live image can tell: judged against none, refused.
		await setName(overwriteId, overwriteName);
		const outcome = await restore(archive, 'overwrite');
		expect(outcome.records.overwritten).toBe(1);
		expect(await storedString(overwriteId)).toContain(overwriteName);
	}, 60_000);

	test('U4 an overwrite of root’s record carrying another password is refused', async () => {
		const archive = trimmedArchive([-1], (line) => {
			const string = JSON.parse(line.columns.string ?? '{}') as Record<string, unknown>;
			string.dd133 = [{ id: 1, lang: 'lg-nolan', value: `not-root-${RUN}` }];
			return { ...line, columns: { ...line.columns, string: JSON.stringify(string) } };
		});
		const before = await storedString(-1);
		const tmBefore = await tmRows(-1);
		// SAFETY NET: the restore runs inside an outer transaction that is ALWAYS
		// rolled back (an inner withTransaction joins it), so a regression that lets
		// the overwrite through reds here without ever committing a foreign
		// password onto root — nor its session revocation (commit-only lane).
		// The row + TM checks run INSIDE the transaction, after the caught verdict
		// and before the forced rollback: read after it they could not fail.
		let verdict: unknown = null;
		await withTransaction(async () => {
			try {
				await restore(archive, 'overwrite');
			} catch (error) {
				verdict = error;
			}
			expect(await storedString(-1)).toBe(before);
			expect(await tmRows(-1)).toBe(tmBefore);
			expect(isDedaloError(verdict) ? verdict.code : String(verdict)).toBe(
				'record.root_password_write_refused',
			);
			throw ROLLBACK;
		}).catch((error: unknown) => {
			if (error !== ROLLBACK) throw error;
		});
		expect(await storedString(-1)).toBe(before);
	}, 60_000);

	test('U5 two archive lines claiming one fresh name are refused — births, and a birth + an overwrite', async () => {
		// two births
		const shared = newUsername('shared');
		const births = trimmedArchive([pairBirthA, pairBirthB], (line) => withName(line, shared));
		await deleteUser(pairBirthA);
		await deleteUser(pairBirthB);
		await expectRefused(() => restore(births), 'resource.conflict');
		for (const id of [pairBirthA, pairBirthB]) {
			expect(await storedString(id)).toBeNull();
			expect(await tmRows(id)).toBe(0);
		}
		// a birth + an overwrite
		const shared2 = newUsername('shared2');
		const mixed = trimmedArchive([mixedBirth, mixedOver], (line) => withName(line, shared2));
		await deleteUser(mixedBirth);
		const overBefore = await storedString(mixedOver);
		const overTmBefore = await tmRows(mixedOver);
		await expectRefused(() => restore(mixed, 'overwrite'), 'resource.conflict');
		expect(await storedString(mixedBirth)).toBeNull();
		expect(await tmRows(mixedBirth)).toBe(0);
		expect(await storedString(mixedOver)).toBe(overBefore);
		expect(await tmRows(mixedOver)).toBe(overTmBefore);
		// control: distinct fresh names — both births land
		const nameA = newUsername('distinctA');
		const nameB = newUsername('distinctB');
		const distinct = trimmedArchive([pairBirthA, pairBirthB], (line) =>
			withName(line, line.section_id === pairBirthA ? nameA : nameB),
		);
		const outcome = await restore(distinct);
		expect(outcome.records.inserted).toBe(2);
		expect(await storedString(pairBirthA)).toContain(nameA);
		expect(await storedString(pairBirthB)).toContain(nameB);
	}, 60_000);

	test('U6 two concurrent restores adding the same two names in OPPOSITE line order: one lands, the other is refused — never a deadlock', async () => {
		// N1 < N2 by code unit: the sorted claim order takes N1 first.
		const n1 = newUsername('u6n1');
		const n2 = newUsername('u6n2');
		const [a1, a2, b3, b4] = raceIds as [number, number, number, number];
		const archiveA = trimmedArchive([a1, a2], (line) =>
			withName(line, line.section_id === a1 ? n1 : n2),
		);
		const archiveB = trimmedArchive([b3, b4], (line) =>
			withName(line, line.section_id === b3 ? n2 : n1),
		);
		const before = new Map<number, [string | null, number]>();
		for (const id of raceIds) before.set(id, [await storedString(id), await tmRows(id)]);
		// THE INTERLEAVE, forced: a third transaction holds N1. A starts first and
		// queues on N1; then B starts and queues on N1 too. Taken in SORTED order
		// across the section, B holds nothing while it waits. Unsorted (or per row),
		// B has already taken N2 — released, A gets N1 (FIFO), wants N2: a cycle.
		const hold = holdClaim(n1);
		const holderPid = await hold.ready;
		expect(holderPid).toBeGreaterThan(0);
		let runA: Promise<unknown> = Promise.resolve();
		let runB: Promise<unknown> = Promise.resolve();
		try {
			runA = restore(archiveA, 'overwrite');
			expect(await untilWaiters(holderPid, 1)).toBe(true);
			runB = restore(archiveB, 'overwrite');
			expect(await untilWaiters(holderPid, 2)).toBe(true);
		} finally {
			hold.release();
			await hold.done;
		}
		const [settledA, settledB] = await Promise.allSettled([runA, runB]);
		const codeOf = (settled: PromiseSettledResult<unknown>): string => {
			if (settled.status === 'fulfilled') return 'landed';
			const error = settled.reason as { code?: unknown; errno?: unknown; message?: unknown };
			return isDedaloError(error)
				? error.code
				: `${String(error.errno ?? error.code)} ${String(error.message)}`;
		};
		// A queued first, so A lands; B meets A's committed names.
		expect([codeOf(settledA), codeOf(settledB)]).toEqual(['landed', 'resource.conflict']);
		expect(await storedString(a1)).toContain(n1);
		expect(await storedString(a2)).toContain(n2);
		// no residue of the refused restore
		for (const id of [b3, b4]) {
			expect([await storedString(id), await tmRows(id)]).toEqual(
				before.get(id) as [string | null, number],
			);
		}
	}, 60_000);

	test('U5 swap: a consistent archive that swaps two names lands (judged on the FINAL image)', async () => {
		const archive = trimmedArchive([swapA, swapB], (line) =>
			withName(line, line.section_id === swapA ? swapNameB : swapNameA),
		);
		const outcome = await restore(archive, 'overwrite');
		expect(outcome.records.overwritten).toBe(2);
		expect(await storedString(swapA)).toContain(swapNameB);
		expect(await storedString(swapA)).not.toContain(swapNameA);
		expect(await storedString(swapB)).toContain(swapNameA);
		expect(await storedString(swapB)).not.toContain(swapNameB);
	}, 60_000);
});
