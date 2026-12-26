/**
 * A STAND-IN SITE BUILDER DAEMON — what a gate pairs the engine with when it needs a daemon
 * that answers. A real listener on a free loopback port: it proves the pairing on /health as
 * the daemon does (src/core/site_builder/pairing.ts), records every other call it is sent, and
 * hands it to the gate's own `answer`.
 *
 * Shared by the authorization matrix (`config` replaces the engine's own, in process) and the
 * phone run (`env` is pinned on the suite server). Neither ever reads or writes ../private/.env.
 */

import { instanceFingerprint } from '../../src/core/site_builder/pairing.ts';

export interface StandInSiteBuilder {
	/** The engine's `config.siteBuilder`, paired with this daemon. */
	readonly config: {
		readonly url: string;
		readonly socket: undefined;
		readonly instance: string;
		readonly token: string;
		readonly timeoutMs: number;
	};
	/** The same pairing as environment keys; the socket is blanked, or one the machine sets wins. */
	readonly env: Readonly<Record<string, string>>;
	/** Every call it was sent, `METHOD /path`, the pairing question aside. */
	readonly calls: readonly string[];
	readonly stop: () => void;
}

/** What the daemon says to one call; `pathname` has no base path (it is served at the root). */
export type StandInAnswer = (request: Request, pathname: string) => Response | Promise<Response>;

export function startStandInSiteBuilder(
	answer: StandInAnswer = () => Response.json({ ok: true }),
	timeoutMs = 3000,
): StandInSiteBuilder {
	const instance = 'zzstandin';
	const token = `zzstandin-${crypto.randomUUID()}`;
	const calls: string[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		idleTimeout: 60,
		fetch: (request) => {
			const { pathname } = new URL(request.url);
			if (pathname === '/health') {
				return Response.json({ instance_fingerprint: instanceFingerprint(instance, token) });
			}
			calls.push(`${request.method} ${pathname}`);
			return answer(request, pathname);
		},
	});
	const url = `http://127.0.0.1:${server.port}`;
	return {
		config: { url, socket: undefined, instance, token, timeoutMs },
		env: {
			DEDALO_SITE_BUILDER_URL: url,
			DEDALO_SITE_BUILDER_SOCKET: '',
			DEDALO_SITE_BUILDER_INSTANCE: instance,
			DEDALO_SITE_BUILDER_TOKEN: token,
			DEDALO_SITE_BUILDER_TIMEOUT_MS: String(timeoutMs),
		},
		calls,
		stop: () => void server.stop(true),
	};
}
