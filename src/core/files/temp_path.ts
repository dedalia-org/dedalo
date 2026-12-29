/**
 * THE TEMP-SIBLING NAME of every temp+rename write outside the media tree
 * (diffusion's atomicWriteFile, tool_export's export store): `<final>.tmp-<8 hex>`
 * in the SAME directory — same filesystem, so the rename is atomic. A kernel
 * helper so neither subsystem imports the other's internals for it; tool_export's
 * sweep recognizes a leftover with isTempSibling below — the ONE definition of
 * the suffix, so a change to the name cannot leave the sweep matching an old
 * spelling (gate: test/unit/temp_path_native.test.ts). The media tree has its own, extension-preserving rule
 * (core/media/atomic.ts tempSibling: ImageMagick infers the format from it).
 */

import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';

/** A sibling temp path for `finalPath` (same dir ⇒ same filesystem ⇒ atomic rename). */
export function tempPathFor(finalPath: string): string {
	return `${finalPath}.tmp-${randomUUID().slice(0, 8)}`;
}

/** The suffix tempPathFor appends; kept next to it so the two cannot drift. */
const TEMP_SUFFIX_PATTERN = /\.tmp-[a-z0-9]+$/;

/** True when `name` (a basename or a path) is a temp sibling tempPathFor produced. */
export function isTempSibling(name: string): boolean {
	return TEMP_SUFFIX_PATTERN.test(name);
}

/**
 * Replace a file WHOLE: a reader sees the old text or the new, never the emptied file a
 * plain write leaves first. No fsync — for a file that can be rebuilt or is rewritten
 * often (a job's status mirror); state an operator relies on goes through atomic_json.ts.
 */
export async function replaceFile(path: string, text: string): Promise<void> {
	const temp = tempPathFor(path);
	try {
		await writeFile(temp, text);
		await rename(temp, path);
	} catch (error) {
		await rm(temp, { force: true });
		throw error;
	}
}
