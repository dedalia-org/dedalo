/**
 * BOUNDED DIRECTORY LISTING — read a directory ONE ENTRY AT A TIME, stopping when the
 * caller stops asking (RCY-415).
 *
 * WHY NOT `opendir`. Bun's `node:fs` `Dir` is not incremental: its first `read()` lists
 * the WHOLE directory (measured on Bun 1.4.5: five reads of a 200 000-entry directory cost
 * the same ~250 ms as one `readdir`), and so does `Bun.Glob#scan` with an early break.
 * A caller that promises "at most N entries read" over a media folder that may hold a
 * million files cannot keep that promise through either. So this module asks libc
 * directly, through `bun:ffi` — `opendir`/`readdir`/`closedir`, the same library door
 * `src/core/files/atomic_json.ts` opens for `flock`. libc reads the directory in kernel
 * batches (`getdents64` / `getdirentries64`, a few tens of KiB each), so N entries cost
 * about N entries, not the directory.
 *
 * THE RECORD LAYOUT (`struct dirent`, 64-bit inode on every target):
 *   - macOS (libSystem):  d_ino u64 @0, d_seekoff u64 @8, d_reclen u16 @16,
 *                         d_namlen u16 @18, d_type u8 @20, d_name @21.
 *                         On x86_64 the 64-bit-inode symbols are `opendir$INODE64` /
 *                         `readdir$INODE64`; arm64 has only the 64-bit ones, unsuffixed.
 *   - Linux (glibc, musl, 64-bit): d_ino u64 @0, d_off i64 @8, d_reclen u16 @16,
 *                         d_type u8 @18, d_name @19.
 * `d_type` DT_UNKNOWN (a filesystem that does not report it) falls back to `lstat` —
 * never `stat`: a link is reported as `other`, never followed.
 *
 * LIMITS, stated: a `readdir` error mid-listing ends the listing (the caller sees fewer
 * entries, never a throw — callers here are bounded LOOKS, not inventories). Names are
 * decoded as UTF-8; a name that is not valid UTF-8 decodes lossily and will not resolve
 * as a path again, which a caller treats like an unreadable entry. `.` and `..` are
 * skipped and are not counted.
 */

import { CString, dlopen, FFIType, type Pointer, read } from 'bun:ffi';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

/** What a listing says one entry is. A link is `other`: it is never followed. */
export type BoundedEntryKind = 'directory' | 'file' | 'other';

export interface BoundedDirEntry {
	readonly name: string;
	readonly kind: BoundedEntryKind;
}

/** One open directory. `next()` reads ONE entry from libc; null at the end. */
export interface BoundedDirCursor {
	next(): BoundedDirEntry | null;
	close(): void;
}

/** Opens directories; null when one is not there or cannot be listed. Close it when done. */
export interface BoundedDirLister {
	open(path: string): BoundedDirCursor | null;
	close(): void;
}

interface DirentLayout {
	readonly typeOffset: number;
	readonly nameOffset: number;
}

const DARWIN_LAYOUT: DirentLayout = { typeOffset: 20, nameOffset: 21 };
const LINUX_LAYOUT: DirentLayout = { typeOffset: 18, nameOffset: 19 };

const DT_UNKNOWN = 0;
const DT_DIR = 4;
const DT_REG = 8;

function libcPath(): string {
	return process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6';
}

/** The 64-bit-inode symbol suffix: only macOS on x86_64 spells it. */
function symbolSuffix(): string {
	return process.platform === 'darwin' && process.arch === 'x64' ? '$INODE64' : '';
}

function loadLibcDir() {
	const suffix = symbolSuffix();
	return dlopen(libcPath(), {
		[`opendir${suffix}`]: { args: [FFIType.ptr], returns: FFIType.ptr },
		[`readdir${suffix}`]: { args: [FFIType.ptr], returns: FFIType.ptr },
		closedir: { args: [FFIType.ptr], returns: FFIType.i32 },
	});
}

/** `d_type` → kind; DT_UNKNOWN asks `lstat` (never `stat`: a link stays `other`). */
function kindOf(type: number, dir: string, name: string): BoundedEntryKind {
	if (type === DT_DIR) return 'directory';
	if (type === DT_REG) return 'file';
	return type === DT_UNKNOWN ? kindByLstat(join(dir, name)) : 'other';
}

function kindByLstat(path: string): BoundedEntryKind {
	try {
		const stats = lstatSync(path);
		if (stats.isDirectory()) return 'directory';
		return stats.isFile() ? 'file' : 'other';
	} catch {
		return 'other';
	}
}

/** A lister bound to libc. One `dlopen` per lister; `close()` releases it. */
export function openBoundedDirLister(): BoundedDirLister {
	const lib = loadLibcDir();
	const suffix = symbolSuffix();
	const opendirFn = lib.symbols[`opendir${suffix}`] as (path: Uint8Array) => Pointer | null;
	const readdirFn = lib.symbols[`readdir${suffix}`] as (dir: Pointer) => Pointer | null;
	const closedirFn = lib.symbols.closedir as (dir: Pointer) => number;
	const layout = process.platform === 'darwin' ? DARWIN_LAYOUT : LINUX_LAYOUT;
	return {
		open(path) {
			const handle = opendirFn(Buffer.from(`${path}\0`, 'utf8'));
			if (handle === null || handle === 0) return null;
			return cursorOver(handle, path, layout, readdirFn, closedirFn);
		},
		close: () => lib.close(),
	};
}

function cursorOver(
	handle: Pointer,
	path: string,
	layout: DirentLayout,
	readdirFn: (dir: Pointer) => Pointer | null,
	closedirFn: (dir: Pointer) => number,
): BoundedDirCursor {
	let open = true;
	return {
		next() {
			if (!open) return null;
			return nextEntry(handle, path, layout, readdirFn);
		},
		close() {
			if (!open) return;
			open = false;
			closedirFn(handle);
		},
	};
}

/** The next entry other than `.` and `..`; null at the end (or on a read error). */
function nextEntry(
	handle: Pointer,
	path: string,
	layout: DirentLayout,
	readdirFn: (dir: Pointer) => Pointer | null,
): BoundedDirEntry | null {
	for (;;) {
		const record = readdirFn(handle);
		if (record === null || record === 0) return null;
		const name = new CString(record, layout.nameOffset).toString();
		if (name === '.' || name === '..') continue;
		return { name, kind: kindOf(read.u8(record, layout.typeOffset), path, name) };
	}
}
