/**
 * WHICH CODE THE DAEMON WOULD RUN IF IT STARTED NOW (RDA-624) — one digest of what its process
 * loads: the package's `src/` tree, the manifests that decide its dependencies, and which Bun
 * binary stands at the declared path. The daemon runs from the engine's checkout, so an engine
 * update replaces its code under a process that keeps the old modules in memory; unit, env and
 * credentials are the same bytes, and nothing else on the host says a restart is owed. The load
 * receipt records this digest (`loaded.ts`), so `check` reports it and `apply` restarts.
 *
 * NAMES AND BYTES, never dates: a tree copied again unchanged is the same code. Only `.ts` and
 * `.json` under `src/` and the root manifests — not `tests/`, not `node_modules/` (`bun.lock` pins it).
 *
 * The tree is the engine user's, so it is read through the caller's doors that never follow a link.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';

/** What stands at a path, read without following a link. `null`/`undefined` = not that, or unreadable. */
export interface CodeReader {
	readonly file: (path: string) => string | undefined;
	readonly names: (path: string) => readonly string[] | undefined;
}

const MANIFESTS = ['package.json', 'bun.lock', 'bunfig.toml'] as const;
const SOURCE = /\.(?:ts|json)$/;
/** More than any release holds; a tree past it is not this package's. */
const MAX_FILES = 5_000;

/** The digest, or undefined when there is no package to read there (nothing is decided on it). */
export function daemonCodeDigest(
	workingDirectory: string,
	runtime: string,
	read: CodeReader,
): string | undefined {
	const sources = sourceFiles(join(workingDirectory, 'src'), read);
	if (sources === undefined || sources.length === 0) return undefined;
	const hash = createHash('sha256').update(`${runtime}\n`);
	for (const path of [...MANIFESTS.map((name) => join(workingDirectory, name)), ...sources]) {
		const body = read.file(path);
		// Length-prefixed, so no two trees spell one input; a file that cannot be read says so.
		hash.update(
			`${path.slice(workingDirectory.length)}\0${body === undefined ? '-' : Buffer.byteLength(body)}\0${body ?? ''}`,
		);
	}
	return hash.digest('hex');
}

/** Every source file under `root`, sorted; undefined when it is no directory or holds too many. */
function sourceFiles(root: string, read: CodeReader): readonly string[] | undefined {
	if (read.names(root) === undefined) return undefined;
	const files: string[] = [];
	const pending = [root];
	while (pending.length > 0) {
		const path = pending.pop() as string;
		const names = read.names(path);
		if (names !== undefined) pending.push(...names.map((name) => join(path, name)));
		else if (SOURCE.test(path)) files.push(path);
		if (files.length + pending.length > MAX_FILES) return undefined;
	}
	return files.sort();
}
