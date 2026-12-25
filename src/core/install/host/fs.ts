/**
 * THE HOST STEPS' FILESYSTEM (terminal installer phase 4, 2026-10-12) — every
 * file a host step reads, writes, creates or removes goes through a HostFs,
 * whose ROOT is `/` on a real host and a marked scratch directory in a gate or
 * a drill (host/scratch.ts): `/etc/nginx/conf.d/x.conf` is then
 * `<root>/etc/nginx/conf.d/x.conf`, and nothing outside the root is touched.
 *
 *  - WRITES ARE ATOMIC: `<file>.tmp.<pid>` created exclusively at the final
 *    mode, fsync, rename — a reader (nginx, systemd) sees the old file or the
 *    new one, never half of one.
 *  - MODE AND OWNER BY DESCRIPTOR: a file gets its mode and owner through the
 *    open fd (fchmod/fchown) BEFORE the rename, a directory through an fd
 *    opened O_DIRECTORY|O_NOFOLLOW — never by path after the fact, where a
 *    swapped-in symlink would redirect root's chown onto another file.
 *  - NO SYMLINK IS FOLLOWED: a path (or any parent under the root) that is a
 *    symbolic link is refused, so a planted link cannot redirect a root write.
 *  - OWNERS BY NAME: resolved from `<root>/etc/passwd` and `<root>/etc/group`,
 *    then, on a real host, by the name service (`getent`: a service account or
 *    group kept in LDAP/sssd is in neither file — RDA-1605). A scratch root
 *    records owners in a sidecar (`<marker>/owners.json`) instead of chown —
 *    a gate asserts them there, and a non-root gate run can.
 */

import { createHash } from 'node:crypto';
import {
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	fchownSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { writeAllSync } from '../../files/durable.ts';
import { hostRefuse } from './refuse.ts';
import { runBoundedSync } from './runner.ts';

export interface HostStat {
	mode: number;
	owner: string;
	group: string;
	isDirectory: boolean;
	isFile: boolean;
	/** The path itself is a symbolic link (lstat — never followed). */
	isSymlink: boolean;
	mtimeMs: number;
}

export interface HostFs {
	/** '' on a real host; the scratch root otherwise. */
	readonly root: string;
	/** The real path of a host path. */
	real(path: string): string;
	exists(path: string): boolean;
	readText(path: string): string | null;
	/**
	 * RCX-244 — a file the SERVICE USER can write (its tree's build stamp), read
	 * by root: no symlink (O_NOFOLLOW), never blocks (O_NONBLOCK: a FIFO), a
	 * regular file only, at most `maxBytes` (a /dev/zero or a huge file is no
	 * stamp). Anything else answers null — the caller's "unknown".
	 */
	readUntrustedText(path: string, maxBytes: number): string | null;
	/** sha256 hex of the file's BYTES, or null when it cannot be read. */
	sha256(path: string): string | null;
	stat(path: string): HostStat | null;
	/** Atomic write at `mode`, owned `owner:group`. */
	write(path: string, content: string, mode: number, owner: string, group: string): void;
	/** Create (or fix the mode/owner of) a directory; answers whether it was created. */
	mkdir(path: string, mode: number, owner: string, group: string): boolean;
	remove(path: string): void;
	/** Move a file over `to` in one rename: its bytes, owner and mode go with it. */
	rename(from: string, to: string): void;
	/** Remove a directory only when empty; answers whether it was removed. */
	rmdirIfEmpty(path: string): boolean;
	list(path: string): string[];
}

/** sha256 hex of a text. */
export function sha256Text(text: string): string {
	return createHash('sha256').update(text).digest('hex');
}

/** A `name:x:<id>:…` table (passwd/group) → name → numeric id. */
function idTable(text: string | null): Map<string, number> {
	const table = new Map<string, number>();
	for (const line of (text ?? '').split('\n')) {
		const [name, , id] = line.split(':');
		if (name && id !== undefined && /^\d+$/.test(id)) table.set(name, Number(id));
	}
	return table;
}

type AccountDatabase = 'passwd' | 'group';

/** The name service's line for a name or a numeric id ('' when it knows none). */
export type NameService = (database: AccountDatabase, key: string) => string;

/** `getent` (at one path on every supported system — os_support.ts); macOS has none. */
const GETENT = '/usr/bin/getent';

const hostNameService: NameService = (database, key) => {
	if (!existsSync(GETENT)) return '';
	const run = runBoundedSync([GETENT, database, key], { timeoutMs: 60_000, output: 'pipe' });
	return run.exitCode === 0 ? run.stdout : '';
};

/** Where owners are looked up: the host's own files first, then its name service. */
interface AccountNames {
	idOf(database: AccountDatabase, name: string): number;
	nameOf(database: AccountDatabase, id: number): string;
}

function accountNames(fs: HostFs, nameService: NameService): AccountNames {
	const local = (database: AccountDatabase) => idTable(fs.readText(`/etc/${database}`));
	const remote = (database: AccountDatabase, key: string) => [
		...idTable(nameService(database, key)),
	];
	return {
		// An unknown name is refused, never guessed.
		idOf: (database, name) => {
			const id =
				local(database).get(name) ??
				remote(database, name).find(([listed]) => listed === name)?.[1];
			if (id === undefined) {
				hostRefuse(
					'install.step_failed',
					`${name} is not in /etc/${database}, and the name service does not know it — cannot set an owner by name`,
				);
			}
			return id as number;
		},
		// An id nobody names is its number.
		nameOf: (database, id) => {
			const byId = ([, value]: [string, number]) => value === id;
			const found = [...local(database)].find(byId) ?? remote(database, String(id)).find(byId);
			return found?.[0] ?? String(id);
		},
	};
}

/** The owners sidecar of a scratch root. */
interface OwnerBook {
	get(path: string): { owner: string; group: string } | null;
	set(path: string, owner: string, group: string): void;
	drop(path: string): void;
}

function sidecarOwners(file: string): OwnerBook {
	const load = (): Record<string, string> =>
		existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>) : {};
	const save = (book: Record<string, string>) =>
		writeFileSync(file, `${JSON.stringify(book, null, '\t')}\n`, { mode: 0o600 });
	return {
		get: (path) => {
			const entry = load()[path];
			if (entry === undefined) return null;
			const [owner = 'root', group = 'root'] = entry.split(':');
			return { owner, group };
		},
		set: (path, owner, group) => save({ ...load(), [path]: `${owner}:${group}` }),
		drop: (path) => {
			const book = load();
			delete book[path];
			save(book);
		},
	};
}

