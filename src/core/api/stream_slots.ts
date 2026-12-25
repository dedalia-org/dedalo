/**
 * HOW MANY LONG STREAMS ONE USER MAY HOLD AT ONCE — the one admission of every follow stream
 * (diffusion: diffusion/api/follow_stream_slots.ts, RCZ-187; the two job wires of dd_utils_api
 * below, RDA-591, owner decision 2026-12-23; the site builder's session stream:
 * tools/tool_sitebuilder/server/session_stream_slots.ts, RDA-1702). Each family has its own count.
 * Every event stream of the engine and its tools is admitted here or exempt by name with its
 * reason: test/unit/job_stream.test.ts.
 *
 * The holders are a keyed COUNTER each family declares as a module Map, where
 * module_state_tripwire lists it: written by the admission that took the slot, decremented by
 * its release and DELETED at zero — never read as ambient identity.
 */

import { DedaloError } from '../errors/index.ts';

interface StreamSlots {
	/**
	 * Take one of `userId`'s slots, or throw the family's refusal past the cap. Answers the
	 * release: idempotent, so a stream's close path may call it on every way it ends.
	 */
	readonly admit: (userId: number) => () => void;
	/** Observability / gates: open streams of one user (0 when none). */
	readonly open: (userId: number) => number;
}

/** The slots of one family: `limit` per user counted in `holders`, `refusal` past it. */
export function createStreamSlots(
	holders: Map<number, number>,
	limit: number,
	refusal: (userId: number, held: number) => DedaloError,
): StreamSlots {
	const open = (userId: number): number => holders.get(userId) ?? 0;
	return {
		open,
		admit: (userId) => {
			const held = open(userId);
			if (held >= limit) throw refusal(userId, held);
			holders.set(userId, held + 1);
			let released = false;
			return () => {
				if (released) return;
				released = true;
				const left = open(userId) - 1;
				if (left > 0) holders.set(userId, left);
				else holders.delete(userId);
			};
		},
	};
}

/** Concurrent job progress streams one user may hold: get_job_events and get_process_status together. */
const JOB_STREAMS_PER_USER = 4;

/** Open job progress streams per user id. */
const jobStreamHolders = new Map<number, number>();

/**
 * The slots of the two job wires. A refused client loses nothing: it asks the same action with
 * `options.snapshot` (one frame, no slot) every few seconds (data_manager.js request_stream).
 */
export const jobStreamSlots = createStreamSlots(
	jobStreamHolders,
	JOB_STREAMS_PER_USER,
	(userId, held) =>
		new DedaloError('request.too_many_streams', {
			message: `job stream refused: user ${userId} already holds ${held} open job progress stream(s)`,
			details: { limit: JOB_STREAMS_PER_USER },
			coordinates: { user_id: userId, open: held },
		}),
);
