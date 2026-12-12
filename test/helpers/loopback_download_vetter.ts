/**
 * A per-hop vetter for a gate whose model hub is a LOOPBACK fixture.
 *
 * The pinned-download hop loop refuses http and every private address on every hop
 * (`vetDownloadHop`), which is exactly what a hermetic hub on 127.0.0.1 is. This vetter
 * admits EXACTLY the fixture's origin (pinned to 127.0.0.1) and hands every other
 * location — a redirect to another port, another host, http elsewhere — to the real
 * `vetDownloadHop`, so a gate still sees the guard refuse what it must.
 *
 * Test-only (the `vetHop` seam of `downloadModel`, the `vet` argument of the
 * transports); no production module passes one (ssrf_one_guard_tripwire).
 */

import { type DownloadHopVetter, vetDownloadHop } from '../../src/core/security/ssrf_guard.ts';

export function loopbackHopVetter(origin: string): DownloadHopVetter {
	const admitted = new URL(origin).origin;
	return async (location, base) => {
		const url = URL.parse(location, base ?? undefined);
		if (url !== null && url.origin === admitted) return { url, addresses: ['127.0.0.1'] };
		return vetDownloadHop(location, base);
	};
}
