/**
 * THE REQUEST WEIGHT BUDGET (owner ruling E2, 2026-12-11 — extends D2;
 * WC-2026-12-11-request-weight-budget).
 *
 * THE CLASS THIS CLOSES. Every resource bound the engine had counted ITEMS: a body
 * of at most 8 MiB, a ddo_map of at most 2048 entries, a page of at most 1000 rows,
 * a response of at most 200 000 items. None of them bounded what an item WEIGHS,
 * how often it is REPEATED, or how deeply it NESTS — and each bound was checked
 * AFTER the work it was meant to prevent. One 8 MiB body of `[1,1,1,…]` cost zod
 * ~7 GB and 6 s before the SQO node ceiling (which runs after zod) could refuse
 * it (RCY-021); 2047 copies of one heavy ddo stayed under every count (RCY-004).
 *
 * TWO MECHANISMS, ONE POLICY UNIT:
 *
 *  1. THE STRUCTURAL WALK (`assertRequestStructure`), run by the parse door
 *     (`server.ts`) on the parsed JSON BEFORE `rqoSchema.safeParse`: total nodes,
 *     depth, the longest array (and the widest object), and the total string
 *     bytes. It costs O(the limits), not O(the body): it stops at the first
 *     bound broken. So no validation, no handler and no log line ever sees a body
 *     whose SHAPE is heavier than the policy — zod's per-element cost is bounded
 *     by construction.
 *
 *  2. THE WORK BUDGET (`RequestBudget`), one per request, carried in
 *     AsyncLocalStorage (`runWithRequestBudget`, opened by the parse door around
 *     dispatch). Every fan-out over request input CHARGES it BEFORE the work
 *     (`chargeRequestBudget(units, site)`): items × weight. A charge past the
 *     budget throws the typed refusal — the request fails loudly, nothing partial
 *     is served or written before COMMIT (the post-COMMIT obligation drain of
 *     db/postgres.ts runs outside the budget: a committed write's mirrors are
 *     never refused). Outside a request scope (server-built work: a
 *     scheduler, a migration, a gate calling an engine function directly) there
 *     is no caller to bound and a charge is a no-op: the budget bounds what a
 *     CALLER can make the engine do.
 *
 * Both refuse with `request.budget_exceeded` (`details: {bound, limit}`), a
 * caller error (400): a narrower request is served. Refused, never truncated —
 * a cut answer is a wrong answer that looks right.
 *
 * THE NUMBERS ARE CONFIGURATION (`src/config/catalog/server.ts`,
 * `SERVER_REQUEST_*`), defaults from E2: 10 000 nodes, depth 64, 2 000 per array,
 * 4 MiB of strings, 1 000 000 work units. An installation that legitimately needs
 * more raises the key; the refusal names it.
 *
 * WHAT THE STRUCTURAL WALK BOUNDS — the STRUCTURE the schema types, not the
 * PAYLOAD it carries. The two opaque bags of the RQO, `data` (a save's values)
 * and the VALUES of `options` (each api class's own parameters), are `z.unknown()`
 * to zod — no per-element validation cost to protect — and their legitimate
 * size is the data itself: a profile's whole permission matrix (~12 000 entries,
 * component_security_access set_data), a thesaurus parent's every child
 * (dd_ts_api save_order), a long transcription. Charging them against the
 * structural bounds refused the engine's own client. So inside them only DEPTH
 * is checked (a zero-allocation walk); their SIZE is bounded by the body byte cap
 * and the options budgets (`scalar_bounds.ts`), and what a handler DOES with them
 * by the work budget (a save charges every change and every value item). Two
 * structural facts about them stay charged: the `options` key count and key
 * names, and the LENGTH of `data.changed_data` (the save loop's own fan-out).
 *
 * Gates: test/unit/request_budget_native.test.ts (walk + budget + the parse door
 * heap/time leg); test/unit/rqo_scalar_bound_tripwire.test.ts (every array
 * reachable from rqoSchema declares a maximum).
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { readNumber } from '../../config/readers.ts';
import { isJsonObject } from '../concepts/guards.ts';
import { DedaloError } from '../errors/dedalo_error.ts';

/** Which bound a refused request broke (the wire `details.bound`). */
export type RequestBudgetBound = 'nodes' | 'depth' | 'array' | 'string_bytes' | 'work';

/** The structural limits of ONE request body. */
export interface RequestStructureLimits {
	/** Total JSON values (objects, arrays and scalars, keys not counted). */
	readonly maxNodes: number;
	/** Nesting depth; the root value is depth 1. */
	readonly maxDepth: number;
	/** Elements of one array, members of one object. */
	readonly maxArray: number;
	/** UTF-8 bytes of every string and object key together. */
	readonly maxStringBytes: number;
}

