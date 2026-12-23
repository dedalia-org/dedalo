/**
 * WHO MAY READ A CSV FILE NOW (SEC7-039, RDA-145): the process-wide ceiling on CSV files
 * being read and parsed at once, and the ceiling per user.
 *
 * A caller past a ceiling WAITS ITS TURN, first come first served; it used to be refused on
 * the spot, so a background import lost a whole file to "Too many requests" because its
 * owner reloaded the panel, and a third curator saw an empty file list. The wait is not
 * long: a parse holds its place for at most its own time limit. It ends early when the
 * caller's signal fires, and an interactive read gives up when its patience is spent.
 *
 * The place is taken BEFORE the file is read: a waiting caller holds a promise, never the
 * decoded text of a file.
 */

import { DedaloError } from '../../../src/core/errors/dedalo_error.ts';

/** One caller's turn: who asks, what ends the wait early, and for how long it may last. */
export interface SlotRequest {
	readonly userId: number;
	readonly signal?: AbortSignal | undefined;
	/** The patience this REQUEST has left, shared by its files; absent = waits its turn. */
	readonly patience?: { leftMs: number };
}

interface Waiter {
	readonly userId: number;
	readonly grant: () => void;
}

const cancelled = () =>
	new DedaloError('request.invalid', {
		message: 'CSV read cancelled while waiting for its turn',
		publicMessage: 'The request was cancelled.',
	});

export class CsvWorkerSlots {
	#active = 0;
	readonly #activeByUser = new Map<number, number>();
	#waiting: Waiter[] = [];

	constructor(
		private readonly maxGlobal: number,
		private readonly maxPerUser: number,
	) {}

	/** Run `work` on a slot, waiting for one first. The slot is given back whatever happens. */
	async run<T>(request: SlotRequest, work: () => Promise<T>): Promise<T> {
		if (request.signal?.aborted === true) throw cancelled();
		await this.#turn(request);
		try {
			return await work();
		} finally {
			this.#release(request.userId);
		}
	}

	#admits(userId: number): boolean {
		return this.#active < this.maxGlobal && (this.#activeByUser.get(userId) ?? 0) < this.maxPerUser;
	}

	#take(userId: number): void {
		this.#active += 1;
		this.#activeByUser.set(userId, (this.#activeByUser.get(userId) ?? 0) + 1);
	}

	#release(userId: number): void {
		this.#active -= 1;
		const left = (this.#activeByUser.get(userId) ?? 1) - 1;
		if (left === 0) this.#activeByUser.delete(userId);
		else this.#activeByUser.set(userId, left);
		this.#admitWaiting();
	}

	/** Oldest first; a user at their own ceiling is passed over, never the whole queue. */
	#admitWaiting(): void {
		for (const waiter of [...this.#waiting]) {
			if (!this.#admits(waiter.userId)) continue;
			this.#leaveQueue(waiter);
			this.#take(waiter.userId);
			waiter.grant();
		}
	}

	#leaveQueue(waiter: Waiter): void {
		this.#waiting = this.#waiting.filter((other) => other !== waiter);
	}

	/** Resolves holding a slot; rejects on the caller's signal or at the end of its patience. */
	async #turn({ userId, signal, patience }: SlotRequest): Promise<void> {
		if (this.#admits(userId)) {
			this.#take(userId);
			return;
		}
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const waiter: Waiter = { userId, grant: resolve };
		const giveUp = (reason: DedaloError): void => {
			this.#leaveQueue(waiter);
			reject(reason);
		};
		const onAbort = (): void => giveUp(cancelled());
		const since = performance.now();
		const timer =
			patience && setTimeout(() => giveUp(this.#busy(userId)), Math.max(0, patience.leftMs));
		this.#waiting.push(waiter);
		signal?.addEventListener('abort', onAbort, { once: true });
		try {
			await promise;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			if (patience) patience.leftMs -= performance.now() - since;
		}
	}

	#busy(userId: number): DedaloError {
		return new DedaloError('rate.limited', {
			message: `tool_import_dedalo_csv: no CSV slot in time (global ${this.#active}/${this.maxGlobal}, user ${this.#activeByUser.get(userId) ?? 0}/${this.maxPerUser}, ${this.#waiting.length} waiting)`,
			coordinates: { tool: 'tool_import_dedalo_csv', user_id: userId },
		});
	}
}
