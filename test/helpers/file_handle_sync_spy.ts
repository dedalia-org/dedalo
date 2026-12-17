/**
 * A spy on every ASYNC fsync — `FileHandle.sync()` (node:fs/promises), which is how the
 * served diffusion doors flush a directory (src/diffusion/targets/fsync_directory_async.ts).
 * `observe` sees each call's fd BEFORE it runs (fstat it, check what else is on disk);
 * `fail` makes every sync reject with EIO instead of calling through. Restore it
 * (`mockRestore`) in a finally. Writes nothing: the prototype comes from a read-only open
 * of the OS temp directory.
 */
import { spyOn } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';

export async function spyFileHandleSync(
	observe: (fd: number) => void,
	options: { fail?: boolean } = {},
): Promise<{ mockRestore: () => void }> {
	const probe = await fs.open(tmpdir(), 'r');
	const proto = Object.getPrototypeOf(probe) as { sync: () => Promise<void> };
	await probe.close();
	const original = proto.sync;
	return spyOn(proto, 'sync').mockImplementation(function (this: { fd: number }) {
		observe(this.fd);
		if (options.fail === true) {
			return Promise.reject(Object.assign(new Error('injected EIO'), { code: 'EIO' }));
		}
		return original.call(this);
	});
}
