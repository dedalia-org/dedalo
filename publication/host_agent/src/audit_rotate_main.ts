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
import { join } from 'node:path';
import { type ChainIo, ROTATE_LOCK, rotateAudit, verifyChain } from './audit_chain';
import { auditAttrExec } from './exec';
import { flockIo } from './provision/flock';

const ROOT_IO: ChainIo = {
	attr: auditAttrExec(),
	now: () => new Date(),
	settle: () => Bun.sleepSync(250),
	say: (line) => console.log(line),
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

function withLock<T>(dir: string, fn: () => T): T {
	const io = flockIo();
	const fd = io.openLockFile(join(dir, ROTATE_LOCK), { uid: 0, gid: 0, mode: 0o600, create: true });
	try {
		if (!io.tryFlock(fd, 'ex'))
			throw new Error(`audit rotate: ${join(dir, ROTATE_LOCK)} is held — another rotation runs`);
		return fn();
	} finally {
		io.unlock(fd);
	}
}

export function main(argv: readonly string[]): number {
	if (process.getuid?.() !== 0) {
		console.error('audit_rotate_main.ts: root only (the trail and its segments are root-sealed)');
		return 2;
	}
	const args = parseArgs(argv);
	if (args.verb === 'rotate')
		withLock(args.dir, () => rotateAudit(args.dir, ROOT_IO, args.deleteAfterMonths));
	const verdict = verifyChain(args.dir);
	console.log(
		`[audit-rotate] chain: ${verdict.segments} segment(s), ${verdict.pruned} pruned by declared retention — ${verdict.ok ? 'intact' : 'BROKEN'}`,
	);
	for (const problem of verdict.problems) console.error(`[audit-rotate] BROKEN: ${problem}`);
	return verdict.ok ? 0 : 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
