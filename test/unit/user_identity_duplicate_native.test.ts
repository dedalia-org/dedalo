/**
 * RCD-19 — A USERNAME NAMES ONE ACCOUNT (WC-2026-11-28-user-duplicate-identity).
 *
 * Duplicating a dd128 user used to clone its login identity: dd132 (username),
 * dd133 (password hash), dd134 (recovery email). Login then found the name on
 * TWO rows and its `LIMIT 1` (no ORDER BY) picked one — so deactivating the
 * source could be bypassed by the clone answering instead.
 *
 * Gates:
 *  A. the duplicate engine (every door: API, MCP, agent) leaves dd132/dd133/dd134
 *     out of the clone (values, meta counters, TM rows), keeps the rest (dd131 copied — the control that the
 *     duplicate is still a copy), and a deactivated source stays refused;
 *  B. login FAILS CLOSED on a username held by more than one record: the same
 *     ambiguous sentence, a deny row 'Username held by more than one account',
 *     a server line naming the ids; the control (one holder) logs in;
 *  C. EXCEPT root's name: another record given root's username (no save-side
 *     dd132 uniqueness) must not lock root out — root logs in, the other holder
 *     cannot use the name, the server names it.
 *
 * Situation: scratch dd128 records born through the engine on the marked suite
 * database, usernames `zzrcd19_*` (unique per run), swept after.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { duplicateSectionRecord } from '../../src/core/section/record/duplicate_record.ts';
import { LOGIN_FAILED_MESSAGE, login } from '../../src/core/security/auth.ts';
import {
	buildAccountThrottleKey,
	buildSourceThrottleKey,
	buildThrottleKey,
	clearAttempts,
} from '../../src/core/security/session_store.ts';
import {
	ensureSuiteLoginPassword,
	SUITE_LOGIN_PASSWORD,
} from '../../src/core/test_data/suite_login.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const RUN = `${process.pid}_${Date.now() % 100_000}`;
const PASSWORD = 'Rcd19-Conforming-Passw0rd!';
const IP = '198.51.100.19';
const YES = 1;
const NO = 2;

const ownedIds: number[] = [];
const usernames: string[] = [];

function flag(componentTipo: string, target: number) {
	return {
		id: 1,
		type: 'dd151',
		section_id: target,
		section_tipo: 'dd64',
		from_component_tipo: componentTipo,
	};
}

/** A scratch user born through the engine, then given a login identity. */
async function scratchUser(username: string, hash: string): Promise<number> {
	const id = await createSectionRecord('dd128', -1);
	ownedIds.push(id);
	const identity = {
		dd132: [{ id: 1, lang: 'lg-nolan', value: username }],
		dd133: [{ id: 1, lang: 'lg-nolan', value: hash }],
		dd134: [{ id: 1, lang: 'lg-nolan', value: `${username}@example.test` }],
	};
	const rows = (await sql.unsafe(
		`UPDATE matrix_users
		    SET string = COALESCE(string, '{}'::jsonb) || $2::text::jsonb,
		        relation = COALESCE(relation, '{}'::jsonb) || $3::text::jsonb,
		        meta = COALESCE(meta, '{}'::jsonb) || $4::text::jsonb
		  WHERE section_tipo = 'dd128' AND section_id = $1 RETURNING section_id`,
		[
			id,
			JSON.stringify(identity),
			JSON.stringify({ dd131: [flag('dd131', YES)] }),
			// the per-component item counters a saved identity carries
			JSON.stringify({ dd132: [{ count: 7 }], dd133: [{ count: 7 }], dd134: [{ count: 7 }] }),
		],
	)) as unknown[];
	expect(rows).toHaveLength(1);
	return id;
}

async function setActive(id: number, target: number): Promise<void> {
	await sql.unsafe(
		`UPDATE matrix_users SET relation = relation || $2::text::jsonb
		  WHERE section_tipo = 'dd128' AND section_id = $1`,
		[id, JSON.stringify({ dd131: [flag('dd131', target)] })],
	);
}

async function readRow(id: number): Promise<{
	string: Record<string, unknown> | null;
	relation: Record<string, unknown> | null;
	meta: Record<string, unknown> | null;
}> {
	const rows = (await sql.unsafe(
		`SELECT string, relation, meta FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`,
		[id],
	)) as {
		string: Record<string, unknown> | null;
		relation: Record<string, unknown> | null;
		meta: Record<string, unknown> | null;
	}[];
	expect(rows).toHaveLength(1);
	return rows[0] as {
		string: Record<string, unknown> | null;
		relation: Record<string, unknown> | null;
		meta: Record<string, unknown> | null;
	};
}

function newUsername(tag: string): string {
	const name = `zzrcd19_${tag}_${RUN}`;
	usernames.push(name);
	return name;
}

async function denyCauses(username: string): Promise<string[]> {
	const rows = (await sql.unsafe(
		`SELECT misc->'dd551'->0->'value'->>'cause' AS cause FROM matrix_activity
		  WHERE section_tipo = 'dd542'
		    AND misc->'dd551'->0->'value'->>'username' = $1
		    AND misc->'dd551'->0->'value'->>'result' = 'deny'
		  ORDER BY section_id`,
		[username],
	)) as { cause: string }[];
	return rows.map((row) => row.cause);
}

async function capturedErrors(run: () => Promise<unknown>): Promise<string[]> {
	const lines: string[] = [];
	const original = console.error;
	console.error = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
	try {
		await run();
	} finally {
		console.error = original;
	}
	return lines;
}

let hash = '';

beforeAll(async () => {
	await assertTestDatabase('user_identity_duplicate_native');
	hash = await Bun.password.hash(PASSWORD, 'argon2id');
}, 60_000);

