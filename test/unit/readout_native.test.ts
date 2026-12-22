/**
 * Readout<T> (src/core/errors/outcome.ts, plan Q1.3) — the typed `unavailable` an
 * authoritative reader returns instead of an empty answer. Pure: the arms round-trip, and
 * readValueOrThrow turns `unavailable` into a DedaloError carrying the readout's code and
 * the SAME cause object (the failure is never re-described).
 */

import { describe, expect, test } from 'bun:test';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { readOk, readUnavailable, readValueOrThrow } from '../../src/core/errors/outcome.ts';

describe('Readout<T>', () => {
	test('ok round-trips its value', () => {
		const readout = readOk([1, 2]);
		expect(readout).toEqual({ kind: 'ok', value: [1, 2] });
		expect(readValueOrThrow(readout)).toEqual([1, 2]);
	});

	test('unavailable throws a DedaloError with its code and the same cause', () => {
		const cause = Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
		const readout = readUnavailable<number[]>('update.failed', cause);
		expect(readout).toEqual({ kind: 'unavailable', code: 'update.failed', cause });
		let thrown: unknown;
		try {
			readValueOrThrow(readout);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(DedaloError);
		expect((thrown as DedaloError).code).toBe('update.failed');
		expect((thrown as DedaloError).cause).toBe(cause);
	});
});