/** Refuse when `real` or any parent below the root is a symbolic link. */
function assertNoSymlink(root: string, real: string): void {
	for (let probe = real; probe.length > root.length; probe = dirname(probe)) {
		if (existsSync(probe) && lstatSync(probe).isSymbolicLink()) {
			hostRefuse(
				'install.state_conflict',
				`${probe} is a symbolic link — the installer never writes through one`,
			);
		}
		if (dirname(probe) === probe) return;
	}
}

/** Numeric owner ids (null: a scratch root — the sidecar records the names). */
type OwnerIds = { uid: number; gid: number } | null;

/** Write `content` atomically at `mode` (tmp + fsync + fchmod/fchown on the fd + rename). */
function atomicWrite(real: string, content: string, mode: number, ids: OwnerIds): void {
	const tmp = `${real}.tmp.${process.pid}`;
	rmSync(tmp, { force: true });
	const fd = openSync(
		tmp,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
		mode,
	);
	try {
		writeAllSync(fd, content);
		fsyncSync(fd);
		fchmodSync(fd, mode);
		if (ids !== null) fchownSync(fd, ids.uid, ids.gid);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	} finally {
		closeSync(fd);
	}
	renameSync(tmp, real);
}

/** Set a directory's mode (and owner) through an fd that never follows a symlink. */
function fixDirectory(real: string, mode: number, ids: OwnerIds): void {
	const fd = openSync(real, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try {
		fchmodSync(fd, mode);
		if (ids !== null) fchownSync(fd, ids.uid, ids.gid);
	} finally {
		closeSync(fd);
	}
}

/** readUntrustedText's door (see HostFs): null for anything but a small regular file. */
function readBoundedRegular(path: string, maxBytes: number): string | null {
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch {
		return null;
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > maxBytes) return null;
		const buffer = Buffer.alloc(maxBytes + 1);
		const read = readSync(fd, buffer, 0, maxBytes + 1, 0);
		return read > maxBytes ? null : buffer.subarray(0, read).toString('utf8');
	} catch {
		return null;
	} finally {
		closeSync(fd);
	}
}

/**
 * A HostFs over `root` ('' = the real `/`). `ownersFile` given = a scratch
 * root: owners go to that sidecar instead of chown. A root other than `/` never
 * asks this machine's name service unless one is given.
 */
