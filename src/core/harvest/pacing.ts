/**
 * Politeness: one request at a time per ORIGIN, at least an interval apart.
 *
 * An origin is scheme + host + port (`https://www.example.org`) — so
 * `example.org` and `www.example.org` are paced separately, as they are separate
 * servers as far as anyone can tell. The caller keys it with `siteKey`
 * (`follow.ts`), which drops a host's trailing root dot: `example.org.` is the
 * same server as `example.org`, and must not get a queue of its own. Shared across every user and job on
 * purpose: the remote site sees one Dédalo, so the pace is the installation's,
 * not the request's.
 *
 * STRICTLY SERIAL. Each caller takes a place in a per-origin queue (a promise
 * chain) before it looks at the clock, and HOLDS its turn until its request has
 * finished (`acquireTurn` returns the `done` that releases it). So two jobs cannot
 * both read "the last request was long ago" and fire together — the check-then-act
 * race a `lastRequestAt` map has across its `await` — and a slow site is never
 * sent a second request while the first is still being answered. The interval
 * runs from the END of one request to the start of the next. Each redirect hop is
 * a request of its own, and takes its own turn.
 *
 * THE INTERVAL IS CLAMPED: never below `MIN_INTERVAL_MS` (a `Crawl-delay: 0`
 * cannot make us faster than our own floor) and never above `MAX_INTERVAL_MS` (a
 * hostile `Crawl-delay: 86400` — or `Retry-After` — cannot park a background lane
 * for a day). A request that answered 429/503 with `Retry-After` hands that wait
 * to `done`, and the NEXT caller on the origin waits for it (clamped the same).
 *
 * The waits honour the running job's signal (media/job_scope.ts): a stopped job
 * leaves the queue or its pause at once, and its place still releases the next
 * caller — never before the caller ahead of it has finished. A FOREGROUND tool
 * preview runs its waits under its HTTP client's signal the same way
 * (tools/module.ts whileCallerWaits, RCZ-166): a caller who went away leaves the
 * queue and its request never fires.
 *
 * A PERSON WAITS AT MOST `MAX_FOREGROUND_WAIT_MS` for a turn (RCZ-166, owner ruling
 * 2026-12-18): the queue and the pause are one wait, past it the call is refused
 * `rate.limited`, and its place is given back in order with no request sent. Everything
 * that is not a background job's work is a person's; a background job has no limit. Each
 * hop's wait is judged on its own, and the request itself is never in it.
 *
 * TWO MORE LIMITS ARE A PERSON'S ONLY (SEC7-116), refused `rate.limited` at once: past
 * `MAX_QUEUE_PER_ORIGIN` PEOPLE queued on one origin, and past `MAX_TRACKED_ORIGINS`
 * origins paced at once. They bound what callers nobody admits can pile up; background
 * jobs are bounded by the job lanes, so a job always joins and waits its turn — refused
 * in mid-run it would leave its records without their images for good.
 *
 * ONE PERSON IS AT MOST `MAX_PLACES_PER_PERSON` PLACES DEEP in an origin's queue (RDA-408,
 * owner decision 2026-12-23) — the interactive profile's fair share (`interactive_limits.ts`),
 * derived from this queue's own numbers. It is served in order, one start per
 * `MIN_INTERVAL_MS`, and a person leaves it after `MAX_FOREGROUND_WAIT_MS`: at best ten starts
 * fall inside one wait, so whoever holds ten places holds the queue, however many it admits. A
 * person has HALF of those, so a newcomer behind one busy colleague is still served inside
 * their own wait at our floor pace. The rest of a person's requests wait in their OWN line,
 * holding no place; the 30 s count from there. The person is the request's principal; work
 * with none is one person.
 */

import { DedaloError } from '../errors/index.ts';
import { currentJobSignal, inBackgroundJob } from '../media/job_scope.ts';
import { currentPrincipal } from '../security/request_context.ts';
import { untilAborted } from '../security/ssrf_guard.ts';
import { jobStoppedError, untilJobStopped } from './abort.ts';
import { createOriginLimiter, type LimiterSlot, realTimer } from './origin_limiter.ts';

