/**
 * fsync a DIRECTORY off the event loop — durable.ts fsyncDirectory's async twin, for the
 * diffusion doors that run on the served process (a copy round's witness adoption, a
 * reconcile apply's ghost directories, the marker store's identity stamp). Bun serves
 * every request from one event loop; a synchronous directory fsync stalls all of them for
 * the length of the flush (sync_io_on_request_path_tripwire). A filesystem that refuses a
 * directory fsync is answered exactly as durable.ts answers it (directoryFsyncUnsupported:
 * a logged notice, not a failure); any other error propagates.
 */
import { promises as fs } from 'node:fs';
import { directoryFsyncUnsupported } from '../../core/files/durable.ts';

export async function fsyncDirectoryAsync(dir: string): Promise<void> {
	const handle = await fs.open(dir, 'r');
	try {
		await handle.sync();
	} catch (error) {
		if (!directoryFsyncUnsupported(dir, error)) throw error;
	} finally {
		await handle.close();
	}
}
