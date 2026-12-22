/**
 * FILE INTEGRITY & QUARANTINE — neutral streaming sha256 verification and
 * quarantine helpers (shared by model_store/ and geoip/, no subsystem graph).
 *
 *   - `sha256File` — a STREAMING digest (weights reach the gigabyte; a file is
 *     never read whole into memory);
 *   - `verifyFileDigest` — compares a file's bytes against an expected hex
 *     sha256 and distinguishes `absent` from `mismatch`;
 *   - `quarantineFile` — a mismatching artifact is MOVED, never deleted and never
 *     left in place: the evidence stays for the operator under
 *     `<root>/.quarantine/…`, and nothing under that segment is ever served.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { NAME_GRAMMARS } from '../security/name_grammar.ts';

/** The store subdirectory a refused artifact is moved to. Never servable. */
export const QUARANTINE_DIR = '.quarantine';

/** A sha256 digest as this codebase records it: 64 lowercase hex characters. */
export const SHA256_HEX = NAME_GRAMMARS.sha256Hex;

/** Streaming sha256 of a file on disk (hex). Throws when the file cannot be read. */
export async function sha256File(path: string): Promise<string> {
	const hash = createHash('sha256');
	const stream = Bun.file(path).stream();
	for await (const chunk of stream) hash.update(chunk);
	return hash.digest('hex');
}

/** What comparing a file against an expected digest can say. */
export type DigestVerdict = 'match' | 'mismatch' | 'absent';

/**
 * Compare one file's bytes against `expectedSha256`. `absent` covers a missing
 * or unreadable file — a distinct answer from a file that reads and disagrees.
 */
export async function verifyFileDigest(
	path: string,
	expectedSha256: string,
): Promise<DigestVerdict> {
	let actual: string;
	try {
		if (!existsSync(path)) return 'absent';
		actual = await sha256File(path);
	} catch {
		return 'absent';
	}
	return actual === expectedSha256.toLowerCase() ? 'match' : 'mismatch';
}

/** A filesystem-safe timestamp for a quarantine name (`:` is not portable). */
function quarantineStamp(now: Date): string {
	return now.toISOString().replace(/[:.]/g, '-');
}

/**
 * Move `<root>/<relPath>` to `<root>/.quarantine/<relPath>.<timestamp>`.
 *
 * Returns the quarantine path, or null when nothing could be moved (already
 * absent, or the move itself failed — reported, never thrown: every caller is
 * on a refusal path and the refusal must still be delivered). The relative path
 * is confined under the root the same way a store confines a fetch target.
 *
 * `onBeforeMove` lets a caller with a digest verdict cache (model_store/) drop
 * the cached verdict for the resolved source path before checking existence.
 */
export function quarantineFile(
	root: string,
	relPath: string,
	now: Date = new Date(),
	onBeforeMove?: (absSource: string) => void,
): string | null {
	const rootAbs = resolve(root);
	const source = resolve(rootAbs, relPath);
	if (!source.startsWith(rootAbs + sep)) return null;
	const destination = join(rootAbs, QUARANTINE_DIR, `${relPath}.${quarantineStamp(now)}`);
	if (!resolve(destination).startsWith(join(rootAbs, QUARANTINE_DIR) + sep)) return null;
	onBeforeMove?.(source);
	if (!existsSync(source)) return null;
	try {
		mkdirSync(dirname(destination), { recursive: true });
		renameSync(source, destination);
	} catch (error) {
		console.error(`[integrity] could not quarantine '${source}':`, error);
		return null;
	}
	console.error(
		`[integrity] '${relPath}' failed its digest check and was quarantined at '${destination}'`,
	);
	return destination;
}

/** True when a store-relative path names anything under the quarantine directory. */
export function isQuarantinePath(relPath: string): boolean {
	return relPath.split(/[\\/]/).includes(QUARANTINE_DIR);
}
