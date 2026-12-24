/**
 * MEDIA tools — upload/attach a file to a media component and read back the
 * stored variants. The upload funnels into the ONE existing ingest engine
 * (receiveUpload sniff+stage → ingestAndPersist, the ingest door):
 * there is no second media write path (review doc D4).
 *
 * File input is a `source` union:
 *   {kind:'path',   path}            — stdio/local agents; the path must
 *     resolve INSIDE DEDALO_MCP_MEDIA_IMPORT_DIR (lexically first, then
 *     realpath-checked, symlink escapes rejected; every unreadable path is ONE
 *     undifferentiated refusal, no path echo — RCD-31); unset dir ⇒ the path
 *     source is DISABLED (fail-closed).
 *   {kind:'base64', data, filename}  — in-app/remote agents; capped at
 *     DEDALO_MCP_MEDIA_MAX_BYTES (default 10 MB) BEFORE decode.
 *
 * Gates: identifier gate → (registry allowlist) → level>=2 on the media
 * component → per-record projects scope. The ingest engine re-validates the
 * extension against the sniffed bytes (SEC-066 lineage), so a mislabeled
 * payload dies in staging.
 */

import { realpathSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { z } from 'zod';
import { config } from '../../../config/config.ts';
import { readEnv } from '../../../config/env.ts';
import { isMediaModel } from '../../../core/concepts/media.ts';
import { readMatrixRecord } from '../../../core/db/matrix.ts';
import { DedaloError } from '../../../core/errors/dedalo_error.ts';
import { stagingDir } from '../../../core/media/ingest/add_file.ts';
import { ingestAndPersist } from '../../../core/media/ingest/ingest_and_persist.ts';
import { receiveUpload } from '../../../core/media/ingest/upload.ts';
import {
	assertMediaComponentOfSection,
	resolveMediaToolContext,
} from '../../../core/media/tool_support.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
} from '../../../core/ontology/resolver.ts';
import { assertValidTipo } from '../../../core/search/identifier_gate.ts';
import type { Principal } from '../../../core/security/permissions.ts';
import { currentRequestContext } from '../../../core/security/request_context.ts';
import { defineTool, exactRecordId, type ToolSpec, toolLang } from '../tool_spec.ts';
import { resolveFieldReference } from './discovery.ts';

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;

export type MediaSource =
	| { kind: 'path'; path: string }
	| { kind: 'base64'; data: string; filename: string };

/**
 * The ONE refusal of every path that is not a readable regular file inside the
 * import dir (RCD-31). A missing file, a `..` traversal, a symlink escape, a
 * directory and an outside file that EXISTS all answer these same bytes, and
 * the sentence never echoes the path: a caller of the tool (the HTTP bridge
 * included) cannot use it to learn what exists on the server's filesystem.
 * `resource.not_found`, because from the caller's side that is the one true
 * statement: there is no readable file of that name in the drop-box.
 */
function unreadableImportPath(): DedaloError {
	return new DedaloError('resource.not_found', {
		publicMessage:
			'media source.path is not a readable file inside the media import directory (DEDALO_MCP_MEDIA_IMPORT_DIR).',
	});
}