/** Our own floor between two requests to one origin. */
export const MIN_INTERVAL_MS = 3_000;
/** The ceiling a site's Crawl-delay or Retry-After is clamped to. */
export const MAX_INTERVAL_MS = 60_000;
/** The longest a person waits for a site's turn, queue and pause together. A background job: no limit. */
export const MAX_FOREGROUND_WAIT_MS = 30_000;

/**
 * The interval for a site that asked for `crawlDelayMs` (null: it did not ask).
 * NaN also means "did not ask" — it would turn every later comparison false, i.e.
 * no pace at all. An infinite value is an ask like any other and is CLAMPED: a
 * `Crawl-delay` of 400 nines overflows to Infinity, and a site that asked for the
 * slowest pace must get our slowest (`MAX_INTERVAL_MS`), never our fastest.
 */
export function paceInterval(crawlDelayMs: number | null): number {
	const asked = crawlDelayMs === null || Number.isNaN(crawlDelayMs) ? 0 : crawlDelayMs;
	return Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, asked));
}

interface OriginPace {
	/** Resolves when the previous caller has finished its request. */
	tail: Promise<void>;
	/** Earliest time the next request may go. */
	nextAt: number;
	/** Callers queued, waiting, or holding the turn on this origin. */
	waiting: number;
	/** Those of them who are people, not background jobs: what the queue limit counts. */
	people: number;
	/** Earliest scheduled idle-drain timer (0: none armed), coalesced per origin (SEC7-017). */
	drainDueAt: number;
	/** Whether a drain timer is currently armed (coalesces zero-delay drains too). */
	drainArmed: boolean;
}

/** Origins paced at once past which a person's NEW origin is refused (SEC7-017 / SEC7-116). */
const MAX_TRACKED_ORIGINS = 512;
/** People on one origin past which the next one is refused `rate.limited` (SEC7-116). */
const MAX_QUEUE_PER_ORIGIN = 128;

/** The places ONE person has at once in one origin's queue: half the starts one wait can hold. */
const MAX_PLACES_PER_PERSON = Math.floor(MAX_FOREGROUND_WAIT_MS / MIN_INTERVAL_MS / 2);

export const __test = {
	MAX_TRACKED_ORIGINS,
	MAX_QUEUE_PER_ORIGIN,
	MAX_PLACES_PER_PERSON,
	personLoad,
};

/**
 * Each person's share of one origin's queue, and their own line for it. Keys: origin + the
 * opaque user name, held only while that person waits or is served (self-draining). The line
 * is as long as the queue: a person's own, it crowds out nobody.
 */
const perPersonAtOrigin = createOriginLimiter({
	maxConcurrent: MAX_PLACES_PER_PERSON,
	maxQueue: MAX_QUEUE_PER_ORIGIN,
	maxWaitMs: MAX_FOREGROUND_WAIT_MS,
});

/** An origin holds no space, so two (origin, person) pairs never share a key. */
function personAtOrigin(origin: string): string {
	return `${origin} user:${currentPrincipal()?.userId ?? 'none'}`;
}

/**
 * Per-origin queue state. NOT a content cache — a serialization primitive (the
 * media_index `keyLocks` precedent). Lifecycle: SELF-DRAINING —
 * an entry is deleted once nobody waits on it AND its interval has passed, so an
 * idle origin holds nothing; `clearPacingForTests` empties it for test isolation.
 * Keys are an origin, never request identity.
 */
const originPaces = new Map<string, OriginPace>();

/** Injectable clock, sleep and timer. Tests supply them; production supplies none. */
export interface PacingDeps {
	readonly now?: () => number;
	readonly sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
	/** Schedules the idle-origin drain (a real, unref'd timer by default). */
	readonly setTimer?: (callback: () => void, ms: number) => void;
	/** Starts a person's wait limit and returns its cancel (a real, unref'd timer by default). */
	readonly startTimer?: (callback: () => void, ms: number) => () => void;
}

