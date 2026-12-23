/**
 * The per-user cap on concurrent diffusion FOLLOW streams (RCZ-187, owner ruling 2026-12-18):
 * `diffuse` and `get_process_status` (the job progress stream) and `follow_queue` (the admin
 * queue feed). Each open stream runs a poll loop against the shared pool for its whole life,
 * so one user opening tabs (or a script opening streams) multiplied database load with no
 * bound but the stream's lifetime. Past FOLLOW_STREAMS_PER_USER a new stream is refused
 * `diffusion.too_many_streams` {limit} BEFORE anything runs — for `diffuse`, before the job
 * is queued — and the slot is given back when the stream closes (any way: terminal frame,
 * deadline, client gone).
 *
 * The counting is core/api/stream_slots.ts, shared with the job wires of dd_utils_api.
 */

import { createStreamSlots } from '../../core/api/stream_slots.ts';
import { DedaloError } from '../../core/errors/index.ts';

/** Concurrent follow streams one user may hold (owner ruling, RCZ-187). */
export const FOLLOW_STREAMS_PER_USER = 4;

/** Open follow streams per user id. */
const followStreamHolders = new Map<number, number>();

const slots = createStreamSlots(
	followStreamHolders,
	FOLLOW_STREAMS_PER_USER,
	(userId, held) =>
		new DedaloError('diffusion.too_many_streams', {
			message: `diffusion follow stream refused: user ${userId} already holds ${held} open progress stream(s)`,
			details: { limit: FOLLOW_STREAMS_PER_USER },
			coordinates: { user_id: userId, open: held },
		}),
);

/** Take one of `userId`'s follow-stream slots, or refuse past the cap (StreamSlots.admit). */
export const admitFollowStream = slots.admit;

/** Observability / gates: open follow streams of one user (0 when none). */
export const openFollowStreams = slots.open;
