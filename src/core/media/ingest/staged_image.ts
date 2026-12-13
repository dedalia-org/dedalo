/**
 * AN IMAGE BY REFERENCE TO THE MULTIPART UPLOAD (RCY-023, owner ruling (c),
 * 2026-12-12).
 *
 * The API JSON body is capped at 8 MiB for an authenticated caller (D2,
 * `SERVER_MAX_JSON_BODY_AUTH_BYTES`) and its strings at 4 MiB
 * (`SERVER_REQUEST_MAX_STRING_BYTES`), so a photograph does not travel INSIDE a
 * JSON request. It goes through the EXISTING multipart door first (a
 * `multipart/form-data` POST to the API path, `upload_endpoint.ts` — chunked,
 * sniffed, quota-bounded, staged under the caller's own staging dir), and the JSON
 * request then names it: `{key_dir, tmp_name}`, exactly the `file_data` the upload
 * answered. Object identification by photograph (`dd_identify_api`) and the
 * assistant's attachments (`dd_mcp_api`) read it here.
 *
 * WHOSE FILE. The staging dir is the SESSION user's: the user id comes from the
 * request's principal, never from the reference, so a reference can only name the
 * caller's own staged bytes (`resolveStagedPath` — one safe segment each, confined
 * to that user's key_dir, never a partial transfer).
 *
 * BOUNDED BEFORE IT IS READ. The size comes from `stat` and is checked against
 * the caller's ceiling before one byte is buffered.
 *
 * A BOUNDED LIFETIME. A reference may name only a file in a reserved staging dir
 * (`REFERENCE_IMAGE_KEY_DIRS`: `assistant`, `identify`), staged less than
 * `REFERENCE_IMAGE_TTL_MS` (1 h) ago (stamped with this server's clock at staging);
 * past it the file is refused here ('expired') and deleted by the next sweep of
 * that dir (staging_gc.ts — run before every upload's quota check, so an expired
 * picture never counts against an upload), so query pictures never accumulate.
 * Read, not consumed: a request retried after a relogin names the same bytes.
 */

import { stat } from 'node:fs/promises';
import { resolveStagedPath } from './staged_files.ts';
import { REFERENCE_IMAGE_KEY_DIRS, referenceImageExpired } from './staging_gc.ts';

/** The wire shape of a reference: the multipart upload's own `file_data` keys. */
export interface StagedImageRef {
	readonly key_dir: string;
	readonly tmp_name: string;
}

/** What reading a reference produced — the caller maps a refusal to its own code. */
export type StagedImageRead =
	| { ok: true; bytes: Uint8Array }
	| { ok: false; reason: 'malformed' | 'missing' | 'expired' | 'too_large' };

/** A plain path segment: no separator, no NUL; `resolveStagedPath` judges the rest. */
function plainSegment(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		value !== '' &&
		value.length <= 255 &&
		!value.includes('/') &&
		!value.includes('\\') &&
		!value.includes('\0')
	);
}

/** True when `value` is shaped like a reference (both keys present, both strings). */
export function isStagedImageRef(value: unknown): value is StagedImageRef {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
	const ref = value as Record<string, unknown>;
	return typeof ref.key_dir === 'string' && typeof ref.tmp_name === 'string';
}

/**
 * The bytes of the caller's own staged upload named by `ref`, at most `maxBytes`.
 * Never throws for caller input: a malformed reference, a file that is not there
 * (or not this user's, or still arriving) and one over the ceiling are each an
 * answer.
 */
export async function readStagedImage(
	userId: number,
	ref: unknown,
	maxBytes: number,
): Promise<StagedImageRead> {
	const path = referencePath(userId, ref);
	if (path === null) return { ok: false, reason: 'malformed' };
	const judged = await judgeStagedFile(path, maxBytes);
	if (judged !== null) return judged;
	let bytes: Uint8Array;
	try {
		bytes = await Bun.file(path).bytes();
	} catch {
		return { ok: false, reason: 'missing' }; // swept (or replaced) between stat and read
	}
	// The file changed between stat and read (a re-upload under the same name):
	// the ceiling is judged on what was actually read.
	if (bytes.length > maxBytes) return { ok: false, reason: 'too_large' };
	return { ok: true, bytes };
}

/** The staged path `ref` names, or null when it is no well-formed reference to a reserved dir. */
function referencePath(userId: number, ref: unknown): string | null {
	if (!isStagedImageRef(ref) || !plainSegment(ref.key_dir) || !plainSegment(ref.tmp_name)) {
		return null;
	}
	// Only the reserved dirs: a file elsewhere would have no lifetime (staging_gc.ts).
	if (!REFERENCE_IMAGE_KEY_DIRS.has(ref.key_dir)) return null;
	return resolveStagedPath(userId, `${ref.key_dir}/${ref.tmp_name}`);
}

/** Refusal of the file at `path` judged from `stat` (before any byte is read), or null = readable. */
async function judgeStagedFile(path: string, maxBytes: number): Promise<StagedImageRead | null> {
	let info: Awaited<ReturnType<typeof stat>>;
	try {
		info = await stat(path);
	} catch {
		return { ok: false, reason: 'missing' };
	}
	if (!info.isFile() || info.size === 0) return { ok: false, reason: 'missing' };
	// Expired = refused, whether or not the sweep has run yet.
	if (referenceImageExpired(info.mtimeMs)) return { ok: false, reason: 'expired' };
	if (info.size > maxBytes) return { ok: false, reason: 'too_large' };
	return null;
}
