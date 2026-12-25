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
	return failureCodes(error).includes('UNSUPPORTED_CONSTRAINT_TYPE');
}

/** The runtime's codes for a certificate whose authority this server does not trust. */
const UNTRUSTED_AUTHORITY: ReadonlySet<unknown> = new Set([
	'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
	'UNABLE_TO_GET_ISSUER_CERT',
	'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
	'SELF_SIGNED_CERT_IN_CHAIN',
	'DEPTH_ZERO_SELF_SIGNED_CERT',
]);

/** Bare from fetch (the servers' probe), on a cause from the outbound door (every other call). */
function failureCodes(error: unknown): unknown[] {
	const failure = error as { code?: unknown; cause?: { code?: unknown } } | null;
	return [failure?.code, failure?.cause?.code];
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
	if (failureCodes(error).some((code) => UNTRUSTED_AUTHORITY.has(code))) {
		return `unreachable (certificate) — this server does not trust the authority of the ${kind} server '${serverName}': name that authority's file in NODE_EXTRA_CA_CERTS, in the service's environment`;
	}
	return `unreachable (${outboundFailureReason(coordinates) ?? 'transport'})`;
}
