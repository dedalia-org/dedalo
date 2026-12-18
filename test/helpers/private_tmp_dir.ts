/**
 * A FIXED directory under the shared temp dir, VERIFIED instead of trusted.
 *
 * A rendezvous (the suite run lock, the client suite's socket dir) must be derivable by
 * processes that never talk to each other, so it cannot be a `mkdtemp`. On a shared `/tmp`
 * any local account can create that name first, and whoever OWNS a directory can remove or
 * replace what is inside it, whatever flags the file was created with (RCZ-287). So the
 * directory is accepted only when it is a real directory (never a symlink) owned by this
 * uid; group/other bits on our own directory are dropped. Anything else is refused by name.
 *
 * Node built-ins only, like scratch_dir.ts. `uid` is injectable because a gate cannot
 * create a directory owned by somebody else.
 */
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';

export function verifiedPrivateDir(
	dir: string,
	what: string,
	uid: number | undefined = process.getuid?.(),
): string {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = lstatSync(dir);
	if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) {
		throw new Error(
			`${what}: REFUSING '${dir}' — not a real directory owned by this user (a squatted temp name?). Remove it and rerun.`,
		);
	}
	if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700);
	return dir;
}
