/**
 * How many agent-session streams one user may hold open at once (RDA-1702): the third family of
 * core/api/stream_slots.ts, beside the job wires (RDA-591) and the diffusion follow streams
 * (RCZ-187), with the same number. Each `session_stream` holds an engine stream, a connection to
 * the daemon and one of its subscribers, and replays the session's log.
 */

import { createStreamSlots } from '../../../src/core/api/stream_slots.ts';
import { DedaloError } from '../../../src/core/errors/index.ts';

/** Concurrent session streams one user may hold. */
const SESSION_STREAMS_PER_USER = 4;

/** Open session streams per user id. */
const sessionStreamHolders = new Map<number, number>();

export const sessionStreamSlots = createStreamSlots(
	sessionStreamHolders,
	SESSION_STREAMS_PER_USER,
	(userId, held) =>
		new DedaloError('site_builder.too_many_streams', {
			message: `session stream refused: user ${userId} already holds ${held} open agent session stream(s)`,
			details: { limit: SESSION_STREAMS_PER_USER },
			coordinates: { user_id: userId, open: held },
		}),
);