/** `candidate` is `root` or lies beneath it (both already normalized). */
function isWithin(root: string, candidate: string): boolean {
	return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Resolve `requested` to the real path of a regular file contained in
 * `importDir`, or throw {@link unreadableImportPath}.
 *
 * LEXICAL containment FIRST: a path that does not even name a location under
 * the import dir is refused before any filesystem call, so nothing outside the
 * drop-box is ever stat'ed on a caller's behalf. Only then are BOTH sides
 * realpath'ed — a symlink inside the dir pointing outside must not escape —
 * and the target must be a regular file. Every failure is the same refusal.
 */
function containedImportFile(importDir: string, requested: string): string {
	if (!isWithin(resolve(importDir), resolve(requested))) throw unreadableImportPath();
	try {
		const realRoot = realpathSync(resolve(importDir));
		const realFile = realpathSync(resolve(requested));
		if (isWithin(realRoot, realFile) && statSync(realFile).isFile()) return realFile;
	} catch {
		// missing / unreadable: the same refusal, below
	}
	throw unreadableImportPath();
}

/**
 * The media import drop-box, or a refusal. THE DROP-BOX IS THE STAND-ALONE
 * SERVER'S (RCX-032): the key lives in the shared .env, so the web process sees
 * it too — the in-app assistant, its mcp_proxy bridge and agent_apply must not
 * read the operator's staged files. Only a request the stdio server put in
 * context may; every other door is refused exactly like an unset directory (no
 * name oracle).
 */
function stdioImportDir(): string {
	const importDir =
		currentRequestContext()?.surface === 'mcp_stdio'
			? (readEnv('DEDALO_MCP_MEDIA_IMPORT_DIR') ?? '')
			: '';
	if (importDir.trim() === '') {
		throw new DedaloError('mcp.media_path_disabled', {
			publicMessage: 'File-path media sources are disabled on this deployment.',
		});
	}
	return importDir;
}

/** Gate + load the bytes of a media source (fail-closed on every branch). */
export async function loadMediaSource(
	source: MediaSource,
): Promise<{ bytes: Uint8Array; fileName: string }> {
	// Fail CLOSED on a misconfigured cap: a non-numeric / non-positive value
	// (e.g. "10MB") must fall back to the default, never to NaN — every
	// `size > NaN` bound is false, which would remove the cap entirely (F1).
	const parsedCap = Number(readEnv('DEDALO_MCP_MEDIA_MAX_BYTES'));
	const maxBytes = Number.isFinite(parsedCap) && parsedCap > 0 ? parsedCap : DEFAULT_MAX_BYTES;

	if (source.kind === 'path') {
		const importDir = stdioImportDir();
		if (!isAbsolute(source.path)) {
			throw new DedaloError('request.invalid', {
				publicMessage: 'media source.path must be absolute.',
			});
		}
		const realFile = containedImportFile(importDir, source.path);
		const file = Bun.file(realFile);
		if (file.size > maxBytes) {
			throw new DedaloError('mcp.media_too_large', {
				publicMessage: `File is ${file.size} bytes (max ${maxBytes}).`,
				details: { max_bytes: maxBytes },
			});
		}
		return {
			bytes: new Uint8Array(await file.arrayBuffer()),
			fileName: realFile.split(sep).pop() ?? 'upload.bin',
		};
	}

	// base64: cap BEFORE decode (4/3 expansion bound), then decode.
	if (source.data.length > (maxBytes * 4) / 3 + 4) {
		throw new DedaloError('mcp.media_too_large', {
			publicMessage: `Encoded payload exceeds the ${maxBytes}-byte cap.`,
			details: { max_bytes: maxBytes },
		});
	}
	let bytes: Uint8Array;
	try {
		bytes = Uint8Array.from(Buffer.from(source.data, 'base64'));
	} catch {
		throw new DedaloError('request.invalid', {
			publicMessage: 'media source.data is not valid base64.',
		});
	}
	if (bytes.byteLength === 0) {
		throw new DedaloError('request.invalid', {
			publicMessage: 'media source.data decoded to zero bytes.',
		});
	}
	if (bytes.byteLength > maxBytes) {
		throw new DedaloError('mcp.media_too_large', {
			publicMessage: `File is ${bytes.byteLength} bytes (max ${maxBytes}).`,
			details: { max_bytes: maxBytes },
		});
	}
	if (source.filename.trim() === '') {
		throw new DedaloError('request.invalid', {
			publicMessage: 'media source.filename is required for base64.',
		});
	}
	return { bytes, fileName: source.filename };
}

/** The file-name segment of a caller-supplied name ('' when there is none). */
function humanNameOf(fileName: string): string {
	return (fileName.split(/[\\/]/).pop() ?? '').trim();
}

async function assertRecordInScope(
	principal: Principal,
	sectionTipo: string,
	sectionId: number,
): Promise<void> {
	const { principalCanAccessRecord } = await import('../../../core/security/record_scope.ts');
	if (!(await principalCanAccessRecord(sectionTipo, sectionId, principal))) {
		throw new DedaloError('perm.out_of_scope', {
			message: `Record is out of the user scope (${sectionTipo}/${sectionId})`,
			coordinates: { section_tipo: sectionTipo, section_id: sectionId },
		});
	}
}

/**
 * Upload a file and attach it to a media component of a record: stage
 * (sniff-validated), ingest (per-model regenerate — component_image builds
 * its derived qualities; component_av returns a job id to poll), persist the
 * files_info onto the record item.
 */
export async function uploadMedia(
	principal: Principal,
	input: {
		section_tipo: string;
		section_id: number;
		field: string;
		source: MediaSource;
		lang?: string;
	},
): Promise<{
	section_tipo: string;
	section_id: number;
	tipo: string;
	files_info: unknown;
	/**
	 * Non-empty when the file WAS stored and indexed but a derived tier (thumb,
	 * web quality, SVG envelope) could not be built — see
	 * IngestResult.derivativeErrors for why that is not an upload failure. The
	 * agent's channel is the tool result itself: it has no errors[] and must not
	 * be told the upload failed when the record now holds the original.
	 */
	derivative_errors: string[];
	/**
	 * NON-failures the agent must still see (RCY-062): today a PDF transcription that
	 * REPLACED existing text in that language. Time Machine keeps the previous text;
	 * an agent told nothing would not know curated text was overwritten.
	 */
	notices: string[];
	job_id?: unknown;
}> {
	const sectionTipo = assertValidTipo(input.section_tipo, 'mcp.media.section_tipo');
	const fieldTipo = await resolveFieldReference(principal, sectionTipo, input.field);
	// THE WRITE DOOR (closure Step 3): the section floor, the dd128-aware pair,
	// the record scope — the raw section-less getPermissions this door used to
	// read never saw the own-record rule. The id is an INTEGER, never floored.
	const { authorizeRecordAccess } = await import('../../../core/security/write_door.ts');
	const { sectionId } = await authorizeRecordAccess(
		principal,
		{ section_tipo: sectionTipo, component_tipo: fieldTipo, section_id: input.section_id },
		{ mode: 'write', level: 2, sectionFloor: 1, door: 'mcp.upload_media' },
	);

	// THE FIELD IS JUDGED BEFORE ANY BYTE IS READ OR STAGED (RCZ-176): a field that
	// is not a media component of this section is refused here, with nothing written.
	const media = await resolveMediaToolContext({
		tipo: fieldTipo,
		section_tipo: sectionTipo,
		section_id: sectionId,
		lang: input.lang,
	});
	const { bytes, fileName } = await loadMediaSource(input.source);

	// A SINGLE-USE STAGING AREA: this call names it, no client can list it and no
	// sweep collects a completed file, so whatever happens the call leaves nothing
	// behind (a success leaves the dir empty, a refused ingest its bytes).
	const keyDir = `mcp_${crypto.randomUUID()}`;
	try {
		const result = await stageAndIngest(principal, media, { keyDir, bytes, fileName });
		return {
			section_tipo: sectionTipo,
			section_id: sectionId,
			tipo: fieldTipo,
			files_info: result.filesInfo,
			derivative_errors: result.derivativeErrors.map(
				(message) =>
					`${result.originalFileName}: imported, but a derivative could not be built — ${message}`,
			),
			notices: result.notices,
			job_id: result.transcodeJobId,
		};
	} finally {
		discardStaging(stagingDir(principal.userId, keyDir));
	}
}

/**
 * May a file be uploaded to this field at all? What resolveMediaToolContext asks of the
 * FIELD, for a plan, before anyone confirms it (RDA-1679); the record is not read.
 */
export async function assertUploadableField(sectionTipo: string, fieldTipo: string): Promise<void> {
	const model = (await getModelByTipo(fieldTipo)) ?? '';
	if (!isMediaModel(model)) {
		throw new DedaloError('request.invalid_model', {
			message: `upload: '${fieldTipo}' (${model}) is not a media component`,
			coordinates: { component_tipo: fieldTipo, model },
		});
	}
	await assertMediaComponentOfSection(fieldTipo, sectionTipo);
}

/**
 * Remove the call's staging area. BEST EFFORT: it runs after the file was stored, so
 * a directory the disk will not let go (an NFS `.nfsXXXX`) is logged, never thrown —
 * a throw here would report a committed upload as failed and hide a real refusal.
 */
function discardStaging(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch (error) {
		console.error(`[mcp.upload_media] staging directory not removed: ${dir}: ${String(error)}`);
	}
}

/** Stage the bytes in `keyDir` and run them through THE ingest door. */
async function stageAndIngest(
	principal: Principal,
	media: Awaited<ReturnType<typeof resolveMediaToolContext>>,
	upload: { keyDir: string; bytes: Uint8Array; fileName: string },
): Promise<Awaited<ReturnType<typeof ingestAndPersist>>> {
	const { keyDir, bytes, fileName } = upload;
	// Stage exactly like the HTTP endpoint's single-shot branch: the receiver
	// sniffs the magic bytes against the extension and confines the write to
	// the per-user staging dir.
	const staged = await receiveUpload(
		// csrfToken is the HTTP endpoint's form-field CSRF twin; this in-process
		// caller never crosses a browser boundary, so there is nothing to echo.
		{
			keyDir,
			fileName,
			chunked: false,
			chunkIndex: 0,
			totalChunks: 1,
			blob: bytes,
			// One transfer, one identity: this caller stages the whole file in a
			// single shot, so it supplies its own id rather than letting the receiver
			// derive one from the file name.
			uploadId: crypto.randomUUID().replace(/-/g, ''),
			csrfToken: null,
		},
		principal.userId,
	);
	const tmpName = staged.tmpName;
	const extension = staged.extension;
	if (tmpName === undefined || extension === undefined || extension === '') {
		throw new DedaloError('request.invalid', {
			publicMessage: `Could not stage '${fileName}' (missing extension?).`,
		});
	}

	// Ingest + persist — the same path tool_upload's process_uploaded_file runs.
	const { spec, identity, pathOpts } = media;
	// THE CURATOR'S NAME (RCY-085): the caller's own file name — the base64
	// `filename` or the drop-box file's — stated to the ingest (its rank-1 human
	// name) AND to the record half (`original_file_name`), which otherwise falls
	// back to the deterministic media identifier. Only the last path segment of a
	// base64 name is a file name.
	const humanFileName = humanNameOf(fileName);
	// Ingest + persist + the av transcode through THE ingest door, which releases
	// the av build claim whatever throws (ingest_and_persist.ts).
	return ingestAndPersist(
		{
			spec,
			identity,
			pathOpts,
			userId: principal.userId,
			keyDir,
			tmpName,
			extension,
			...(humanFileName === '' ? {} : { originalFileName: humanFileName }),
		},
		// a single upload is no run: its write-back is an ordinary visible TM row
		{
			bulkProcessId: null,
			...(humanFileName === '' ? {} : { originalFileName: humanFileName }),
		},
	);
}

/**
 * Read the stored media variants of a media component: the files_info entries
 * (quality, existence, relative path) plus the server URL of each existing
 * variant.
 *
 * TWO GATES, in order (P1-3 / SEC-06, 2026-09-03): the read door's COMPONENT
 * key on (section_tipo, field) — the SECTION read grant AND the component's
 * own, the pair the human read demands, the read twin of the level >= 2
 * `uploadMedia` asserts — and THEN the record scope. Before, only the scope
 * ran, so a caller holding the section but level 0 on the media component
 * still received every variant's path and a fetch URL; and a caller granted
 * the component WITHOUT its section (SEC-11's shape) was served here what the
 * record page refused. The component key runs FIRST so a denied caller learns
 * nothing about the record's scope.
 */
interface MediaInfoEntry {
	quality: string;
	url: string | null;
	file_path: string | null;
	extension: string | null;
}

function toMediaInfoEntry(entry: unknown): MediaInfoEntry {
	const info = entry as {
		quality?: string;
		file_exist?: boolean;
		file_path?: string | null;
		extension?: string | null;
		external?: boolean;
	};
	const filePath = info.file_path ?? null;
	let url: string | null = null;
	if (info.file_exist === true && filePath !== null) {
		url = info.external === true ? filePath : `${config.media.webBase}${filePath}`;
	}
	return {
		quality: info.quality ?? '',
		file_path: filePath,
		extension: info.extension ?? null,
		url,
	};
}

function collectMediaInfoEntries(items: unknown): MediaInfoEntry[] {
	const entries: MediaInfoEntry[] = [];
	for (const item of Array.isArray(items) ? items : []) {
		const filesInfo = (item as { files_info?: unknown } | null)?.files_info;
		for (const entry of Array.isArray(filesInfo) ? filesInfo : []) {
			entries.push(toMediaInfoEntry(entry));
		}
	}
	return entries;
}

export async function getMediaInfo(
	principal: Principal,
	input: { section_tipo: string; section_id: number; field: string },
): Promise<{
	items: MediaInfoEntry[];
}> {
	const sectionTipo = assertValidTipo(input.section_tipo, 'mcp.media.section_tipo');
	const sectionId = exactRecordId(input.section_id);
	const fieldTipo = await resolveFieldReference(principal, sectionTipo, input.field);
	const { authorizeComponentRead } = await import('../../../core/security/read_door.ts');
	await authorizeComponentRead(
		{ principal, door: 'mcp.dedalo_get_media_info' },
		{ sectionTipo, componentTipo: fieldTipo, sectionId },
	);
	await assertRecordInScope(principal, sectionTipo, sectionId);

	const model = (await getModelByTipo(fieldTipo)) ?? '';
	const column = getColumnNameByModel(model);
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null || column === null) {
		throw new DedaloError('resource.not_found', {
			publicMessage: `'${fieldTipo}' does not resolve to stored media.`,
		});
	}
	const record = await readMatrixRecord(table, sectionTipo, sectionId);
	const columnData = record?.columns[column as keyof typeof record.columns];
	const items = (columnData as Record<string, unknown> | null)?.[fieldTipo];
	return { items: collectMediaInfoEntries(items) };
}

