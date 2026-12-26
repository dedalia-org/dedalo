/**
 * Transcription LOCAL half (PHP tool_transcription::create/delete_transcribable_
 * audio_file). Produces the `audio_tr` derivative — a 16 kHz mono WAV extracted
 * from the AV original — that the browser-side Whisper worker fetches and
 * transcribes. The remote-ASR path (automatic_transcription) is R4.
 *
 * `audio_tr` is a throwaway derivative: create is idempotent (reuse if present),
 * delete is a HARD unlink (not soft-delete, not time-machine tracked) — matching
 * PHP, which unlink()s the file directly.
 */

import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import type { MediaTypeSpec } from '../../concepts/media.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { withAvComponentClaim } from '../av_component_claim.ts';
import { extractAudio } from '../engine/ffmpeg.ts';
import { dropTranscribableAudio, transcribableAudioLocation } from '../file_ops.ts';
import { ensureMediaDir } from '../mounted_tree.ts';
import {
	buildMediaLocation,
	type MediaIdentity,
	type MediaLocation,
	type MediaPathOptions,
} from '../path.ts';
import { resolveMasterSource } from '../processing.ts';

export { transcribableAudioLocation };

/** The one "there is nothing to extract audio from" refusal, shared by both entry points. */
function avOriginalMissing(): DedaloError {
	return new DedaloError('media.file_not_found', {
		message: 'AV original file not found',
		publicMessage: 'AV original file not found',
	});
}

/**
 * Ensure the audio_tr WAV exists (build from the AV original if missing) and
 * return its relative media path. PHP: build_version('audio_tr', async=false)
 * then re-check quality_file_exist. Throws when the original is missing or the
 * extraction produced no file.
 */
export async function ensureTranscribableAudio(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
): Promise<string> {
	if (spec.model !== 'component_av') {
		throw new DedaloError('media.unsupported_operation', {
			message: 'transcribable audio requires a component_av source',
			publicMessage: 'transcribable audio requires a component_av source',
		});
	}
	const location = transcribableAudioLocation(spec, identity, pathOpts);
	if (existsSync(location.absolutePath)) return location.relativePath;

	await extractFromOriginal(spec, identity, pathOpts, 'audio_tr', location);
	return location.relativePath;
}

/**
 * Ensure the standard `audio` quality exists (build from the AV original if
 * missing) and return its relative path. Used by the remote ASR submit (the
 * transcriber fetches this URL). PHP: quality_file_exist('audio') → build_version.
 */
export async function ensureAudioQuality(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
): Promise<string> {
	if (spec.model !== 'component_av')
		throw new DedaloError('media.unsupported_operation', {
			message: 'audio quality requires a component_av source',
			publicMessage: 'audio quality requires a component_av source',
		});
	const location = buildMediaLocation(spec, identity, 'audio', spec.defaultExtension, pathOpts);
	if (existsSync(location.absolutePath)) return location.relativePath;
	await extractFromOriginal(spec, identity, pathOpts, 'audio', location);
	return location.relativePath;
}

/**
 * Extract one audio tier from the CURRENT original, holding the component (RDA-082): an
 * upload or its transcode running now is replacing that original, or writing this very
 * tier, so the answer is `media.build_running` — never the audio of the recording being
 * replaced, which would then stand as the new one's. A file already there needs no claim:
 * the ingest drops the previous original's tiers in the step that moves it away.
 */
async function extractFromOriginal(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
	tier: 'audio' | 'audio_tr',
	location: MediaLocation,
): Promise<void> {
	await withAvComponentClaim(spec, identity, tier, async () => {
		const source = resolveMasterSource(spec, identity, pathOpts);
		if (source === null) throw avOriginalMissing();
		ensureMediaDir(dirname(location.absolutePath), { mode: 0o775 });
		await extractAudio(source, location.absolutePath, tier);
		if (!existsSync(location.absolutePath)) throw new Error(`${tier} quality could not be created`);
	});
}

/**
 * Hard-delete the audio_tr WAV. Returns true when a file was removed, false when
 * it was already absent (both are success — PHP returns result:true either way).
 */
export function deleteTranscribableAudio(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
): boolean {
	return dropTranscribableAudio(spec, identity, pathOpts);
}