/** The configuration key each bound is raised by — named in the refusal's hint. */
export const REQUEST_BUDGET_KEYS: Readonly<Record<RequestBudgetBound, string>> = {
	nodes: 'SERVER_REQUEST_MAX_NODES',
	depth: 'SERVER_REQUEST_MAX_DEPTH',
	array: 'SERVER_REQUEST_MAX_ARRAY',
	string_bytes: 'SERVER_REQUEST_MAX_STRING_BYTES',
	work: 'SERVER_REQUEST_WORK_UNITS',
};

/**
 * The installation's limits, read once (boot-stable, like every body cap). A
 * function so the parse door and the gates name ONE source.
 */
const CONFIGURED_LIMITS: RequestStructureLimits = Object.freeze({
	maxNodes: readNumber('SERVER_REQUEST_MAX_NODES'),
	maxDepth: readNumber('SERVER_REQUEST_MAX_DEPTH'),
	maxArray: readNumber('SERVER_REQUEST_MAX_ARRAY'),
	maxStringBytes: readNumber('SERVER_REQUEST_MAX_STRING_BYTES'),
});
const CONFIGURED_WORK_UNITS = readNumber('SERVER_REQUEST_WORK_UNITS');

export function requestStructureLimits(): RequestStructureLimits {
	return CONFIGURED_LIMITS;
}

/** The work budget one request starts with. */
export function requestWorkUnits(): number {
	return CONFIGURED_WORK_UNITS;
}

/** THE refusal: one code for every bound, the bound and its limit named. */
export function requestBudgetExceeded(
	bound: RequestBudgetBound,
	limit: number,
	site?: string,
): DedaloError {
	return new DedaloError('request.budget_exceeded', {
		message:
			`the request exceeds its ${bound} budget (${limit})` +
			(site === undefined ? '' : ` at ${site}`) +
			` — refused before the work; raise ${REQUEST_BUDGET_KEYS[bound]} if this request is legitimate`,
		details: { bound, limit },
	});
}

// ---------------------------------------------------------------------------
// 1. THE STRUCTURAL WALK
// ---------------------------------------------------------------------------

/** One pending value of the walk. */
interface WalkFrame {
	readonly value: unknown;
	readonly depth: number;
}

/** The running tallies of one walk, checked at every step. */
interface WalkTally {
	nodes: number;
	stringBytes: number;
}

/**
 * Refuse a parsed body whose SHAPE exceeds `limits`. Throws
 * `request.budget_exceeded` at the first bound broken; returns nothing.
 *
 * Nodes are counted when they are DISCOVERED (a container's children are
 * charged before any of them is visited), so an over-wide or over-large body
 * is refused after O(limit) work, whatever it holds.
 */
export function assertRequestStructure(
	body: unknown,
	limits: RequestStructureLimits = CONFIGURED_LIMITS,
): void {
	const tally: WalkTally = { nodes: 1, stringBytes: 0 };
	const stack: WalkFrame[] = [{ value: body, depth: 1 }];
	while (stack.length > 0) {
		const frame = stack.pop() as WalkFrame;
		if (frame.depth > limits.maxDepth) throw requestBudgetExceeded('depth', limits.maxDepth);
		visitValue(frame, stack, tally, limits);
	}
}

/** Charge one value; push its children. */
function visitValue(
	frame: WalkFrame,
	stack: WalkFrame[],
	tally: WalkTally,
	limits: RequestStructureLimits,
): void {
	const { value } = frame;
	if (typeof value === 'string') {
		chargeString(value, tally, limits);
		return;
	}
	if (value === null || typeof value !== 'object') return;
	if (Array.isArray(value)) {
		pushChildren(value, frame, stack, tally, limits);
		return;
	}
	pushMembers(value as Record<string, unknown>, frame, stack, tally, limits);
}

/**
 * Charge an object's members and push them. The ROOT payload bags (`data`, the
 * `options` values) are not pushed: `chargePayloadBag` checks them (see the header).
 */
function pushMembers(
	record: Record<string, unknown>,
	frame: WalkFrame,
	stack: WalkFrame[],
	tally: WalkTally,
	limits: RequestStructureLimits,
): void {
	const keys = Object.keys(record);
	chargeWidth(keys.length, tally, limits);
	for (const key of keys) {
		chargeString(key, tally, limits);
		const child = record[key];
		if (frame.depth === 1 && (key === 'options' || key === 'data')) {
			chargePayloadBag(key, child, tally, limits);
			continue;
		}
		stack.push({ value: child, depth: frame.depth + 1 });
	}
}

