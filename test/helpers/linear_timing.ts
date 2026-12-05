/**
 * LINEAR-TIMING PROOF — "adversarial input at size N and 4N must scale at most
 * linearly" (RC deep audit W3, the G2 class).
 *
 * A quadratic scan costs 16× at 4N, a linear one 4×. The gate asserts the
 * measured ratio stays under LINEAR_RATIO_CEILING (8): a margin of 2× over
 * linear for machine noise, and still 2× under quadratic — the two classes
 * cannot be confused at that distance.
 *
 * Noise discipline:
 *  - each size runs REPEATS times and the MINIMUM is kept (the min is the
 *    run least disturbed by GC and the scheduler; a mean is not);
 *  - N is grown (doubled) until the small run takes at least MIN_SMALL_MS, so a
 *    ratio is never taken between two sub-millisecond timer readings — a
 *    fast linear scanner simply gets measured on a larger input;
 *  - N never exceeds `maxN`, the caller's ceiling (an input size the code
 *    under test accepts — a parser bounded at 64 KiB is timed inside it).
 */

/** 4N / N time ratio above which the scan is not linear (quadratic ≈ 16). */
export const LINEAR_RATIO_CEILING = 8;

const REPEATS = 5;
const MIN_SMALL_MS = 4;

/** The fastest of REPEATS runs of `run(input)`, in ms. */
function fastestMs<T>(run: (input: T) => unknown, input: T): number {
	let best = Number.POSITIVE_INFINITY;
	for (let index = 0; index < REPEATS; index += 1) {
		const started = performance.now();
		run(input);
		best = Math.min(best, performance.now() - started);
	}
	return best;
}

export interface ScalingMeasure {
	readonly n: number;
	readonly smallMs: number;
	readonly largeMs: number;
	readonly ratio: number;
}

/**
 * Measure run(make(N)) against run(make(4N)), N grown from `startN` until the
 * small run is measurable (or `maxN / 4` is reached). Inputs are built BEFORE
 * the clock starts.
 */
export function measureScaling<T>(
	make: (n: number) => T,
	run: (input: T) => unknown,
	startN: number,
	maxN = Number.MAX_SAFE_INTEGER,
): ScalingMeasure {
	let n = startN;
	let small = make(n);
	let smallMs = fastestMs(run, small);
	while (smallMs < MIN_SMALL_MS && n * 8 <= maxN) {
		n *= 2;
		small = make(n);
		smallMs = fastestMs(run, small);
	}
	const largeMs = fastestMs(run, make(n * 4));
	return { n, smallMs, largeMs, ratio: largeMs / Math.max(smallMs, 0.001) };
}

/** A readable failure line for an expect(...) message. */
export function describeScaling(label: string, measure: ScalingMeasure): string {
	return `${label}: N=${measure.n} ${measure.smallMs.toFixed(2)} ms → 4N ${measure.largeMs.toFixed(2)} ms (×${measure.ratio.toFixed(1)}, ceiling ×${LINEAR_RATIO_CEILING})`;
}

/**
 * Throw unless `run` scales at most linearly on `make(N)` → `make(4N)`.
 * Returns the measure (a gate may log it).
 */
export function assertLinear<T>(
	label: string,
	make: (n: number) => T,
	run: (input: T) => unknown,
	startN: number,
	maxN?: number,
): ScalingMeasure {
	const measure = measureScaling(make, run, startN, maxN);
	if (!(measure.ratio < LINEAR_RATIO_CEILING)) {
		throw new Error(`NOT LINEAR — ${describeScaling(label, measure)}`);
	}
	return measure;
}
