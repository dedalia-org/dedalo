/**
 * A FILE THE OPERATOR NAMES — the project's backup, its settings. The installer may be
 * root while the folder belongs to an account it does not trust (the old web
 * application's), so the file is opened ONCE and judged through that handle:
 *
 *  - a regular file only, never a pipe or a device (opening one would wait for ever);
 *  - for ROOT, never through a link: an account that owns a folder on the way could point
 *    it at a file only root may read. The refusal names the real path, to give instead;
 *  - at most the size asked for.
 *
 * Gate: test/unit/install_operator_file_native.test.ts.
 */

import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	openSync,
	readlinkSync,
	readSync,
	realpathSync,
} from 'node:fs';
import { resolve } from 'node:path';

export interface OpenedFile {
	readonly fd: number;
	readonly size: number;
}

/** Why the file is not used: `code` as the system says it, or a sentence. */
interface FileRefusal {
	readonly problem: string;
	readonly absent: boolean;
}

const refusal = (problem: string, absent = false): FileRefusal => ({ problem, absent });

const isRoot = (): boolean => process.getuid?.() === 0;

/** The path the open handle really is at: the kernel's own word where it gives one. */
function pathOfHandle(fd: number, path: string): string {
	const link = `/proc/self/fd/${fd}`;
	return existsSync(link) ? readlinkSync(link) : realpathSync(path);
}

/** Judge an open handle; it is closed by the caller when refused. */
function judged(fd: number, path: string, asRoot: boolean): OpenedFile | FileRefusal {
	const stat = fstatSync(fd);
	if (!stat.isFile()) return refusal('it is not a file');
	const real = asRoot ? pathOfHandle(fd, path) : path;
	return real === path
		? { fd, size: stat.size }
		: refusal(`it is reached through a link: name its real path, ${real}`);
}

/** Open `path` for reading. The caller closes `fd`. `asRoot` is this process's own right. */
export function openOperatorFile(
	named: string,
	asRoot: boolean = isRoot(),
): OpenedFile | FileRefusal {
	const path = resolve(named);
	let fd: number | null = null;
	try {
		// O_NONBLOCK: a pipe nobody writes to answers at once, and is refused.
		fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
		const verdict = judged(fd, path, asRoot);
		if ('fd' in verdict) fd = null;
		return verdict;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? 'error';
		return refusal(code, code === 'ENOENT');
	} finally {
		if (fd !== null) closeSync(fd);
	}
}

/** Up to `length` bytes from the start; the handle's own position does not move. */
export function headOf(fd: number, length: number): Buffer {
	const bytes = Buffer.alloc(length);
	let read = 0;
	while (read < length) {
		const got = readSync(fd, bytes, read, length - read, read);
		if (got === 0) break;
		read += got;
	}
	return bytes.subarray(0, read);
}

/** The whole text of a small file, or why not. */
export function readOperatorText(
	path: string,
	maxBytes: number,
	asRoot: boolean = isRoot(),
): { readonly text: string } | FileRefusal {
	const file = openOperatorFile(path, asRoot);
	if ('problem' in file) return file;
	try {
		// Read, not only measured: it may grow while it is read.
		const bytes = headOf(file.fd, maxBytes + 1);
		return bytes.length > maxBytes ? refusal('it is too large') : { text: bytes.toString('utf8') };
	} catch (error) {
		return refusal((error as NodeJS.ErrnoException).code ?? 'error');
	} finally {
		closeSync(file.fd);
	}
}