/**
 * A root payload bag (depth 2): `options` charges its key count and key names
 * (zod iterates them), `data` the length of its `changed_data` (the save loop's
 * fan-out); every value inside is checked for DEPTH only.
 */
function chargePayloadBag(
	key: 'options' | 'data',
	bag: unknown,
	tally: WalkTally,
	limits: RequestStructureLimits,
): void {
	if (isJsonObject(bag)) {
		if (key === 'options') chargeOptionsKeys(bag, tally, limits);
		else chargeChangedDataLength(bag, tally, limits);
	}
	assertPayloadDepth(bag, 2, limits.maxDepth);
}

/** The `options` bag's key count and key names (zod iterates them). */
function chargeOptionsKeys(
	bag: Record<string, unknown>,
	tally: WalkTally,
	limits: RequestStructureLimits,
): void {
	const keys = Object.keys(bag);
	chargeWidth(keys.length, tally, limits);
	for (const member of keys) chargeString(member, tally, limits);
}

/** The length of `data.changed_data`: the save loop's own fan-out. */
function chargeChangedDataLength(
	bag: Record<string, unknown>,
	tally: WalkTally,
	limits: RequestStructureLimits,
): void {
	if (Array.isArray(bag.changed_data)) chargeWidth(bag.changed_data.length, tally, limits);
}

/**
 * DEPTH of a payload value, nothing else: a recursion bounded by `maxDepth`
 * (it stops at the first value past it), allocating nothing — O(the payload),
 * which the body byte cap bounds.
 */
function assertPayloadDepth(value: unknown, depth: number, maxDepth: number): void {
	if (depth > maxDepth) throw requestBudgetExceeded('depth', maxDepth);
	if (value !== null && typeof value === 'object') assertChildrenDepth(value, depth + 1, maxDepth);
}

/** A container's children, one level deeper (see assertPayloadDepth). */
function assertChildrenDepth(container: object, depth: number, maxDepth: number): void {
	if (Array.isArray(container)) {
		for (const item of container) assertPayloadDepth(item, depth, maxDepth);
		return;
	}
	for (const member in container) {
		assertPayloadDepth((container as Record<string, unknown>)[member], depth, maxDepth);
	}
}

/** Charge an array's elements and push them. */
function pushChildren(
	items: readonly unknown[],
	frame: WalkFrame,
	stack: WalkFrame[],
	tally: WalkTally,
	limits: RequestStructureLimits,
): void {
	chargeWidth(items.length, tally, limits);
	for (const item of items) {
		stack.push({ value: item, depth: frame.depth + 1 });
	}
}

/** One container's width: its own bound, then the running node total. */
function chargeWidth(width: number, tally: WalkTally, limits: RequestStructureLimits): void {
	if (width > limits.maxArray) throw requestBudgetExceeded('array', limits.maxArray);
	tally.nodes += width;
	if (tally.nodes > limits.maxNodes) throw requestBudgetExceeded('nodes', limits.maxNodes);
}

/** One string (a value or a key) against the running byte total. */
function chargeString(text: string, tally: WalkTally, limits: RequestStructureLimits): void {
	// A cheap lower bound first: UTF-8 is never shorter than the UTF-16 length
	// counts ASCII, so a string whose length alone breaks the bound is refused
	// without encoding it.
	if (tally.stringBytes + text.length > limits.maxStringBytes) {
		throw requestBudgetExceeded('string_bytes', limits.maxStringBytes);
	}
	tally.stringBytes += Buffer.byteLength(text, 'utf8');
	if (tally.stringBytes > limits.maxStringBytes) {
		throw requestBudgetExceeded('string_bytes', limits.maxStringBytes);
	}
}

// ---------------------------------------------------------------------------
// 2. THE WORK BUDGET
// ---------------------------------------------------------------------------

/**
 * What one request_config build of an element costs the request budget (E2):
 * a whole explicit build — sqo section enrichment, every show ddo, possibly an
 * uncached field_value scan — not a per-item step. 1 000 of them exhaust the
 * default budget.
 */
export const REQUEST_CONFIG_BUILD_UNITS = 1000;

/**
 * The work ONE request may make the engine do, in work units. A unit is one
 * per-item step over request input — one ddo × one row, one changed_data entry
 * applied, one search key verdict. A site whose step is itself a whole build
 * charges its declared weight (e.g. `REQUEST_CONFIG_BUILD_UNITS`).
 *
 * It also carries the request's MEMO (`memoized`): a per-request answer cache
 * for derivations a fan-out would otherwise repeat per item (a parent's
 * configured targets, once per (parent, section) instead of once per
 * grandchild × target — RCY-003). Request-scoped by construction: it dies with
 * the request, so it can never serve one caller's answer to another. It is NOT
 * invalidated by a write, so it holds only answers a request's own writes
 * cannot change (ontology/configuration derivations), and its key names every
 * input the answer depends on. Every memo site is enumerated with that claim
 * (request_budget_native leg 5e — a new site adds a row).
 *
 * DETACHED WORK LEAVES IT. A background job a handler submits outlives the
 * request; it must not charge (nor read the memo of) a request that has
 * already answered. The detach door of db/postgres.ts (the one every job and
 * worker uses) runs its work through `runOutsideRequestBudget`; server-built
 * work is unbudgeted (see the header).
 */
