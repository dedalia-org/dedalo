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
 * The holders are a keyed COUNTER (the requestSlotHolders precedent,
 * diffusion/export/selection_cursor.ts): written by the admission that took the slot,
 * decremented by its release and DELETED at zero — never read as ambient identity.
 */

import { DedaloError } from '../../core/errors/index.ts';

/** Concurrent follow streams one user may hold (owner ruling, RCZ-187). */
export const FOLLOW_STREAMS_PER_USER = 4;

/** Open follow streams per user id. */
const followStreamHolders = new Map<number, number>();

/**
 * Take one of `userId`'s follow-stream slots, or refuse past the cap. Answers the release:
 * idempotent, so a stream's close path may call it on every way it ends.
 */
export function admitFollowStream(userId: number): () => void {
	const held = followStreamHolders.get(userId) ?? 0;
	if (held >= FOLLOW_STREAMS_PER_USER) {
		throw new DedaloError('diffusion.too_many_streams', {
			message: `diffusion follow stream refused: user ${userId} already holds ${held} open progress stream(s)`,
			details: { limit: FOLLOW_STREAMS_PER_USER },
			coordinates: { user_id: userId, open: held },
		});
	}
	followStreamHolders.set(userId, held + 1);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const left = (followStreamHolders.get(userId) ?? 1) - 1;
		if (left > 0) followStreamHolders.set(userId, left);
		else followStreamHolders.delete(userId);
	};
}

/** Observability / gates: open follow streams of one user (0 when none). */
export function openFollowStreams(userId: number): number {
	return followStreamHolders.get(userId) ?? 0;
}
