/**
 * ROOT'S AUDIT ROTATION ENTRY — what the instance's `<agent unit>-audit-rotate.service` runs
 * (render/audit_rotate.ts), from the agent's root-owned code tree with the pinned Bun:
 *
 *   audit_rotate_main.ts rotate --audit-dir <dir> [--delete-after-months <n>]
 *   audit_rotate_main.ts verify --audit-dir <dir>
 *
 * `rotate` is audit_chain.ts rotateAudit under an exclusive lock (`<dir>/.rotate.lock`), then a
 * verify of the whole chain: a broken chain fails the unit (the journal says where). `verify` is
 * the operator's check, read-only. Both refuse to run as anyone but root: the files are root's.
 */
import { chmodSync, chownSync, fsyncSync } from 'node:fs';
import { join } from 'node:path';
import { type ChainIo, ROTATE_LOCK, rotateAudit, verifyChain } from './audit_chain';
import { auditAttrExec } from './exec';
import { flockIo } from './provision/flock';

/** The unit's journal: stdout for progress, stderr for refusals and BROKEN lines. */
const toStdout = (line: string): void => console.log(line);
const toStderr = (line: string): void => console.error(line);

/** Root's real chain IO (exported for its own gate: clock, settle and journal line). */
export const ROOT_IO: ChainIo = {
	attr: auditAttrExec(),
	seize: (path) => {
		chownSync(path, 0, 0);
		chmodSync(path, 0o400);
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

/** The entry: 2 refused (not root), 1 the chain does not verify, 0 rotated (when due) and intact. */
export function runRotation(argv: readonly string[], deps: RotationDeps): number {
	if (deps.uid !== 0) {
		deps.err('audit_rotate_main.ts: root only (the trail and its segments are root-sealed)');
		return 2;
	}
	const args = parseArgs(argv);
	if (args.verb === 'rotate')
		withLock(args.dir, deps.lockOwner, () => rotateAudit(args.dir, deps.io, args.deleteAfterMonths));
	const verdict = verifyChain(args.dir);
	deps.out(
		`[audit-rotate] chain: ${verdict.segments} segment(s), ${verdict.pruned} pruned by declared retention — ${verdict.ok ? 'intact' : 'BROKEN'}`,
	);
	for (const problem of verdict.problems) deps.err(`[audit-rotate] BROKEN: ${problem}`);
	return verdict.ok ? 0 : 1;
}

export function main(argv: readonly string[]): number {
	return runRotation(argv, {
		uid: process.getuid?.(),
		io: ROOT_IO,
		lockOwner: { uid: 0, gid: 0 },
		out: toStdout,
		err: toStderr,
	});
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
