/**
 * Cancelling the publication runs of an account whose access was revoked (RDA-915).
 *
 * The runs live in the diffusion queue, and core never imports `src/diffusion/**`
 * statically (boundary_seam_tripwire): the canceller is registered by every write
 * process (src/write_process_boot.ts) and by `bun run root:password`.
 */

/** Cancel every queued or running publication run of one account; how many it was. */
export type AccountRunCanceller = (userId: number) => Promise<number>;

let canceller: AccountRunCanceller | null = null;

/** Boot wiring: the diffusion queue's own cancel. Idempotent; null empties the slot (gates). */
export function registerAccountRunCanceller(cancel: AccountRunCanceller | null): void {
	canceller = cancel;
}

/** Cancel the account's publication runs. 0 where no canceller is registered (a process that serves nothing). */
export async function cancelAccountRuns(userId: number): Promise<number> {
	return canceller === null ? 0 : await canceller(userId);
}
