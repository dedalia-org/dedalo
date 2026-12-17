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
 *    under test accepts — a parser bounded at 64 KiB is timed inside it), nor
 *    DEFAULT_MAX_N when the caller names none: an input that stays under
 *    MIN_SMALL_MS even there is too cheap to time (and too cheap to matter) —
 *    it passes when its 4N run is under FLOOR_MS as well;
 *  - the N and 4N runs are INTERLEAVED (N, 4N, N, 4N, …): a burst of contention
 *    or a GC pause lands on both sizes, not on the 4N block alone;
 *  - a ratio over the ceiling is re-measured ONCE (a fresh interleaved pair at
 *    the same N) and is red only when both measurements breach — a real
 *    quadratic breaches every time, a one-off stall does not (489c464d57 #8).
 */

/** 4N / N time ratio above which the scan is not linear (quadratic ≈ 16). */
export const LINEAR_RATIO_CEILING = 8;

const REPEATS = 5;
const MIN_SMALL_MS = 4;
const DEFAULT_MAX_N = 1 << 22;
/** A 4N run under this is not a CPU hazard whatever its ratio (only reached at the N cap). */
const FLOOR_MS = MIN_SMALL_MS * LINEAR_RATIO_CEILING;

/** The fastest of REPEATS runs of each input, the two INTERLEAVED (small, large, small, …). */
function interleavedMs<T>(
	run: (input: T) => unknown,
	small: T,
	large: T,
): { smallMs: number; largeMs: number } {
	let smallMs = Number.POSITIVE_INFINITY;
	let largeMs = Number.POSITIVE_INFINITY;
	for (let index = 0; index < REPEATS; index += 1) {
		smallMs = Math.min(smallMs, timedMs(run, small));
		largeMs = Math.min(largeMs, timedMs(run, large));
	}
	return { smallMs, largeMs };
}

/** One run of `run(input)`, in ms. */
function timedMs<T>(run: (input: T) => unknown, input: T): number {
	const started = performance.now();
	run(input);
	return performance.now() - started;
}

export interface ScalingMeasure {
	readonly n: number;
	readonly smallMs: number;
	readonly largeMs: number;
	readonly ratio: number;
	/** Set when the verdict was the absolute floor, not the ratio (see assertLinear). */
	readonly tooCheapToTime?: boolean;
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
	maxN = DEFAULT_MAX_N,
): ScalingMeasure {
	let n = startN;
	// Grown on the SAME interleaved measure the verdict reads, so the N chosen is one
	// whose small run that measure itself sees as measurable.
	for (;;) {
		const measure = measureAt(make, run, n);
		if (measure.smallMs >= MIN_SMALL_MS || n * 8 > maxN) return measure;
		n *= 2;
	}
}

/** The interleaved N / 4N measure at a fixed N. */
function measureAt<T>(
	make: (n: number) => T,
	run: (input: T) => unknown,
	n: number,
): ScalingMeasure {
	const { smallMs, largeMs } = interleavedMs(run, make(n), make(n * 4));
	return { n, smallMs, largeMs, ratio: largeMs / Math.max(smallMs, 0.001) };
}

/** A readable failure line for an expect(...) message. */
export function describeScaling(label: string, measure: ScalingMeasure): string {
	return `${label}: N=${measure.n} ${measure.smallMs.toFixed(2)} ms → 4N ${measure.largeMs.toFixed(2)} ms (×${measure.ratio.toFixed(1)}, ceiling ×${LINEAR_RATIO_CEILING})`;
}

/** Would `measure` be red (the verdict assertLinear applies)? */
function breachesLinear(measure: ScalingMeasure): boolean {
	if (measure.smallMs < MIN_SMALL_MS) return measure.largeMs >= FLOOR_MS;
	return !(measure.ratio < LINEAR_RATIO_CEILING);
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
	const first = measureScaling(make, run, startN, maxN);
	// One re-measure at the same N before any red: a stall hits one pair, a quadratic every pair.
	const measure = breachesLinear(first) ? measureAt(make, run, first.n) : first;
	// The N cap stopped growth with the small run still under the timer's noise floor:
	// its ratio is not a measurement. The verdict is then ABSOLUTE — the 4N run must be
	// too cheap to be a CPU hazard (under FLOOR_MS) — and says so; it never reads a
	// ratio between sub-MIN_SMALL_MS readings. (A small run under MIN_SMALL_MS with a 4N
	// run over FLOOR_MS is ×8+ by construction: that is non-linear, and red.)
	if (measure.smallMs < MIN_SMALL_MS) {
		if (measure.largeMs < FLOOR_MS) return { ...measure, tooCheapToTime: true };
		throw new Error(
			`NOT LINEAR — ${describeScaling(label, measure)} (small run under ${MIN_SMALL_MS} ms at the N cap)`,
		);
	}
	if (!(measure.ratio < LINEAR_RATIO_CEILING)) {
		throw new Error(`NOT LINEAR — ${describeScaling(label, measure)}`);
	}
	return measure;
}

/**
 * THE ASYNC TWIN of assertLinear — the same discipline for a call that awaits
 * (a request build, a DB-backed judge): `run(n)` is timed whole at N and 4N
 * (the caller builds its input inside, so its cost must be part of what scales),
 * N grown from `startN` (doubled) until the small run reaches MIN_SMALL_MS or
 * `maxN / 4`, one warm-up run first, the pairs INTERLEAVED, the minimum of
 * REPEATS kept, ONE re-measure before any red, and the absolute floor verdict
 * when the small run stays under MIN_SMALL_MS at the cap.
 */
export async function assertLinearAsync(
	label: string,
	run: (n: number) => Promise<unknown>,
	startN: number,
	maxN = DEFAULT_MAX_N,
): Promise<ScalingMeasure> {
	await run(startN); // warm: first-call caches, JIT
	let first = await measureAtAsync(run, startN);
	while (first.smallMs < MIN_SMALL_MS && first.n * 8 <= maxN) {
		first = await measureAtAsync(run, first.n * 2);
	}
	const measure = breachesLinear(first) ? await measureAtAsync(run, first.n) : first;
	if (measure.smallMs < MIN_SMALL_MS) {
		if (measure.largeMs < FLOOR_MS) return { ...measure, tooCheapToTime: true };
		throw new Error(
			`NOT LINEAR — ${describeScaling(label, measure)} (small run under ${MIN_SMALL_MS} ms at the N cap)`,
		);
	}
	if (!(measure.ratio < LINEAR_RATIO_CEILING)) {
		throw new Error(`NOT LINEAR — ${describeScaling(label, measure)}`);
	}
	return measure;
}

/** The interleaved N / 4N measure of an async run at a fixed N. */
async function measureAtAsync(
	run: (n: number) => Promise<unknown>,
	n: number,
): Promise<ScalingMeasure> {
	let smallMs = Number.POSITIVE_INFINITY;
	let largeMs = Number.POSITIVE_INFINITY;
	for (let index = 0; index < REPEATS; index += 1) {
		let started = performance.now();
		await run(n);
		smallMs = Math.min(smallMs, performance.now() - started);
		started = performance.now();
		await run(n * 4);
		largeMs = Math.min(largeMs, performance.now() - started);
	}
	return { n, smallMs, largeMs, ratio: largeMs / Math.max(smallMs, 0.001) };
}
