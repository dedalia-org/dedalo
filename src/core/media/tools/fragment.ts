/**
 * AV FRAGMENT CUT — the clip an oral-history index entry points at
 * (PHP dd_component_av_api::download_fragment → Ffmpeg::build_fragment :1200).
 *
 * Every AV index row in the thesaurus indexation grid carries two "Download
 * fragment" buttons — plain and watermarked. Both post `download_fragment` to
 * `dd_component_av_api`; unported, both were dead 400s ("Undefined or
 * unauthorized method"), which is a capability an archive USES: extracting the
 * exact segment a researcher's index entry describes, to cite or to hand over.
 *
 * The cut lands in a `fragments/` sub-folder of the quality directory, named for
 * the component locator plus the tag id (PHP's grammar, kept verbatim — the
 * client builds the download filename from the URL's last segment).
 *
 * TWO PASSES FOR THE WATERMARK, AND THAT IS DELIBERATE (PHP's shape, :1265-1276).
 * A watermarked clip must depict the SAME seconds as the unwatermarked one, or
 * the two buttons on one row hand a researcher two different excerpts. So the
 * watermark path cuts with a stream copy exactly as the plain path does — same
 * keyframe-snapped in-point — and only then re-encodes THAT clip to burn the
 * overlay in. A single-pass `-ss … -filter_complex` would be one process fewer
 * and would silently start somewhere else.
 *
 * The one modernization is the filtergraph's SOURCE: PHP inlined the watermark
 * PATH into a `movie=…` filter string, where a path holding `:` `'` `[` or `\`
 * corrupts the graph. Here it is a second INPUT (`-i`), which needs no escaping
 * at all and composites identically (`overlay` repeats a still input's last
 * frame for the whole clip). Same output, no parser in the middle.
 *
 * WHO CAN FETCH THE RESULT, and how the tree stays bounded — both follow from the
 * filename, so both are recorded here:
 *
 *  - The URL is served under the media root, where rule A of the generated access
 *    rules (`media/protection.ts`) admits a logged-in Dédalo user by cookie. That
 *    is who clicked. Rule B (the anonymous public path) keys on the LAST TWO
 *    underscore tokens of a filename as `{section_tipo}_{section_id}` and then
 *    requires a `.publication/pub/<tipo>_<id>` marker; on a fragment those two
 *    tokens are `{section_id}_{tag_id}`, both numeric — TAG_ID is digits and
 *    fragmentFileName refuses a name stemRecord parses (RCZ-033: the earlier
 *    `[A-Za-z0-9_-]` tag let `test3_1` name a published record) — and no tipo is
 *    numeric, so no marker can ever exist for one and a fragment is never
 *    anonymously reachable, whatever quality folder it sits in.
 *  - The name is a pure function of (component, record, tag), so re-cutting the
 *    same index entry REPLACES its fragment.
 *
 * WHAT A CUT IS, AND HOW MUCH THE FOLDER HOLDS (RCX-099 → RCZ-123, owner ruling
 * 2026-12-17). The tag id used to be the caller's (any number) and the seconds were
 * the caller's too, so a level-1 reader could cut any span under any number of names
 * — the folder's count bound let it hold 64 full-length copies per bucket. Now:
 *
 *  - THE SPAN IS THE RECORD'S (B): the tag id is resolved against the index of the
 *    AV's transcription (fragment_tag.ts) and the in/out seconds are that tag's —
 *    the request's `tc_in_secs` / `tc_out_secs` are not read. A tag the record does
 *    not hold is refused. So the distinct names are the record's index entries, and
 *    each cut is the excerpt its index row shows (still clamped to the source's
 *    probed length, and cut from a SERVED tier, never a master).
 *  - THE FOLDER IS A BYTE BUDGET (A): after each cut the oldest fragments go until
 *    the folder holds at most `DEDALO_AV_FRAGMENT_CACHE_BYTES` (default 2 GiB) and at
 *    most FRAGMENT_FOLDER_MAX files; the fragment just cut is always kept. A fragment
 *    is a derivative, re-cut on its next download, so the No-hard-delete law does
 *    not cover it.
 */

