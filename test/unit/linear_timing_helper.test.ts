/**
 * THE LINEAR-TIMING HELPER CAN FAIL, AND NEVER JUDGES BY TIMER NOISE
 * (test/helpers/linear_timing.ts; 712d168dc7 slices review S3 #11).
 *
 * Stubs of known cost: a quadratic loop is red, a linear loop is green, and a
 * run of CONSTANT sub-millisecond cost at a capped N — where a ratio would be
 * two jittery timer readings — is judged by the absolute floor and reported as
 * such, never by its ratio.
 */

import { describe, expect, test } from 'bun:test';
import { assertLinear, assertLinearAsync } from '../helpers/linear_timing.ts';

/** Busy work proportional to `units` (not optimisable away: the sum is returned). */
function spin(units: number): number {
	let sum = 0;
	for (let index = 0; index < units; index += 1) sum = (sum + index * 31) % 1_000_003;
	return sum;
}

describe('assertLinear', () => {
	test('a quadratic run is NOT linear', () => {
		expect(() =>
			assertLinear(
				'quadratic stub',
				(n) => n,
				(n) => spin(n * n),
				64,
				1 << 14,
			),
		).toThrow('NOT LINEAR');
	});

	test('a linear run is linear, judged by its ratio', () => {
		const measure = assertLinear(
			'linear stub',
			(n) => n,
			(n) => spin(n * 64),
			1024,
		);
		expect(measure.tooCheapToTime).toBeUndefined();
		expect(measure.smallMs).toBeGreaterThanOrEqual(4);
	});

	test('a constant sub-ms run at the N cap is judged by the absolute floor, never by a noise ratio', () => {
		// Timer-floor readings that happen to differ ×15 (0.02 ms vs 0.3 ms — scheduler noise
		// at this scale): a ratio verdict would call it non-linear; the floor verdict must not.
		const busy = (ms: number) => {
			const until = performance.now() + ms;
			while (performance.now() < until) {}
		};
		const measure = assertLinear(
			'sub-ms stub',
			(n) => n,
			(n) => busy(n > 16 ? 0.3 : 0.02),
			8,
			64,
		);
		expect(measure.ratio).toBeGreaterThan(8); // the ratio WAS non-linear-looking…
		expect(measure.tooCheapToTime).toBe(true); // …and was not the verdict
	});

	test('a sub-ms small run whose 4N run is expensive is red, not excused', () => {
		// small ≈ 0.1 ms, 4N ≫ 32 ms — no noise makes that linear.
		expect(() =>
			assertLinear(
				'cliff stub',
				(n) => n,
				(n) => (n > 16 ? spin(40_000_000) : spin(100)),
				8,
				64,
			),
		).toThrow('NOT LINEAR');
	});
});

/** Linear cost with a STEP: past `edge` each unit costs 2.5 times more (a cache the data outgrew). */
const stepped = (n: number, edge: number) => {
	let sum = 0;
	// Fixed blocks: past 2^31 the sum inside spin() leaves the integer path, a step of its own.
	for (let block = 0; block < n * (n > edge ? 2.5 : 1); block += 1) sum += spin(1000);
	return sum;
};

describe('a step in the cost is not a quadratic', () => {
	const EDGE = 1 << 13;

	test('a linear run whose 4N crosses the step is green, judged past it', async () => {
		const run = (n: number) => stepped(n, EDGE);
		const measure = assertLinear('step stub', (n) => n, run, EDGE);
		expect(measure.n).toBeGreaterThan(EDGE);
		const later = await assertLinearAsync('step async stub', async (n) => run(n), EDGE);
		expect(later.n).toBeGreaterThan(EDGE);
	});

	test('a larger size the code cut short does not excuse the breach', async () => {
		// Quadratic up to 512, refused past 2048: the 2N and 4N pairs run in no time at all.
		const run = (n: number) => (n > 2048 ? 0 : spin(n * n * 8));
		expect(() => assertLinear('cut stub', (n) => n, run, 512)).toThrow('NOT LINEAR');
		await expect(assertLinearAsync('cut async stub', async (n) => run(n), 512)).rejects.toThrow(
			'NOT LINEAR',
		);
	});
});

describe('assertLinearAsync (the awaiting twin)', () => {
	const later = <T>(fn: () => T): Promise<T> => Promise.resolve().then(fn);

	test('a quadratic async run is NOT linear', async () => {
		await expect(
			assertLinearAsync('quadratic async stub', (n) => later(() => spin(n * n)), 64, 1 << 14),
		).rejects.toThrow('NOT LINEAR');
	});

	test('a linear async run is linear, N grown until measurable', async () => {
		const measure = await assertLinearAsync(
			'linear async stub',
			(n) => later(() => spin(n * 64)),
			16,
		);
		expect(measure.tooCheapToTime).toBeUndefined();
		expect(measure.smallMs).toBeGreaterThanOrEqual(4);
		expect(measure.n).toBeGreaterThan(16); // grown, not ratio'd at the start size
	});

	test('a constant sub-ms async run at the N cap is judged by the absolute floor', async () => {
		const busy = (ms: number) => {
			const until = performance.now() + ms;
			while (performance.now() < until) {}
		};
		const measure = await assertLinearAsync(
			'sub-ms async stub',
			(n) => later(() => busy(n > 16 ? 0.3 : 0.02)),
			8,
			64,
		);
		expect(measure.tooCheapToTime).toBe(true);
	});

	test('a sub-ms small async run whose 4N run is expensive is red', async () => {
		await expect(
			assertLinearAsync(
				'cliff async stub',
				(n) => later(() => (n > 16 ? spin(40_000_000) : spin(100))),
				8,
				64,
			),
		).rejects.toThrow('NOT LINEAR');
	});
});
