/**
 * exec.ts listenerUids + releases/listeners.ts (RCY-104) — who answers on a loopback port: the kernel's socket table
 * read the way proc(5) lays it out, and the verdict release.install acts on.
 */
import { describe, expect, test } from 'bun:test';
import { listenerUids } from '../src/exec';
import { ownershipProblem } from '../src/releases/listeners';

const HEADER =
	'  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
/** One proc(5) row: local `<hex ip>:<hex port>`, state, uid. */
const row = (local: string, state: string, uid: number) =>
	`   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000 ${String(uid).padStart(5)}        0 4711 1 0000000000000000 100 0 0 10 0`;

describe('listenerUids', () => {
	test('LISTEN rows on the port only, any local address, hex port; the header and other states are not listeners', () => {
		const text = [
			HEADER,
			row('0100007F:0C1C', '0A', 990), // 127.0.0.1:3100 LISTEN
			row('00000000:0C1C', '0A', 991), // 0.0.0.0:3100 LISTEN (a wildcard squatter)
			row('0100007F:0C1C', '01', 992), // ESTABLISHED on 3100: a connection, not a listener
			row('0100007F:0C1D', '0A', 993), // 3101
			'',
		].join('\n');
		expect(listenerUids(text, 3100)).toEqual([990, 991]);
		expect(listenerUids(text, 3101)).toEqual([993]);
		expect(listenerUids(text, 3102)).toEqual([]);
	});

	test('an IPv6 row (tcp6) is read the same way; a truncated or garbled row is skipped, never guessed', () => {
		const text = [
			HEADER,
			row('00000000000000000000000001000000:0C1C', '0A', 1777),
			'   1: 0100007F:0C1C',
			'garbage',
		].join('\n');
		expect(listenerUids(text, 3100)).toEqual([1777]);
		expect(listenerUids('', 3100)).toEqual([]);
	});
});

describe('ownershipProblem', () => {
	const unit = 'dedalo-publication-api-v2';
	test("the unit's own uid alone (one socket or two) is no problem", () => {
		expect(ownershipProblem(unit, 3100, { unitUid: 990, listenerUids: [990] })).toBeNull();
		expect(ownershipProblem(unit, 3100, { unitUid: 990, listenerUids: [990, 990] })).toBeNull();
	});

	test('another uid among the listeners, no listener at all, or an unknown unit uid: never trusted, each named', () => {
		expect(ownershipProblem(unit, 3100, { unitUid: 990, listenerUids: [990, 1777, 1777] })).toBe(
			`port 3100 is held by uid 1777, not by ${unit} (uid 990) — another process answered in its place`,
		);
		expect(ownershipProblem(unit, 3100, { unitUid: 990, listenerUids: [] })).toContain(
			'no socket listens on port 3100',
		);
		expect(ownershipProblem(unit, 3100, { unitUid: null, listenerUids: [990] })).toContain(
			'could not be resolved',
		);
	});

	test('several foreign uids are each named once, in NUMERIC order (not the table order, not lexical)', () => {
		expect(
			ownershipProblem(unit, 3100, { unitUid: 990, listenerUids: [1777, 990, 200, 1777, 30] }),
		).toBe(
			`port 3100 is held by uid 30, 200, 1777, not by ${unit} (uid 990) — another process answered in its place`,
		);
	});
});
