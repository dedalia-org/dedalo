/**
 * ROOT'S AUDIT ROTATION ENTRY — what the instance's `<agent unit>-audit-rotate.service` runs
 * (render/audit_rotate.ts). Root runs its OWN COPY of it (RCY-100, provision/audit_rotator.ts):
 * the entry's closure (AUDIT_ROTATOR_FILES), a copied Bun and an empty bunfig, installed by apply
 * under `<host_base>/audit_rotator/<instance>/` (a version directory `<digest>/`, switched in through
 * the `current` link) — never the agent's code tree (agent_dir) nor the
 * declaration's bun_bin, which in the home layout sit under an account's home:
 *
 *   audit_rotate_main.ts rotate --audit-dir <dir> [--delete-after-months <n>]
 *   audit_rotate_main.ts verify --audit-dir <dir>
 *
 * The operator's verify, run AS ROOT against that copy (R = <host_base>/audit_rotator/<instance>/current,
 * layout.auditRotatorDir):
 *
 *   R/bun --no-env-file --no-install --config=R/empty.bunfig.toml R/src/audit_rotate_main.ts \
 *     verify --audit-dir <state_root>/audit
 *
 * `rotate` is audit_chain.ts rotateAudit under an exclusive lock (`<dir>/.rotate.lock`), then a
 * verify of the whole chain: a refused or failed rotation, or a broken chain, fails the unit with
 * BROKEN lines (the journal says where). `verify` is the operator's check, read-only. Both refuse
 * to run as anyone but root: the files are root's.
 *
 * BOTH REFUSE, BEFORE THEIR FIRST OPERATION, AN AUDIT DIRECTORY ANOTHER ACCOUNT CAN MOVE (RCZ-052):
 * root acts by name in `<dir>` (creates, links, renames, unlinks, chattr), and in the home layout
 * `<dir>` sits under a site's home. The directory must be root's, a real directory, not group- or
 * world-writable, and so must every ancestor, lexical and real (instance/roots.ts
 * auditAncestryProblem, the agent boot's own rule) — then no other account can swap any name on
 * the way for a symlink, and the names root acts on stay root's.
 */
import {
	closeSync,
	constants as FS,
	fchmodSync,
	fchownSync,
	fsyncSync,
	lstatSync,
	openSync,
	realpathSync,
} from 'node:fs';
import { join } from 'node:path';
import { type ChainIo, ROTATE_LOCK, rotateAudit, verifyChain } from './audit_chain';
import { auditAttrExec } from './exec';
import { type AncestryFs, auditAncestryProblem } from './instance/roots';
import { flockIo } from './provision/flock';

/** The unit's journal: stdout for progress, stderr for refusals and BROKEN lines. */
const toStdout = (line: string): void => console.log(line);
const toStderr = (line: string): void => console.error(line);

/** Root's real chain IO (exported for its own gate: clock, settle and journal line). */
export const ROOT_IO: ChainIo = {
	attr: auditAttrExec(),
	// ON A DESCRIPTOR (RCZ-052): the inode the name holds now, never a symlink's target; chown
	// first, so a refused chown never leaves a half-seized file
	seize: (path) => {
		const fd = openSync(path, FS.O_RDONLY | FS.O_NOFOLLOW);
		try {
			fchownSync(fd, 0, 0);
			fchmodSync(fd, 0o400);
		} finally {
			closeSync(fd);
		}
	},
	sync: (fd) => fsyncSync(fd),
	now: () => new Date(),
	settle: () => Bun.sleepSync(250),
	say: toStdout,
};

interface Args {
	readonly verb: 'rotate' | 'verify';
	readonly dir: string;
	readonly deleteAfterMonths: number | null;
}

export function parseArgs(argv: readonly string[]): Args {
	const [verb, ...rest] = argv;
	if (verb !== 'rotate' && verb !== 'verify')
		throw new Error(
			`usage: audit_rotate_main.ts rotate|verify --audit-dir <dir> [--delete-after-months <n>]`,
		);
	let dir: string | null = null;
	let months: number | null = null;
	for (let i = 0; i < rest.length; i += 2) {
		const [flag, value] = [rest[i], rest[i + 1] ?? ''];
		if (flag === '--audit-dir' && value.startsWith('/')) dir = value;
		else if (flag === '--delete-after-months' && verb === 'rotate' && /^[1-9]\d{0,3}$/.test(value))
			months = Number(value);
		else throw new Error(`audit_rotate_main.ts: '${flag} ${value}' is not an argument of ${verb}`);
	}
	if (dir === null) throw new Error('audit_rotate_main.ts: --audit-dir <absolute dir> is required');
	return { verb, dir, deleteAfterMonths: months };
}

