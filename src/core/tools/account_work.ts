/**
 * Stopping what an account left running OUTSIDE the engine, in a tool's own service, when
 * its access is revoked (RDA-915; security/revocation.ts).
 *
 * A leaf: the revocation seam may not import the tool loader (it would close an import
 * cycle), so every write process registers the loader's own door at boot
 * (src/write_process_boot.ts), and so does `bun run root:password`.
 */

/** Stop the account's work in every tool that holds any; how many pieces it was. */
export type AccountWorkStopper = (userId: number) => Promise<number>;

let stopper: AccountWorkStopper | null = null;

/** Boot wiring. Idempotent; null empties the slot (gates). */
export function registerAccountWorkStopper(stop: AccountWorkStopper | null): void {
	stopper = stop;
}

/** 0 where no stopper is registered (a process that serves nothing). */
export async function stopAccountToolWork(userId: number): Promise<number> {
	return stopper === null ? 0 : await stopper(userId);
}
