/**
 * The assistant conversation history the client resends each turn: what the door accepts,
 * and the ONE trim that keeps a returned history inside it (RDA-483). The door
 * (core/api/handlers/dd_mcp_api.ts) refuses a longer one; the agent loop builds what the
 * client will send back, so it must never build one the door refuses: that thread could
 * not be continued at all. Pure.
 */

export const HISTORY_MAX_ENTRIES = 64;
/** Text of all entries together, in characters. */
export const HISTORY_MAX_BYTES = 262_144;

/**
 * Entries and text left free for what the CLIENT adds before it sends the history back:
 * the outcome of a confirmed or declined change plan.
 */
const HISTORY_CLIENT_ROOM = { entries: 8, bytes: 16_384 } as const;

/**
 * The newest entries that fit, opening on a user turn (a conversation cannot start with an
 * answer). The oldest turns are the ones forgotten.
 */
export function trimHistory<T extends { role: string; text: string }>(history: readonly T[]): T[] {
	const maxEntries = HISTORY_MAX_ENTRIES - HISTORY_CLIENT_ROOM.entries;
	const maxBytes = HISTORY_MAX_BYTES - HISTORY_CLIENT_ROOM.bytes;
	let bytes = 0;
	let start = history.length;
	while (start > 0 && history.length - start < maxEntries) {
		bytes += (history[start - 1] as T).text.length;
		if (bytes > maxBytes) break;
		start--;
	}
	while (start < history.length && history[start]?.role !== 'user') start++;
	return history.slice(start);
}
