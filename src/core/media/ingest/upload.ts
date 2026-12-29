/**
 * UPLOAD RECEIVER — multipart/chunked upload staging (PHP dd_utils_api::upload
 * :925 + join_chunked_files_uploaded :1379).
 *
 * Parses the vendored client's multipart form (Content-Range / X-File-Name /
 * fields key_dir,file_name,chunked,start,end,chunk_index,total_chunks,upload_id,
 * file_to_upload), sniffs the MAGIC BYTES (never the client Content-Type),
 * cross-validates the extension, stages under the per-user upload tmp dir, and
 * on the final chunk joins + RE-VERIFIES the assembled file (SEC-066 +
 * verify_content.ts). Returns the staged tmp name once the upload is complete;
 * the caller then runs processUploadedFile to add_file + regenerate.
 *
 * Bun's native request.formData() parses the body — no third-party library.
 * Chunks are client-capped (~MB) so buffering one in memory is acceptable;
 * streaming multipart is ledgered as a later optimization.
 *
 * ── STAGED IDENTITY (WC-2026-08-03-chunked-upload-identity) ──────────────────
 * One logical upload has ONE identity, decided ONCE, and the FINAL staged name
 * is allocated ONCE at completion:
 *
 *   • every part of a transfer is written under `.up_<uploadId>/` inside the
 *     user's key_dir, so two transfers can never interleave their parts;
 *   • `uploadId` is the client's `upload_id` field when present (validated, NOT
 *     sanitized — a malformed one is refused), else a value DERIVED from the raw
 *     client file name + chunk count, which is stable across the chunks of one
 *     transfer without any client coordination;
 *   • the final name is claimed at completion with an atomic `link` and a
 *     `-1`, `-2`, … ladder, so two files whose names sanitize to the same thing
 *     (`María.jpg` and `Mar#a.jpg` → `Mar_a.jpg`) get two distinct staged files
 *     instead of one overwriting the other.
 *
 * Why not allocate per chunk: chunks arrive concurrently with no defined first
 * arrival, so an allocator that ran per chunk would scatter one transfer's parts
 * across several identities. Uniqueness has to be decided once, up front (the
 * id) or once, at the end (the name) — never in between.
 *
 * ── A REFUSED TRANSFER IS QUARANTINED, NEVER DELETED ─────────────────────────
 * Nothing on this path may destroy a completed transfer. A failed content
 * verification parks the assembled bytes in the transfer's own artifact dir with
 * a `rejected.json` marker (quarantineAssembled / listQuarantinedUploads); an
 * interrupted assembly keeps every part until the join reaches a durable outcome
 * (ASSEMBLY_STALE_MS recovery). Both release through the mechanisms that already
 * existed — the 24 h age sweep and the explicit cancel — so nothing new leaks,
 * and a curator's forty-hour upload is never destroyed by a heuristic verdict.
 */

