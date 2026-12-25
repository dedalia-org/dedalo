/**
 * WHY A MASTER SERVER COULD NOT BE READ, in one sentence for a panel — the one wording of
 * the ontology and code servers' failures (ontology_manifest.ts, data_io_import.ts,
 * area_maintenance/widgets/update_code.ts). The raw text stays in the log.
 */
import { outboundFailureReason } from '../security/ssrf_guard.ts';

/**
 * The master's certificate comes from the installer's local certificate authority
 * (VM F7). That authority is restricted to its own addresses, IP ones included, and
 * BoringSSL — the TLS library of this runtime — supports no restriction on an IP
 * address: it refuses every certificate naming one, whoever is trusted. A site asked for by
 * name only gets a certificate without one; before 2026-12-25 each one named 127.0.0.1.
 * Trusting the authority cannot help, so the panel says what does.
 */
function isLocalAuthorityFailure(error: unknown): boolean {
	const failure = error as { code?: unknown; cause?: { code?: unknown } } | null;
	// bare from fetch (the servers' probe), wrapped by the outbound door (every other call)
	return [failure?.code, failure?.cause?.code].includes('UNSUPPORTED_CONSTRAINT_TYPE');
}

/**
 * A thrown transport failure, in words that never echo an address. `kind` names the
 * master's role: the code panel (update_code.ts) words its failures here too, and so does
 * the list of servers, where an unreachable one cannot be picked (data_io_import.ts).
 */
export function masterFailureReason(
	serverName: string,
	error: unknown,
	kind: 'ontology' | 'code' = 'ontology',
): string {
	const coordinates = (error as { coordinates?: { status?: unknown; reason?: unknown } })
		.coordinates;
	const status = coordinates?.status;
	if (status === 403) {
		return `HTTP 403 — the ${kind} server '${serverName}' refused this request (access code or Dédalo version not accepted)`;
	}
	if (typeof status === 'number') return `unreachable (HTTP ${status})`;
	if (isLocalAuthorityFailure(error)) {
		return `unreachable (certificate) — the ${kind} server '${serverName}' uses a certificate of a Dédalo local certificate authority that names an IP address, which another Dédalo server cannot check: renew that certificate if the server is used by its name only; otherwise it needs one from Let's Encrypt or from its institution`;
	}
	return `unreachable (${outboundFailureReason(coordinates) ?? 'transport'})`;
}
