/**
 * FILES INSIDE A JSON REQUEST — the inline ceiling and its typed refusal (RCY-023,
 * owner ruling (c), 2026-12-12).
 *
 * Two API doors accept a picture inline, as base64 in `options`: object
 * identification (`dd_identify_api.identify_by_image`, `options.image`) and the
 * assistant (`dd_mcp_api.agent_chat*`, `options.images[].data_base64`). The JSON
 * request that carries them is capped at 8 MiB for an authenticated caller (D2,
 * `SERVER_MAX_JSON_BODY_AUTH_BYTES`) and the structural walk caps its strings at
 * `SERVER_REQUEST_MAX_STRING_BYTES` (4 MiB) — so an inline file has a ceiling of
 * its own, {@link INLINE_IMAGE_MAX_BASE64_CHARS}, under both, with room for the
 * rest of the request (the assistant's history, the question).
 *
 * A larger file takes the MULTIPART door: a `multipart/form-data` POST to the API
 * path (`media/ingest/upload_endpoint.ts`), and the JSON request names what it
 * answered — `image_ref: {key_dir, tmp_name}` / `images: [{key_dir, tmp_name}]`
 * (`media/ingest/staged_image.ts`).
 *
 * THE REFUSAL IS TYPED AND NAMES THAT DOOR. {@link assertInlineFilesFit} runs at
 * the API parse door BEFORE the structural walk and the RQO schema, so an inline
 * picture between this ceiling and the body cap is `request.inline_file_too_large`
 * (naming the multipart upload) — never the string-budget or the schema's generic
 * refusal. Past the body cap nothing can be parsed, and `request.body_too_large`
 * names the same door. The handlers keep their own check (the same constants):
 * an in-process caller that never crossed the HTTP door is bounded too.
 *
 * Gate: test/unit/api_json_image_budget_native.test.ts.
 */

import { DedaloError } from '../errors/dedalo_error.ts';

/**
 * The longest inline image, in base64 chars (~2.2 MB decoded) — per image AND per
 * request (the assistant's attachments together). Sized so the largest accepted
 * inline request, with the assistant's whole history beside it, stays under the
 * 4 MiB string budget and the 8 MiB authenticated body cap at their catalog
 * defaults (the gate measures it).
 */
export const INLINE_IMAGE_MAX_BASE64_CHARS = 3_000_000;

/** Decoded bytes the inline ceiling allows (the `max_bytes` the refusal names). */
export const INLINE_IMAGE_MAX_BYTES = Math.floor((INLINE_IMAGE_MAX_BASE64_CHARS / 4) * 3);

/** The refusal of an inline file past what a JSON request may carry: names the multipart door. */
export function inlineFileTooLarge(key: string): DedaloError {
	return new DedaloError('request.inline_file_too_large', {
		publicMessage: `options.${key}: an inline file over ${INLINE_IMAGE_MAX_BASE64_CHARS} base64 chars does not travel inside a JSON request — upload it through the multipart upload (multipart/form-data POST to the API path, key_dir '${key === 'image' ? 'identify' : 'assistant'}') and send the {key_dir, tmp_name} it answers`,
		details: { max_bytes: INLINE_IMAGE_MAX_BYTES },
	});
}

/** Base64 chars carried inline by `options.image` (a string, possibly a data: URL). */
function singleImageChars(value: unknown): number {
	return typeof value === 'string' ? value.trim().length : 0;
}

/** Base64 chars carried inline by `options.images` (entries with `data_base64`). */
function attachmentChars(value: unknown): number {
	if (!Array.isArray(value)) return 0;
	let total = 0;
	for (const entry of value) {
		if (entry === null || typeof entry !== 'object') continue;
		const data = (entry as { data_base64?: unknown }).data_base64;
		if (typeof data === 'string') total += data.length;
	}
	return total;
}

/** The body's `options` object, or null for any other shape. */
function optionsBag(body: unknown): Record<string, unknown> | null {
	if (body === null || typeof body !== 'object') return null;
	const options = (body as { options?: unknown }).options;
	if (options === null || typeof options !== 'object' || Array.isArray(options)) return null;
	return options as Record<string, unknown>;
}

/**
 * Refuse, typed, a parsed API body whose inline files pass
 * {@link INLINE_IMAGE_MAX_BASE64_CHARS}. One linear look at two keys of `options`;
 * anything else (no options, another shape) is left to the walk and the schema.
 */
export function assertInlineFilesFit(body: unknown): void {
	const bag = optionsBag(body);
	if (bag === null) return;
	if (singleImageChars(bag.image) > INLINE_IMAGE_MAX_BASE64_CHARS) {
		throw inlineFileTooLarge('image');
	}
	if (attachmentChars(bag.images) > INLINE_IMAGE_MAX_BASE64_CHARS) {
		throw inlineFileTooLarge('images');
	}
}