/** Told how long a request will wait before it may start. See `acquireTurn`. */
export type WaitObserver = (ms: number, origin: string) => void;

/**
 * Releases a held turn. `minimumIntervalMs` (a 429/503 `Retry-After`) lengthens
 * the interval before the next request, never past `MAX_INTERVAL_MS`.
 */
export type TurnDone = (minimumIntervalMs?: number) => void;

/** One caller's place in an origin's queue. */
interface QueuePlace {
	readonly origin: string;
	readonly pace: OriginPace;
	/** Settles when the caller ahead has finished. */
	readonly previous: Promise<void>;
	/** Lets the caller behind through. */
	readonly release: () => void;
	/** Was somebody already queued or holding the turn when this place was taken? */
	readonly queued: boolean;
	/** The latest this caller may start, on the `now` clock; Infinity for a background job. */
	readonly latestStart: number;
	/** A person's place, not a background job's: the share it is counted under. */
	readonly share: LimiterSlot | null;
}

/**
 * Sleep that rejects when `signal` aborts. On abort the timer is cleared (it
 * would otherwise hold a closure for up to a minute); the timer is unref'd, so a
 * paced wait never keeps a stopping server alive on its own.
 */
function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
	if (signal?.aborted === true) return Promise.reject(jobStoppedError('pace'));
	return new Promise<void>((resolve, reject) => {
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(jobStoppedError('pace'));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		timer.unref?.();
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

function unrefTimer(callback: () => void, ms: number): void {
	setTimeout(callback, ms).unref?.();
}

/**
 * Wait for this origin's turn and HOLD it. Call the returned `done` when the
 * request has finished (success or failure): it starts the interval and lets the
 * next caller through. A second call is a no-op.
 *
 * `onWait` hears about each wait before it starts: while queued behind another
 * request to the same origin, with the least it can last (this origin's interval —
 * the request ahead must finish first); then, when the pause before this request
 * is known, with that pause.
 */
export async function acquireTurn(
	origin: string,
	intervalMs: number,
	deps: PacingDeps = {},
	onWait?: WaitObserver,
): Promise<TurnDone> {
	const now = deps.now ?? Date.now;
	const signal = currentJobSignal();
	const place = await takePlace(origin, intervalMs, deps, onWait);
	if (place.queued) notifyWait(onWait, intervalMs, origin);
	await waitInQueue(place, signal, deps);
	await waitForInterval(place, signal, deps, onWait);
	return turnRelease(place, intervalMs, now, deps);
}

/**
 * Tell the caller's observer about a wait. The observer runs while this caller HOLDS
 * a place in a queue every job on the origin stands behind, so its failure must not
 * escape: a throw here would skip the release and wedge the origin for the life of
 * the process. It is reported and ignored — the wait itself goes on as planned.
 */
function notifyWait(onWait: WaitObserver | undefined, ms: number, origin: string): void {
	try {
		onWait?.(ms, origin);
	} catch (error) {
		console.error('[harvest] onWait observer threw; ignored', origin, error);
	}
}

/** Evict oldest expired idle origin entries when `originPaces` reaches MAX_TRACKED_ORIGINS. */
function evictIdleOrigins(nowMs: number): void {
	if (originPaces.size < MAX_TRACKED_ORIGINS) return;
	for (const [key, entry] of originPaces) {
		if (originPaces.size < MAX_TRACKED_ORIGINS) return;
		if (entry.waiting === 0 && entry.nextAt <= nowMs) originPaces.delete(key);
	}
}

/** The origin's queue, created if idle. A person's new origin is refused when the tracker is full. */
function paceOf(origin: string, person: boolean, nowMs: number): OriginPace {
	const known = originPaces.get(origin);
	if (known !== undefined) return known;
	evictIdleOrigins(nowMs);
	if (person && originPaces.size >= MAX_TRACKED_ORIGINS) {
		throw new DedaloError('rate.limited', {
			message: `harvest: origin tracker full (${MAX_TRACKED_ORIGINS} active origins)`,
			coordinates: { reason: 'origin_limit' },
		});
	}
	const pace: OriginPace = {
		tail: Promise.resolve(),
		nextAt: 0,
		waiting: 0,
		people: 0,
		drainDueAt: 0,
		drainArmed: false,
	};
	originPaces.set(origin, pace);
	return pace;
}

/** A job joins at once; a person first waits for one of their own few places (see the header). */
async function takePlace(
	origin: string,
	intervalMs: number,
	deps: PacingDeps,
	onWait: WaitObserver | undefined,
): Promise<QueuePlace> {
	const nowMs = (deps.now ?? Date.now)();
	if (inBackgroundJob()) return joinQueue(origin, null, nowMs);
	const person = personAtOrigin(origin);
	if (perPersonAtOrigin.inFlight(person) >= MAX_PLACES_PER_PERSON) {
		notifyWait(onWait, intervalMs, origin);
	}
	const share = await perPersonAtOrigin.acquireSlot(person, deps);
	try {
		return joinQueue(origin, share, nowMs);
	} catch (error) {
		share.release();
		throw error;
	}
}

/**
 * Take the next place in `origin`'s queue. Only a person (`share`) is ever refused one (see
 * the header); `sinceMs` is when they began to wait.
 */
function joinQueue(origin: string, share: LimiterSlot | null, sinceMs: number): QueuePlace {
	const person = share !== null;
	const pace = paceOf(origin, person, sinceMs);
	if (person && pace.people >= MAX_QUEUE_PER_ORIGIN) {
		throw new DedaloError('rate.limited', {
			message: `harvest: queue for ${origin} is full (${MAX_QUEUE_PER_ORIGIN} waiters)`,
			coordinates: { reason: 'queue_limit' },
		});
	}
	const queued = pace.waiting > 0;
	let release = (): void => {};
	const mine = new Promise<void>((resolve) => {
		release = resolve;
	});
	const previous = pace.tail;
	pace.tail = mine;
	pace.waiting++;
	if (person) pace.people++;
	const latestStart = person ? sinceMs + MAX_FOREGROUND_WAIT_MS : Infinity;
	return { origin, pace, previous, release, queued, latestStart, share };
}

/** The refusal of a person's wait past the limit; `retryAfterMs` when the start is known. */
function waitExceeded(place: QueuePlace, stage: 'queue' | 'pace', retryAfterMs?: number) {
	return new DedaloError('rate.limited', {
		message: `harvest: ${place.origin} is busy; its turn is further off than a person may wait (${stage})`,
		coordinates: { reason: 'wait_exceeded', stage },
		retryAfterMs,
	});
}

/** `previous`, or the refusal once the place's limit passes. No timer outlives the wait. */
async function untilTooLate(place: QueuePlace, work: Promise<void>, deps: PacingDeps) {
	if (!place.queued || place.latestStart === Infinity) return work;
	const tooLate = new AbortController();
	const cancel = (deps.startTimer ?? realTimer)(
		() => tooLate.abort(),
		place.latestStart - (deps.now ?? Date.now)(),
	);
	try {
		await untilAborted(work, tooLate.signal, () => waitExceeded(place, 'queue'));
	} finally {
		cancel();
	}
}

/** Wait for the caller ahead. One who leaves early leaves at once, but their place releases late. */
async function waitInQueue(
	place: QueuePlace,
	signal: AbortSignal | undefined,
	deps: PacingDeps,
): Promise<void> {
	try {
		await untilTooLate(place, untilJobStopped(place.previous, signal, 'queue'), deps);
	} catch (error) {
		// Left the queue EARLY (stopped, or past a person's limit): the place must not let the
		// next caller past the one still ahead of it, so it releases only once that
		// caller has finished.
		void place.previous.then(() => finishTurn(place, deps));
		throw error;
	}
}

/** Sleep out the origin's interval, if it has not passed yet. */
async function waitForInterval(
	place: QueuePlace,
	signal: AbortSignal | undefined,
	deps: PacingDeps,
	onWait: WaitObserver | undefined,
): Promise<void> {
	const wait = place.pace.nextAt - (deps.now ?? Date.now)();
	if (!(wait > 0)) return;
	if (place.pace.nextAt > place.latestStart) {
		finishTurn(place, deps);
		throw waitExceeded(place, 'pace', wait);
	}
	notifyWait(onWait, wait, place.origin);
	try {
		await (deps.sleep ?? abortableSleep)(wait, signal);
	} catch (error) {
		finishTurn(place, deps);
		throw error;
	}
}

/** The held turn's release: sets the next start, then lets the next caller through. Once. */
function turnRelease(
	place: QueuePlace,
	intervalMs: number,
	now: () => number,
	deps: PacingDeps,
): TurnDone {
	let finished = false;
	return (minimumIntervalMs = 0) => {
		if (finished) return;
		finished = true;
		const asked = Number.isFinite(minimumIntervalMs) ? minimumIntervalMs : 0;
		place.pace.nextAt = now() + Math.min(MAX_INTERVAL_MS, Math.max(intervalMs, asked));
		finishTurn(place, deps);
	};
}

/** Give up a place in the queue: count it out, wake the next caller, maybe drain. */
function finishTurn(place: QueuePlace, deps: PacingDeps): void {
	place.pace.waiting--;
	if (place.share !== null) place.pace.people--;
	place.share?.release();
	place.release();
	scheduleDrain(place.origin, place.pace, deps);
}

/** Forget an origin once it is idle and its interval has run out (coalesced, SEC7-017). */
function scheduleDrain(origin: string, pace: OriginPace, deps: PacingDeps): void {
	const nowMs = (deps.now ?? Date.now)();
	const delay = Math.max(0, pace.nextAt - nowMs);
	const dueAt = nowMs + delay;
	if (pace.drainArmed && pace.drainDueAt >= dueAt) return;
	pace.drainArmed = true;
	pace.drainDueAt = dueAt;
	const setTimer = deps.setTimer ?? unrefTimer;
	setTimer(() => {
		if (pace.drainDueAt <= dueAt) {
			pace.drainDueAt = 0;
			pace.drainArmed = false;
		}
		drainIfIdle(origin, pace, deps);
	}, delay);
}

/**
 * Delete an idle origin whose interval is over. A caller still on it schedules
 * its own drain when it finishes; a timer that fired early re-arms itself, so an
 * idle entry can never be stranded.
 */
function drainIfIdle(origin: string, pace: OriginPace, deps: PacingDeps): void {
	if (pace.waiting > 0 || originPaces.get(origin) !== pace) return;
	if (pace.nextAt > (deps.now ?? Date.now)()) {
		scheduleDrain(origin, pace, deps);
		return;
	}
	originPaces.delete(origin);
}

/** Origins currently tracked — observability for the gates. */
export function trackedOrigins(): number {
	return originPaces.size;
}

/** Where the current person stands at one origin: places held, and requests in their own line. */
function personLoad(origin: string): { places: number; ownLine: number } {
	const person = personAtOrigin(origin);
	return {
		places: perPersonAtOrigin.inFlight(person),
		ownLine: perPersonAtOrigin.waiting(person),
	};
}

/** Callers queued, waiting or holding the turn on one origin — observability for the gates. */
export function originLoad(origin: string): number {
	return originPaces.get(origin)?.waiting ?? 0;
}

/**
 * Forget every origin's pace — TEST ISOLATION ONLY (a gate must not inherit the
 * previous gate's `nextAt`). A waiter already queued keeps its own place.
 */
export function clearPacingForTests(): void {
	originPaces.clear();
	perPersonAtOrigin.clear();
}