/** What the entry runs with: root's own in main(), a drill's in the gates. */
export interface RotationDeps {
	/** The caller's uid: anything but root is refused. */
	readonly uid: number | undefined;
	/**
	 * Who may own the audit directory and its ancestors besides uid 0 (0 in main(); the drill's own
	 * uid in the gates, whose scratch directories are theirs).
	 */
	readonly rootUid: number;
	/** The ancestry reads (instance/roots.ts AncestryFs) — the real filesystem unless a gate injects. */
	readonly ancestryFs?: AncestryFs;
	readonly io: ChainIo;
	/** The lock file's owner when it is created (root's in main()). */
	readonly lockOwner: { readonly uid: number; readonly gid: number };
	out(line: string): void;
	err(line: string): void;
}

function withLock<T>(dir: string, owner: RotationDeps['lockOwner'], fn: () => T): T {
	const io = flockIo();
	const fd = io.openLockFile(join(dir, ROTATE_LOCK), { ...owner, mode: 0o600, create: true });
	try {
		if (!io.tryFlock(fd, 'ex'))
			throw new Error(`audit rotate: ${join(dir, ROTATE_LOCK)} is held — another rotation runs`);
		return fn();
	} finally {
		io.unlock(fd);
	}
}

/** The real filesystem's reads, as auditAncestryProblem takes them. */
const REAL_ANCESTRY_FS: AncestryFs = { lstat: lstatSync, realpath: realpathSync };

/**
 * Why root must not act in `dir`, or null (RCZ-052): the directory itself root's (or `rootUid`'s),
 * a real directory (not a symlink), not group- or world-writable; then its whole ancestry by the
 * agent boot's own rule (auditAncestryProblem — lexical and real chains to /).
 */
export function auditDirProblem(dir: string, rootUid: number, fs: AncestryFs = REAL_ANCESTRY_FS): string | null {
	let st: ReturnType<AncestryFs['lstat']>;
	try {
		st = fs.lstat(dir);
	} catch (error) {
		return `'${dir}' could not be inspected (${(error as NodeJS.ErrnoException).code ?? 'error'})`;
	}
	if (st.isSymbolicLink() || (st.mode & FS.S_IFMT) !== FS.S_IFDIR) return `'${dir}' is not a directory`;
	if (st.uid !== rootUid && st.uid !== 0) return `'${dir}' is owned by uid ${st.uid}, not root`;
	if ((st.mode & 0o022) !== 0)
		return `'${dir}' is group- or world-writable (mode ${(st.mode & 0o7777).toString(8)})`;
	return auditAncestryProblem(dir, rootUid, fs);
}

/** rotateAudit under the lock; a refusal or failure is said as BROKEN (the evidence is kept), never lost. */
function rotateOrSay(args: Args, deps: RotationDeps): boolean {
	return withLock(args.dir, deps.lockOwner, () => {
		try {
			rotateAudit(args.dir, deps.io, args.deleteAfterMonths);
			return true;
		} catch (error) {
			deps.err(`[audit-rotate] BROKEN: the rotation refused or failed — ${(error as Error).message}`);
			return false;
		}
	});
}

/**
 * The entry: 2 refused (not root, or an audit directory another account can move — before any
 * operation in it), 1 a rotation refused/failed or the chain does not verify, 0 rotated (when
 * due) and intact.
 */
export function runRotation(argv: readonly string[], deps: RotationDeps): number {
	if (deps.uid !== 0) {
		deps.err('audit_rotate_main.ts: root only (the trail and its segments are root-sealed)');
		return 2;
	}
	const args = parseArgs(argv);
	const problem = auditDirProblem(args.dir, deps.rootUid, deps.ancestryFs);
	if (problem !== null) {
		deps.err(
			`audit_rotate_main.ts: refused — root does not act in an audit directory another account can move or rename aside: ${problem}. The audit directory and every ancestor up to / must be root-owned and not group/world-writable (sticky excepted for ancestors) — choose a state_root under root-owned directories.`,
		);
		return 2;
	}
	const rotated = args.verb === 'rotate' ? rotateOrSay(args, deps) : true;
	const verdict = verifyChain(args.dir);
	deps.out(
		`[audit-rotate] chain: ${verdict.segments} segment(s), ${verdict.pruned} pruned by declared retention — ${verdict.ok && rotated ? 'intact' : 'BROKEN'}`,
	);
	for (const problem of verdict.problems) deps.err(`[audit-rotate] BROKEN: ${problem}`);
	return verdict.ok && rotated ? 0 : 1;
}

export function main(argv: readonly string[]): number {
	return runRotation(argv, {
		uid: process.getuid?.(),
		rootUid: 0,
		io: ROOT_IO,
		lockOwner: { uid: 0, gid: 0 },
		out: toStdout,
		err: toStderr,
	});
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
