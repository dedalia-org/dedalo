/**
 * MODEL ARTIFACT INTEGRITY — the verdict cache and partial-download naming for
 * model files. Neutral streaming sha256 and quarantine primitives live in
 * `src/core/files/integrity.ts`.
 *
 *   - `verifiedDigest` — streaming sha256 behind a STAT-IDENTITY verdict cache,
 *     so the serving door hashes a weight once per process and answers from the
 *     cache while size/mtime/inode are unchanged;
 *   - `quarantineFile` — drops the cached verdict and delegates the move to
 *     `src/core/files/integrity.ts`.
 *
 * LEAF MODULE: imports nothing from `core/model_store/`, so both the fetch and
 * the serve side can use it without an import cycle (the SCC tripwire keeps it
 * that way).
 *
 * HONEST LIMIT of the verdict cache: it keys on `{size, mtimeMs, ino}`. An
 * attacker with WRITE access to the store who rewrites a file in place while
 * preserving all three evades re-verification until the process restarts (or
 * `forgetVerdict` is called). That attacker already owns the store; the cache
 * exists so an honest install does not re-hash 1.5 GB per request.
 */

import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { quarantineFile as moveFileToQuarantine, sha256File } from '../files/integrity.ts';

/** The stat identity a cached verdict is bound to. */
interface StatIdentity {
	size: number;
	mtimeMs: number;
	ino: number;
}

/** A digest for one stat identity — IN FLIGHT or settled (null = unreadable). */
interface Verdict extends StatIdentity {
	sha256: Promise<string | null>;
}

/** The file's current stat identity, or null when it cannot be stat'ed. */
function statIdentity(path: string): StatIdentity | null {
	try {
		const info = statSync(path);
		return { size: info.size, mtimeMs: info.mtimeMs, ino: info.ino };
	} catch {
		return null;
	}
}

/** All three facets must agree for a cached verdict to still describe the file. */
function sameIdentity(a: StatIdentity, b: StatIdentity): boolean {
	return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;
}

/**
 * Digest verdicts by ABSOLUTE PATH (module_state_tripwire allowlist entry
 * `core/model_store/model_integrity.ts:verdicts`). Process-scoped, boot-stable,
 * no request identity: a digest is the same fact for every user, session and
 * language. Cleared per entry by `forgetVerdict` (a quarantine, a repair) and
 * never as a whole — a verdict only goes stale when the file changes, and the
 * stat identity catches that.
 */
const verdicts = new Map<string, Verdict>();

/**
 * The file's sha256, from the cache when the stat identity still matches, else
 * computed once and cached. Null when the file cannot be read.
 *
 * The PROMISE is what is cached, from the moment the hash starts (RCX-160): N
 * concurrent requests for a cold gigabyte weight share ONE streaming hash —
 * before, each one started its own, N full reads of the file at once.
 */
export function verifiedDigest(path: string): Promise<string | null> {
	const key = resolve(path);
	const identity = statIdentity(key);
	if (identity === null) {
		verdicts.delete(key);
		return Promise.resolve(null);
	}
	const cached = verdicts.get(key);
	if (cached !== undefined && sameIdentity(cached, identity)) return cached.sha256;
	const sha256 = sha256File(key).catch(() => null);
	const verdict: Verdict = { ...identity, sha256 };
	verdicts.set(key, verdict);
	// An unreadable file is not a verdict worth keeping (only this attempt's entry).
	void sha256.then((digest) => {
		if (digest === null && verdicts.get(key) === verdict) verdicts.delete(key);
	});
	return sha256;
}

/** Drop the cached verdict for one path (the file was moved, replaced or removed). */
export function forgetVerdict(path: string): void {
	verdicts.delete(resolve(path));
}

/**
 * Quarantine a model artifact under `<root>/.quarantine/<relPath>.<timestamp>`,
 * forgetting any cached digest verdict for its resolved path first.
 */
export function quarantineFile(
	root: string,
	relPath: string,
	now: Date = new Date(),
): string | null {
	return moveFileToQuarantine(root, relPath, now, forgetVerdict);
}

/**
 * The in-progress name a download of `target` is written to until its bytes
 * are verified (RCX-159): the final name appears only by an atomic rename of
 * verified bytes, so the serving door never sees a file still arriving. `.part`
 * is outside the store's servable-extension allowlist (model_store.ts), so the
 * in-progress name is never served either.
 */
export function partialDownloadPath(target: string): string {
	return `${target}.part`;
}