export class RequestBudget {
	#spent = 0;
	readonly #memo = new Map<string, Promise<unknown>>();
	/** The memo of answers that belong to an engine OBJECT (a search scope, a hop floor). */
	readonly #ownedMemo = new WeakMap<object, Map<string, Promise<unknown>>>();

	constructor(readonly units: number = CONFIGURED_WORK_UNITS) {}

	/** Units charged so far. */
	get spent(): number {
		return this.#spent;
	}

	/** Units still to spend (never negative). */
	get remaining(): number {
		return Math.max(0, this.units - this.#spent);
	}

	/**
	 * Charge `units` BEFORE the work they stand for; throws
	 * `request.budget_exceeded` past the budget. A non-finite or negative charge
	 * is a programming error in the charging site — refused loudly, never
	 * silently treated as free.
	 */
	charge(units: number, site: string): void {
		if (!Number.isFinite(units) || units < 0) {
			throw new DedaloError('internal.invariant', {
				message: `request budget: invalid charge ${String(units)} at ${site}`,
			});
		}
		this.#spent += units;
		if (this.#spent > this.units) throw requestBudgetExceeded('work', this.units, site);
	}

	/** The request's answer for `key`, computed once (the promise is shared). */
	memoized<T>(key: string, compute: () => Promise<T>): Promise<T> {
		return memoOnce(this.#memo, key, compute);
	}

	/**
	 * The answer for `key` that belongs to `owner` — an object whose identity
	 * carries the inputs no string can (a search's scope: its principal and read
	 * floor; a hop's floor). Dies with the owner or the request, whichever first.
	 */
	memoizedFor<T>(owner: object, key: string, compute: () => Promise<T>): Promise<T> {
		let memo = this.#ownedMemo.get(owner);
		if (memo === undefined) {
			memo = new Map();
			this.#ownedMemo.set(owner, memo);
		}
		return memoOnce(memo, key, compute);
	}
}

/** `memo`'s answer for `key`, computed once (the promise is shared). */
function memoOnce<T>(
	memo: Map<string, Promise<unknown>>,
	key: string,
	compute: () => Promise<T>,
): Promise<T> {
	const held = memo.get(key);
	if (held !== undefined) return held as Promise<T>;
	const fresh = compute();
	memo.set(key, fresh);
	return fresh;
}

const budgetStore = new AsyncLocalStorage<RequestBudget>();

/** Run `fn` with `budget` as the request's budget (the parse door; gates). */
export function runWithRequestBudget<T>(budget: RequestBudget, fn: () => T): T {
	return budgetStore.run(budget, fn);
}

/** Run `fn` OUTSIDE any request budget — the detach door's half (see RequestBudget). */
export function runOutsideRequestBudget<T>(fn: () => T): T {
	return budgetStore.exit(fn);
}

/** The open request's budget, or undefined outside a request. */
export function currentRequestBudget(): RequestBudget | undefined {
	return budgetStore.getStore();
}

/**
 * THE charging door: charge the open request's budget; outside a request (no
 * caller to bound — see the header) a no-op.
 */
export function chargeRequestBudget(units: number, site: string): void {
	budgetStore.getStore()?.charge(units, site);
}

/**
 * What the open request may still spend; null outside a request (nothing to bound).
 * For a read whose weight only its answer tells: fetch at most this + 1, then
 * charge what came — a longer answer is refused without being read.
 */
export function remainingRequestBudget(): number | null {
	return budgetStore.getStore()?.remaining ?? null;
}

/**
 * The request's memoized answer for `key`; outside a request, computed
 * directly (no scope to share it with).
 */
export function memoizedInRequest<T>(key: string, compute: () => Promise<T>): Promise<T> {
	const budget = budgetStore.getStore();
	return budget === undefined ? compute() : budget.memoized(key, compute);
}

/**
 * The request's memoized answer for (`owner`, `key`) — see RequestBudget.memoizedFor;
 * outside a request, computed directly.
 */
export function memoizedForOwner<T>(
	owner: object,
	key: string,
	compute: () => Promise<T>,
): Promise<T> {
	const budget = budgetStore.getStore();
	return budget === undefined ? compute() : budget.memoizedFor(owner, key, compute);
}