export function hostFs(
	root: string,
	ownersFile?: string,
	nameService: NameService = root === '' ? hostNameService : () => '',
): HostFs {
	const base = root === '' ? '' : resolve(root);
	const book = ownersFile === undefined ? null : sidecarOwners(ownersFile);
	const real = (path: string): string => (base === '' ? path : join(base, path));
	const fs: HostFs = {
		root: base,
		real,
		exists: (path) => existsSync(real(path)),
		readText: (path) => {
			try {
				return readFileSync(real(path), 'utf8');
			} catch {
				return null;
			}
		},
		readUntrustedText: (path, maxBytes) => readBoundedRegular(real(path), maxBytes),
		sha256: (path) => {
			try {
				return createHash('sha256')
					.update(readFileSync(real(path)))
					.digest('hex');
			} catch {
				return null;
			}
		},
		stat: (path) => statOf(fs, book, names, path),
		write: (path, content, mode, owner, group) => {
			assertNoSymlink(base, real(path));
			const ids = ownerIds(names, book, owner, group);
			mkdirSync(dirname(real(path)), { recursive: true });
			atomicWrite(real(path), content, mode, ids);
			book?.set(path, owner, group);
		},
		mkdir: (path, mode, owner, group) => {
			assertNoSymlink(base, real(path));
			// Before the directory exists: an owner nobody knows leaves nothing behind.
			const ids = ownerIds(names, book, owner, group);
			const created = !existsSync(real(path));
			mkdirSync(real(path), { recursive: true, mode });
			fixDirectory(real(path), mode, ids);
			book?.set(path, owner, group);
			return created;
		},
		remove: (path) => {
			assertNoSymlink(base, dirname(real(path)));
			rmSync(real(path), { force: true });
			book?.drop(path);
		},
		rename: (from, to) => {
			for (const path of [from, to]) assertNoSymlink(base, dirname(real(path)));
			const owners = book?.get(from) ?? null;
			renameSync(real(from), real(to));
			if (owners !== null) book?.set(to, owners.owner, owners.group);
			book?.drop(from);
		},
		rmdirIfEmpty: (path) => {
			try {
				if (readdirSync(real(path)).length > 0) return false;
				rmdirSync(real(path));
				book?.drop(path);
				return true;
			} catch {
				return false;
			}
		},
		list: (path) => {
			try {
				return readdirSync(real(path)).sort();
			} catch {
				return [];
			}
		},
	};
	const names = accountNames(fs, nameService);
	return fs;
}

/**
 * The numeric ids of `owner:group` on a real root (null on a scratch root: the
 * sidecar records names — and null for an unprivileged process writing as
 * ITSELF: what it creates is already its own, and macOS keeps its accounts in
 * Directory Services, not /etc/passwd — the docker/trial operator on a Mac).
 */
function ownerIds(
	names: AccountNames,
	book: OwnerBook | null,
	owner: string,
	group: string,
): OwnerIds {
	if (book !== null) return null;
	if (process.getuid?.() !== 0 && owner === userInfo().username) return null;
	return { uid: names.idOf('passwd', owner), gid: names.idOf('group', group) };
}

/** The owner names of a real path's numeric ids (a scratch root without a record: root). */
function ownerNames(
	names: AccountNames,
	book: OwnerBook | null,
	ids: { uid: number; gid: number },
): { owner: string; group: string } {
	if (book !== null) return { owner: 'root', group: 'root' };
	return { owner: names.nameOf('passwd', ids.uid), group: names.nameOf('group', ids.gid) };
}

/** A path's mode and owner (the sidecar's on a scratch root). */
function statOf(
	fs: HostFs,
	book: OwnerBook | null,
	names: AccountNames,
	path: string,
): HostStat | null {
	let stats: ReturnType<typeof lstatSync>;
	try {
		stats = lstatSync(fs.real(path));
	} catch {
		return null;
	}
	const owners = book?.get(path) ?? ownerNames(names, book, stats);
	return {
		mode: stats.mode & 0o7777,
		owner: owners.owner,
		group: owners.group,
		isDirectory: stats.isDirectory(),
		isFile: stats.isFile(),
		isSymlink: stats.isSymbolicLink(),
		mtimeMs: stats.mtimeMs,
	};
}

/** Is `path` (a host path) inside `dir` (a host path)? */
export function isInside(dir: string, path: string): boolean {
	const rel = relative(resolve(dir), resolve(path));
	return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
}
