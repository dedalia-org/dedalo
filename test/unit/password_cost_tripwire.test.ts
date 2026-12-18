/**
 * PASSWORD COST HAS ONE DEFINITION, AND STORED HASHES CATCH UP TO IT (P2-7, 2026-08-24).
 *
 * Every `Bun.password.hash` call in this codebase used to pass `{ algorithm: 'argon2id' }`
 * and inherit whatever cost the runtime chose. Two problems, and the second is the one
 * that matters for an archive:
 *
 *  - the cost of a heritage institution's password hashes was a property of whichever
 *    Bun version happened to be installed the day each account was created, changing
 *    silently under a runtime upgrade in EITHER direction, with nothing in the repo
 *    recording what was actually used;
 *  - and there was no path back. `isArgon2Hash` passes any `$argon2…` string through
 *    untouched by design (it is what makes export→import round-trips work), so a hash
 *    made under weak parameters stayed weak forever — no login, no password change and
 *    no migration would ever revisit it.
 *
 * So: one constant, imported everywhere, and a rehash to it (D4 2026-11-30: either direction) at the one moment
 * the plaintext exists — a successful verify.
 *
 * HONEST LIMIT: this proves the parameters are stated in one place and that the
 * upgrade predicate is correct. It does not measure the actual work done (that is the
 * runtime's business) and it does not prove the rehash lands — `rehashStoredPassword`
 * is deliberately best-effort and off the login's critical path.
 */

import { describe, expect, test } from 'bun:test';
import { ARGON2_OPTIONS, needsPasswordRehash } from '../../src/core/security/argon2_params.ts';
import { stripComments } from '../helpers/strip_comments.ts';
import { INSTALL_PLANT, writePathSources } from '../helpers/write_path_corpus.ts';

const PARAMS_MODULE = 'src/core/security/argon2_params.ts';

/** The hash calls that state their own options. */
function ownOptions(sources: ReadonlyMap<string, string>): string[] {
	const offenders: string[] = [];
	for (const [file, source] of sources) {
		// Up to the statement END, not the first ')': the decoy hashes
		// `crypto.randomUUID()`, whose own paren would truncate a lazy match and
		// report a compliant call site as an offender.
		for (const match of source.matchAll(/Bun\.password\.hash\(([\s\S]*?)\);/g)) {
			const args = match[1] ?? '';
			if (!args.includes('ARGON2_OPTIONS')) offenders.push(`${file}: ${args.trim()}`);
		}
	}
	return offenders;
}

/**
 * The files stating a cost literal. CODE only: `parallelism` is an ordinary English
 * word and appears in prose about the external transport's concurrency cap.
 */
function costLiterals(sources: ReadonlyMap<string, string>): string[] {
	return [...sources]
		.filter(
			([file, source]) =>
				file !== PARAMS_MODULE &&
				/\b(memoryCost|timeCost|parallelism)\s*:/.test(stripComments(source)),
		)
		.map(([file]) => file);
}

describe('argon2 cost: one definition', () => {
	test('no hash call anywhere passes its own options', () => {
		// A cost chosen per call site is a cost that drifts per call site, and a weaker
		// hash looks exactly like a stronger one.
		expect(ownOptions(writePathSources())).toEqual([]);
	});

	test('both rules reach install/ (planted)', () => {
		const planted = writePathSources({
			[INSTALL_PLANT]: "await Bun.password.hash(word, { algorithm: 'argon2id', timeCost: 1 });",
		});
		expect(ownOptions(planted)).toHaveLength(1);
		expect(costLiterals(planted)).toEqual([INSTALL_PLANT]);
	});

	test('the cost literals live ONLY in the params module', () => {
		expect(costLiterals(writePathSources())).toEqual([]);
	});

	test('ANTI-VACUITY: the literal scan really fires on an offender', () => {
		const synthetic = stripComments('const x = { memoryCost: 4096, timeCost: 1 };');
		expect(/\b(memoryCost|timeCost|parallelism)\s*:/.test(synthetic)).toBe(true);
	});

	test('every hashing call site imports the constant (anti-vacuity)', () => {
		// If the scan above ever matched nothing, it would pass silently. Pin the
		// census of real hashing sites so an emptied scan is red.
		const importers = [...writePathSources()]
			.filter(([, source]) => source.includes('ARGON2_OPTIONS'))
			.map(([file]) => file);
		expect(importers.length).toBeGreaterThanOrEqual(6);
		expect(importers).toContain('src/core/security/password_hash.ts');
		// The DECOY must be cost-matched or the failure path is distinguishable again
		// by exactly the difference (AUTHZ-03).
		expect(importers).toContain('src/core/security/auth.ts');
	});

	test('the parameters are explicit and at least the runtime default', () => {
		expect(ARGON2_OPTIONS.algorithm).toBe('argon2id');
		expect(ARGON2_OPTIONS.memoryCost).toBeGreaterThanOrEqual(65_536);
		expect(ARGON2_OPTIONS.timeCost).toBeGreaterThanOrEqual(3);
	});
});

describe('argon2 cost: the rehash predicate brings every bounded hash to the policy (D4)', () => {
	test("the runtime's old default is upgraded", () => {
		expect(needsPasswordRehash('$argon2id$v=19$m=65536,t=2,p=1$c2FsdA$aGFzaA')).toBe(true);
	});

	test('a weaker hash on the memory axis is upgraded', () => {
		expect(needsPasswordRehash('$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA')).toBe(true);
	});

	test('a hash already at the target is left alone', () => {
		expect(needsPasswordRehash('$argon2id$v=19$m=65536,t=3,p=1$c2FsdA$aGFzaA')).toBe(false);
	});

	test('a STRONGER bounded hash is rewritten to the policy too (owner ruling D4, 2026-11-30)', () => {
		// Replaced the 2026-08-24 upgrade-only rule: the parameters a stored hash
		// declares are the cost every anonymous verify of it pays, so they are the
		// server's (RCX-025). PHP's password_hash(PASSWORD_ARGON2ID) used m=65536,t=4.
		expect(needsPasswordRehash('$argon2id$v=19$m=65536,t=4,p=1$c2FsdA$aGFzaA')).toBe(true);
		expect(needsPasswordRehash('$argon2id$v=19$m=131072,t=3,p=1$c2FsdA$aGFzaA')).toBe(true);
	});

	test('a hash above the verify ceiling is never rehashed (it never verifies)', () => {
		expect(needsPasswordRehash('$argon2id$v=19$m=65536,t=400,p=1$c2FsdA$aGFzaA')).toBe(false);
	});

	test('anything not a parseable argon2 hash is left alone', () => {
		// Not knowing a credential's cost is not a reason to rewrite it.
		for (const value of ['', 'plaintext', '$2y$10$abc', '$argon2id$broken', null, 42]) {
			expect(needsPasswordRehash(value)).toBe(false);
		}
	});

	test('a real hash from the shared options does not ask to be rehashed', async () => {
		// The end-to-end shape: what we produce must satisfy what we demand, or every
		// login would rewrite every password forever.
		const hash = await Bun.password.hash('correct horse', ARGON2_OPTIONS);
		expect(hash).toContain(
			`m=${String(ARGON2_OPTIONS.memoryCost)},t=${String(ARGON2_OPTIONS.timeCost)}`,
		);
		expect(needsPasswordRehash(hash)).toBe(false);
	});
});