afterEach(() => {
	for (const name of usernames) {
		clearAttempts(buildThrottleKey('login', name, IP));
		clearAttempts(buildAccountThrottleKey('login', name));
	}
	clearAttempts(buildSourceThrottleKey('login', IP));
});

afterAll(async () => {
	for (const id of ownedIds) {
		await sql.unsafe(`DELETE FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`, [
			id,
		]);
		await sql.unsafe(
			`DELETE FROM matrix_time_machine WHERE section_tipo = 'dd128' AND section_id = $1`,
			[id],
		);
	}
	await sql.unsafe(
		`DELETE FROM matrix_activity WHERE section_tipo = 'dd542'
		   AND (misc->'dd551'->0->'value'->>'username' = ANY($1::text[])
		     OR (misc->'dd551'->0->'value'->>'section_tipo' = 'dd128'
		         AND (misc->'dd551'->0->'value'->>'section_id')::int = ANY($2::int[])))`,
		[usernames, ownedIds],
	);
});

describe('A. duplicating a user never clones its login identity', () => {
	test('dd132/dd133/dd134 left out, the rest copied, deactivation holds', async () => {
		const username = newUsername('maria');
		const source = await scratchUser(username, hash);
		const clone = await duplicateSectionRecord('dd128', source, -1);
		ownedIds.push(clone);
		expect(clone).not.toBe(source);

		const cloned = await readRow(clone);
		for (const tipo of ['dd132', 'dd133', 'dd134']) {
			expect([tipo, cloned.string?.[tipo]]).toEqual([tipo, undefined]);
			// nor its item counter (the source's meta is the clone's base)
			expect([tipo, cloned.meta?.[tipo]]).toEqual([tipo, undefined]);
		}
		// nor in the clone's history (a TM row would hold the source's hash)
		const tm = (await sql.unsafe(
			`SELECT DISTINCT tipo FROM matrix_time_machine
			  WHERE section_tipo = 'dd128' AND section_id = $1`,
			[clone],
		)) as { tipo: string }[];
		const tmTipos = tm.map((row) => row.tipo);
		expect(tmTipos).toContain('dd131'); // floor: the copy WAS recorded
		for (const tipo of ['dd132', 'dd133', 'dd134']) expect(tmTipos).not.toContain(tipo);
		// control: the duplicate is still a copy (the active flag came along)
		expect(cloned.relation?.dd131).toBeDefined();
		// and the SOURCE kept its identity
		const sourceRow = await readRow(source);
		expect(sourceRow.string?.dd132).toBeDefined();
		expect(sourceRow.meta?.dd132).toEqual([{ count: 7 }]); // floor: the counter WAS there to inherit

		// the failure the finding names: deactivate the source, log in by its name
		await setActive(source, NO);
		for (let attempt = 0; attempt < 3; attempt++) {
			const result = await login(username, PASSWORD, IP);
			expect(result.ok).toBe(false);
		}
	}, 60_000);
});

describe('B. login fails closed on a username held by more than one record', () => {
	test('two holders -> refused, deny row, server line; one holder -> logs in', async () => {
		const username = newUsername('dup');
		const first = await scratchUser(username, hash);
		const second = await scratchUser(username, hash);

		let result: Awaited<ReturnType<typeof login>> | undefined;
		const lines = await capturedErrors(async () => {
			result = await login(username, PASSWORD, IP);
		});
		expect(result).toEqual({ ok: false, message: LOGIN_FAILED_MESSAGE });
		expect(await denyCauses(username)).toEqual(['Username held by more than one account']);
		const line = lines.find((entry) => entry.includes('more than one'));
		expect(line).toBeDefined();
		expect(line).toContain(`dd128/${first}`);
		expect(line).toContain(`dd128/${second}`);
		expect(line).not.toContain(hash);

		// control: the second holder gone -> the one account logs in
		await sql.unsafe(`DELETE FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`, [
			second,
		]);
		const single = await login(username, PASSWORD, IP);
		expect(single.ok).toBe(true);
		expect(single.userId).toBe(first);
	}, 60_000);
});

describe("C. a record given ROOT's username never locks root out", () => {
	test('root logs in, the squatter cannot use the name, the server names it', async () => {
		const rows = (await sql.unsafe(
			`SELECT string->'dd132'->0->>'value' AS name FROM matrix_users
			  WHERE section_tipo = 'dd128' AND section_id = -1`,
		)) as { name: string | null }[];
		const rootName = rows[0]?.name;
		expect(typeof rootName).toBe('string');
		const name = rootName as string;
		await ensureSuiteLoginPassword(name, SUITE_LOGIN_PASSWORD);
		const squatter = await scratchUser(name, hash);
		const clearRoot = () => {
			clearAttempts(buildThrottleKey('login', name, IP));
			clearAttempts(buildAccountThrottleKey('login', name));
		};
		try {
			let rootLogin: Awaited<ReturnType<typeof login>> | undefined;
			const lines = await capturedErrors(async () => {
				rootLogin = await login(name, SUITE_LOGIN_PASSWORD, IP);
			});
			expect(rootLogin?.ok).toBe(true);
			expect(rootLogin?.userId).toBe(-1);
			expect(lines.some((line) => line.includes(`dd128/${squatter}`))).toBe(true);
			// the squatter's own password does not open root's name
			const squat = await login(name, PASSWORD, IP);
			expect(squat).toEqual({ ok: false, message: LOGIN_FAILED_MESSAGE });
		} finally {
			clearRoot();
			await sql.unsafe(
				`DELETE FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`,
				[squatter],
			);
		}
	}, 60_000);
});
