/**
 * THE CACHE CHANNEL (RDA-1445) — how one process tells the others, on the same
 * database, that a cached answer is out of date (split module of the postgres.ts
 * facade; only its siblings import it).
 *
 * Every cache of the engine lives in the memory of ONE process and is cleared by
 * that process's own writes. The web server is not always alone: a stand-alone MCP
 * server, a diffusion runner and a repo command each hold their own copy. So every
 * local invalidation is also ANNOUNCED with a Postgres NOTIFY, and every process
 * that started the channel LISTENs and replays the foreign ones through the same
 * two hooks a local write uses (section_record/cache_relay.ts hands them in: this
 * layer knows no cache).
 *
 *  - AFTER the transaction settles, never inside it: a NOTIFY in the transaction
 *    would serialise the commits of the cluster, and its failure would abort the save.
 *  - COALESCED: what one window (or one failed send) leaves pending goes out as one
 *    notice. Past the payload limit of Postgres (8000 bytes) it says "everything".
 *  - NEVER FAILS A SAVE. A failed send is reported, kept and sent again.
 *  - NEVER DELAYS A REQUEST: a serving process sends from a timer (`background`). A
 *    command ends with process.exit, which drops timers, so there (`awaited`, the
 *    default of a process that declared nothing) the write waits for its notice.
 *  - A process ignores its own notices (ORIGIN).
 *  - MISSED NOTICES ARE GONE: whatever was announced while a process was not listening
 *    is lost to it. So every (re)subscription clears every cache of the process.
 *
 * ONE CONNECTION, held for the process lifetime outside the pools (Bun opens it for
 * the first listen, re-opens it when it drops): connection_budget.ts counts it. It
 * keeps the process alive: a process that ends on its own must stop the channel first.
 *
 * PROVED, NOT ASSUMED: behind a pooler in transaction mode (PgBouncer) the LISTEN is
 * accepted and nothing ever arrives. So the process sends itself a probe, at start and
 * every PROBE_EVERY_MS, and reads `undelivered` until it comes back (/health notice
 * `cache_notices_undelivered`; the log). A probe lost by a channel that worked is a
 * dead connection the client has not noticed: the subscription is opened again.
 */

import { randomUUID } from 'node:crypto';
import type { SQL } from 'bun';
import { isObjectLike } from '../concepts/guards.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { holdPool, mainLane, openDedicatedConnection, releasePool } from './pool.ts';
import { registerCommitTail } from './tx_runtime.ts';

/** NOTIFY channels are per database: two installations on one server never meet. */
const CHANNEL = 'dedalo_cache';

/** This process on the channel. */
const ORIGIN: string = randomUUID();

/** Postgres refuses a payload of 8000 bytes or more. */
const PAYLOAD_MAX_BYTES = 7900;
/** How long a serving process gathers changes before it sends one notice. */
const COALESCE_MS = 25;
/** Pause after a failed subscription. */
const RETRY_MS = 2_000;
/** Pause after a failed send. */
const SEND_RETRY_MS = 10_000;
/** How long a probe may take to come back. */
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_EVERY_MS = 60_000;
/** The longest a boot waits for the first subscription. */
const START_WAIT_MS = 2_000;

/** One local invalidation; `everything` for a cache neither hook covers (the search stores' DDL answers). */
export type CacheChange = 'everything' | 'ontology' | { readonly sectionTipo: string };

/** The invalidations a foreign notice replays; each is synchronous. */
export interface CacheReplay {
	section(sectionTipo: string): void;
	ontology(): void;
	everything(): void;
}

/** Whether a write waits for its notice (see the header). */
export type CacheDelivery = 'background' | 'awaited';

/** `off`: this process does not listen. `starting`: subscribed or connecting, not proved yet. */
export type CacheChannelState = 'off' | 'starting' | 'listening' | 'undelivered';

