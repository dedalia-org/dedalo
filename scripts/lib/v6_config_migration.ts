/**
 * The v6 → v7 config migration's `.env` MERGE — HOW a plan (src/config/v6_config_migration.ts)
 * reaches the operator's file — so the gate drives the code that writes it, not a copy
 * (RCY-402: the old '.env writer MERGES' leg re-implemented the merge in the test body, so a
 * mutant that dropped the existing-key filter in the CLI left it green).
 *
 * Gate: test/unit/config_migration.test.ts.
 */

import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { parseEnvFile } from '../../src/config/env.ts';
import {
	type AlreadyDefined,
	migratedEnvLine,
	type PlannedKey,
	presentSpelling,
} from '../../src/config/v6_config_migration.ts';
import { writeAllSync } from '../../src/core/files/durable.ts';

export interface MergeResult {
	/** Keys appended. */
	readonly fresh: readonly PlannedKey[];
	/** Keys the target already defines, under any spelling the engine reads — left untouched. */
	readonly already: readonly AlreadyDefined[];
	/** The previous file's backup, when there was a previous file and something was written. */
	readonly backupPath: string | null;
}

/** Write `body` at 0600 and fsync it before the caller renames or relies on it. */
function writeDurably(path: string, body: string): void {
	const fd = openSync(path, 'w', 0o600);
	try {
		writeAllSync(fd, body);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

/** fsync a directory so a rename into it survives a crash (no-op where unsupported). */
function syncDirectory(dir: string): void {
	let fd: number | null = null;
	try {
		fd = openSync(dir, 'r');
		fsyncSync(fd);
	} catch {
		// Some filesystems refuse fsync on a directory; the rename is still atomic there.
	} finally {
		if (fd !== null) closeSync(fd);
	}
}

/**
 * MERGE the planned keys into `target`, never rewriting it: `../private/.env` is
 * append-only. A key the target already defines — under its own name, its PHP-catalog
 * alias or a retired spelling (RCZ-146: the engine reads the alias when the key is
 * absent, so an appended key would silently overrule it) — is left exactly as the
 * operator wrote it (the parser's last-definition-wins would otherwise let the migrated
 * v6 value overrule it); new keys are appended as one commented block; the previous file is kept as
 * `<target>.bak.<now>` and the new body lands by tmp + rename at 0600.
 *
 * Every line is formatted BEFORE anything is written, so a value no `.env` line can hold
 * (EnvValueRefusal) leaves the target untouched.
 */
export function mergeMigratedEnv(options: {
	readonly target: string;
	readonly planned: readonly PlannedKey[];
	/** The comment block's header lines (source files, stamp) — written as `# …` lines. */
	readonly header: readonly string[];
	readonly now?: number;
}): MergeResult {
	const { target, planned, header } = options;
	const previous = existsSync(target) ? readFileSync(target, 'utf8') : null;
	const existing = previous === null ? {} : parseEnvFile(previous);
	const fresh = planned.filter((p) => presentSpelling(existing, p.key) === null);
	const already = planned.flatMap((p) => {
		const presentAs = presentSpelling(existing, p.key);
		return presentAs === null ? [] : [{ ...p, presentAs }];
	});
	if (fresh.length === 0) return { fresh, already, backupPath: null };

	const block = ['', ...header.map((line) => `# ${line}`), ...fresh.map(migratedEnvLine), ''].join(
		'\n',
	);
	const body = (previous === null ? '' : previous.replace(/\n*$/, '\n')) + block;

	mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	let backupPath: string | null = null;
	if (previous !== null) {
		backupPath = `${target}.bak.${options.now ?? Date.now()}`;
		writeDurably(backupPath, previous);
	}
	const tmp = `${target}.tmp.${process.pid}`;
	try {
		writeDurably(tmp, body);
		renameSync(tmp, target);
	} finally {
		// A failed write must not leave a 0600 copy of the whole merged .env (secrets) behind.
		rmSync(tmp, { force: true });
	}
	syncDirectory(dirname(target));
	return { fresh, already, backupPath };
}
