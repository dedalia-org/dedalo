/**
 * WHERE THE PROCESS LISTENS: HOST:PORT, or a unix socket (UNIX_SOCKET — owner ruling 2026-12-16,
 * RCZ-049: the publication host gives each instance's v2 its own socket, so no loopback port
 * exists for another local process to take or to answer on).
 *
 * THE SOCKET'S MODE IS 0660, set right after the bind: the socket and its directory are the
 * access control (the publication host owns the directory; whoever may traverse it and is the
 * socket's owner or group may connect). Bun creates the file with the process umask, which a
 * hardened unit keeps at 0077 — too tight for the proxy and the health probe that must connect.
 *
 * A STALE SOCKET (its server was killed: Bun unlinks the file only on a clean stop) makes the
 * bind fail EADDRINUSE. It is removed only when it IS a socket AND the probe's connect is refused
 * with ECONNREFUSED — the kernel's own "nobody listens here". A live one belongs to another process
 * (two servers on one path is a deployment error, refused); ANY other connect failure (EACCES,
 * EAGAIN from a full backlog under load…) says nothing about liveness, so it is refused naming the
 * code and the file is left alone; anything that is not a socket is never deleted.
 */
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';

export type ListenTarget =
	| { readonly kind: 'unix'; readonly path: string }
	| { readonly kind: 'tcp'; readonly hostname: string; readonly port: number };

/** UNIX_SOCKET wins; otherwise HOST:PORT. */
export function listenTarget(cfg: {
	UNIX_SOCKET?: string;
	HOST: string;
	PORT: number;
}): ListenTarget {
	if (cfg.UNIX_SOCKET !== undefined) return { kind: 'unix', path: cfg.UNIX_SOCKET };
	return { kind: 'tcp', hostname: cfg.HOST, port: cfg.PORT };
}

/** How the target reads in a log line. */
export function describeTarget(target: ListenTarget): string {
	return target.kind === 'unix'
		? `unix:${target.path}`
		: `http://${target.hostname}:${target.port}`;
}

/** The socket file mode: owner and group (the proxy's / the health probe's grant) read+write. */
export const SOCKET_MODE = 0o660;

/** What a connect to this socket path says: 'answers', 'free' (ENOENT: gone meanwhile), 'stale' (ECONNREFUSED), or another errno code. */
async function probe(path: string): Promise<string> {
	try {
		const socket = await Bun.connect({ unix: path, socket: { data() {} } });
		socket.end();
		return 'answers';
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? 'an error without a code';
		return PROBE_VERDICTS[code] ?? code;
	}
}

/** The only connect failures that tell liveness: nothing listens (stale), nothing is there (free). */
const PROBE_VERDICTS: Readonly<Record<string, string>> = Object.freeze({
	ECONNREFUSED: 'stale',
	ENOENT: 'free',
});

/**
 * Make `path` free for a bind: absent → nothing to do; a socket whose connect is ECONNREFUSED →
 * removed; a socket that answers → refused (another process serves it); any other connect error,
 * or anything that is not a socket → refused, untouched.
 */
export async function clearStaleSocket(path: string): Promise<void> {
	let isSocket: boolean;
	try {
		isSocket = lstatSync(path).isSocket();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
		throw error;
	}
	if (!isSocket)
		throw new Error(`UNIX_SOCKET '${path}' exists and is not a socket; it was not removed.`);
	const verdict = await probe(path);
	if (verdict === 'free') return;
	if (verdict === 'answers')
		throw new Error(`UNIX_SOCKET '${path}': another process listens on it.`);
	if (verdict !== 'stale')
		throw new Error(
			`UNIX_SOCKET '${path}': the liveness probe failed with ${verdict}, not ECONNREFUSED; it was not removed.`,
		);
	unlinkSync(path);
}

/** Bun's own ceiling for `idleTimeout`, in seconds. */
const MAX_IDLE_TIMEOUT_S = 255;
/** How much longer than its deadline a request's connection stays open: the 504 must still reach it. */
const IDLE_MARGIN_S = 5;

/**
 * `idleTimeout` for Bun.serve, in seconds (RDA-458). Bun closes a connection that carried no byte
 * for 10 s by default — exactly the default REQUEST_TIMEOUT_MS, so the documented 504 raced a
 * dropped connection, and a longer configured deadline was never reached. 0 (none) when there is
 * no deadline or Bun cannot count that far: the deadline itself is then the bound.
 */
export function idleTimeoutSeconds(requestTimeoutMs: number): number {
	const seconds = Math.ceil(requestTimeoutMs / 1000) + IDLE_MARGIN_S;
	return requestTimeoutMs <= 0 || seconds > MAX_IDLE_TIMEOUT_S ? 0 : seconds;
}

type ServeOptions = Parameters<typeof Bun.serve>[0];
/** What the caller hands Bun.serve besides the listen target (fetch, body cap…). */
export type ServeRest = Omit<ServeOptions, 'port' | 'hostname' | 'unix'> & {
	/** Required: the default would cut a request at its own deadline (idleTimeoutSeconds). */
	idleTimeout: number;
	fetch: (...args: never[]) => unknown;
};
export type Server = ReturnType<typeof Bun.serve>;

/**
 * Bind the target; on a socket, clear a stale one first and set SOCKET_MODE right after. A mode
 * that cannot be set STOPS the server before the error is rethrown: a socket left at the umask's
 * mode would refuse the proxy, so the process must not run half-started. `setMode` is chmodSync;
 * a gate passes one that fails, the only way to reach that branch without root tricks.
 */
export async function startServer(
	target: ListenTarget,
	rest: ServeRest,
	setMode: (path: string, mode: number) => void = chmodSync,
): Promise<Server> {
	if (target.kind === 'tcp') {
		return Bun.serve({
			...rest,
			hostname: target.hostname,
			port: target.port,
		} as unknown as ServeOptions);
	}
	await clearStaleSocket(target.path);
	const server = Bun.serve({ ...rest, unix: target.path } as unknown as ServeOptions);
	try {
		setMode(target.path, SOCKET_MODE);
	} catch (error) {
		server.stop(true);
		throw error;
	}
	return server;
}