/** How many fragments one quality bucket's `fragments/` keeps (the newest win). */
export const FRAGMENT_FOLDER_MAX = 64;

import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../../../config/config.ts';
import { assertValidQuality, type MediaTypeSpec } from '../../concepts/media.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { secondsToTc } from '../../resolve/tr_marks.ts';
import { isTempSiblingName, withTempSibling, writeAtomically } from '../atomic.ts';
import { withAvSlot } from '../engine/admission.ts';
import {
	buildFragmentArgv,
	hasVideoStream,
	probeFormat,
	producerSpawnOptions,
} from '../engine/ffmpeg.ts';
import { assertSpawnOk, runBinary } from '../engine/spawn.ts';
import { stillSameFile } from '../file_fingerprint.ts';
import {
	assertInsideMediaRoot,
	buildMediaIdentifier,
	buildMediaLocation,
	type MediaIdentity,
	type MediaPathOptions,
	requireMediaRoot,
	stemRecord,
} from '../path.ts';
import { type IndexTagSpan, resolveIndexTagSpan } from './fragment_tag.ts';

/**
 * A tag id reaches the FILESYSTEM as part of a filename, so it is validated, never
 * sanitized. It is the index tag's own `tag_id` — DIGITS (RCZ-033). The grammar
 * was `[A-Za-z0-9_-]{1,64}`, and the media-protection grammar reads a filename's
 * last two `_` tokens as `{section_tipo}_{section_id}`: a tag `test3_1` named
 * `fragment_…_test3_1.mp4`, which Rule B served to ANYONE once test3/1 was
 * published — a level-1 reader could make an unpublished record's AV public. With
 * digits the last two tokens are `{section_id}_{tag_id}`, never a tipo, and
 * fragmentFileName proves it on the name (stemRecord) as well.
 */
const TAG_ID = /^[0-9]{1,18}$/;

/**
 * The watermark still (PHP `DEDALO_AV_WATERMARK_FILE`, sample.config.php:454:
 * `DEDALO_MEDIA_PATH .'/'. DEDALO_AV_FOLDER .'/watermark/watermark.png'`).
 *
 * DERIVED, not a config key — it is derived in PHP too, and adding an env key for
 * a path that has exactly one legal value would be a new way for an install to be
 * wrong. It is confined to the media root like every other media path.
 */
