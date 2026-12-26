/**
 * WHOSE TURN IT IS TO BUILD (RDA-860): at most `MAX_RUNNING_BUILDS` of a museum's builds run at once —
 * the number its slice has room for (`drivers/agent_slice.ts`) — and the next ones wait, first come,
 * first served.
 *
 * The queue is in MEMORY, like the reservation a waiting build holds on its site: a daemon that
 * stops or dies takes both with it, and `job_records.ts` reads what is left on disk as a build that
 * ended. So no restart can find a slot taken.
 */

import { MAX_RUNNING_BUILDS } from '../drivers/agent_slice';
import { ConfinementRefusedError, LimitExceededError } from '../errors';

/**
 * How many may wait. A build may take minutes (INSTALL_TIMEOUT_MS + BUILD_TIMEOUT_MS at most) and two
 * run at a time, so the last of eight waits for four rounds: past that, "try again later" is the
 * more useful answer.
 */
export const MAX_WAITING_BUILDS = 8;

/** How a wait ends: the build's turn came, somebody cancelled it, or the daemon is stopping. */
export type Turn = 'go' | 'cancelled' | 'stopped';

/** One build's place. Whoever holds it calls `release` when the build is over, however it ended. */
export interface Ticket {
	/** It had to wait: no slot was free when it came. */
	readonly waits: boolean;
	readonly turn: Promise<Turn>;
	/** Give back the slot, or the place in the queue. Safe to call twice. */
	release(): void;
}

interface Waiting {
	readonly id: string;
	readonly end: (turn: Turn) => void;
}

export class BuildQueue {
	private readonly running = new Set<string>();
	private readonly waiting: Waiting[] = [];
	private stopped = false;

	/** Take a slot, or a place behind the others; throws when there is neither. Synchronous: no two callers share one. */
	admit(id: string): Ticket {
		if (this.stopped) {
			throw new ConfinementRefusedError(
				'daemon_stopping',
				'The site builder is stopping; no build is started. Try again when it is back.',
			);
		}
		const release = () => this.release(id);
		if (this.running.size < MAX_RUNNING_BUILDS) {
			this.running.add(id);
			return { waits: false, turn: Promise.resolve<Turn>('go'), release };
		}
		if (this.waiting.length >= MAX_WAITING_BUILDS) {
			throw new LimitExceededError(
				`${MAX_RUNNING_BUILDS} builds are running and ${MAX_WAITING_BUILDS} are waiting, the most this instance takes. Try again when one ends.`,
				'max_waiting_builds',
			);
		}
		const { promise, resolve } = Promise.withResolvers<Turn>();
		this.waiting.push({ id, end: resolve });
		return { waits: true, turn: promise, release };
	}

	/** Its place among the waiting builds, 1 for the next; null when it is not waiting. */
	position(id: string): number | null {
		const index = this.waiting.findIndex((build) => build.id === id);
		return index === -1 ? null : index + 1;
	}

	/** End a wait. False when there is none: the build runs, ended, or was never here. */
	cancel(id: string): boolean {
		const build = this.leave(id);
		build?.end('cancelled');
		return build !== undefined;
	}

	/** The daemon stops: every wait ends, nothing more starts or is admitted. The builds that waited. */
	stop(): string[] {
		this.stopped = true;
		const stopped = this.waiting.splice(0);
		for (const build of stopped) build.end('stopped');
		return stopped.map((build) => build.id);
	}

	private release(id: string): void {
		if (!this.running.delete(id)) {
			this.leave(id);
			return;
		}
		const next = this.waiting.shift();
		if (!next) return;
		this.running.add(next.id);
		next.end('go');
	}

	private leave(id: string): Waiting | undefined {
		const index = this.waiting.findIndex((build) => build.id === id);
		return index === -1 ? undefined : this.waiting.splice(index, 1)[0];
	}
}

/** This daemon's queue: one process serves one museum's instance. */
export const buildQueue = new BuildQueue();