import {
	closeSync,
	copyFileSync,
	existsSync,
	linkSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmdirSync,
	rmSync,
	type Stats,
	statSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { resolve, sep } from 'node:path';
import { config } from '../../../config/config.ts';
import { trimChars } from '../../../config/linear_text.ts';
import { readString } from '../../../config/readers.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { writeAllSync } from '../../files/durable.ts';
import { MEDIA_DIR_MODE } from '../../install/media_tree.ts';
import { sniffAndValidate } from '../engine/mime.ts';
import { verifyFileContent } from '../engine/verify_content.ts';
import { assertMediaMounted, ensureMediaDir } from '../mounted_tree.ts';
import { requireMediaRoot } from '../path.ts';
import { MEDIA_FILENAME_GRAMMAR } from '../protection.ts';
import { wireReason } from '../wire_line.ts';
import { sanitizeSegment, stagingDir } from './add_file.ts';
import { forgetStagedDisplayName, recordStagedDisplayName } from './staged_name_record.ts';
import {
	REFERENCE_IMAGE_KEY_DIRS,
	stampReferenceImage,
	sweepReferenceImagesAsync,
	sweepStagedOrphansAsync,
	UPLOAD_DIR_PREFIX,
	uploadArtifactDir,
} from './staging_gc.ts';
import {
	admitAssembly,
	admitStagingIntake,
	isFinishedTransfer,
	JOINED_RECORD,
	prepareStagingLedger,
	type StagingIntake,
} from './staging_quota.ts';

/** The parsed upload request fields. */
export interface ParsedUpload {
	keyDir: string;
	fileName: string;
	chunked: boolean;
	chunkIndex: number;
	totalChunks: number;
	blob: Uint8Array;
	/**
	 * Client-supplied per-transfer identity (`upload_id` form field). UNTRUSTED:
	 * validated against UPLOAD_ID_PATTERN and refused when it does not match —
	 * never sanitized into something else, because silently rewriting an identity
	 * is exactly how two transfers end up sharing one. null = not sent (the
	 * receiver then derives one; see resolveUploadId).
	 */
	uploadId: string | null;
	/**
	 * SEC-008 form-field CSRF twin. Both upload clients send the token in the
	 * `X-Dedalo-Csrf-Token` header AND as a `csrf_token` field; the field is the
	 * documented fallback for when an intermediary strips the custom header.
	 * The caller (handleMediaUpload) decides — parsing never authorises.
	 */
	csrfToken: string | null;
}

/** The result of receiving one chunk / a single-shot upload. */
export interface UploadReceiveResult {
	/** True when the whole file is staged and ready for add_file. */
	complete: boolean;
	/**
	 * The staged temp file name. On a COMPLETED upload this is the final,
	 * collision-free name on disk; on an in-flight chunk it is the PROPOSAL the
	 * final name is derived from (the client only counts these).
	 */
	tmpName?: string;
	/**
	 * The HUMAN file name of this transfer ('María Piñón.jpg') — PHP's
	 * `file_data->name`, which the TS receiver dropped entirely.
	 *
	 * A DIFFERENT VALUE FROM `tmpName`, and deliberately so: `tmpName` is a
	 * filesystem segment and is sanitized to be safe as one, which is lossy and
	 * not injective. Persisting it as the record's `original_file_name` is how
	 * 'María Piñón.jpg' entered the archive as 'Mar_a_Pi_n.jpg'. Protecting the
	 * filesystem and recording provenance are two concerns and must not share one
	 * string.
	 */
	name?: string;
	/** The validated/declared extension. */
	extension?: string;
	/** Echoed back so the client can count chunk completion (chunked flow). */
	chunkIndex?: number;
	totalChunks?: number;
	/**
	 * The transfer identity. Echoed in `file_data` so it round-trips back on the
	 * join RQO (the client forwards the last chunk's `file_data` verbatim).
	 */
	uploadId?: string;
}

/**
 * The accepted shape of a client-supplied `upload_id`. Deliberately narrow: it
 * becomes a path segment, so it is an allowlist of URL-safe base64 characters
 * with a hard length bound (a `crypto.randomUUID()` is 36 chars and fits). A
 * traversal payload, a NUL, or a 4 KB id fails it and the upload is REFUSED.
 */
export const UPLOAD_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Ceiling on the chunk count/index a client may declare — a SANITY BOUND on an
 * integer field, and deliberately NOT the size policy.
 *
 * The size policy is `config.media.upload.maxSizeBytes` counted over the
 * ASSEMBLED BYTES (see assembledCap / the join's pre-check and running total).
 * Reading this constant as the ceiling on how much a chunked transfer may
 * deliver is exactly the mistake MEDIA-03 records: 100 000 parts each under the
 * per-request cap summed to an arbitrarily large file that nothing refused.
 */
const MAX_CHUNKS = 100_000;

/**
 * The ceiling on ONE TRANSFER'S ASSEMBLED SIZE.
 *
 * `override` exists for gates that must exercise the refusal without writing
 * gigabytes. It is a FUNCTION ARGUMENT and never a wire field: no API action may
 * pass a client-supplied value here, or the ceiling becomes caller-chosen.
 */
function assembledCap(override?: number): number {
	return typeof override === 'number' && Number.isFinite(override) && override > 0
		? override
		: config.media.upload.maxSizeBytes;
}

/** The ONE cumulative-size refusal, so its code and sentence cannot drift. */
function tooLarge(where: string, total: number, max: number, remedy: string): DedaloError {
	const sentence = `${where}: the upload exceeds the maximum allowed size — ${remedy}`;
	return new DedaloError('media.too_large', {
		message: sentence,
		publicMessage: sentence,
		coordinates: { size: total, max },
	});
}

/**
 * The two refusals the join raises from more than one place, each as ONE typed
 * throw so the code and the sentence cannot drift between their call sites.
 *
 * NOTE ON THE WIRE: the upload endpoint (upload_endpoint.ts `rejectedUpload`)
 * deliberately re-wraps everything this module throws as `media.upload_rejected`
 * — that shape is pinned by test/unit/media_upload_endpoint.test.ts and is not
 * changed here. The codes below are what the MCP media tool and the logs see.
 */
function noStagedParts(): DedaloError {
	return new DedaloError('media.file_not_found', {
		message: 'join: no staged parts for this upload',
		publicMessage: 'join: no staged parts for this upload',
	});
}

/**
 * `assembledBytes` is the running output's size: the client's poll loop reads a
 * changed value as progress (a live writer moves it constantly), so it waits as
 * long as the join works instead of a fixed total (upload_transport.js).
 */
function alreadyAssembling(
	assembledBytes: number,
	reason = 'join: this upload is already being assembled',
): DedaloError {
	return new DedaloError('media.upload_assembling', {
		message: reason,
		publicMessage: reason,
		details: { assembled_bytes: assembledBytes },
	});
}

/** Parse the multipart form into the upload fields. Throws on a malformed body. */
export async function parseUploadRequest(request: Request): Promise<ParsedUpload> {
	const form = await request.formData();
	// The blob part. `file_to_upload` is the name both Dédalo upload clients send;
	// `file` is Dropzone's stock default and is accepted as a fallback so a plain
	// Dropzone/blueimp configuration is not silently rejected (PHP read $_FILES
	// positionally and so accepted either).
	// `upload` is CKEditor's SimpleUploadAdapter field (rich-text image upload).
	const file = form.get('file_to_upload') ?? form.get('file') ?? form.get('upload');
	if (!(file instanceof Blob)) {
		throw new DedaloError('media.upload_rejected', {
			message: 'upload: missing file_to_upload',
			publicMessage: 'upload: missing file_to_upload',
		});
	}

	// File name resolution, most explicit source first:
	//   1. X-File-Name header  (service_upload, service_dropzone — URI-encoded)
	//   2. `file_name` field   (the same clients' header-stripped fallback)
	//   3. the multipart part's OWN filename (PHP's $_FILES['name'])
	// (3) matters because the extension is cross-checked against the sniffed
	// magic bytes: with no name at all the extension resolved to '' and every
	// upload died with "File signature (jpeg) does not match declared extension '.'".
	const fileNameHeader = request.headers.get('X-File-Name');
	const fileNameField = form.get('file_name');
	const partName = file instanceof File ? file.name : '';
	const rawFileName =
		typeof fileNameHeader === 'string' && fileNameHeader !== ''
			? fileNameHeader
			: typeof fileNameField === 'string' && fileNameField !== ''
				? fileNameField
				: partName;
	// Only the header is URI-encoded by contract, but the clients have historically
	// encoded the field too; decode defensively and fall back to the raw value when
	// the name contains a literal '%' that is not a valid escape.
	let fileName: string;
	try {
		fileName = decodeURIComponent(rawFileName);
	} catch {
		fileName = rawFileName;
	}
	// Server-side size enforcement (M6): reject a received part larger than the
	// configured cap (the value get_system_info advertises), rather than trusting
	// the client. The transport-layer maxRequestBodySize is the outer bound; this
	// enforces the ADVERTISED limit explicitly with a clean error.
	//
	// THIS BOUNDS ONE REQUEST, NOT ONE TRANSFER (MEDIA-03). A chunked upload is
	// N requests, so the whole-file ceiling the catalog advertises is counted
	// where the bytes accumulate: receiveUpload's running total per chunk and
	// joinChunkedUpload's pre-check + assembly total.
	if (file.size > config.media.upload.maxSizeBytes) {
		throw new DedaloError('media.too_large', {
			message: 'upload: file exceeds the maximum allowed size',
			publicMessage: 'upload: file exceeds the maximum allowed size',
			coordinates: { size: file.size, max: config.media.upload.maxSizeBytes },
		});
	}
	const blob = new Uint8Array(await file.arrayBuffer());
	const chunked = String(form.get('chunked') ?? 'false') === 'true';
	const csrfField = form.get('csrf_token');
	const uploadIdField = form.get('upload_id');
	return {
		// CKEditor cannot add form fields: its key_dir rides the upload URL's query.
		keyDir: String(form.get('key_dir') ?? new URL(request.url).searchParams.get('key_dir') ?? ''),
		fileName,
		chunked,
		chunkIndex: readCount(form.get('chunk_index'), 0, 'chunk_index'),
		totalChunks: readCount(form.get('total_chunks'), 1, 'total_chunks'),
		blob,
		uploadId: typeof uploadIdField === 'string' && uploadIdField !== '' ? uploadIdField : null,
		csrfToken: typeof csrfField === 'string' && csrfField !== '' ? csrfField : null,
	};
}

/**
 * A chunk counter from the form. `Number(…)` alone let a missing/garbage field
 * become NaN, which then became part of a file NAME (`NaN.part`) — a malformed
 * count must be refused, not coerced.
 */
function readCount(raw: FormDataEntryValue | null, fallback: number, label: string): number {
	if (raw === null || raw === '') return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 0 || value > MAX_CHUNKS) {
		// `label` is one of this module's own field names, never client text.
		throw new DedaloError('media.upload_rejected', {
			message: `upload: invalid ${label}`,
			publicMessage: `upload: invalid ${label}`,
		});
	}
	return value;
}

/** Extension from a file name (lowercased, no dot); '' when none. */
function extensionOf(fileName: string): string {
	const dot = fileName.lastIndexOf('.');
	return dot > 0 ? fileName.slice(dot + 1).toLowerCase() : '';
}

/**
 * The sanitized staged base name PROPOSED for a client file name.
 *
 * NOT AN IDENTITY. This transform is not injective — `María.jpg` and `Mar#a.jpg`
 * both land on `Mar_a.jpg` — which is why the final staged name is ALLOCATED
 * from this proposal (claimStagedName) instead of being it. Callers that need
 * the name on disk must use the server's `tmp_name`, never re-derive it.
 *
 * Still EXPORTED because the batch importers keep a legacy fallback for entries
 * with no forwarded `tmp_name` (see staged_files.ts resolveStagedName, which
 * refuses to guess when collision-suffixed candidates exist).
 */
export function stagedTmpName(fileName: string): string {
	const base = fileName.split('/').pop() ?? fileName;
	const cleaned = base.replace(/[^A-Za-z0-9_.-]/g, '_');
	if (cleaned === '') return 'upload.bin';
	// A leading dot would make the staged file invisible to listStagedFilesAsync (it
	// skips dotfiles) and could collide with the `.up_<id>` artifact dirs.
	return cleaned.startsWith('.') ? `_${cleaned}` : cleaned;
}

/**
 * The DISPLAY name of an upload: the client's own file name, defanged but NOT
 * transliterated. This is what the archive records as provenance, so it keeps
 * every character a curator actually typed — accents, spaces, CJK.
 *
 * What it removes is what makes a string dangerous as a VALUE, not as a path
 * segment: any directory prefix (both separator conventions — a Windows client
 * sends `C:\Users\…\María.jpg`), C0/C1 control characters and NUL (a stored
 * value that can rewrite a log line or truncate a C string), surrounding
 * whitespace, and anything past 255 characters. It never rewrites a character
 * into another one; if nothing survives, the transfer gets the neutral
 * 'upload.bin' rather than an empty provenance field.
 *
 * NOT `stagedTmpName`, which answers the different question "what may this be
 * called on disk" — see UploadReceiveResult.name.
 */
export function displayFileName(raw: string): string {
	const base = raw.split(/[\\/]/).pop() ?? raw;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping controls is the point
	const cleaned = base.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
	if (cleaned === '') return 'upload.bin';
	return cleaned.length > 255 ? cleaned.slice(0, 255) : cleaned;
}

/** Validate a client-supplied upload id. Refuses — never rewrites — a bad one. */
function assertUploadId(raw: string): string {
	if (!UPLOAD_ID_PATTERN.test(raw)) {
		throw new DedaloError('media.upload_rejected', {
			message: 'upload: invalid upload_id',
			publicMessage: 'upload: invalid upload_id',
		});
	}
	return raw;
}

/**
 * The identity of this transfer.
 *
 * With `upload_id` (the contract the clients are moving to) it is that value:
 * one transfer, one id, decided by the only party that knows which parts belong
 * together.
 *
 * WITHOUT it — every currently deployed client — it is DERIVED from the RAW
 * client file name plus the declared chunk count. That derivation is stable
 * across the chunks of one transfer (every chunk carries the same name and
 * count) and, unlike the staged-name transform, it distinguishes `María.jpg`
 * from `Mar#a.jpg`, because it hashes the raw name before any sanitizing. The
 * residue it cannot resolve is two transfers of the SAME raw name into the SAME
 * key_dir at the same time (two tabs, the same file): those still share an
 * identity, and the client-supplied `upload_id` is what closes it.
 */
function resolveUploadId(parsed: ParsedUpload): string {
	if (parsed.uploadId !== null) return assertUploadId(parsed.uploadId);
	const digest = new Bun.CryptoHasher('sha256')
		.update(`${parsed.keyDir}\0${parsed.fileName}\0${parsed.totalChunks}`)
		.digest('hex');
	return `d${digest.slice(0, 32)}`;
}

/** Split a staged base name into stem + extension suffix (`.jpg`, or ''). */
function splitStagedName(name: string): { stem: string; suffix: string } {
	const dot = name.lastIndexOf('.');
	return dot > 0
		? { stem: name.slice(0, dot), suffix: name.slice(dot) }
		: { stem: name, suffix: '' };
}

/**
 * errno values a filesystem WITHOUT hardlink support reports for `link(2)`.
 *
 * SMB/CIFS-backed media stores (common where the repository's images live on a
 * NAS), several FUSE mounts and some object-storage gateways answer `EPERM` or
 * `EOPNOTSUPP` for every link attempt. Since `claimStagedName` is the SINGLE
 * allocation chokepoint for every upload, an unhandled errno here means the
 * install cannot receive a file at all.
 *
 * `EXDEV` is deliberately NOT in this list: source and destination are in the
 * same staging dir by construction (`.up_<id>/assembled` → `<staging>/<name>`
 * under one `key_dir`), so a cross-device link is unreachable and pretending to
 * handle it would be an untested branch.
 */
export const NO_HARDLINK_ERRNOS: ReadonlySet<string> = new Set([
	'EPERM',
	'EOPNOTSUPP',
	'ENOTSUP',
	'ENOSYS',
]);

/**
 * Move a completed upload to its FINAL staged name, allocating a collision-free
 * one from `proposal`.
 *
 * `linkSync` is the allocator: it fails with EEXIST rather than overwriting, so
 * the claim is atomic against a concurrent upload racing for the same name, and
 * the name never exists as an empty placeholder that `list_uploaded_files` could
 * show as a restorable row. The source is unlinked once the claim holds.
 *
 * FALLBACK (2026-08-03): on a staging area with no hardlink support the claim is
 * made with an EXCLUSIVE CREATE instead — `open(…, 'wx')` reserves the name with
 * the same atomicity, and the assembled file is then `rename`d over our own
 * reservation. The only property lost is that the name exists as a zero-byte
 * placeholder for the microseconds between the two calls; a concurrent
 * `list_uploaded_files` in that window can see a 0-size row, which is strictly
 * better than the install being unable to accept uploads.
 *
 * The old receiver simply wrote over whatever was there — silent data loss for a
 * single-shot upload, and (once chunking is on for every file) silent CORRUPTION
 * for a chunked one, since the parts of two transfers interleaved under one name.
 */
function claimStagedName(dir: string, proposal: string, sourcePath: string, key = ''): string {
	// `key` sits between the discriminator and the extension, so a keyed name
	// keeps ending in `_<section_tipo>_<section_id>.<ext>` (MEDIA_FILENAME_GRAMMAR).
	const { stem, suffix } = splitStagedName(proposal);
	const candidates: string[] = [`${stem}${key}${suffix}`];
	for (let n = 1; n <= 999; n++) candidates.push(`${stem}-${n}${key}${suffix}`);
	// Last resort when a user really has a thousand same-named staged files: a
	// random discriminator, still inside the safe segment charset.
	for (let n = 0; n < 8; n++) {
		candidates.push(`${stem}-${randomHex()}${key}${suffix}`);
	}
	// Sticky: once link(2) is known unsupported here, every later candidate takes
	// the reservation path directly instead of paying a failing syscall each time.
	let hardlinks = true;
	for (const candidate of candidates) {
		const target = confine(dir, candidate);
		if (hardlinks) {
			try {
				linkSync(sourcePath, target);
				unlinkSync(sourcePath);
				return candidate;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code ?? '';
				if (code === 'EEXIST') continue;
				if (!NO_HARDLINK_ERRNOS.has(code)) throw error;
				hardlinks = false;
			}
		}
		try {
			closeSync(openSync(target, 'wx', 0o640));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
			throw error;
		}
		renameSync(sourcePath, target);
		return candidate;
	}
	throw new Error('upload: could not allocate a free staged file name');
}

/** Per-upload metadata written beside the parts, so the join needs no client state. */
interface UploadMeta {
	/** The staged base name PROPOSED by the chunk that created the upload dir. */
	proposal: string;
	/** The extension the parts were declared under. */
	extension: string;
	/**
	 * The HUMAN file name the chunks were sent under. Recorded HERE, by the server,
	 * rather than read off the join request: the client relays `file_data` from the
	 * last chunk and a name taken from that request could differ from the one the
	 * parts were actually uploaded as. Same reasoning as `proposal`.
	 */
	name: string;
	/**
	 * The RUNNING TOTAL of bytes staged for this transfer, so the per-chunk
	 * cumulative check is O(1) instead of re-stat'ing 100 000 parts per request.
	 *
	 * null = a transfer whose parts were written by an OLDER server (no total in
	 * its meta). That must not invalidate the meta — it would strand every
	 * in-flight upload across a deploy — so it degrades to "recount from stat
	 * once" (stagedBytes), never to "unknown, allow".
	 */
	received: number | null;
}

/** 8 random hex digits, always 8 (`Math.random().toString(16)` can give fewer, or none). */
function randomHex(): string {
	return crypto.randomUUID().slice(0, 8);
}

function writeUploadMeta(upDir: string, meta: UploadMeta): void {
	// Write-then-rename: two concurrent chunks of the same transfer write the
	// same bytes, and the reader (the join) can never see a half-written file.
	const temporary = resolve(upDir, `meta.${randomHex()}.tmp`);
	writeFileSync(temporary, JSON.stringify(meta), { mode: 0o640 });
	renameSync(temporary, resolve(upDir, 'meta.json'));
}

function readUploadMeta(upDir: string): UploadMeta | null {
	const path = resolve(upDir, 'meta.json');
	if (!existsSync(path)) return null;
	try {
		return normalizeUploadMeta(JSON.parse(readFileSync(path, 'utf8')) as Partial<UploadMeta>);
	} catch {
		return null;
	}
}

/**
 * The stored meta as this server understands it, or null when the record is not
 * one. Split out of readUploadMeta so each half is one idea: that one reads and
 * fails closed, this one decides what the bytes mean.
 */
function normalizeUploadMeta(parsed: Partial<UploadMeta>): UploadMeta | null {
	if (typeof parsed?.proposal !== 'string' || typeof parsed?.extension !== 'string') return null;
	return {
		proposal: sanitizeSegment(parsed.proposal),
		extension: parsed.extension,
		// A transfer whose parts were written by an OLDER server has no `name` in
		// its meta. That must not invalidate the meta (it would strand every
		// in-flight upload across a deploy), so it degrades to the proposal — the
		// same lossy value the engine used to record everywhere.
		name: typeof parsed.name === 'string' ? displayFileName(parsed.name) : parsed.proposal,
		received:
			typeof parsed.received === 'number' && Number.isFinite(parsed.received)
				? parsed.received
				: null,
	};
}

/**
 * The bytes this transfer has already staged. Trusts the meta's running total
 * when it has one; otherwise recounts the parts on disk ONCE (the degrade path
 * for a transfer that predates the total).
 */
function stagedBytes(upDir: string, meta: UploadMeta | null): number {
	if (meta !== null && meta.received !== null) return meta.received;
	return sumPartBytes(upDir);
}

/** The bytes of every `*.part` currently in `upDir` — the recount degrade path. */
function sumPartBytes(upDir: string): number {
	let entries: string[];
	try {
		entries = readdirSync(upDir);
	} catch {
		return 0;
	}
	let sum = 0;
	for (const entry of entries) {
		if (!entry.endsWith('.part')) continue;
		try {
			sum += statSync(resolve(upDir, entry)).size;
		} catch {
			// A part that vanished under us contributes nothing; the join's own
			// pre-check is the authority, this is the cheap early door.
		}
	}
	return sum;
}

/**
 * Receive one chunk (or a single-shot upload) for a user. Stages under the
 * per-user upload dir. `mediaRoot` overrides the configured root (scratch tests).
 *
 * IMPORTANT (client contract): the vendored client ALWAYS chunks when the
 * DEDALO_UPLOAD_SERVICE_CHUNK_FILES global is > 0 (even a small 1-chunk file),
 * counts responses by `file_data.chunk_index` / `file_data.total_chunks`, and
 * only AFTER all chunks arrive fires a separate `join_chunked_files_uploaded`
 * RQO. So a chunk POST here just STORES the part and echoes its index/total —
 * the join (assemble + SEC-066 re-verify) happens in joinChunkedUpload, not here.
 *
 * SIZE (MEDIA-03): the parse layer bounds ONE REQUEST; this bounds THE TRANSFER,
 * at receipt — which is where disk exhaustion actually happens, since the join
 * only runs after every byte is already on the disk. `maxSizeBytes` overrides
 * the configured ceiling for gates; it is a function argument, never a wire
 * field.
 */
export async function receiveUpload(
	parsed: ParsedUpload,
	userId: number,
	mediaRoot?: string,
	maxSizeBytes?: number,
): Promise<UploadReceiveResult> {
	// Identity BEFORE any filesystem effect: a refused upload_id must leave no
	// trace at all, not even an empty staging dir.
	const uploadId = resolveUploadId(parsed);
	const dir = stagingDir(userId, parsed.keyDir, mediaRoot);
	const upDir = uploadArtifactDir(userId, parsed.keyDir, uploadId, mediaRoot);
	// Asked HERE, not only where a directory is created: the staging folder may already
	// stand on an unmounted volume's mount point (mounted_tree.ts).
	assertMediaMounted(dir);
	// A ZERO-LENGTH PART carries nothing and only adds an entry (RCZ-031): refused.
	if (parsed.chunked && parsed.blob.length === 0) {
		throw new DedaloError('media.upload_rejected', {
			message: 'upload: an empty chunk was sent',
			publicMessage: 'upload: an empty chunk was sent',
		});
	}
	// SEC7-034: reject out-of-range chunk_index BEFORE running any staging sweep or ledger prep.
	if (parsed.chunked && parsed.chunkIndex >= parsed.totalChunks && parsed.totalChunks > 0) {
		throw new DedaloError('media.upload_rejected', {
			message: 'upload: chunk_index is outside the declared total_chunks',
			publicMessage: 'upload: chunk_index is outside the declared total_chunks',
		});
	}
	// SEC7-034: only sweep reference key_dirs asynchronously when uploading into one,
	// or lazily on quota refusal — never synchronously stall unrelated uploads.
	if (REFERENCE_IMAGE_KEY_DIRS.has(parsed.keyDir)) {
		await sweepReferenceImagesAsync(userId, mediaRoot);
	}
	await admitStagedIntake(parsed, upDir, userId, mediaRoot);
	// A receipt refused below (a sniff, the transfer cap) leaves the admitted intake
	// counted: an over-count, which never refuses (staging_quota.ts).
	return receiveAdmitted(parsed, { dir, upDir, uploadId }, maxSizeBytes);
}

/**
 * The staging ceilings, judged with the user's expired by-reference pictures out of the way:
 * they are swept only when the first judgement refuses (SEC7-034), and then the ceilings are
 * ALWAYS judged again — the parts of one upload arrive together, one of them sweeps, and what
 * it freed is freed for all (RDA-1619).
 */
async function admitStagedIntake(
	parsed: ParsedUpload,
	upDir: string,
	userId: number,
	mediaRoot?: string,
): Promise<void> {
	const refusal = async (): Promise<DedaloError | null> => {
		await prepareStagingLedger(userId, stagingIntakeOf(parsed, upDir), mediaRoot);
		return stagingRefusal(() =>
			admitStagingIntake(userId, stagingIntakeOf(parsed, upDir), mediaRoot),
		);
	};
	if ((await refusal()) === null) return;
	await sweepReferenceImagesAsync(userId, mediaRoot, Date.now(), true);
	const again = await refusal();
	if (again !== null) throw again;
}

/** The ceiling's refusal of `admit`, or null when it was admitted; any other error is thrown. */
function stagingRefusal(admit: () => void): DedaloError | null {
	try {
		admit();
		return null;
	} catch (error) {
		if (error instanceof DedaloError && error.code === 'media.upload_rejected') return error;
		throw error;
	}
}

/** Where this request's part lives inside its transfer dir. */
function chunkPartPath(upDir: string, parsed: Pick<ParsedUpload, 'chunkIndex'>): string {
	return resolve(upDir, `${parsed.chunkIndex}.part`);
}

/**
 * What one receipt would add to the user's staging totals (RCZ-031) — the upload
 * door's asynchronous half (prepareStagingLedger) and its synchronous half
 * (admitStagingIntake) judge the same intake. A resend of a part on disk adds no entry and only its size change.
 */
export function stagingIntakeOf(parsed: ParsedUpload, upDir: string): StagingIntake {
	if (!parsed.chunked) return { bytes: parsed.blob.length, entries: 1, transfers: 0 };
	const partPath = chunkPartPath(upDir, parsed);
	let replacing: number | null = null;
	try {
		replacing = statSync(partPath).size;
	} catch {
		// a new part
	}
	return {
		bytes: parsed.blob.length - (replacing ?? 0),
		entries: replacing === null ? 1 : 0,
		transfers: isOpenTransfer(upDir) ? 0 : 1,
	};
}

/**
 * Is `upDir` a transfer already counted as in flight? A FINISHED one is not (staging_quota.ts):
 * a part posted into it opens a transfer again. Its directory is listed only when it carries
 * the outcome record, so an ordinary part costs two stats.
 */
function isOpenTransfer(upDir: string): boolean {
	if (!existsSync(upDir)) return false;
	return !existsSync(resolve(upDir, JOINED_RECORD)) || !isFinishedTransfer(readdirSync(upDir));
}

/** The receipt once the staging ceilings admitted it (receiveUpload). */
function receiveAdmitted(
	parsed: ParsedUpload,
	at: { dir: string; upDir: string; uploadId: string },
	maxSizeBytes?: number,
): UploadReceiveResult {
	const { dir, upDir, uploadId } = at;
	const proposal = stagedTmpName(parsed.fileName);
	// TWO NAMES, TWO PURPOSES: `proposal` is the filesystem segment, `name` is the
	// provenance the record will carry (see UploadReceiveResult.name).
	const name = displayFileName(parsed.fileName);
	const extension = extensionOf(parsed.fileName);

	if (!parsed.chunked) {
		// Single-shot: sniff the bytes first (the cheapest rejection), then stage
		// through the SAME completion path a chunked upload takes, so both flows
		// verify identically and both allocate a collision-free name.
		sniffAndValidate(parsed.blob, extension);
		const keyDirIsOurs = ensureKeyDir(dir);
		ensureMediaDir(upDir, { mode: 0o700 });
		// PER-REQUEST scratch name, not a fixed 'whole': without a client-supplied
		// upload_id two concurrent single-shot POSTs of the SAME file name DERIVE the
		// same id, so they share this directory — and a fixed name would have let one
		// request's bytes be claimed under the other's staged name. A single-shot has
		// no cross-request rendezvous to preserve, so its payload is simply unique.
		const whole = resolve(upDir, `w${randomHex()}`);
		let staged = false;
		try {
			writeFileSync(whole, parsed.blob);
			verifyFileContent(whole, extension);
			const tmpName = claimStagedName(dir, proposal, whole);
			// DOOR 1 (single-shot). Persist the display name BESIDE the staged file:
			// the ingest runs in a LATER request and is handed only `tmp_name`, so a
			// name that lives only in this response is a name the archive never sees
			// (staged_name_record.ts). Keyed on the FINAL claimed name, not the
			// proposal — a collision-suffixed twin is a different file.
			recordStagedDisplayName(dir, tmpName, name);
			stampReferenceImage(dir, parsed.keyDir, tmpName);
			staged = true;
			return {
				complete: true,
				tmpName,
				name,
				extension,
				chunkIndex: 0,
				totalChunks: 1,
				uploadId,
			};
		} finally {
			// Drop OUR scratch file (a rejection leaves nothing staged), then the
			// directory itself only if it is empty.
			//
			// WHY NOT QUARANTINE HERE, unlike the chunked join: a single-shot upload
			// is ONE request, and the browser still holds the file it just posted, so
			// a 400 is fully recoverable by repeating it. The chunked case is not —
			// there the server holds the only assembled copy of a transfer that may
			// have taken hours — which is exactly why quarantine lives there and not
			// here. Retaining every rejected single-shot body would instead turn a
			// stream of refused uploads into a disk-exhaustion vector.
			//
			// The rmdir below is conditional: a concurrent single-shot sharing
			// the derived id may still be writing into it, and a recursive remove here
			// would delete its payload mid-flight.
			rmSync(whole, { force: true });
			try {
				rmdirSync(upDir);
			} catch {
				// ENOTEMPTY: another request is still using it; the age sweep is the
				// backstop if that request dies (staging_gc.ts).
			}
			// A key_dir THIS refused receipt created goes too (the structural verify
			// refused after the sniff passed). Harmless if another receipt is entering
			// it: ENOTEMPTY keeps it, and that receipt's recursive mkdir of its own
			// transfer dir re-creates it.
			if (keyDirIsOurs && !staged) {
				try {
					rmdirSync(dir);
				} catch {
					// ENOTEMPTY / vanished: not ours to remove any more
				}
			}
		}
	}

	return stageChunkPart(
		parsed,
		{ dir, upDir },
		{ proposal, name, extension, uploadId },
		maxSizeBytes,
	);
}

/**
 * The key_dir, created only once a receipt passed its checks (review of cb48ee3354):
 * a refused receipt into a fresh key_dir must leave no empty directory behind — the
 * staging ceilings count files, so empty key_dirs would escape every one of them.
 * A key_dir emptied later is collected by the background sweep (staging_gc.ts).
 * Returns whether THIS call created it.
 */
function ensureKeyDir(dir: string): boolean {
	if (existsSync(dir)) return false;
	ensureMediaDir(dir, { mode: 0o750 });
	return true;
}

/**
 * Store ONE chunk of a transfer inside its artifact dir, enforcing the
 * cumulative ceiling at receipt. Split out of receiveUpload so the single-shot
 * door and the chunk door are each one idea.
 */
function stageChunkPart(
	parsed: ParsedUpload,
	at: { dir: string; upDir: string },
	names: { proposal: string; name: string; extension: string; uploadId: string },
	maxSizeBytes?: number,
): UploadReceiveResult {
	const { proposal, name, extension, uploadId } = names;
	const { dir, upDir } = at;
	// Chunked: store the part inside THIS transfer's artifact dir. The client
	// drives the join once it has counted all chunks. Echo index/total so its
	// counter works, and the upload id so the join can find these parts.
	if (parsed.chunkIndex >= parsed.totalChunks && parsed.totalChunks > 0) {
		throw new DedaloError('media.upload_rejected', {
			message: 'upload: chunk_index is outside the declared total_chunks',
			publicMessage: 'upload: chunk_index is outside the declared total_chunks',
		});
	}
	ensureKeyDir(dir);
	ensureMediaDir(upDir, { mode: 0o700 });
	// CUMULATIVE CEILING AT RECEIPT (MEDIA-03). The per-request cap in
	// parseUploadRequest bounds one part; the documented ceiling is on the file,
	// so the transfer carries a running total and a part that would push it past
	// the cap is refused BEFORE it is written. A RESEND of a part already on disk
	// replaces it rather than adding to the total.
	//
	// Best effort by construction — two chunks of one transfer can race on
	// meta.json and lose an update — so it is the cheap early door, not the
	// authority. The join's pre-check and assembly total (which stat the parts
	// that actually exist) are what the ceiling is finally enforced by.
	const cap = assembledCap(maxSizeBytes);
	const partPath = chunkPartPath(upDir, parsed);
	let replacing = 0;
	try {
		replacing = statSync(partPath).size;
	} catch {
		// Not a resend: this part is new.
	}
	const total = stagedBytes(upDir, readUploadMeta(upDir)) - replacing + parsed.blob.length;
	if (total > cap) {
		// QUARANTINE, never destruction: the parts already staged are the only copy
		// of what the curator sent, so they stay and the transfer is marked refused
		// (the join then says 'already rejected', not 'missing chunks'). The 24 h
		// sweep and the explicit cancel release it, as for any other refusal here.
		writeRejectionMarker(upDir, {
			reason: `upload: the transfer exceeds the maximum allowed size (${total} > ${cap} bytes)`,
			rejected_at: new Date().toISOString(),
			proposal,
			extension,
			size: total - parsed.blob.length,
			parts_kept: true,
		});
		throw tooLarge(
			'upload',
			total,
			cap,
			'the parts already received are NOT deleted: this transfer is quarantined and can be released by cancelling it (delete_uploaded_file with upload_id), or is collected by the 24 h sweep',
		);
	}
	writeUploadMeta(upDir, { proposal, extension, name, received: total });
	writeFileSync(partPath, parsed.blob);
	return {
		complete: false,
		// The PROPOSAL, not the final name: the client uses it only to fill
		// files_chunked[] and to carry file_data into the join.
		tmpName: proposal,
		name,
		extension,
		chunkIndex: parsed.chunkIndex,
		totalChunks: parsed.totalChunks,
		uploadId,
	};
}

/** Arguments for a chunked join. An object because five of the six are load-bearing. */
export interface JoinChunkedUploadInput {
	keyDir: string;
	/** The client's staged-name proposal (`file_data.tmp_name`) — a LOCATOR HINT only. */
	tmpName: string;
	totalChunks: number;
	userId: number;
	/** `file_data.upload_id`, round-tripped from the chunk responses. */
	uploadId?: string | null;
	mediaRoot?: string;
	/**
	 * Override of the assembled-size ceiling, for gates that must exercise the
	 * refusal without writing gigabytes. NEVER wired to client input: the
	 * `join_chunked_files_uploaded` action does not read a cap off the RQO, or
	 * the ceiling would be whatever the caller says it is.
	 */
	maxSizeBytes?: number;
}

/**
 * Locate the artifact dir of the transfer being joined.
 *
 * With an `upload_id` this is exact. Without one (a client that does not yet
 * echo `file_data.upload_id` back), fall back to matching artifact dirs on the
 * recorded proposal AND the delivered part count — and REFUSE when more than one
 * matches. Picking one of several would be precisely the silent mis-join this
 * whole change exists to make impossible.
 */
function locateUploadDir(
	userId: number,
	keyDir: string,
	proposal: string,
	totalChunks: number,
	uploadId: string | null | undefined,
	mediaRoot?: string,
): string {
	if (typeof uploadId === 'string' && uploadId !== '') {
		const dir = uploadArtifactDir(userId, keyDir, assertUploadId(uploadId), mediaRoot);
		if (!existsSync(dir)) throw noStagedParts();
		return dir;
	}
	const stagingRoot = stagingDir(userId, keyDir, mediaRoot);
	if (!existsSync(stagingRoot)) throw noStagedParts();
	const matches: string[] = [];
	for (const entry of readdirSync(stagingRoot)) {
		if (!entry.startsWith(UPLOAD_DIR_PREFIX)) continue;
		const candidate = resolve(stagingRoot, entry);
		const meta = readUploadMeta(candidate);
		if (meta === null || meta.proposal !== proposal) continue;
		let complete = true;
		for (let i = 0; i < totalChunks; i++) {
			if (!existsSync(resolve(candidate, `${i}.part`))) {
				complete = false;
				break;
			}
		}
		if (complete) matches.push(candidate);
	}
	if (matches.length === 0) throw noStagedParts();
	if (matches.length > 1) {
		throw new DedaloError('media.upload_conflict', {
			message: 'join: several staged uploads match this file name — the client must send upload_id',
			publicMessage:
				'join: several staged uploads match this file name — the client must send upload_id',
		});
	}
	return matches[0] as string;
}

/**
 * How long an `assembled` output may sit untouched before a later join treats it
 * as the wreckage of an interrupted one and starts over.
 *
 * A LIVE assembly writes continuously — a 1 MiB window per iteration — so its
 * mtime advances constantly however large the file is; an output whose mtime has
 * not moved for ten minutes has no writer. The client keeps re-sending the join
 * while it runs, so without this recovery ONE interrupted join (a killed worker,
 * a full disk) blocked every subsequent attempt on that transfer until the 24 h
 * sweep — permanently, from the user's point of view. A RESTART is recognised at
 * once by the writer identity (writerIsGone); this age rule is the backstop for
 * every case that identity cannot prove: a writer that died inside this process,
 * another live process or host, or no identity at all.
 */
export const ASSEMBLY_STALE_MS = 10 * 60 * 1000;

/**
 * This process's identity as an assembly writer, recorded beside the output
 * (`assembled.owner`, `{host, pid, writer}`) when the output is claimed.
 * Immutable for the life of the process.
 */
const ASSEMBLY_WRITER = crypto.randomUUID();

/**
 * True only when the recorded writer is PROVABLY dead, so its output can be
 * recovered at once instead of after ASSEMBLY_STALE_MS (a restart mid-join).
 * Nothing enforces one engine process per media root, so "another process" is
 * never proof by itself — taking over a LIVE writer's output corrupts the file:
 * - another host (a shared media root): its pids mean nothing here → not proven;
 * - our own pid with another writer id: a pid is held by one live process, and
 *   it is us, so the recorded process is gone (a container restart reuses pid 1);
 * - another pid on this host: gone only if no process holds it (ESRCH). EPERM is
 *   a live process of another user.
 * Unreadable / legacy / missing identity → not proven (the age rule decides).
 */
async function writerIsGone(ownerPath: string): Promise<boolean> {
	const owner = await readWriterIdentity(ownerPath);
	if (owner === null) return false;
	if (owner.pid === process.pid) return owner.writer !== ASSEMBLY_WRITER;
	try {
		process.kill(owner.pid, 0);
		return false; // a live process holds that pid
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ESRCH';
	}
}

/** The recorded writer when it is a complete identity on THIS host, else null. */
async function readWriterIdentity(
	ownerPath: string,
): Promise<{ pid: number; writer: string } | null> {
	try {
		const owner = JSON.parse(await readFile(ownerPath, 'utf8'));
		return owner?.host === hostname() &&
			typeof owner.pid === 'number' &&
			typeof owner.writer === 'string'
			? owner
			: null;
	} catch {
		return null;
	}
}

/** Marker file naming a QUARANTINED transfer inside its artifact dir. */
export const REJECTION_MARKER = 'rejected.json';

/** What the rejection marker records. Read by listQuarantinedUploads. */
export interface RejectionRecord {
	reason: string;
	rejected_at: string;
	proposal: string;
	extension: string;
	size: number;
	/**
	 * True when the transfer's PARTS are what is retained (a size refusal, where
	 * no verified assembly exists), rather than a parked `rejected.<proposal>`
	 * file. Either way nothing was destroyed — this says WHERE the bytes are.
	 */
	parts_kept?: boolean;
}

/**
 * Write the marker that makes a transfer QUARANTINED. Extracted so every refusal
 * on this path parks through one function: a refusal is never a delete, and the
 * marker is what a later join and listQuarantinedUploads both read.
 */
function writeRejectionMarker(upDir: string, record: RejectionRecord): void {
	try {
		writeFileSync(resolve(upDir, REJECTION_MARKER), JSON.stringify(record), { mode: 0o640 });
	} catch (error) {
		console.warn('[upload] could not write the rejection marker:', (error as Error).message);
	}
}

/**
 * QUARANTINE a transfer whose assembled bytes failed verification.
 *
 * The previous behaviour was `rmSync(upDir, {recursive:true})` — a heuristic
 * verdict DESTROYING a completed transfer. For a heritage ingest path the
 * ranking is: silently accepting corrupt bytes < refusing loudly and KEEPING the
 * data <<< destroying a curator's upload. A curator who spent forty hours
 * pushing a 30 GB master over a rural link must not lose it to a rule that this
 * very pass proved capable of false positives.
 *
 * So the artifact dir STAYS, holding the complete assembled bytes under a
 * `rejected.` name plus a marker naming the reason. It is released by the
 * ordinary 24 h age sweep (staging_gc.ts) or immediately by the explicit cancel
 * (`delete_uploaded_file` with `upload_id`) — the same two mechanisms that
 * already governed every other in-flight artifact, so nothing new leaks.
 */
function quarantineAssembled(
	upDir: string,
	assembled: string,
	proposal: string,
	extension: string,
	reason: string,
): string {
	const quarantined = resolve(upDir, `rejected.${sanitizeSegment(proposal)}`);
	let size = 0;
	try {
		size = statSync(assembled).size;
		renameSync(assembled, quarantined);
	} catch (error) {
		// Even a failed rename must not escalate into a delete: whatever is on disk
		// stays there and the age sweep is the backstop.
		console.warn('[upload] could not park a rejected assembly:', (error as Error).message);
	}
	writeRejectionMarker(upDir, {
		reason,
		rejected_at: new Date().toISOString(),
		proposal,
		extension,
		size,
	});
	return quarantined;
}

/**
 * The quarantined transfers under one user's `key_dir` — the read side of the
 * behaviour above, so a refused upload is RECOVERABLE rather than merely
 * retained. Returns the artifact dir, the parked file and the recorded reason.
 *
 * Not yet projected onto the wire: `list_uploaded_files` keeps its WC-078 shape
 * this pass (the upload clients are owned elsewhere and a row whose URL does not
 * resolve would render as a broken restorable file). The operator path is this
 * function plus the reason echoed in the rejection response.
 */
export function listQuarantinedUploads(
	userId: number,
	keyDir: string,
	mediaRoot?: string,
): { uploadId: string; dir: string; file: string | null; record: RejectionRecord | null }[] {
	const dir = stagingDir(userId, keyDir, mediaRoot);
	if (!existsSync(dir)) return [];
	const out: {
		uploadId: string;
		dir: string;
		file: string | null;
		record: RejectionRecord | null;
	}[] = [];
	for (const entry of readdirSync(dir)) {
		if (!entry.startsWith(UPLOAD_DIR_PREFIX)) continue;
		const upDir = resolve(dir, entry);
		const markerPath = resolve(upDir, REJECTION_MARKER);
		if (!existsSync(markerPath)) continue;
		let record: RejectionRecord | null = null;
		try {
			record = JSON.parse(readFileSync(markerPath, 'utf8')) as RejectionRecord;
		} catch {
			// A corrupt marker still means "quarantined" — report it without a reason
			// rather than hiding the directory.
		}
		const parked = record === null ? null : resolve(upDir, `rejected.${record.proposal}`);
		out.push({
			uploadId: entry.slice(UPLOAD_DIR_PREFIX.length),
			dir: upDir,
			file: parked !== null && existsSync(parked) ? parked : null,
			record,
		});
	}
	return out;
}

/** Yield to the event loop so a long assembly does not freeze the single-threaded engine. */
const yieldToLoop = (): Promise<void> =>
	new Promise<void>((done) => {
		setImmediate(done);
	});

/**
 * Fail-closed pre-flight for a join: every declared part is on disk, and the
 * bytes they hold do not already exceed the ceiling.
 *
 * SIZE PRE-CHECK (MEDIA-03), BEFORE a byte of output exists. `total_chunks`
 * bounds the COUNT of parts and nothing else, so a transfer of 100 000 parts
 * each under the per-request cap used to assemble unrefused into a file
 * arbitrarily past the ceiling the catalog advertises and get_system_info
 * publishes. Summing the parts that are actually on disk is what the ceiling
 * means, and doing it here refuses without ever allocating the output.
 */
function assertPartsCompleteAndUnderCap(
	upDir: string,
	totalChunks: number,
	cap: number,
	proposal: string,
	extension: string,
): void {
	let declaredBytes = 0;
	for (let i = 0; i < totalChunks; i++) {
		const partPath = resolve(upDir, `${i}.part`);
		if (!existsSync(partPath)) {
			throw new DedaloError('media.upload_rejected', {
				message: `join: missing chunk ${i} of ${totalChunks}`,
				publicMessage: `join: missing chunk ${i} of ${totalChunks}`,
			});
		}
		declaredBytes += statSync(partPath).size;
	}
	if (declaredBytes <= cap) return;
	// The parts STAY — they are the only copy of the transfer — and the marker
	// makes the state legible (a retry reads 'already rejected', not 'missing
	// chunks'). Release is the ordinary cancel or the 24 h sweep.
	writeRejectionMarker(upDir, {
		reason: `join: the assembled upload exceeds the maximum allowed size (${declaredBytes} > ${cap} bytes)`,
		rejected_at: new Date().toISOString(),
		proposal,
		extension,
		size: declaredBytes,
		parts_kept: true,
	});
	throw tooLarge(
		'join',
		declaredBytes,
		cap,
		'the uploaded bytes are NOT deleted: this transfer is quarantined and can be released by cancelling it (delete_uploaded_file with upload_id), or is collected by the 24 h sweep',
	);
}

/** The output as it is on disk now, or null when it is not there. */
function statOrNull(path: string): Stats | null {
	try {
		return statSync(path);
	} catch {
		return null;
	}
}

/**
 * The output's size while a writer may still hold it, or null once it is
 * abandoned. `seen` null (it vanished under us) counts as just written.
 */
async function liveAssemblySize(seen: Stats | null, ownerPath: string): Promise<number | null> {
	const idleFor = seen === null ? 0 : Date.now() - seen.mtimeMs;
	if (idleFor < ASSEMBLY_STALE_MS && !(await writerIsGone(ownerPath))) return seen?.size ?? 0;
	return null;
}

/**
 * Claim the output: the exclusive create and the removal of any previous
 * writer's identity run with NO await between them, so no join in this process
 * can pair the new output with a dead writer (and recover it from under us).
 * Until this writer's identity lands, a missing one reads as live (writerIsGone).
 */
async function claimAssemblyOutput(assembled: string, ownerPath: string): Promise<number> {
	const fd = openSync(assembled, 'wx', 0o640);
	rmSync(ownerPath, { force: true });
	try {
		await writeFile(
			ownerPath,
			JSON.stringify({ host: hostname(), pid: process.pid, writer: ASSEMBLY_WRITER }),
			{ mode: 0o640 },
		);
	} catch (error) {
		closeSync(fd);
		rmSync(assembled, { force: true });
		throw error;
	}
	return fd;
}

/**
 * Open the assembly output EXCLUSIVELY, recovering an abandoned one.
 *
 * The client re-sends the join every few seconds while it runs, so on a slow
 * (multi-GB) assembly a second join arrives while the first is still writing.
 * Two writers on one output produce a silently corrupt file; refusing the second
 * produces a loud, retryable error carrying the output's size (the client's
 * progress signal), and between those two the loud one is the only acceptable
 * answer.
 *
 * RECOVERY (2026-08-03): an INTERRUPTED join used to leave this file behind
 * forever, and every retry then failed on it — a permanently stuck transfer.
 * The parts are all still on disk (they are removed only once the join is
 * finished), so the honest recovery is to discard the partial output and
 * assemble again. The output has no writer when its recorded writer is provably
 * dead (a restart: recovered at once, 2026-11-19 — writerIsGone) or when nobody
 * has written to it for ASSEMBLY_STALE_MS (the backstop).
 */
async function openAssemblyOutput(assembled: string): Promise<number> {
	const ownerPath = `${assembled}.owner`;
	try {
		// Its synchronous prefix IS the claim (see joinChunkedUpload).
		return await claimAssemblyOutput(assembled, ownerPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
	}
	const seen = statOrNull(assembled);
	const liveSize = await liveAssemblySize(seen, ownerPath);
	if (liveSize !== null) throw alreadyAssembling(liveSize);
	// The liveness check awaited: a concurrent join may have recovered the output
	// meanwhile. Only the output judged abandoned is removed — checked with no
	// await before the removal and the claim.
	if (statOrNull(assembled)?.ino !== seen?.ino) throw alreadyAssembling(0);
	rmSync(assembled, { force: true });
	try {
		return await claimAssemblyOutput(assembled, ownerPath);
	} catch {
		// Another join won the race to recover it — that one is live, so this is
		// the ordinary concurrent case again.
		throw alreadyAssembling(0);
	}
}

/**
 * Copy the parts, in order, into the assembly output. Stops BEFORE the write that
 * would pass `cap` (overflowed: true, writtenBytes then counts that read too).
 */
async function copyPartsInto(
	out: number,
	upDir: string,
	totalChunks: number,
	cap: number,
): Promise<{ writtenBytes: number; overflowed: boolean }> {
	let writtenBytes = 0;
	const buffer = new Uint8Array(1 << 20);
	for (let i = 0; i < totalChunks; i++) {
		const partPath = resolve(upDir, `${i}.part`);
		const part = openSync(partPath, 'r');
		try {
			let position = 0;
			for (;;) {
				const read = readSync(part, buffer, 0, buffer.length, position);
				if (read <= 0) break;
				if (writtenBytes + read > cap) {
					// Checked BEFORE the write: not one byte past the ceiling is ever
					// put on disk.
					return { writtenBytes: writtenBytes + read, overflowed: true };
				}
				writeAllSync(out, buffer.subarray(0, read)); // every byte read (RCZ-213)
				writtenBytes += read;
				position += read;
				// Hand the loop back between windows: a 30 GB join is ~30 000 of these,
				// and holding the thread for all of them froze every other user.
				await yieldToLoop();
			}
		} finally {
			closeSync(part);
		}
		// NOTE: the part is deliberately NOT unlinked here. It used to be consumed
		// as it was read, so an interruption mid-assembly had already destroyed
		// the front of the transfer and no retry could ever succeed. Parts are the
		// only complete copy of the bytes until the join finishes, so they are
		// removed at the very end — after assembly AND verification have both
		// reached a durable outcome.
	}
	return { writtenBytes, overflowed: false };
}

/** Empty a joined transfer's artifact dir; with an upload_id, keep only its outcome record. */
async function retireArtifactDir(
	upDir: string,
	uploadId: string | null | undefined,
	result: UploadReceiveResult,
): Promise<void> {
	if (!uploadId) {
		rmSync(upDir, { recursive: true, force: true });
		return;
	}
	await writeFile(resolve(upDir, JOINED_RECORD), JSON.stringify(result), { mode: 0o640 });
	for (const entry of readdirSync(upDir)) {
		if (entry !== JOINED_RECORD) rmSync(resolve(upDir, entry), { recursive: true, force: true });
	}
}

/**
 * A chunked join the content verifier refused: the transfer is QUARANTINED, not deleted.
 * The verifier's own sentence + the quarantine remedy. `uploadId` is client input, so it
 * rides the LOG message only; the public half names no id.
 */
function quarantinedRefusal(
	parked: string,
	reason: string,
	uploadId: string | null | undefined,
	cause: unknown,
): DedaloError {
	console.warn(
		`[upload] transfer quarantined (not deleted): ${parked} — ${reason}. Release it with delete_uploaded_file + upload_id, or let the 24 h sweep collect it.`,
	);
	return new DedaloError('media.upload_rejected', {
		message: `${reason} — the uploaded bytes are NOT deleted: this transfer is quarantined${
			uploadId ? ` as upload_id '${uploadId}'` : ''
		} and can be released by cancelling it, or is collected by the 24 h sweep`,
		publicMessage: `${reason} — the uploaded bytes are NOT deleted: this transfer is quarantined and can be released by cancelling it (delete_uploaded_file with upload_id), or is collected by the 24 h sweep`,
		cause,
	});
}

/** The bytes of a transfer's declared parts, as they are on disk now. */
function partsBytesOf(upDir: string, totalChunks: number): number {
	let bytes = 0;
	for (let i = 0; i < totalChunks; i++) {
		bytes += statOrNull(chunkPartPath(upDir, { chunkIndex: i }))?.size ?? 0;
	}
	return bytes;
}

/**
 * Admit the join that has just CLAIMED `assembled` (`out`): its bytes are a second copy of the
 * parts, judged against the user's staging ceilings (staging_quota.ts admitAssembly, SEC7-137).
 * A join that must wait for another of the user's gives its claim back and answers the same
 * retryable refusal as a resend of a running one, carrying the running outputs' size — the
 * client's progress signal. Returns what releases the admission when the join ends.
 */
async function admitClaimedAssembly(
	input: Pick<JoinChunkedUploadInput, 'totalChunks' | 'userId' | 'mediaRoot'>,
	upDir: string,
	assembled: string,
	out: number,
): Promise<() => void> {
	try {
		const bytes = partsBytesOf(upDir, input.totalChunks);
		const admission = await admitAssembly(input.userId, assembled, bytes, input.mediaRoot);
		if ('release' in admission) return admission.release;
		const written = admission.running.map((path) => statOrNull(path)?.size ?? 0);
		throw alreadyAssembling(
			written.reduce((sum, size) => sum + size, 0),
			'join: waiting for another of your uploads to be assembled',
		);
	} catch (error) {
		closeSync(out);
		rmSync(assembled, { force: true });
		throw error;
	}
}

function quarantineOverflowedAssembly(
	upDir: string,
	assembled: string,
	writtenBytes: number,
	cap: number,
	proposal: string,
	extension: string,
): never {
	rmSync(assembled, { force: true });
	writeRejectionMarker(upDir, {
		reason: `join: the assembled upload exceeds the maximum allowed size (>= ${writtenBytes} > ${cap} bytes)`,
		rejected_at: new Date().toISOString(),
		proposal,
		extension,
		size: writtenBytes,
		parts_kept: true,
	});
	throw tooLarge(
		'join',
		writtenBytes,
		cap,
		'the uploaded bytes are NOT deleted: this transfer is quarantined and can be released by cancelling it (delete_uploaded_file with upload_id), or is collected by the 24 h sweep',
	);
}

function quarantineInvalidAssembly(
	upDir: string,
	assembled: string,
	totalChunks: number,
	proposal: string,
	extension: string,
	uploadId: string | null | undefined,
	error: unknown,
): never {
	const reason = wireReason(error);
	const parked = quarantineAssembled(upDir, assembled, proposal, extension, reason);
	for (let i = 0; i < totalChunks; i++) {
		rmSync(resolve(upDir, `${i}.part`), { force: true });
	}
	throw quarantinedRefusal(parked, reason, uploadId, error);
}

/** Reject a join if the prior join failed or this transfer was already quarantined. */
async function assertJoinNotBlocked(upDir: string): Promise<void> {
	const failure = takeRecordedJoinFailure(upDir);
	if (failure !== null) throw await recordedJoinFailure(failure);
	if (existsSync(resolve(upDir, REJECTION_MARKER))) {
		const reason =
			'join: this upload was already rejected by content verification; its bytes are quarantined and released by cancelling it (delete_uploaded_file with upload_id) or by the 24 h sweep';
		throw new DedaloError('media.upload_rejected', { message: reason, publicMessage: reason });
	}
}

/**
 * Assemble a chunked upload's parts into the final staged file and RE-VERIFY the
 * whole (SEC-066 + verify_content.ts), then return the staged descriptor. Called
 * by the dd_utils_api.join_chunked_files_uploaded action after the client has
 * posted every chunk. `totalChunks` is derived from the client's files_chunked
 * array.
 *
 * Memory: the assembly copies part→output through ONE fixed buffer, and the
 * verification reads the result in bounded windows. Neither the parts nor the
 * assembled file are ever held whole in RAM (the old code read each part with
 * readFileSync — a client-chosen part size, not a bounded one).
 *
 * ASYNC since 2026-08-03: the copy is O(file size) and was fully synchronous, so
 * joining a 30 GB master stalled every other request on this single-threaded
 * engine for the whole copy. It now yields to the event loop between windows.
 * (The verification pass is bounded and stays synchronous — see
 * engine/verify_content.ts, which no longer has any whole-file rule.)
 */
async function assembleChunkedUpload(input: JoinChunkedUploadInput): Promise<UploadReceiveResult> {
	const { keyDir, tmpName, totalChunks, userId, uploadId, mediaRoot } = input;
	const cap = assembledCap(input.maxSizeBytes);
	const dir = stagingDir(userId, keyDir, mediaRoot);
	if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
		throw new DedaloError('media.upload_rejected', {
			message: 'join: invalid total_chunks',
			publicMessage: 'join: invalid total_chunks',
		});
	}
	const hint = sanitizeSegment(tmpName);
	const upDir = locateUploadDir(userId, keyDir, hint, totalChunks, uploadId, mediaRoot);
	const meta = readUploadMeta(upDir);
	// The SERVER's own record of the name wins over the client-relayed hint: the
	// hint is only a locator, and the name on disk must not be re-decidable by a
	// later request.
	const proposal = meta?.proposal ?? hint;
	const extension = meta?.extension ?? extensionOf(hint);
	// The SERVER's recorded human name, for the same reason as the proposal above:
	// the join request relays the client's copy of file_data, and the name the
	// archive records must be the one the parts were uploaded under.
	const name = meta?.name ?? displayFileName(hint);

	await assertJoinNotBlocked(upDir);
	assertPartsCompleteAndUnderCap(upDir, totalChunks, cap, proposal, extension);
	const assembled = resolve(upDir, 'assembled');
	// EXCLUSIVE create, with recovery of an abandoned output — see
	// openAssemblyOutput above for both halves of the reasoning. BEFORE the quota: a resend
	// of a join that is running must read 'assembling', never a verdict on space.
	const out = await openAssemblyOutput(assembled);
	const release = await admitClaimedAssembly(input, upDir, assembled, out);
	let result: UploadReceiveResult;
	try {
		result = await finishAssembly({
			...input,
			dir,
			upDir,
			assembled,
			out,
			cap,
			proposal,
			extension,
			name,
		});
	} finally {
		release();
	}
	// Opportunistic async, yielding, throttled GC of OTHER abandoned transfers (SEC7-034).
	try {
		await sweepStagedOrphansAsync(userId, keyDir, mediaRoot);
	} catch (error) {
		console.warn('[upload] staging sweep failed:', (error as Error).message);
	}
	return result;
}

/** A join past its claim and its admission: where it works and what the server recorded of it. */
interface ClaimedAssembly extends JoinChunkedUploadInput {
	dir: string;
	upDir: string;
	assembled: string;
	out: number;
	cap: number;
	proposal: string;
	extension: string;
	name: string;
}

/** Copy the parts, verify the whole, publish it as a staged file, retire the parts. */
async function finishAssembly(join: ClaimedAssembly): Promise<UploadReceiveResult> {
	const { keyDir, totalChunks, uploadId } = join;
	const { dir, upDir, assembled, out, cap, proposal, extension, name } = join;
	// The AUTHORITATIVE total: the pre-check reads the parts as they were a moment
	// ago, this counts the bytes actually copied, so a part still growing under a
	// concurrent chunk POST cannot slip past the ceiling.
	let writtenBytes = 0;
	let overflowed = false;
	try {
		({ writtenBytes, overflowed } = await copyPartsInto(out, upDir, totalChunks, cap));
	} catch (error) {
		// A failed copy (ENOSPC, I/O error) leaves a partial duplicate of parts that are
		// all still on disk: drop it rather than leave GBs behind.
		rmSync(assembled, { force: true });
		throw error;
	} finally {
		closeSync(out);
	}
	if (overflowed) {
		// The PARTIAL output is a derived duplicate of parts that are all still on
		// disk, so discarding it destroys nothing (the same reasoning the stale
		// -assembly recovery above already rests on); the PARTS are what is kept,
		// and the marker is what makes the transfer legible as quarantined.
		quarantineOverflowedAssembly(upDir, assembled, writtenBytes, cap, proposal, extension);
	}
	try {
		// SEC-066, now over the whole CONTAINER within a bounded budget: the head
		// signature must still match the declared extension, and the container must
		// satisfy whatever bounded invariant its content class has (see
		// engine/verify_content.ts for exactly what that is per format, and for the
		// named exemptions where it is still header-only).
		verifyFileContent(assembled, extension);
	} catch (error) {
		// P2-23: the marker and the refusal carry the error system's sentence; the thrown value is the cause (logged).
		// The parts are now redundant: assembly completed, and the parked file holds
		// the same bytes contiguously. Keeping both would double the disk cost of
		// every rejected multi-GB transfer.
		throw quarantineInvalidAssembly(
			upDir,
			assembled,
			totalChunks,
			proposal,
			extension,
			uploadId,
			error,
		);
	}
	const staged = claimStagedName(dir, proposal, assembled);
	// DOOR 2 (the chunked join). Same reason as the single-shot door above, and
	// the LAST moment this value exists: `meta.json` carried the server-recorded
	// name across the chunk requests, and the artifact dir holding it is removed
	// three lines below. Without this the name would die with it.
	recordStagedDisplayName(dir, staged, name);
	stampReferenceImage(dir, keyDir, staged);
	const result: UploadReceiveResult = {
		complete: true,
		tmpName: staged,
		name,
		extension,
		chunkIndex: 0,
		totalChunks,
		uploadId: uploadId ?? undefined,
	};
	// Everything left in the artifact dir is garbage by definition: the client
	// declared how many parts the file had, and it has been assembled and
	// verified. Leaving a surplus part behind is the leak this change exists to
	// end — and this is also where the consumed parts finally go. With an
	// upload_id, the outcome is recorded FIRST and kept, so a resent join
	// replays it (replayJoinedUpload) instead of finding no parts; the 24 h
	// sweep and the explicit cancel collect the dir as before.
	await retireArtifactDir(upDir, uploadId, result);
	return result;
}

/** The last join's unexpected failure, kept in the artifact dir until a join reads it. */
const JOIN_FAILED_RECORD = 'join_failed.json';

/**
 * Record an UNEXPECTED join failure (an I/O error: a full disk, a vanished
 * part) for the next join of this upload_id — see throwRecordedJoinFailure.
 * Typed refusals are not recorded: they are deterministic, and the quarantine
 * ones keep their own marker. Best effort: a failure to record changes nothing.
 */
async function recordJoinFailure(input: JoinChunkedUploadInput, error: unknown): Promise<void> {
	if (error instanceof DedaloError || typeof input.uploadId !== 'string') return;
	try {
		const upDir = uploadArtifactDir(input.userId, input.keyDir, input.uploadId, input.mediaRoot);
		if (!existsSync(upDir)) return;
		// The errno code only (ENOSPC, EIO…): the message names paths, and rides the
		// log line below, never a stored payload.
		const errno = (error as NodeJS.ErrnoException)?.code;
		await writeFile(
			resolve(upDir, JOIN_FAILED_RECORD),
			JSON.stringify({
				errno: typeof errno === 'string' ? errno : 'unknown',
				at: new Date().toISOString(),
			}),
			{ mode: 0o640 },
		);
		console.warn(
			`[upload] join of upload_id ${JSON.stringify(input.uploadId)} failed and was recorded for its next round:`,
			error,
		);
	} catch (recordError) {
		console.warn('[upload] could not record a failed join:', (recordError as Error).message);
	}
}

/**
 * Take (once) the failure a previous join of this transfer recorded: the rename
 * is the synchronous claim, so no await precedes the assembly claim when there is
 * none, and two concurrent joins never both answer it. The taken path, or null.
 */
function takeRecordedJoinFailure(upDir: string): string | null {
	const path = resolve(upDir, JOIN_FAILED_RECORD);
	const taken = `${path}.taken`;
	try {
		renameSync(path, taken);
	} catch {
		return null; // none recorded (or another join took it)
	}
	return taken;
}

/** The error answering a taken failure record (see takeRecordedJoinFailure). */
async function recordedJoinFailure(taken: string): Promise<DedaloError> {
	let errno = 'unknown';
	try {
		const recorded = (JSON.parse(await readFile(taken, 'utf8')) as { errno?: unknown }).errno;
		if (typeof recorded === 'string' && /^[A-Z0-9_]{1,32}$/.test(recorded)) errno = recorded;
	} catch {
		// an unreadable record still means the last join failed
	}
	rmSync(taken, { force: true });
	return new DedaloError('media.action_failed', {
		message: `join: the previous attempt at this join failed (${errno}); see the earlier log line`,
	});
}

/**
 * The recorded outcome of an already finished join of this upload_id, or null.
 * Null as well when the staged file is gone (ingested or deleted since): there is
 * then nothing left to hand back, and the join reports its usual error.
 */
async function replayJoinedUpload(
	input: JoinChunkedUploadInput,
): Promise<UploadReceiveResult | null> {
	const { keyDir, userId, uploadId, mediaRoot } = input;
	if (typeof uploadId !== 'string' || uploadId === '') return null;
	const upDir = uploadArtifactDir(userId, keyDir, assertUploadId(uploadId), mediaRoot);
	let record: UploadReceiveResult;
	try {
		record = JSON.parse(
			await readFile(resolve(upDir, JOINED_RECORD), 'utf8'),
		) as UploadReceiveResult;
	} catch {
		return null;
	}
	if (typeof record.tmpName !== 'string') return null;
	const dir = stagingDir(userId, keyDir, mediaRoot);
	return (await Bun.file(confine(dir, record.tmpName)).exists()) ? record : null;
}

/**
 * Join a chunked upload, idempotently per upload_id. The client keeps re-sending
 * the join of a multi-GB file until it gets an answer (a single request cannot
 * outlast the join), so:
 * - a resend while the first join runs gets media.upload_assembling (retryable)
 *   from openAssemblyOutput;
 * - a join that already finished, or one whose parts vanished under it, replays
 *   its recorded result (the catch).
 * The assembly is entered FIRST, with no await before it, because its
 * SYNCHRONOUS prefix is the claim that makes a concurrent resend a conflict: a
 * replay pre-check here awaits, yields the loop, and every resend then finds no
 * assembly output yet and joins the same parts a second time.
 * A record and parts CAN coexist (a chunk re-posted after the join, or a crash
 * mid-retire): that state re-assembles, and the new outcome replaces the record.
 */
export async function joinChunkedUpload(
	input: JoinChunkedUploadInput,
): Promise<UploadReceiveResult> {
	try {
		return await assembleChunkedUpload(input);
	} catch (error) {
		const late = await replayJoinedUpload(input);
		if (late) return late;
		await recordJoinFailure(input, error);
		throw error;
	}
}

/** Confine a name inside the staging dir (defense in depth over sanitizeSegment). */
function confine(dir: string, name: string): string {
	const safe = name.includes('/') ? sanitizeSegment(name) : name;
	const full = resolve(dir, safe);
	if (!full.startsWith(dir + sep)) {
		throw new DedaloError('media.invalid_path', {
			message: 'upload path escapes staging dir',
			coordinates: { path: full },
		});
	}
	return full;
}

/**
 * A file name that names a DIRECT child of a folder and nothing else (RCY-066): no
 * separator of either kind, no NUL or control character, never `.`/`..`. Applied to the
 * DECODED name — a check before `%xx` decoding passes `..%2F..%2F.env`.
 */
export function isPlainFileName(name: string): boolean {
	if (name === '' || name === '.' || name === '..') return false;
	return ![...name].some(
		(char) => char === '/' || char === '\\' || (char.codePointAt(0) ?? 0) < 0x20,
	);
}

/**
 * THE ONE CONFINEMENT of a web-folder copy SOURCE (RCY-066): `name` must be a plain
 * file name (isPlainFileName), resolve to a direct child of `dir`, and be a REGULAR
 * file there — never a symlink (copyFileSync follows one to wherever it points). Every
 * other answer is `media.invalid_path`, and nothing is read.
 */
export function confinedWebFolderFile(dir: string, name: string): string {
	const refuse = (why: string): never => {
		throw new DedaloError('media.invalid_path', {
			message: `web image source '${name}' ${why}`,
			coordinates: { dir },
		});
	};
	if (!isPlainFileName(name)) refuse('is not a plain file name');
	const full = resolve(dir, name);
	if (full !== `${resolve(dir)}${sep}${name}`) refuse('escapes the web folder');
	let facts: Stats;
	try {
		facts = lstatSync(full);
	} catch {
		return refuse('does not exist');
	}
	if (!facts.isFile()) refuse('is not a regular file (a link or a directory)');
	return full;
}

/** A published rich-text image name — rule B's own grammar, anchored to the segment. */
const WEB_IMAGE_NAME = new RegExp(`^${MEDIA_FILENAME_GRAMMAR}`);

/** The rich-text editor's key_dir (PHP dd_utils_api::upload `case 'web'`). */
export const WEB_IMAGE_KEY_DIR = 'web';

/** Formats a browser renders inline — the web folder is embedded in HTML, never re-encoded. */
const WEB_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
	'jpg',
	'jpeg',
	'png',
	'gif',
	'webp',
	'avif',
]);

