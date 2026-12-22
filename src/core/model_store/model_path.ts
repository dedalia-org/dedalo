/**
 * Pure model-store path validation and confinement helpers.
 *
 * Leaf module (node:path only) so `model_store.ts`, `model_fetch.ts`, and
 * `model_catalog.ts` share the exact same checks without forming an import cycle.
 */

import { join, resolve, sep } from 'node:path';

/** A model id / file path: word chars, dot, slash, hyphen (e.g. `Xenova/whisper-small`). */
const SAFE_MODEL_SEGMENT = /^[A-Za-z0-9._/-]+$/;

/** A single-segment dtype key (no slashes, no traversal). */
const SAFE_DTYPE_KEY = /^[A-Za-z0-9._-]+$/;

/**
 * True when `value` is a safe relative model id or file path inside the store.
 * Allows HuggingFace `org/model` slashes while rejecting leading/trailing slashes,
 * empty segments (`//`), `.`, `..`, backslashes, and NUL bytes.
 */
export function isSafeModelSegment(value: string): boolean {
	if (value === '' || !SAFE_MODEL_SEGMENT.test(value)) return false;
	if (value.startsWith('/') || value.endsWith('/')) return false;
	const parts = value.split('/');
	return parts.every((part) => part !== '' && part !== '.' && part !== '..');
}

/**
 * True when `key` is a safe single-segment dtype map key.
 */
export function isSafeDtypeKey(key: string): boolean {
	return (
		key !== '' &&
		SAFE_DTYPE_KEY.test(key) &&
		key !== '.' &&
		key !== '..' &&
		!key.includes('..')
	);
}

/**
 * Where one model file lands on disk, or null when the request is refused.
 *
 * MODEL-01 (2026-07-28 audit): modelId/file flow into BOTH the hub URL and the
 * on-disk path (join(store, modelId, file)). Reject traversal / URL-breaking
 * segments so a crafted id cannot write outside the store or rewrite the fetch
 * target, and confirm the resolved path stays under the store.
 */
export function resolveStoreTarget(modelId: string, file: string, store: string): string | null {
	if (!isSafeModelSegment(modelId) || !isSafeModelSegment(file)) return null;
	const target = join(store, modelId, file);
	const storeRoot = resolve(store);
	if (!resolve(target).startsWith(storeRoot + sep)) return null;
	return target;
}
