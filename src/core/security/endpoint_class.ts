/**
 * THE ENDPOINT JUDGE — where does a request to this URL go? (2026-12-20, plan Q5.4)
 *
 * One question, asked by every AI path before content leaves the process: is the
 * configured endpoint ON PREMISES (this machine, or the institution's private
 * network), or OFF PREMISES? It replaces `endpointIsLocal` (a hand-kept loopback set
 * and an RFC 1918 regex in rag/multimodal_config.ts) and every provider LABEL that
 * stood in for the answer (`provider: 'local'`, `llmIsExternal: Boolean(endpoint)`),
 * which is the defect class of audit rows P1-1, P2-7 and P2-8: a label is a claim, the
 * address is the fact.
 *
 * THE RULE, on the SSRF guard's own address classes (ssrf_guard.ts / address_verdict.ts
 * — one owner of "what is this address"):
 *
 *   ''                          → 'none'            nothing is transmitted
 *   loopback (127/8, 0.0.0.0, ::1, ::, an IPv4-MAPPED loopback, the NAME `localhost`
 *     itself — not `x.localhost`, not a NAT64-coated loopback: on this accept side
 *     only what proves the destination counts)
 *                               → 'loopback'
 *   private-use LITERAL (RFC 1918, 169.254/16, fc00::/7, fe80::/10, or a v6 address
 *     carrying one IPv4-mapped or through an operator-DECLARED NAT64 prefix — never the
 *     well-known 64:ff9b::/96, RFC 6052 §3.1)
 *                               → 'private_network'
 *   anything else               → 'off_premises', with the reason:
 *       a public address, a non-public address that is not private-use (CGNAT,
 *       documentation, multicast…), a DNS NAME, an unparseable URL, a scheme other
 *       than http(s).
 *
 * WHY A DNS NAME IS OFF PREMISES. Only an address literal PROVES where a packet goes;
 * a name's resolution belongs to whoever answers DNS and can change between the
 * decision and the connection. This judge answers "may restricted heritage data be
 * sent here", and the conservative answer for an unproven destination is no — fail
 * closed. An operator whose model runs on the LAN names it by address
 * (`http://10.0.0.7:8080`), as the shipped examples already do (`127.0.0.1`).
 *
 * PURE apart from the guard's live NAT64 context (the operator's declared prefixes and
 * the discovered ones, read per call). Synchronous: no DNS.
 *
 * Gate: test/unit/ai_egress_judge_tripwire.test.ts (the truth table + the census that
 * every outbound AI provider builder imports the egress decision built on this).
 */

import { isIP } from 'node:net';
import { isLoopbackIpForAccept, isPrivateNetworkIpIn } from './address_verdict.ts';
import { currentNat64Context, isPrivateIp } from './ssrf_guard.ts';

/** Where a request to an endpoint goes. */
export type EndpointLocality = 'none' | 'loopback' | 'private_network' | 'off_premises';

/** Why an endpoint was classed off premises (or the on-premises class's own name). */
export type EndpointReason =
	| 'no_endpoint'
	| 'loopback'
	| 'private_address'
	| 'public_address'
	| 'non_private_special_address'
	| 'dns_name'
	| 'unparseable'
	| 'unsupported_scheme';

export interface EndpointClass {
	readonly locality: EndpointLocality;
	readonly reason: EndpointReason;
	/** The URL hostname judged (brackets stripped), or null when there was none. */
	readonly host: string | null;
}

const NONE: EndpointClass = Object.freeze({ locality: 'none', reason: 'no_endpoint', host: null });

function offPremises(reason: EndpointReason, host: string | null): EndpointClass {
	return Object.freeze({ locality: 'off_premises', reason, host });
}

/** The one NAME the accept side honours: `localhost` itself (RFC 6761 §6.3, /etc/hosts). */
const LOOPBACK_NAMES: ReadonlySet<string> = new Set(['localhost', 'localhost.']);

/** The class of one already-parsed hostname (brackets stripped, lower-cased). */
function classifyHost(host: string): EndpointClass {
	// A NAME is judged only when it is `localhost` itself: `x.localhost` is loopback to the
	// SSRF guard's DENY side, but on this ACCEPT side a name proves nothing (resolver-bound).
	if (isIP(host) === 0 && !LOOPBACK_NAMES.has(host)) return offPremises('dns_name', host);
	return (
		onPremisesClass(host) ??
		offPremises(isPrivateIp(host) ? 'non_private_special_address' : 'public_address', host)
	);
}

/** The on-premises class of `localhost` or an address literal, or null when it is not on premises. */
function onPremisesClass(host: string): EndpointClass | null {
	if (LOOPBACK_NAMES.has(host) || isLoopbackIpForAccept(host)) {
		return Object.freeze({ locality: 'loopback', reason: 'loopback', host });
	}
	if (isPrivateNetworkIpIn(host, currentNat64Context())) {
		return Object.freeze({ locality: 'private_network', reason: 'private_address', host });
	}
	return null;
}

/**
 * Classify an endpoint URL. Whitespace-only is "no endpoint" (the deterministic and
 * stub providers transmit nothing); anything that is not an http(s) URL with a host
 * is off premises — fail closed.
 */
export function classifyEndpoint(endpoint: string): EndpointClass {
	const trimmed = endpoint.trim();
	if (trimmed === '') return NONE;
	const url = URL.parse(trimmed);
	if (url === null) return offPremises('unparseable', null);
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		return offPremises('unsupported_scheme', null);
	}
	const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
	if (host === '') return offPremises('unparseable', null);
	return classifyHost(host);
}

/** True when a request to this class never leaves the institution. */
export function staysOnPremises(endpointClass: EndpointClass): boolean {
	return endpointClass.locality !== 'off_premises';
}

/** Operator-facing words per reason; `{host}` is the judged host, quoted, or "the endpoint". */
const REASON_WORDS: Readonly<Record<EndpointReason, string>> = Object.freeze({
	no_endpoint: 'no endpoint is configured (nothing is transmitted)',
	loopback: '{host} is this machine',
	private_address: "{host} is on the institution's private network",
	public_address: '{host} is a public internet address',
	non_private_special_address:
		'{host} is a shared or special-purpose address, not a private-network one',
	dns_name:
		'{host} is a DNS name, and only an address literal proves where a request goes (name the host by its IP address)',
	unparseable: 'the endpoint is not a parseable URL',
	unsupported_scheme: 'the endpoint is not an http(s) URL',
});

/** Operator-facing words for an endpoint's class (log and refusal text). */
export function describeEndpointClass(endpointClass: EndpointClass): string {
	const host = endpointClass.host === null ? 'the endpoint' : `'${endpointClass.host}'`;
	return REASON_WORDS[endpointClass.reason].replace('{host}', host);
}