/** Refuse a non-web format BEFORE staging, so a refused upload leaves nothing on disk. */
export function assertWebImageFormat(fileName: string): void {
	const extension = extensionOf(fileName);
	if (!WEB_IMAGE_EXTENSIONS.has(extension)) {
		throw new DedaloError('media.upload_rejected', {
			message: `upload: '${extension}' is not a web image format`,
			publicMessage: 'upload: only jpg, png, gif, webp or avif images can be inserted in a text',
		});
	}
}

/** The record a rich-text image belongs to — from a write-door grant, never the raw request. */
export interface WebImageRecord {
	sectionTipo: string;
	sectionId: number | string;
}

/**
 * Move a STAGED rich-text image into `<image>/<DEDALO_IMAGE_WEB_FOLDER>/` and
 * return its media-root-relative path. Collision-free (claimStagedName): PHP
 * overwrote a same-named file, silently swapping the picture inside every other
 * text that embedded it. COPIED into the web dir first: staging may be another
 * device (DEDALO_UPLOAD_TMP_SUBDIR on a different mount), and claimStagedName's
 * link/rename are same-device only. The staged file is removed either way.
 *
 * RECORD-KEYED NAME (TODO-066): `<stem>[-n]_<section_tipo>_<section_id>.<ext>`,
 * so rule B serves it anonymously exactly while its record is published (and
 * media_copy ships it) — no second definition of "public". A key that would not
 * parse is refused: an unkeyed file here would stay login-only forever.
 */
