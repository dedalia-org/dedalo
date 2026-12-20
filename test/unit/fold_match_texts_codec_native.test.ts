/**
 * P3-7 — `foldMatchTexts` (db/matrix.ts) encodes its probe through THE codec.
 *
 * The match fold ships its text set to Postgres as one jsonb array. A raw
 * `JSON.stringify` writes U+0000 as `\u0000` and a lone surrogate as its
 * escape — both of which jsonb refuses AFTER the statement left, as an untyped
 * driver error (22P05 / 22P02) that names no text and no door. Through
 * `encodeForJsonb` the same input is refused BEFORE the statement, typed
 * `request.invalid_data` with its path (json_codec.ts assertJsonbString).
 *
 * Red on the pre-fix code: the surrogate leg rejects with an untyped driver
 * error; the NUL leg with statement_policy's mapping of 22P05 AFTER the
 * statement ran — neither is the codec's path-naming refusal. The control
 * leg proves the door still folds storable text.
 * Read-only: the fold is a SELECT over bound values, no table is touched.
 */

import { describe, expect, test } from 'bun:test';
import { foldMatchTexts } from '../../src/core/db/matrix.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';

/** The refusal `foldMatchTexts(texts)` answers, or null when it folded. */
async function refusalOf(texts: readonly string[]): Promise<unknown> {
	try {
		await foldMatchTexts(texts);
		return null;
	} catch (error) {
		return error;
	}
}

describe('P3-7 foldMatchTexts goes through encodeForJsonb', () => {
	test('control: storable texts fold (trim, unaccent, lower) in one round trip', async () => {
		const folds = await foldMatchTexts(['  Àbc ', 'xyz', 'xyz']);
		expect(folds.get('  Àbc ')).toBe('abc');
		expect(folds.get('xyz')).toBe('xyz');
		expect(folds.size).toBe(2);
	});

	test('a text holding U+0000 is refused typed, before the statement', async () => {
		const error = await refusalOf(['fine', 'bad\u0000label']);
		expect(error).toBeInstanceOf(DedaloError);
		expect((error as DedaloError).code).toBe('request.invalid_data');
		// the CODEC's refusal (path named), not the driver's 22P05 mapped after the statement left
		expect((error as DedaloError).message).toContain('json_codec: a string at $[1]');
		expect((error as DedaloError).message).toContain('NUL');
	});

	test('a lone surrogate is refused typed, before the statement', async () => {
		const error = await refusalOf(['bad\uD800label']);
		expect(error).toBeInstanceOf(DedaloError);
		expect((error as DedaloError).code).toBe('request.invalid_data');
		expect((error as DedaloError).message).toContain('json_codec: a string at $[0]');
		expect((error as DedaloError).message).toContain('unpaired surrogate');
	});

	test('the empty set asks nothing', async () => {
		expect((await foldMatchTexts([])).size).toBe(0);
	});
});
