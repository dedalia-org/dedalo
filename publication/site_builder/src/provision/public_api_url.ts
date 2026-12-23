/**
 * THE ADDRESS A VISITOR'S BROWSER READS THE PUBLICATION API AT — and the one rule for it.
 *
 * `publication_api.url` is the address the DAEMON calls, normally a loopback port on this host. A
 * generated site is static files: its pages fetch from the visitor's browser, so the address
 * written into a template, a brief or a policy header must be one the visitor can reach. Written
 * from `url` it put `http://127.0.0.1:3100` into public pages (RDA-098): no data for anyone, and
 * the museum's internal layout for everybody.
 *
 *   - `publication_api.public_url` is that address. Over an https production it must be https (a
 *     browser blocks the plain-http call) and must not be loopback, private or a bare local name.
 *   - NOT DECLARED, `url` stands for it only where it could itself be published: https beside an
 *     https production, and never an internal address. Otherwise it is refused, naming the key.
 *
 * One rule for both sides: `layout.ts` renders by it (`PUBLICATION_API_PUBLIC_URL`), `schema.ts`
 * reports it on the declaration, and `config.ts` applies it to an env written before the key was.
 * Node builtins only (through `public_address.ts`).
 */

import { isIP } from 'node:net';
import { isPublicAddress } from '../egress/public_address';

export const PUBLIC_API_URL_FIELD = 'publication_api.public_url';

/** Names that resolve only on a machine or a local network (RFC 6761/6762/8375, ICANN's .internal). */
const LOCAL_SUFFIXES: readonly string[] = Object.freeze(['.localhost', '.local', '.internal', '.home.arpa']);

/** Is this host one that only this machine or its own network can reach? */
function isInternalHost(hostname: string): boolean {
  const host = hostname.replace(/\.$/, '');
  if (isIP(host) !== 0) return !isPublicAddress(host);
  return !host.includes('.') || LOCAL_SUFFIXES.some(suffix => host.endsWith(suffix));
}

const INTERNAL = 'it is an address only this server or its own network can reach, and a visitor reads the data from their browser';

/** Why `url` cannot be the public address beside an https production, or null when it can. */
function httpsProblem(url: URL): string | null {
  if (url.protocol !== 'https:') return 'it is plain http, and a browser blocks that call from a page served over https';
  return isInternalHost(url.hostname) ? INTERNAL : null;
}

export type PublicApiUrl = { readonly url: string } | { readonly problem: string };

/** The same question of the undeclared one: beside a plain-http production, only "internal" refuses it. */
function undeclaredProblem(url: URL, prodScheme: 'http' | 'https'): string | null {
  if (prodScheme === 'https') return httpsProblem(url);
  return isInternalHost(url.hostname) ? INTERNAL : null;
}

/**
 * The public address, or the sentence that refuses it. `prodScheme` is how production is served: a
 * declared address beside a plain-http production (a test host, a terminator in front of this one)
 * is the operator's word; an UNDECLARED one is never taken from an internal `url`.
 */
export function publicApiUrl(api: { readonly url: string; readonly public_url?: string }, prodScheme: 'http' | 'https'): PublicApiUrl {
  if (api.public_url !== undefined) {
    const problem = prodScheme === 'https' ? httpsProblem(new URL(api.public_url)) : null;
    return problem === null ? { url: api.public_url } : { problem: `${PUBLIC_API_URL_FIELD} is '${api.public_url}': ${problem}.` };
  }
  const problem = undeclaredProblem(new URL(api.url), prodScheme);
  if (problem === null) return { url: api.url };
  return {
    problem:
      `${PUBLIC_API_URL_FIELD} is not declared, and publication_api.url ('${api.url}') cannot stand for it: ${problem}. ` +
      `Declare ${PUBLIC_API_URL_FIELD}: the address a visitor's browser reaches the Publication API at.`,
  };
}