export function publishWebImage(
	userId: number,
	tmpName: string,
	record: WebImageRecord,
	mediaRoot?: string,
): string {
	const dir = stagingDir(userId, WEB_IMAGE_KEY_DIR, mediaRoot);
	const source = confine(dir, tmpName);
	try {
		return claimKeyedWebImage(source, tmpName, record, mediaRoot);
	} finally {
		rmSync(source, { force: true });
		forgetStagedDisplayName(dir, tmpName);
	}
}

/**
 * COPY `source` into the web folder under a name keyed to `record`, built from
 * `proposal` (a SANITIZED name, e.g. stagedTmpName) — the ONE naming rule of
 * the editor upload and of the legacy migration (rich_text_image_reconcile.ts).
 * The source is never moved or removed. Returns the media-root-relative path.
 */
export function claimKeyedWebImage(
	source: string,
	proposal: string,
	record: WebImageRecord,
	mediaRoot?: string,
): string {
	const key = `_${record.sectionTipo}_${record.sectionId}`;
	if (!WEB_IMAGE_NAME.test(`x${key}.jpg`)) {
		throw new DedaloError('request.invalid', {
			message: `upload: '${key}' is not a media record key`,
		});
	}
	const relDir = webImageRelDir();
	const webDir = resolve(requireMediaRoot(mediaRoot), relDir);
	ensureMediaDir(webDir, { mode: MEDIA_DIR_MODE });
	const incoming = resolve(webDir, `.incoming_${randomHex()}`);
	// Both doors hand a CONFINED source (the upload: confine() in its staging dir; the
	// legacy migration: confinedWebFolderFile); a link is still refused here, because
	// copyFileSync would follow it to whatever it points at (RCY-066).
	if (lstatSync(source).isSymbolicLink()) {
		throw new DedaloError('media.invalid_path', {
			message: 'web image source is a symbolic link',
			coordinates: { path: source },
		});
	}
	try {
		copyFileSync(source, incoming);
		return `${relDir}/${claimStagedName(webDir, proposal, incoming, key)}`;
	} finally {
		rmSync(incoming, { force: true });
	}
}

/** `<image folder>/<DEDALO_IMAGE_WEB_FOLDER>`, media-root-relative and sanitized. */
export function webImageRelDir(): string {
	return [config.media.image.folder, readString('DEDALO_IMAGE_WEB_FOLDER')]
		.map((folder) => sanitizeSegment(trimChars(folder, '/')))
		.join('/');
}