interface PendingNotice {
	everything: boolean;
	ontology: boolean;
	sections: Set<string>;
}

/** The subscription of this process. */
interface Subscription {
	readonly replay: CacheReplay;
	client: SQL;
	state: Exclude<CacheChannelState, 'off'>;
	/** The probe that has not come back yet. */
	probe: string | null;
	timer: ReturnType<typeof setTimeout> | null;
}

function emptyNotice(): PendingNotice {
	return { everything: false, ontology: false, sections: new Set() };
}

/** Process-wide transport state: tipos and connections, never a request's identity. */
const channel: {
	delivery: CacheDelivery;
	pending: PendingNotice;
	sending: Promise<void> | null;
	sendTimer: ReturnType<typeof setTimeout> | null;
	subscription: Subscription | null;
} = {
	delivery: 'awaited',
	pending: emptyNotice(),
	sending: null,
	sendTimer: null,
	subscription: null,
};

/** A timer that never keeps the process alive. */
function later(work: () => void, ms: number): ReturnType<typeof setTimeout> {
	const timer = setTimeout(work, ms);
	timer.unref();
	return timer;
}

// --- SENDING -------------------------------------------------------------------

function hasPending(): boolean {
	const { everything, ontology, sections } = channel.pending;
	return everything || ontology || sections.size > 0;
}

/** The notice's wire form: `a` everything, `y` ontology, `s` sections. */
function payloadOf(notice: PendingNotice): string {
	const listed = JSON.stringify({
		o: ORIGIN,
		...(notice.ontology ? { y: 1 } : {}),
		s: [...notice.sections],
	});
	const fits = !notice.everything && Buffer.byteLength(listed) <= PAYLOAD_MAX_BYTES;
	return fits ? listed : JSON.stringify({ o: ORIGIN, a: 1 });
}

/**
 * One NOTIFY on the request pool, under its slot gate. On the pool itself, not the `sql`
 * proxy: a notice belongs to no transaction and is not a statement of the request that wrote.
 * `onSlot` runs once the slot is held.
 */
async function send(payload: string, onSlot?: () => void): Promise<void> {
	await mainLane.gate.acquire();
	onSlot?.();
	const target = holdPool(mainLane);
	try {
		await target.pool.notify(CHANNEL, payload);
	} finally {
		releasePool(mainLane, target);
		mainLane.gate.release();
	}
}

/** Put an unsent notice back beside what was announced meanwhile. */
function keepForRetry(unsent: PendingNotice): void {
	const { pending } = channel;
	pending.everything ||= unsent.everything;
	pending.ontology ||= unsent.ontology;
	for (const sectionTipo of unsent.sections) pending.sections.add(sectionTipo);
}

/** Send one notice; a failed one is kept and sent again (the write it speaks of is committed). */
async function sendOrKeep(notice: PendingNotice): Promise<void> {
	try {
		await send(payloadOf(notice));
	} catch (error) {
		reportDegraded('cache_channel', 'notice_not_sent', error);
		keepForRetry(notice);
		armSend(SEND_RETRY_MS);
	}
}

/** Sends until nothing is pending, or until a timer owns the rest (a retry, a new change). */
async function drainPending(): Promise<void> {
	disarmSend();
	do {
		const batch = channel.pending;
		channel.pending = emptyNotice();
		await sendOrKeep(batch);
	} while (hasPending() && channel.sendTimer === null);
	// Synchronously after the last look at `pending`: a change announced later starts a new drain.
	channel.sending = null;
}

/** Send what is pending; joins the send in flight. Never throws. */
function sendPending(): Promise<void> {
	if (!hasPending()) return channel.sending ?? Promise.resolve();
	channel.sending ??= drainPending();
	return channel.sending;
}

function disarmSend(): void {
	if (channel.sendTimer !== null) clearTimeout(channel.sendTimer);
	channel.sendTimer = null;
}

