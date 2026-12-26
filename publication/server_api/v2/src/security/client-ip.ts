/**
 * Who is calling — the identity the rate limiter buckets on.
 *
 * Bun exposes the peer address on the *server* (`server.requestIP(req)`), not on
 * the Request, so it has to be captured at the Bun.serve boundary and carried to
 * whoever needs it. A WeakMap keyed on the Request does that without threading an
 * extra argument through every middleware layer (they all pass the same Request
 * object down, so identity holds) and without leaking: entries die with the request.
 *
 * Getting this wrong is not cosmetic. The previous code reached for
 * `(req as any).remoteAddress` / `req.socket`, which do not exist on Bun's Request —
 * they were always undefined, so in standalone mode (TRUST_PROXY=false) every caller
 * collapsed into a single 'anonymous' bucket and the per-IP rate limit was in truth
 * one global limit shared by the whole internet.
 */

import { isIP } from 'node:net';
import { trustedProxyHops, trustProxy } from '../config';

const MAX_IP_LENGTH = 64;

function normalizeIpToken(raw: string): string | null {
  if (raw.length === 0 || raw.length > MAX_IP_LENGTH) return null;
  if (raw.includes('%')) return null;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 0x21 || code >= 0x7f) return null;
  }
  const bracketed = BRACKETED_V6.exec(raw);
  if (bracketed) return isIP(bracketed[1]) === 6 ? bracketed[1] : null;
  const address = raw.replace(V4_PORT, '$1');
  return isIP(address) !== 0 ? address : null;
}

/** `[v6]` or `[v6]:port`. */
const BRACKETED_V6 = /^\[([^\]]*)\](?::\d{1,5})?$/;
/**
 * `v4:port`: some load balancers forward the caller's source port with its address (RDA-575).
 * Dropped, so that the port neither voids the entry (every visitor then shared the proxy's
 * bucket) nor makes a new bucket per connection. A bare IPv6 address has more than one colon.
 */
const V4_PORT = /^([\d.]+):\d{1,5}$/;

const socketIps = new WeakMap<Request, string>();

/** Record the peer address for this request (called once, at the serve boundary). */
export function setSocketIp(req: Request, ip: string | undefined): void {
  if (ip) socketIps.set(req, ip);
}

/**
 * THE serve-boundary capture (index.ts, and the unix-socket gate through this same function): the
 * transport's own peer address, or nothing. Over a unix socket Bun reports none (null), so the
 * identity is the proxy's forwarded header alone — never an address made up here.
 */
export function captureSocketIp(req: Request, server: { requestIP(req: Request): { address: string } | null }): void {
  setSocketIp(req, server.requestIP(req)?.address);
}

/**
 * The caller's IP.
 *
 * Standalone, only the socket address can be trusted: the forwarding headers are
 * attacker-controlled and would let anyone forge a fresh bucket per request, which is a
 * rate-limit bypass rather than a rate limit (audit 2026-08-26, PUB-09).
 *
 * Behind a proxy, the header is still MOSTLY attacker text — and this is where the first
 * fix was wrong. Both shipped configurations APPEND (nginx `$proxy_add_x_forwarded_for`,
 * Apache mod_proxy_http), so a request arrives as
 * `X-Forwarded-For: <anything the client typed>, <the address our proxy actually saw>`.
 * Taking `split(',')[0]` therefore read the ATTACKER'S text as the identity under the
 * DEFAULT deployment mode, and a rotating header bought a fresh bucket per request exactly
 * as before. `[0]` is correct only under a proxy that OVERWRITES the header, which neither
 * shipped config does.
 *
 * The honest rule: count from the RIGHT. Our own chain wrote the last
 * `TRUSTED_PROXY_HOPS` entries, so the caller is the entry immediately to their left, at
 * `chain.length - hops`. A header SHORTER than the declared chain cannot have been written
 * by that chain, so it is not believed at all — the socket peer answers instead.
 *
 * X-Real-IP is deliberately NOT consulted. nginx sets it from `$remote_addr` (safe), but
 * Apache's mod_proxy does not set it at all, so under the default deployment mode a
 * client-supplied X-Real-IP would pass straight through and reopen the same bypass. One
 * header, one rule, safe in both modes.
 *
 * The decision and the hop count are ARGUMENTS with the boot-resolved defaults, not config
 * reads inside the branch: the caller of record still passes nothing, but every behaviour
 * can then be exercised in one process — a guard nobody can run both sides of is a guard
 * nobody knows the state of.
 */
export function clientIp(
  req: Request,
  trusted: boolean = trustProxy,
  hops: number = trustedProxyHops,
): string {
  const socket = socketIps.get(req) ?? 'anonymous';

  if (!trusted) return socket;

  const forwarded = req.headers.get('x-forwarded-for');
  if (!forwarded) return socket;

  const chain = forwarded
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);

  const index = chain.length - Math.max(1, hops);
  if (index < 0) return socket;

  const candidate = chain[index] ?? '';
  // SEC7-049: accept only valid IP literals (no %zone suffix) from X-Forwarded-For
  // so oversized or spoofed tokens can never enter the rate-limiter map or forge log lines.
  return normalizeIpToken(candidate) ?? socket;
}

/** What a proxy in front of us writes on every request it relays. */
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'via'] as const;

/**
 * Whether a proxy relayed this request. PRESENCE only, never an identity: a direct caller can add such a
 * header and only loses by it (auth.ts isLocalHealthProbe), and a proxied one cannot take the proxy's away.
 */
export function cameThroughProxy(req: Request): boolean {
  return PROXY_HEADERS.some(name => req.headers.has(name));
}