// ---------------------------------------------------------------------------
// Specs
// ---------------------------------------------------------------------------

const sourceShape = z.union([
	z.strictObject({
		kind: z.literal('path'),
		path: z
			.string()
			.describe('Absolute file path INSIDE DEDALO_MCP_MEDIA_IMPORT_DIR (else rejected).'),
	}),
	z.strictObject({
		kind: z.literal('base64'),
		data: z.string().describe('Base64-encoded file bytes (size-capped).'),
		filename: z.string().describe('Original file name incl. extension, e.g. "photo.jpg".'),
	}),
]);

export const MEDIA_SPECS: ToolSpec[] = [
	defineTool({
		name: 'dedalo_upload_media',
		title: 'Upload media to a record',
		description:
			'Upload a file (path inside the configured import dir, or base64) and ' +
			'attach it to a media field (image/av/pdf/svg/3d) of a record. Images ' +
			'regenerate their derived qualities synchronously; AV returns a job_id. ' +
			'A non-empty derivative_errors means the file IS stored and indexed but ' +
			'a derived tier is missing (rebuildable) — it is not an upload failure. ' +
			'notices names what the upload changed beyond the file (a PDF transcription ' +
			'that replaced existing text; Time Machine keeps the previous one).',
		tier: 'agent',
		write: true,
		activity: { what: 'UPLOAD COMPLETE' },
		annotations: {
			readOnlyHint: false,
			// The file REPLACES the one the field holds (the old master goes to deleted/),
			// and a PDF's transcription replaces the stored text (RCZ-177).
			destructiveHint: true,
			idempotentHint: false,
			openWorldHint: false,
		},
		inputShape: {
			section_tipo: z.string().describe('The record section tipo.'),
			section_id: z.number().describe('The record id.'),
			field: z.string().describe('The media field (tipo or label), e.g. "Image".'),
			source: sourceShape,
			lang: toolLang()
				.optional()
				.describe(
					"A project language (e.g. lg-spa) for translatable media; ignored for media with no language. Default: the request's data language.",
				),
		},
		handler: uploadMedia,
	}),
	defineTool({
		name: 'dedalo_get_media_info',
		title: 'Get media variants',
		description:
			'Read the stored variants of a media field on a record: quality, ' +
			'relative path, and the server URL of each existing file. Use it to ' +
			'verify an upload or fetch a rendering URL.',
		tier: 'agent',
		write: false,
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		inputShape: {
			section_tipo: z.string().describe('The record section tipo.'),
			section_id: z.number().describe('The record id.'),
			field: z.string().describe('The media field (tipo or label).'),
		},
		handler: getMediaInfo,
	}),
];