function armSend(ms: number): void {
	channel.sendTimer ??= later(() => {
		channel.sendTimer = null;
		void sendPending();
	}, ms);
}

/**
 * Announce a local invalidation. Synchronous: it only notes the change (and, in a
 * serving process, arms the send). Call it where the local caches are cleared, that is
 * after the transaction settled; {@link settleCacheNotices} is its awaited half.
 */
export function announceCacheChange(change: CacheChange): void {
	if (change === 'everything') channel.pending.everything = true;
	else if (change === 'ontology') channel.pending.ontology = true;
	else channel.pending.sections.add(change.sectionTipo);
	if (channel.delivery === 'background') armSend(COALESCE_MS);
}

/** Transaction key of the awaited half: one per transaction (registerCommitTail). */
const SETTLE_KEY = Symbol('cache_channel.settle');

/** The write paths call it after announcing: waits for the notice only where delivery is `awaited`. */
export async function settleCacheNotices(): Promise<void> {
	if (channel.delivery === 'background') return;
	// In a transaction the change is announced when it settles; the tail runs after that.
	if (registerCommitTail(SETTLE_KEY, sendPending)) return;
	await sendPending();
}

// --- LISTENING -----------------------------------------------------------------

/** A payload's fields; one that is not ours to read (another engine version) reads as "everything". */
function readPayload(payload: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(payload);
		if (isObjectLike(parsed)) return parsed;
	} catch (error) {
		reportDegraded('cache_channel', 'payload_unreadable', error);
	}
	return { a: 1 };
}

function replayNotice(replay: CacheReplay, notice: Record<string, unknown>): void {
	const { a: everything, y: ontology, s: sections } = notice;
	if (everything !== undefined || !Array.isArray(sections)) {
		replay.everything();
		return;
	}
	if (ontology !== undefined) replay.ontology();
	for (const sectionTipo of sections) replay.section(String(sectionTipo));
}

function onNotice(subscription: Subscription, payload: string): void {
	const notice = readPayload(payload);
	if (notice.o === ORIGIN) {
		if (typeof notice.p === 'string' && notice.p === subscription.probe) onProbeBack(subscription);
		return;
	}
	// Another process's probe says nothing about a cache.
	if (notice.p !== undefined) return;
	replayNotice(subscription.replay, notice);
}

/** Bun reports a throwing callback as an uncaught exception, which would end the process. */
function guarded(what: string, work: () => void): void {
	try {
		work();
	} catch (error) {
		reportDegraded('cache_channel', what, error);
	}
}

/** The subscription's one timer: a retry, a probe's deadline or the next probe. */
function schedule(subscription: Subscription, work: () => void, ms: number): void {
	if (channel.subscription !== subscription) return;
	if (subscription.timer !== null) clearTimeout(subscription.timer);
	subscription.timer = later(work, ms);
}

function onProbeBack(subscription: Subscription): void {
	subscription.probe = null;
	subscription.state = 'listening';
	schedule(subscription, () => probe(subscription), PROBE_EVERY_MS);
}

/**
 * Send this process a notice and expect it back (see PROVED in the header). The deadline
 * starts when the probe holds a pool slot: waiting for one says the pool is busy, not that
 * the channel is dead, and a channel taken for dead clears every cache under that load.
 */
function probe(subscription: Subscription): void {
	const token = randomUUID();
	subscription.probe = token;
	let asked = false;
	const startDeadline = () => {
		asked = true;
		if (subscription.probe !== token) return;
		schedule(subscription, () => onProbeLost(subscription), PROBE_TIMEOUT_MS);
	};
	void send(JSON.stringify({ o: ORIGIN, p: token }), startDeadline).catch((error: unknown) => {
		reportDegraded('cache_channel', 'probe_not_sent', error);
		// No slot (db.pool_exhausted): nothing was asked, so ask again later.
		if (asked || subscription.probe !== token) return;
		schedule(subscription, () => probe(subscription), PROBE_EVERY_MS);
	});
}