export function watermarkFilePath(mediaRoot?: string): string {
	const root = requireMediaRoot(mediaRoot);
	const folder = config.media.av.folder.replace(/^\//, '');
	return assertInsideMediaRoot(join(root, folder, 'watermark', 'watermark.png'), root);
}

/**
 * What a cut file's CONTENT depends on beyond the identity and the tag: the span it
 * was cut to (it follows the caller's data lang and readable transcriptions —
 * RCZ-123) and whether it carries the watermark.
 */
export interface FragmentCut {
	readonly tcInSeconds: number;
	readonly tcOutSeconds: number;
	readonly watermark: boolean;
}

/**
 * `fragment_<tipo>_<section_tipo>_<section_id>[_<lang>]_<tag_id>[_<in ms>-<out ms>[_wm]].<ext>`
 * — PHP's `implode('_', ['fragment', tipo, section_tipo, section_id, tag_id])` plus
 * the component's own identifier rules, so a translatable component's fragments do
 * not collide across langs (the identifier already carries the lang suffix).
 * Concurrent requests for different tags of one record never share a name, and
 * with `cut` (every real cut — review of 74bf4ef1ea) two cuts of different content
 * (another span, watermarked or not) never share one either: one caller can never
 * be handed the other's file.
 */
export function fragmentFileName(
	identity: MediaIdentity,
	tagId: string,
	extension: string,
	cut?: FragmentCut,
): string {
	if (!TAG_ID.test(tagId)) {
		throw new DedaloError('media.invalid_identifier', {
			message: `download_fragment: invalid tag_id '${tagId}' — it is an index tag number (digits only, RCZ-033)`,
			publicMessage: 'download_fragment: invalid tag_id — it is an index tag number (digits only)',
		});
	}
	const cleanExtension = String(extension).replace(/^\./, '');
	if (!/^[A-Za-z0-9]+$/.test(cleanExtension)) {
		throw new DedaloError('media.invalid_extension', {
			message: `download_fragment: invalid extension '${extension}'`,
		});
	}
	const stem = `fragment_${buildMediaIdentifier(identity)}_${tagId}${cut === undefined ? '' : cutSuffix(cut)}`;
	// THE CLASS AT THE NAME (RCZ-033): a fragment never parses to a record under the
	// media-protection grammar, so no publication marker can ever serve it anonymously.
	if (stemRecord(stem) !== null) {
		throw new DedaloError('media.invalid_identifier', {
			message: `download_fragment: '${stem}' would parse to a record under the media-protection grammar`,
			publicMessage: 'download_fragment: invalid tag_id',
		});
	}
	return `${stem}.${cleanExtension}`;
}

/** `_<in ms>-<out ms>[_wm]`: digits, one hyphen, the fixed watermark mark. */
function cutSuffix(cut: FragmentCut): string {
	const ms = (seconds: number): string => String(Math.max(0, Math.round(seconds * 1000)));
	return `_${ms(cut.tcInSeconds)}-${ms(cut.tcOutSeconds)}${cut.watermark ? '_wm' : ''}`;
}

/** Where a fragment lives: `<quality dir>/fragments/<fragment file name>`. */
export function fragmentLocation(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	quality: string,
	tagId: string,
	extension: string,
	pathOpts: MediaPathOptions,
	cut?: FragmentCut,
): { relativePath: string; absolutePath: string } {
	const tier = buildMediaLocation(spec, identity, quality, extension, pathOpts);
	const relativePath = `${tier.relativeDir}/fragments/${fragmentFileName(identity, tagId, extension, cut)}`;
	const root = requireMediaRoot(pathOpts.mediaRoot);
	return {
		relativePath,
		absolutePath: assertInsideMediaRoot(`${root}${relativePath}`, root),
	};
}

/**
 * Burn the watermark into an already-cut clip (PHP :1273, the second command).
 * The still is a second input and the overlay sits 10px in from the top-right,
 * which is the position the archive's watermark has always occupied.
 */
export function buildFragmentWatermarkArgv(
	cutSource: string,
	watermarkFile: string,
	target: string,
): string[] {
	return [
		config.media.binaries.ffmpeg,
		'-i',
		cutSource,
		'-i',
		watermarkFile,
		'-filter_complex',
		'[0:v][1:v]overlay=main_w-overlay_w-10:10',
		'-y',
		target,
	];
}

export interface FragmentRequest {
	spec: MediaTypeSpec;
	identity: MediaIdentity;
	pathOpts: MediaPathOptions;
	/** Quality tier to cut FROM (PHP options.quality). */
	quality: string;
	/**
	 * The index entry's tag id — resolved against the record's AV transcription
	 * index for the span (fragment_tag.ts), and part of the fragment filename.
	 */
	tagId: string;
	/** The request's data lang — the grid's lang choice starts from it. */
	lang: string;
	/** May the caller read a transcription of this record (fragment_tag.ts IndexTagTarget.canRead)? */
	canReadTranscription: (textTipo: string) => Promise<boolean>;
	watermark: boolean;
	/** Source container extension; defaults to the type's normalized one. */
	extension?: string | null;
}

export interface FragmentOutcome {
	/** The public URL the client downloads (PHP `$response->result`). */
	url: string;
	/** Media-root-relative path, leading slash. */
	relativePath: string;
	absolutePath: string;
}

/**
 * Cut the fragment and return its URL. Throws — with the reason — on every
 * refusal: an unknown quality, a missing source, a non-positive duration, a
 * missing watermark still, or an ffmpeg run that did not succeed. The handler
 * turns that into the refusal envelope; nothing here reports a URL for a file
 * that is not on disk.
 */
export async function buildAvFragment(request: FragmentRequest): Promise<FragmentOutcome> {
	const { spec, identity, pathOpts, tagId, watermark } = request;
	if (spec.model !== 'component_av') {
		throw new DedaloError('media.unsupported_operation', {
			message: 'download_fragment: only supported for component_av',
			publicMessage: 'download_fragment: only supported for component_av',
		});
	}
	const quality = servedQuality(spec, request.quality);
	const extension = request.extension ?? spec.defaultExtension;
	const source = buildMediaLocation(spec, identity, quality, extension, pathOpts).absolutePath;
	if (!existsSync(source)) {
		throw new DedaloError('media.file_not_found', {
			message: `download_fragment: no '${quality}' file for ${buildMediaIdentifier(identity)} to cut from`,
			publicMessage: `download_fragment: no '${quality}' file to cut from`,
		});
	}

	const sourceIsStill = stillSameFile(source);

	// The tag's grammar before any read (it becomes a file name — RCZ-033).
	fragmentLocation(spec, identity, quality, tagId, extension, pathOpts);

	const watermarkFile = watermark ? await watermarkFor(source, pathOpts.mediaRoot) : null;

	// THE SPAN IS THE RECORD'S (RCZ-123 B): the tag's own seconds, never the caller's.
	const span = await resolveIndexTagSpan({
		sectionTipo: identity.sectionTipo,
		sectionId: identity.sectionId,
		avTipo: identity.componentTipo,
		tagId,
		lang: request.lang,
		canRead: request.canReadTranscription,
	});
	const tcIn = assertedRange(span);
	// The IN-POINT goes to ffmpeg as an HH:MM:SS.mmm timecode (PHP
	// OptimizeTC::seg2tc — the same grammar the tr marks the grid reads use); the
	// DURATION goes as plain seconds, which is what `buildFragmentArgv` (the ported
	// recipe, engine/ffmpeg.ts) emits and which ffmpeg's `-t` accepts identically.
	const startTc = secondsToTc(tcIn);
	// CLAMPED to the source (RCX-099): the cut ends at the file's end at most.
	const durationSeconds = (await clampedFragmentEnd(source, tcIn, span.tcOutSeconds)) - tcIn;
	// The file is named by its CONTENT: span (clamped) + watermark.
	const location = fragmentLocation(spec, identity, quality, tagId, extension, pathOpts, {
		tcInSeconds: tcIn,
		tcOutSeconds: tcIn + durationSeconds,
		watermark: watermarkFile !== null,
	});
	await writeAtomically(
		location.absolutePath,
		async (temp) => {
			if (watermarkFile === null) {
				await runFfmpeg(
					buildFragmentArgv(source, temp, startTc, durationSeconds),
					`download_fragment cut of ${buildMediaIdentifier(identity)}`,
				);
				return;
			}
			// Pass 1 into an intermediate that never survives the call, pass 2 into the
			// staged final. Both scratch names come from the atomic writer.
			await withTempSibling(location.absolutePath, `.${extension}`, async (cut) => {
				await runFfmpeg(
					buildFragmentArgv(source, cut, startTc, durationSeconds),
					`download_fragment cut of ${buildMediaIdentifier(identity)}`,
				);
				await runFfmpeg(
					buildFragmentWatermarkArgv(cut, watermarkFile, temp),
					`download_fragment watermark of ${buildMediaIdentifier(identity)}`,
				);
			});
		},
		() => assertSourceStands(sourceIsStill, identity),
	);

	pruneFragmentFolder(dirname(location.absolutePath), location.absolutePath);
	return {
		url: `${config.media.webBase}${location.relativePath}`,
		relativePath: location.relativePath,
		absolutePath: location.absolutePath,
	};
}

/**
 * The recording a clip was cut from still stands, asked in the clip's last step (RDA-730):
 * a cut takes minutes, and a delete or a new original meanwhile has already dropped this
 * recording's clips (file_ops.ts dropFragments) — one published after it stayed playable.
 */
function assertSourceStands(isStill: () => boolean, identity: MediaIdentity): void {
	if (isStill()) return;
	throw new DedaloError('media.file_not_found', {
		message: `download_fragment: the recording of ${buildMediaIdentifier(identity)} was replaced or removed during the cut`,
		publicMessage:
			'download_fragment: the recording was replaced or removed while the fragment was being cut — try again',
	});
}

/**
 * The still to burn into a cut of `source`, or a refusal BEFORE any cut. PHP fails the
 * whole request rather than quietly shipping an unwatermarked clip, because the watermark
 * is an access-control expectation: whoever clicked the watermarked button is entitled to
 * a marked copy, not to a clean one. An audio-only recording has no picture to mark
 * (RDA-266): every try used to spend a cut and then fail with no reason.
 */
async function watermarkFor(source: string, mediaRoot?: string): Promise<string> {
	const watermarkFile = watermarkFilePath(mediaRoot);
	if (!existsSync(watermarkFile)) {
		throw new DedaloError('media.engine_unavailable', {
			message: `download_fragment: the watermark file is missing (${watermarkFile}) — a watermarked fragment cannot be produced, and an unmarked one is not a substitute`,
			coordinates: { watermark_file: watermarkFile },
		});
	}
	if (!(await hasVideoStream(source))) {
		const reason =
			'download_fragment: this recording has no picture, so a watermark cannot be put on it — download the fragment without the watermark';
		throw new DedaloError('media.unsupported_operation', {
			message: reason,
			publicMessage: reason,
		});
	}
	return watermarkFile;
}

/**
 * The tag's in-point, once its range is a real one. ffmpeg accepts a zero or
 * negative `-t` by producing an empty (or whole-file) output, which would then be
 * published as a fragment — a download that is not the excerpt it claims; an index
 * tag whose time codes are missing or out of order is refused before any spawn.
 */
function assertedRange(span: IndexTagSpan): number {
	const { tcInSeconds: tcIn, tcOutSeconds: tcOut } = span;
	if (!Number.isFinite(tcIn) || !Number.isFinite(tcOut) || tcIn < 0 || !(tcOut - tcIn > 0)) {
		const reason = `download_fragment: the index tag spans ${String(tcIn)}s to ${String(tcOut)}s — no time to cut (check the transcription's time codes around the tag)`;
		throw new DedaloError('media.invalid_timecode', { message: reason, publicMessage: reason });
	}
	return tcIn;
}

/**
 * The quality to cut from: a valid tier that is SERVED, never a master (RCX-099) —
 * a level-1 reader would otherwise copy the archival file a fragment at a time.
 */
function servedQuality(spec: MediaTypeSpec, requested: string): string {
	const quality = assertValidQuality(spec, requested);
	if (spec.masterQualities.includes(quality)) {
		const reason = `download_fragment: '${quality}' is a master tier — a fragment is cut from a served tier`;
		throw new DedaloError('media.invalid_quality', { message: reason, publicMessage: reason });
	}
	return quality;
}

/**
 * The cut's end: `tcOut`, clamped to the source's probed length. An in-point at
 * or past the end is refused (there is nothing to cut). A source whose length
 * cannot be probed is refused too — an unbounded request is exactly what the
 * clamp exists to stop.
 */
async function clampedFragmentEnd(source: string, tcIn: number, tcOut: number): Promise<number> {
	const probed = (await probeFormat(source)) as { format?: { duration?: unknown } } | null;
	const length = Number(probed?.format?.duration);
	if (!Number.isFinite(length) || length <= 0) {
		throw new DedaloError('media.invalid_timecode', {
			message: `download_fragment: the source length of ${source} could not be probed`,
			publicMessage: 'download_fragment: the source length could not be probed',
		});
	}
	if (tcIn >= length) {
		const reason = `download_fragment: tc_in_secs ${String(tcIn)} is past the end of the source (${String(length)}s)`;
		throw new DedaloError('media.invalid_timecode', { message: reason, publicMessage: reason });
	}
	return Math.min(tcOut, length);
}

/**
 * Keep `fragments/` a bounded cache (RCZ-123 A): newest first, a fragment stays
 * while the folder's bytes stay within `budgetBytes` (DEDALO_AV_FRAGMENT_CACHE_BYTES)
 * and its files within FRAGMENT_FOLDER_MAX; `keep`, the one just cut, always stays
 * and counts first. Best-effort — a race with another cut or an unreadable entry
 * never fails the download that triggered it.
 */
export function pruneFragmentFolder(
	dir: string,
	keep: string,
	budgetBytes: number = config.media.fragmentCacheBytes,
): number {
	const entries = fragmentEntries(dir, keep);
	if (entries === null) return 0;
	entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
	let held = sizeOf(keep);
	let kept = 1;
	let removed = 0;
	for (const entry of entries) {
		if (!entry.debris && kept < FRAGMENT_FOLDER_MAX && held + entry.size <= budgetBytes) {
			held += entry.size;
			kept += 1;
		} else {
			removed += removeFragment(entry.path);
		}
	}
	return removed;
}

/**
 * How old an atomic-writer temp (`….tmp.<pid>.<uuid>.<ext>`, atomic.ts tempSibling)
 * must be before the prune treats it as a crashed cut's debris. A younger one is
 * ANOTHER cut in progress — the watermark pass's intermediate or the final temp —
 * and is never evicted under it (review of 1fc61a2df7). A day is far past any cut.
 */
export const FRAGMENT_TEMP_DEBRIS_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * The folder's fragments other than `keep`, with mtime and size; null when
 * unreadable. A fresh temp (a cut in progress) is left out; a stale one is
 * `debris`, always evicted.
 */
function fragmentEntries(
	dir: string,
	keep: string,
	now: number = Date.now(),
): { path: string; mtimeMs: number; size: number; debris: boolean }[] | null {
	try {
		return readdirSync(dir)
			.filter((name) => name.startsWith('fragment_'))
			.map((name) => ({ name, path: join(dir, name) }))
			.filter(({ path }) => path !== keep)
			.map(({ name, path }) => ({ temp: isTempSiblingName(name), path, info: statSync(path) }))
			.filter(({ temp, info }) => !temp || now - info.mtimeMs >= FRAGMENT_TEMP_DEBRIS_AGE_MS)
			.map(({ temp, path, info }) => ({
				path,
				mtimeMs: info.mtimeMs,
				size: info.size,
				debris: temp,
			}));
	} catch {
		return null;
	}
}

/** The size of the file just cut (0 when it raced away). */
function sizeOf(path: string): number {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}

/** Unlink one evicted fragment. 1 = removed. */
function removeFragment(path: string): number {
	try {
		unlinkSync(path);
		return 1;
	} catch {
		return 0; // gone already — another cut pruned it
	}
}

/**
 * The one spawn in this module. It carries the producer policy (the inactivity
 * cap — an hour-long interview's clip is legitimately slow, a wedged ffmpeg is
 * not) and CONSULTS the outcome through `assertSpawnOk`: a command killed by a
 * signal reads as "exit 137" and would otherwise publish a truncated clip as a
 * finished download.
 */
async function runFfmpeg(argv: readonly string[], context: string): Promise<void> {
	// ADMITTED like every other ffmpeg (audit MEDIA-01, the ffmpeg half). The
	// fragment cutter is the clearest case: `download_fragment` is a level-1 READ
	// action awaited INLINE on the request, its client waits an hour by contract,
	// and with `watermark:true` it runs a SECOND full re-encode — so K readers
	// pressing the button were K unbounded transcodes, in no job lane at all.
	const result = await withAvSlot('ffmpeg fragment', (signal) =>
		runBinary(
			[argv[0] as string, '-progress', 'pipe:1', ...argv.slice(1)],
			producerSpawnOptions({ signal }),
		),
	);
	assertSpawnOk(result, context);
}
