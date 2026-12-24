/**
 * A read of a path where a FIFO stands must answer at once: an open(2) without O_NONBLOCK waits for a
 * writer for ever. The answer of `read`, or a throw when it is still waiting after `boundMs` — the
 * FIFO is then opened from this side, so the blocked open ends and the test process can exit.
 */
import { closeSync, constants, openSync } from 'node:fs';

export async function answeredWithoutWaiting<T>(
	read: Promise<T>,
	fifo: string,
	boundMs = 3_000,
): Promise<T> {
	const waiting = Symbol('waiting');
	const first = await Promise.race([read, Bun.sleep(boundMs).then(() => waiting)]);
	if (first !== waiting) return first as T;
	closeSync(openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK));
	await read.catch(() => null);
	throw new Error(`the read of the FIFO '${fifo}' waited for a writer`);
}