function onProbeLost(subscription: Subscription): void {
	const worked = subscription.state === 'listening';
	markUndelivered(
		subscription,
		new Error(
			'a notice this process sent to itself did not come back: behind a connection pooler in transaction mode (PgBouncer) LISTEN never delivers. Until it does, changes made by other processes (the stand-alone MCP server, a command, a publication run) are not seen here before a restart',
		),
	);
	if (worked) void reopen(subscription);
	else schedule(subscription, () => probe(subscription), PROBE_EVERY_MS);
}

/** Reported when the state changes, not at every retry. */
function markUndelivered(subscription: Subscription, error: unknown): void {
	if (subscription.state !== 'undelivered') {
		reportDegraded('cache_channel', 'notices_undelivered', error);
	}
	subscription.state = 'undelivered';
}

async function closeClient(client: SQL): Promise<void> {
	await client.close({ timeout: 1 }).catch(() => {
		// swallow:cleanup best-effort close of a listening connection nobody reads any more
	});
}

function openChannelConnection(): SQL {
	return openDedicatedConnection(`dedalo_cache:${process.pid}`);
}

/** Drop the subscription's connection and subscribe on a new one. */
async function reopen(subscription: Subscription): Promise<void> {
	await closeClient(subscription.client);
	if (channel.subscription !== subscription) return;
	subscription.client = openChannelConnection();
	await subscribe(subscription);
}

async function subscribe(subscription: Subscription): Promise<void> {
	const { client, replay } = subscription;
	const current = (): boolean =>
		channel.subscription === subscription && subscription.client === client;
	try {
		await client.listen(
			CHANNEL,
			(payload) => {
				if (current()) guarded('replay_failed', () => onNotice(subscription, payload));
			},
			// The first LISTEN and every one after a lost connection.
			() => {
				if (!current()) return;
				guarded('clear_failed', () => replay.everything());
				probe(subscription);
			},
		);
	} catch (error) {
		// swallow:cleanup reported by markUndelivered (once per outage); a new subscription follows
		if (!current()) return;
		markUndelivered(subscription, error);
		schedule(subscription, () => void reopen(subscription), RETRY_MS);
	}
}

/**
 * Listen for the other processes' notices and replay them. The subscription clears
 * every cache when it stands, so a boot waits for it here before it warms them — at
 * most START_WAIT_MS: a slow subscription never holds a boot. A second call only
 * changes the delivery.
 */
export async function startCacheChannel(
	replay: CacheReplay,
	delivery: CacheDelivery,
): Promise<void> {
	channel.delivery = delivery;
	// Noted while this process was `awaited` and not sent (a clear outside the two hooks, at boot).
	if (delivery === 'background' && hasPending()) armSend(COALESCE_MS);
	if (channel.subscription !== null) return;
	const subscription: Subscription = {
		replay,
		client: openChannelConnection(),
		state: 'starting',
		probe: null,
		timer: null,
	};
	channel.subscription = subscription;
	const waited = Promise.withResolvers<void>();
	const timer = setTimeout(waited.resolve, START_WAIT_MS);
	await Promise.race([subscribe(subscription), waited.promise]);
	clearTimeout(timer);
}

/** Whether this process hears the others (the /health notice). */
export function cacheChannelState(): CacheChannelState {
	return channel.subscription?.state ?? 'off';
}

/**
 * Stop listening and send what is pending. Later writes still announce, awaited.
 * closeDatabasePool calls it before the pools close; so does a process that must end
 * on its own (the connection would keep it alive).
 */
export async function stopCacheChannel(): Promise<void> {
	const { subscription } = channel;
	channel.subscription = null;
	channel.delivery = 'awaited';
	disarmSend();
	await sendPending();
	if (subscription === null) return;
	if (subscription.timer !== null) clearTimeout(subscription.timer);
	await closeClient(subscription.client);
}
