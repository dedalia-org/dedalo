/**
 * THE /health PAYLOAD — the one thing a mid-restart client can still read.
 *
 * `update_code`'s panel loses its job-frame stream at the swap by design (the
 * process dies), so /health is what decides "updated" vs "rolled back". Until
 * 2026-08-24 that verdict was `version` — which a dev-channel install leaves
 * unchanged on BOTH sides of the swap, making every same-version update report
 * success, rollback included. The installed archive digest is the token that
 * actually moves.
 */

import { describe, expect, test } from 'bun:test';
import { buildHealthPayload } from '../../src/core/api/health_payload.ts';
import type { UpdateRunFacts } from '../../src/core/update/boot_state.ts';

/** The run ordered its code rolled back and this process still runs the tree it installed. */
const ORDERED_ROLLBACK: UpdateRunFacts = {
	run_id: 'run',
	state: 'ROLLED_BACK_CODE',
	target: '7.0.0',
	owns_boot: false,
	on_target: true,
	terminal: true,
	phase: null,
};

describe('buildHealthPayload', () => {
	const BASE = { entity: 'e', requestId: 'r', installDigest: 'a'.repeat(64) };

	test('publishes the installed archive digest, the token that survives a same-version swap', () => {
		expect(buildHealthPayload({ ...BASE, dbOk: true }).install_digest).toBe('a'.repeat(64));
	});

	test('a dev CHECKOUT has no digest and says so with null, never by omitting the key', () => {
		const payload = buildHealthPayload({ ...BASE, dbOk: true, installDigest: null });
		expect(payload.install_digest).toBeNull();
		expect('install_digest' in payload).toBe(true);
	});

	test('the pre-existing shape is untouched: result/entity/version/db/request_id', () => {
		const payload = buildHealthPayload({ ...BASE, dbOk: true, version: '7.0.1' });
		expect(payload).toMatchObject({
			result: 'ok',
			entity: 'e',
			version: '7.0.1',
			db: 'ok',
			request_id: 'r',
		});
	});

	test("release_kind names the identity's kind when given, and is ABSENT (never guessed) otherwise", () => {
		// WC-2026-10-15-release-identity-from-tag: `version` widened to the release
		// identity; `release_kind` says which kind it is so no reader infers it.
		for (const kind of ['stable', 'prerelease', 'dev'] as const) {
			const payload = buildHealthPayload({
				...BASE,
				dbOk: true,
				version: '7.0.0-beta.6',
				releaseKind: kind,
			});
			expect(payload.release_kind).toBe(kind);
			expect(payload.version).toBe('7.0.0-beta.6');
		}
		expect('release_kind' in buildHealthPayload({ ...BASE, dbOk: true })).toBe(false);
	});

	test('a down database still answers, with db:down and result:error', () => {
		const payload = buildHealthPayload({ ...BASE, dbOk: false });
		expect(payload.result).toBe('error');
		expect(payload.db).toBe('down');
	});

	// RCY-079 + S3-48: the HOLDING listener answers while the boot cannot read its
	// data version. The pool may already answer `SELECT 1` (a refused read, or the
	// database back between two retries): the probe is red on the boot fact alone —
	// and is no needs_human, because the process continues by itself once it reads.
	test("boot_schema 'waiting' is red even over an answering database, and never needs_human", () => {
		const waiting = buildHealthPayload({ ...BASE, dbOk: true, bootSchema: 'waiting' });
		expect(waiting.result).toBe('error');
		expect(waiting.boot_schema).toBe('waiting');
		expect('needs_human' in waiting).toBe(false);
		// nothing judged the tree yet: the watchdog must not roll it back
		expect(waiting.no_rollback).toBe(true);
		// control: the same answering database, no hold → green, no key
		const ok = buildHealthPayload({ ...BASE, dbOk: true, bootSchema: 'ok' });
		expect(ok.result).toBe('ok');
		expect('no_rollback' in ok).toBe(false);
		expect(
			'no_rollback' in buildHealthPayload({ ...BASE, dbOk: false, bootSchema: 'failed' }),
		).toBe(false);
	});

	// RDA-059: a confirmed code restore boots over a newer database and confirms nothing.
	test('data ahead of the code forbids a rollback; unreachable, pending and an ordered rollback do not', () => {
		const versions = { installed: '7.0.1', code: '7.0.0' };
		const probe = (state: 'ahead' | 'unreachable' | 'pending', ordered = false) =>
			buildHealthPayload({
				...BASE,
				dbOk: true,
				bootSchema: 'skipped',
				dataVersion: { state, ...versions },
				...(ordered ? { updateRun: ORDERED_ROLLBACK } : {}),
			});
		expect(probe('ahead')).toMatchObject({ needs_human: true, no_rollback: true });
		expect('no_rollback' in probe('unreachable')).toBe(false);
		expect('no_rollback' in probe('pending')).toBe(false);
		expect('no_rollback' in probe('ahead', true)).toBe(false);
	});

	test('the test-database fingerprint is included only when one is given', () => {
		expect('test_database' in buildHealthPayload({ ...BASE, dbOk: true })).toBe(false);
		expect(buildHealthPayload({ ...BASE, dbOk: true, testDatabase: 'h' }).test_database).toBe('h');
	});
});
