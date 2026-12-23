/**
 * ONE PAIRING, not one name (RDA-489, RDA-783, RDA-836). `publication_host_pair replace` points a
 * registered name at another machine while this process may be minutes into a round against the
 * old one. What a round observed or decided belongs to the pairing it started under: it carries
 * that pairing's key, and a round whose name now belongs to another agent records nothing and
 * sends nothing more.
 *
 * The key is the agent's fingerprint and address (pair_flow.ts dropOtherPairingsRuntime judges the
 * same two): the same agent paired again is the same pairing.
 */
import { DedaloError } from '../errors/dedalo_error.ts';
import { getHost, type PublicationHostRecord } from './registry.ts';
import { type HostRuntime, updateHostRuntime } from './runtime.ts';

export function pairingKey(host: Pick<PublicationHostRecord, 'fingerprint' | 'address'>): string {
	return JSON.stringify([host.fingerprint, host.address]);
}

/** The key of the pairing `name` holds now; null = the name is not registered. */
export function pairingOf(name: string): string | null {
	const host = getHost(name);
	return host === null ? null : pairingKey(host);
}

/** Refuse when `name` no longer holds the pairing `observed` (pairingOf, at the round's start). */
function assertSamePairing(name: string, observed: string | null): void {
	if (pairingOf(name) === observed) return;
	throw new DedaloError('publication_host.pairing_mismatch', {
		message: `publication host '${name}' was paired again or removed while this ran: what it observed is another agent's`,
		coordinates: { host: name, reason: 'pairing_changed' },
	});
}

/**
 * updateHostRuntime for a round that observed `observed`. Judged INSIDE the runtime lock: a
 * re-pairing commits the registry first and deletes the file under this same lock after, so a
 * write either is refused here or is deleted by it.
 */
export function updateRuntimeOfPairing(
	name: string,
	observed: string | null,
	fn: (cur: HostRuntime) => HostRuntime,
): Promise<HostRuntime> {
	return updateHostRuntime(name, (cur) => {
		assertSamePairing(name, observed);
		return fn(cur);
	});
}
