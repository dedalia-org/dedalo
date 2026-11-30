/**
 * A PROGRAM ROOT MAY RUN (RCX-112). The provisioner is root; the one program its closed command
 * set runs from a DECLARED path, not from the distribution's own directories, is the pinned Bun
 * (`bunVersion`). Running it is running its bytes as root, so before any spawn the path must be
 * root's alone:
 *
 *   - every directory from `/` down to the program's own is a real directory (no symbolic
 *     link), owned by root, not writable by group or others — fapolicyd_rules.ts
 *     judgeRuntimeDir, the same judge that decides which runtime an execute rule may name;
 *   - the program itself is a regular file (never a link), owned by root, not writable by group
 *     or others.
 *
 * Whoever cannot pass that judge could have written the bytes or can swap them between the
 * check and the spawn: an account-owned `<home>/.dedalo_bun/bin/bun` was run by `provision
 * init`'s act as root, to ask it its version. The judge is asked at THE DOOR (exec.ts
 * initExec().bunVersion refuses to spawn anything else) and by each caller first, so the
 * refusal carries the step's own words.
 *
 * PURE: lstat is the caller's (never following a link).
 */
import { dirname } from 'node:path';
import { judgeRuntimeDir, type RuntimeLstat } from './fapolicyd_rules';

/** Why root does not run the program at `path`; null when it is root's alone all the way up. */
export function rootProgramProblem(path: string, lstat: RuntimeLstat): string | null {
	const chain = judgeRuntimeDir(dirname(path), lstat);
	if (!chain.ok) return chain.reason;
	const fact = lstat(path);
	if (fact === null) return `${path} does not exist`;
	if (fact.type !== 'file') return `${path} is a ${fact.type}, not a regular file`;
	if (fact.uid !== 0) return `${path} is not root's (uid ${fact.uid})`;
	if ((fact.mode & 0o022) !== 0)
		return `${path} is writable by group or others (0${(fact.mode & 0o7777).toString(8).padStart(3, '0')})`;
	return null;
}
