/**
 * client_unknown_outcome_save — the client's replay window for an unknown-outcome
 * component save closes BEFORE the server's idempotency ledger forgets the key
 * (RC deep audit RCX-035, lane W12, 2026-12-06).
 *
 * component_common.js holds a save whose outcome is unknown and replays it VERBATIM
 * under its own key (data_manager.replay) — the server's ledger then answers the
 * original's outcome instead of executing it again. That is only true while the
 * ledger still holds the key: past IDEMPOTENCY_TTL_MS (dispatch.ts) the reservation is
 * gone and a replay would EXECUTE — the duplicate this exists to prevent. So the
 * client window must be strictly inside the server TTL, and both are read from their
 * own sources here (a change to either side is measured, not trusted).
 *
 * Also: every code the client treats as never-replayable is a real outcome-unknown
 * code of the client classifier (error_dispatch OUTCOME_UNKNOWN_CODES), which
 * client_outcome_unknown_native gates against the real dispatcher.
 * The rendered behaviour is gated in the browser suite
 * (client/dedalo/test/client/js/test_unsaved_guard.js, 'UNKNOWN-OUTCOME SAVE').
 *
 * DB-less → hermetic tier.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');

/** Evaluate a `<name> = <n> * <n> * …` millisecond constant from its source. */
function msConstant(source: string, name: string): number {
	const match = new RegExp(`\\b${name}\\s*=\\s*([0-9_ *]+)`).exec(source);
	if (match === null) throw new Error(`${name} not found`);
	return (match[1] as string)
		.replace(/_/g, '')
		.split('*')
		.map((part) => Number(part.trim()))
		.reduce((a, b) => a * b, 1);
}

function codeSet(source: string, name: string): string[] {
	const start = source.indexOf(`const ${name} = new Set([`);
	if (start < 0) throw new Error(`${name} not found`);
	const body = source.slice(start, source.indexOf('])', start));
	return [...body.matchAll(/'([a-z_.]+)'/g)].map((m) => m[1] as string);
}

describe('unknown-outcome save replay window (RCX-035)', () => {
	const client = read('client/dedalo/core/component_common/js/component_common.js');
	const server = read('src/core/api/dispatch.ts');

	test('the client window is strictly inside the server ledger TTL', () => {
		const windowMs = msConstant(client, 'UNKNOWN_SAVE_REPLAY_WINDOW_MS');
		const ttlMs = msConstant(server, 'IDEMPOTENCY_TTL_MS');
		expect(windowMs).toBeGreaterThan(0);
		expect(ttlMs).toBeGreaterThan(0);
		expect(windowMs).toBeLessThan(ttlMs);
	});

	test('never-replayable codes are outcome-unknown codes the classifier knows', () => {
		const nonReplayable = codeSet(client, 'NON_REPLAYABLE_CODES');
		const unknown = codeSet(
			read('client/dedalo/core/common/js/error_dispatch.js'),
			'OUTCOME_UNKNOWN_CODES',
		);
		expect(nonReplayable.length).toBeGreaterThan(0);
		expect(nonReplayable.filter((code) => !unknown.includes(code))).toEqual([]);
		expect(nonReplayable).not.toContain('idempotency.in_progress'); // the leader may still answer
	});
});
