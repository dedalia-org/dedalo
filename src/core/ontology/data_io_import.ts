/**
 * Ontology data IO — the IMPORT/remote half (UPDATE_PROCESS Phase 2).
 * PHP twins: class.ontology_data_io.php check_remote_server /
 * get_ontology_update_info / download_remote_ontology_file / import_from_file
 * / import_private_lists_from_file, and backup::import_from_copy_file.
 * The export half lives in data_io.ts (its header ledgered these functions as
 * deferred — that deferral closes here).
 *
 * SECURITY POSTURE (Opus-reviewed design; deliberately STRICTER than PHP —
 * ledgered as WC-023):
 *  - TLS peer verification stays ON (PHP passes ssl_verifypeer=false; Bun
 *    fetch verifies by default; self-signed masters use NODE_EXTRA_CA_CERTS).
 *    The module refuses to run with NODE_TLS_REJECT_UNAUTHORIZED=0.
 *  - Downloads: redirect:'error', streamed byte ceilings + stall guard —
 *    never an unbounded buffer.
 *  - Filenames are NEVER taken from remote data: the basename is CONSTRUCTED
 *    from the validated tld and confined under the versioned IO dir.
 *  - Decompression is streamed with byte + ratio ceilings (zip-bomb guard);
 *    the decompressed payload gets a COPY-shape sanity check BEFORE any
 *    destructive SQL.
 *  - Each file's DELETE + \copy runs in ONE psql transaction
 *    (ON_ERROR_STOP) — a failed COPY rolls its DELETE back (PHP deletes
 *    first and can leave a half-emptied table).
 * Identifier discipline: target tables come from a 2-entry allowlist and the
 * column list is MATRIX_COPY_COLUMNS. In the COPY script the data-derived
 * section_tipo rides a psql -v variable (:'tipo'), never interpolation.
 * The two statement helpers that cannot use a variable —
 * consolidateSectionCounter and normalizeOntologyTld — interpolate a tld that
 * `safeTld`/`requiredOntologyTld` has already constrained to `^[a-z]{2,}$`, so
 * the value cannot carry a quote, a space or a semicolon by construction.
 */

import {
	closeSync,
	createWriteStream,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	rmSync,
	statSync,
} from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { createGunzip } from 'node:zlib';
import { z } from 'zod';
import { isOntologyIoFileName } from '../../config/catalog/maintenance.ts';
import { config } from '../../config/config.ts';
import { readEnv } from '../../config/env.ts';
import { isSecureUpdateSource } from '../../config/readers.ts';
import { isJsonObject } from '../concepts/guards.ts';
import { MATRIX_COPY_COLUMNS } from '../db/matrix_write.ts';
import { pgIdent, pgLiteral, pgLiteralList, psqlCopyFile } from '../db/pg_quote.ts';
import { type ReportIssue, reportIssue } from '../errors/report_issue.ts';
import {
	connFromConfig,
	type DbConnDescriptor,
	runPsql,
	runPsqlScript,
} from '../install/pg_exec.ts';
import { isTestFixtureFile, isTestFixtureTld } from './core_tlds.ts';
import { fileSha256, isSafeSectionTipo, safeTld } from './data_io.ts';
import { importedMachineNameMessages } from './machine_name_reconcile.ts';
import { DATA_NOLAN, ONTOLOGY_MODEL, ONTOLOGY_TLD } from './ontology_tipos.ts';
import { requiredOntologyTld } from './tld.ts';

// ---------------------------------------------------------------------------
// Limits (Opus design constants)
// ---------------------------------------------------------------------------

export const CHECK_TIMEOUT_MS = 5_000; // preflight probe (PHP parity: 5 s)
export const DOWNLOAD_TIMEOUT_MS = 600_000; // per-file total deadline (PHP parity: 600 s)
export const DOWNLOAD_STALL_TIMEOUT_MS = 60_000; // per-read idle guard (PHP has none)
export const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024; // per .copy.gz
export const MAX_DECOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024; // hard ceiling
export const MAX_DECOMPRESSION_RATIO = 100; // out/in ceiling once in > 1 MiB
export const MAX_MANIFEST_FILES = 64;
const COPY_SANITY_LINES = 50;
const GZ_BASENAME_RE = /^(?:[a-z]{2,}|matrix|matrix_dd)\.copy\.gz$/;
const IMPORT_TABLE_ALLOWLIST: ReadonlySet<string> = new Set(['matrix_ontology', 'matrix_dd']);

/** The internal outcome every IO function returns (data_io.ts twin — `ok` is the discriminator, not a wire body). */
export interface OntologyIoResponse {
	ok: boolean;
	msg: string;
	/** Fixed sentences, and the ReportIssue of a caught failure (P2-23 — never raw text). */
	errors: (string | ReportIssue)[];
	[key: string]: unknown;
}

/** One configured ontology server (PHP ONTOLOGY_SERVERS entry). */
export interface OntologyServer {
	name: string;
	url: string;
	code: string;
}

/** One manifest file entry (PHP get_ontology_update_info files item). */
export const manifestFileItemSchema = z.object({
	tld: z.string().regex(/^(?:[a-z]{2,}|matrix|matrix_dd)$/),
	section_tipo: z.string().regex(/^[a-zA-Z0-9_]+$/),
	url: z.string().url(),
});
export type ManifestFileItem = z.infer<typeof manifestFileItemSchema>;

/**
 * Refuse to operate with process-wide TLS verification disabled — that env
 * var silently reverts every fetch to the PHP ssl_verifypeer=false posture
 * this port explicitly rejects (WC-023 D1).
 */
export function assertTlsVerificationOn(): void {
	if (readEnv('NODE_TLS_REJECT_UNAUTHORIZED') === '0') {
		throw new Error(
			'ontology ingest refused: NODE_TLS_REJECT_UNAUTHORIZED=0 disables TLS peer verification process-wide. Remove it; pin private CAs via NODE_EXTRA_CA_CERTS instead.',
		);
	}
}

/**
 * Confine a filename under a base dir and reject quote/backslash/whitespace bytes.
 * NOT the TO PROGRAM shell door (that is ontology/copy_program.ts, RCZ-158 — the
 * export side; nothing here hands a path to a shell): a stricter, older screen on
 * the import side's own paths.
 */
export function confinedPath(baseDir: string, fileName: string): string | null {
	if (fileName.includes('/') || fileName.includes('..') || fileName.includes('\0')) return null;
	const resolved = resolve(join(baseDir, fileName));
	if (!resolved.startsWith(resolve(baseDir) + sep)) return null;
	if (/['"\\\s]/.test(resolved)) return null;
	return resolved;
}

// ---------------------------------------------------------------------------
// 1. check_remote_server
// ---------------------------------------------------------------------------

/**
 * Probe one master server (PHP check_remote_server): POST the
 * get_server_ready_status rqo, 5 s timeout. Response mirrors PHP's
 * curl_request envelope: `data` is the decoded remote body (or false when it
 * could not be decoded) — a PAYLOAD, not a discriminator — and `code` the HTTP status.
 *
 * `check` names WHICH master role is being probed, and the remote answers only
 * for the role it actually holds (`dd_utils_api.get_server_ready_status`). It
 * defaults to 'ontology_server' — the caller this was written for — but the
 * update_code panel MUST pass 'code_server': asking a code-only master whether
 * it is an ontology server got a refusal, so its row rendered UNREACHABLE with
 * the radio disabled and no code update was ever startable (fixed 2026-08-15).
 */
export async function checkRemoteServer(
	server: OntologyServer,
	check: 'ontology_server' | 'code_server' = 'ontology_server',
): Promise<{
	data: unknown;
	msg: string;
	errors: (string | ReportIssue)[];
	code: number | null;
}> {
	assertTlsVerificationOn();
	const rqo = {
		dd_api: 'dd_utils_api',
		action: 'get_server_ready_status',
		prevent_lock: true,
		options: { check },
	};
	try {
		// JSON body, not PHP's `rqo=`-form-encoded: the TS API endpoint parses the
		// request body as JSON (server.ts request.json()) and 400s on a form body,
		// exactly like the vendored client's data_manager.request. A form-encoded
		// probe made every TS ontology/code master read back "Invalid JSON body"
		// and the update panel disabled its radio (render_update_ontology.js).
		const response = await fetch(server.url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(rqo),
			redirect: 'error',
			signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
		});
		const text = await response.text();
		let decoded: unknown = false;
		try {
			decoded = JSON.parse(text);
		} catch {
			decoded = false;
		}
		return {
			data: decoded,
			msg: response.ok
				? 'OK. Request done successfully'
				: `Error. bad server response code: ${response.status}`,
			errors: response.ok ? [] : [`bad server response code: ${response.status}`],
			code: response.status,
		};
	} catch (error) {
		// The fetch failure's text to the log; the row gets the registered body (P2-23).
		return {
			data: false,
			msg: 'Error. Request failed [check_remote_server]',
			errors: [
				reportIssue(error, {
					subsystem: 'ontology_data_io',
					subject: `check_remote_server ${server.name}`,
					code: 'maintenance.action_failed',
				}),
			],
			code: null,
		};
	}
}

// ---------------------------------------------------------------------------
// 2. get_ontology_update_info (SERVER side — build the manifest)
// ---------------------------------------------------------------------------

/**
 * Read-only versioned IO dir resolve (PHP get_ontology_io_path — no mkdir,
 * false when the version has no files). `baseDir` is a test seam.
 */
export function getOntologyIoPath(baseDir: string, version: readonly number[]): string | false {
	if (!Number.isInteger(version[0]) || !Number.isInteger(version[1])) return false;
	const ioPath = join(baseDir, `${version[0]}.${version[1]}`);
	return existsSync(ioPath) ? ioPath : false;
}

/**
 * Build the update manifest from the local IO dir (PHP SERVER-side
 * get_ontology_update_info): `info` = ontology.json verbatim, `files` = one
 * item per `<tld>.copy.gz` with the public download URL. `publicBaseUrl` is
 * the absolute URL prefix the files route serves (the ONTOLOGY_DATA_IO_URL
 * twin), already versioned by the caller. The suite's `test` fixture is never
 * served: its file, its `active_ontologies` entry and its digest are dropped
 * (a stale `test.copy.gz` on disk must not reach an installation).
 */
export function buildOntologyUpdateInfo(
	ioPath: string,
	publicBaseUrl: string,
): { data: { info: unknown; files: ManifestFileItem[] }; msg: string; errors: string[] } {
	const manifest: { info: unknown; files: ManifestFileItem[] } = { info: null, files: [] };
	for (const name of readdirSync(ioPath).sort()) {
		if (name === 'ontology.json') {
			try {
				manifest.info = withoutTestFixture(JSON.parse(readFileSync(join(ioPath, name), 'utf8')));
			} catch {
				// unreadable metadata stays null (PHP json_decode null)
			}
			continue;
		}
		const item = manifestFileItem(name, publicBaseUrl);
		if (item !== null) manifest.files.push(item);
	}
	// The manifest IS the payload: it becomes the envelope's `data` at the door.
	return { data: manifest, msg: 'OK. request done', errors: [] };
}

/** The manifest item of one IO-dir file: null for a non-package and for the suite's `test` fixture. */
function manifestFileItem(name: string, publicBaseUrl: string): ManifestFileItem | null {
	const tld = name.match(/^([a-z_]{2,})\.copy\.gz$/)?.[1];
	if (tld === undefined || isTestFixtureTld(tld)) return null;
	return {
		tld,
		section_tipo: tld === 'matrix' ? 'matrix' : `${tld}0`,
		url: `${publicBaseUrl}/${name}`,
	};
}

/**
 * The files route's admission: an IO-dir file name it may serve — the shared
 * grammar (isOntologyIoFileName) minus the suite's `test` fixture, which a stale
 * export may still hold on disk.
 */
export function isServableOntologyIoFile(name: string): boolean {
	return isOntologyIoFileName(name) && !isTestFixtureFile(name);
}

/** Is this `active_ontologies` entry the suite's `test` fixture? */
const isFixtureEntry = (entry: unknown): boolean =>
	isJsonObject(entry) && isTestFixtureTld(String(entry.tld ?? ''));

/** ontology.json minus the suite fixture's `active_ontologies` entry and digest. */
function withoutTestFixture(info: unknown): unknown {
	if (!isJsonObject(info)) return info;
	const out = { ...info };
	if (Array.isArray(out.active_ontologies)) {
		out.active_ontologies = out.active_ontologies.filter((entry) => !isFixtureEntry(entry));
	}
	if (isJsonObject(out.files_sha256)) {
		out.files_sha256 = Object.fromEntries(
			Object.entries(out.files_sha256).filter(([name]) => !isTestFixtureFile(name)),
		);
	}
	return out;
}

// ---------------------------------------------------------------------------
// 3. download_remote_ontology_file (hardened)
// ---------------------------------------------------------------------------

/**
 * U-41 — a fetched (or locally copied) ontology file must be the bytes the
 * master's manifest names (`info.files_sha256`, data_io.ts exportOntologyInfo),
 * checked BEFORE anything decompresses it. Null when it matches or when no
 * digest is declared (an older master — the caller warns); otherwise the file
 * is DELETED and the refusal returned.
 */
export async function digestRefusal(
	filePath: string,
	expectedSha256: string | undefined,
): Promise<{ msg: string; error: string } | null> {
	if (expectedSha256 === undefined) return null;
	if ((await fileSha256(filePath)) === expectedSha256) return null;
	rmSync(filePath, { force: true });
	return {
		msg: 'Error. Ontology file does not match the master manifest',
		error: `sha256 mismatch: ${basename(filePath)}`,
	};
}

/**
 * The download's origin must be the configured master's, AND satisfy the
 * update-source transport rule (U-24: https, or http on loopback / under the
 * development seam) — re-checked here although config already dropped an http
 * master, because this is the door the bytes come through.
 */
function sourceOriginError(
	parsed: URL,
	configuredOrigin: string,
	allowHttp: boolean,
): { msg: string; error: string } | null {
	if (parsed.origin !== configuredOrigin) {
		return {
			msg: 'Error. URL origin does not match the configured ontology server',
			error: `origin mismatch: ${parsed.origin} != ${configuredOrigin}`,
		};
	}
	return isSecureUpdateSource(parsed.href, allowHttp)
		? null
		: {
				msg: 'Error. An ontology master must be reached over https',
				error: `insecure source: ${parsed.origin}`,
			};
}

/**
 * The checks a COMPLETED download must pass before it is reported ok: not
 * empty, and — when the manifest names one — the expected sha256 (U-41). On
 * refusal the file is removed.
 */
async function completedDownloadRefusal(
	filePath: string,
	total: number,
	expectedSha256: string | undefined,
): Promise<{ msg: string; error: string } | null> {
	if (total === 0) {
		rmSync(filePath, { force: true });
		return { msg: 'Error. empty data', error: 'empty data' };
	}
	return digestRefusal(filePath, expectedSha256);
}

/**
 * A download that threw (P2-23): the fetch / stream / fs text to the log, the
 * ReportIssue naming the file to the response.
 */
function downloadIssue(error: unknown, basenameOfFile: string): ReportIssue {
	return reportIssue(error, {
		subsystem: 'ontology_data_io',
		subject: `download ${basenameOfFile}`,
		code: 'maintenance.action_failed',
	});
}

function failOntologyIo(
	response: OntologyIoResponse,
	msg: string,
	error: string,
): OntologyIoResponse {
	response.msg = msg;
	response.errors.push(error);
	return response;
}

function parseRemoteOntologyUrl(url: string): URL | null {
	try {
		return new URL(url);
	} catch {
		// swallow:probe invalid URL string returns null for caller response
		return null;
	}
}

function validateRemoteOntologyTarget(options: {
	url: string;
	configuredOrigin: string;
	expectedBasename: string;
	targetDir: string;
	allowHttp?: boolean;
}): { parsed: URL; filePath: string } | { msg: string; error: string } {
	const parsed = parseRemoteOntologyUrl(options.url);
	if (parsed === null) {
		return { msg: 'Error. Invalid URL provided', error: 'Invalid URL provided' };
	}
	const originError = sourceOriginError(
		parsed,
		options.configuredOrigin,
		options.allowHttp ?? config.update.httpSourcesDev,
	);
	if (originError !== null) return originError;
	if (basename(parsed.pathname) !== options.expectedBasename) {
		return {
			msg: 'Error. URL file name does not match the expected ontology file',
			error: `basename mismatch: ${basename(parsed.pathname)}`,
		};
	}
	return validateOntologyBasenameAndPath(options.targetDir, options.expectedBasename, parsed);
}

function validateOntologyBasenameAndPath(
	targetDir: string,
	expectedBasename: string,
	parsed: URL,
): { parsed: URL; filePath: string } | { msg: string; error: string } {
	if (!GZ_BASENAME_RE.test(expectedBasename) && expectedBasename !== 'ontology.json') {
		return {
			msg: 'Error. Disallowed ontology file name',
			error: `disallowed basename: ${expectedBasename}`,
		};
	}
	const filePath = confinedPath(targetDir, expectedBasename);
	if (filePath === null) {
		return { msg: 'Error. Unconfined download path', error: 'unconfined download path' };
	}
	return { parsed, filePath };
}

async function readChunkWithStallTimeout(
	reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>> {
	let stallTimer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			reader.read(),
			new Promise<never>((_, reject) => {
				stallTimer = setTimeout(
					() => reject(new Error('download stalled')),
					DOWNLOAD_STALL_TIMEOUT_MS,
				);
			}),
		]);
	} finally {
		if (stallTimer !== undefined) clearTimeout(stallTimer);
	}
}

async function writeChunkWithDrain(
	sink: ReturnType<typeof createWriteStream>,
	chunk: Uint8Array,
): Promise<void> {
	if (sink.write(chunk)) return;
	await new Promise<void>((resolveDrain, rejectDrain) => {
		const onErr = (err: unknown) => rejectDrain(err);
		sink.once('error', onErr);
		sink.once('drain', () => {
			sink.off('error', onErr);
			resolveDrain();
		});
	});
}

async function finalizeDownloadStream(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	sink: ReturnType<typeof createWriteStream>,
	completed: boolean,
): Promise<void> {
	if (!completed) {
		await reader.cancel().catch(() => {
			// swallow:cleanup best-effort stream cancel after interrupted download
		});
	}
	await new Promise<void>((resolveEnd) => sink.end(() => resolveEnd()));
	reader.releaseLock();
}

async function streamBodyToFile(
	body: ReadableStream<Uint8Array>,
	filePath: string,
): Promise<number> {
	const reader = body.getReader();
	const sink = createWriteStream(filePath);
	// SEC7-118: track sink errors, clear chunk stall timer in finally, and cancel reader on exit/error.
	let sinkError: unknown = null;
	sink.on('error', (err) => {
		sinkError = err;
	});
	let total = 0;
	let completed = false;
	try {
		for (;;) {
			const chunk = await readChunkWithStallTimeout(reader);
			if (sinkError !== null) throw sinkError;
			if (chunk.done) {
				completed = true;
				break;
			}
			total += chunk.value.byteLength;
			if (total > MAX_DOWNLOAD_BYTES) {
				throw new Error(`download exceeds the ${MAX_DOWNLOAD_BYTES}-byte cap`);
			}
			await writeChunkWithDrain(sink, chunk.value);
		}
	} finally {
		await finalizeDownloadStream(reader, sink, completed);
	}
	if (sinkError !== null) throw sinkError;
	return total;
}

function remoteBodyRefusal(remote: Response): { msg: string; error: string } | null {
	if (!remote.ok) {
		return {
			msg: `Error. bad server response code: ${remote.status}`,
			error: `bad server response code: ${remote.status}`,
		};
	}
	const declared = Number(remote.headers.get('content-length') ?? '0');
	if (declared > MAX_DOWNLOAD_BYTES) {
		return {
			msg: 'Error. Remote file exceeds the download size cap',
			error: `content-length ${declared} > ${MAX_DOWNLOAD_BYTES}`,
		};
	}
	if (remote.body === null) {
		return { msg: 'Error. empty data', error: 'empty data' };
	}
	return null;
}

/**
 * Download one ontology file (PHP download_remote_ontology_file, hardened —
 * WC-023 D1/D2/D3/D5): the URL must parse, sit on `configuredOrigin` (the
 * operator-config server origin — remote manifests never choose the network
 * target), and end with `expectedBasename` (constructed from the validated
 * tld, never taken from the manifest). Streams to `<targetDir>/<basename>`
 * under byte + stall ceilings; redirects are refused. With `expectedSha256`
 * the completed file must hash to it (digestRefusal) before it is reported ok.
 */
export async function downloadRemoteOntologyFile(options: {
	url: string;
	configuredOrigin: string;
	expectedBasename: string;
	targetDir: string;
	/** The U-24 development seam (default: config.update.httpSourcesDev). */
	allowHttp?: boolean;
	/** The manifest's sha256 of this file (U-41); absent = unverified (older master). */
	expectedSha256?: string | undefined;
}): Promise<OntologyIoResponse> {
	assertTlsVerificationOn();
	const response: OntologyIoResponse = { ok: false, msg: '', errors: [] };
	const started = Date.now();
	const target = validateRemoteOntologyTarget(options);
	if (!('filePath' in target)) return failOntologyIo(response, target.msg, target.error);

	try {
		mkdirSync(options.targetDir, { recursive: true });
		const remote = await fetch(target.parsed, {
			redirect: 'error',
			signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
		});
		const bodyError = remoteBodyRefusal(remote);
		if (bodyError !== null) return failOntologyIo(response, bodyError.msg, bodyError.error);
		const total = await streamBodyToFile(
			remote.body as ReadableStream<Uint8Array>,
			target.filePath,
		);
		const rejected = await completedDownloadRefusal(target.filePath, total, options.expectedSha256);
		if (rejected !== null) return failOntologyIo(response, rejected.msg, rejected.error);
		response.ok = true;
		response.msg = `OK. Request done successfully [download_remote_ontology_file] file: ${options.expectedBasename}`;
		response.file_path = target.filePath;
		response.file_size = total;
		response.total_time = Date.now() - started;
		return response;
	} catch (error) {
		rmSync(target.filePath, { force: true });
		response.msg = 'Error. Request failed [download_remote_ontology_file]';
		response.errors.push(downloadIssue(error, options.expectedBasename));
		return response;
	}
}

// ---------------------------------------------------------------------------
// 4. Decompression + COPY-shape sanity (zip-bomb guards)
// ---------------------------------------------------------------------------

/**
 * Stream-gunzip `srcPath` to `destPath` under byte + ratio ceilings
 * (WC-023 D6). Throws on any ceiling trip or zlib error; the partial output
 * file is removed.
 */
export async function gunzipWithCaps(srcPath: string, destPath: string): Promise<number> {
	const compressedSize = statSync(srcPath).size;
	const gunzip = createGunzip();
	const sink = createWriteStream(destPath);
	let out = 0;
	try {
		await new Promise<void>((resolveDone, reject) => {
			gunzip.on('data', (chunk: Buffer) => {
				out += chunk.byteLength;
				if (out > MAX_DECOMPRESSED_BYTES) {
					gunzip.destroy(
						new Error(`decompressed output exceeds the ${MAX_DECOMPRESSED_BYTES}-byte cap`),
					);
					return;
				}
				if (compressedSize > 1024 * 1024 && out / compressedSize > MAX_DECOMPRESSION_RATIO) {
					gunzip.destroy(
						new Error(`decompression ratio exceeds ${MAX_DECOMPRESSION_RATIO}x (zip bomb?)`),
					);
					return;
				}
				if (!sink.write(chunk)) {
					gunzip.pause();
					sink.once('drain', () => gunzip.resume());
				}
			});
			gunzip.on('error', reject);
			gunzip.on('end', () => {
				sink.end(() => resolveDone());
			});
			const source = readFileSync(srcPath);
			gunzip.end(source);
		});
		return out;
	} catch (error) {
		sink.destroy();
		rmSync(destPath, { force: true });
		throw error;
	}
}

/**
 * Cheap COPY-text smoke test BEFORE any destructive SQL (WC-023 D8): no NUL
 * bytes, and the first non-empty lines carry exactly the MATRIX_COPY_COLUMNS
 * tab arity. An EMPTY file is valid (PHP: empty export = no-op). psql
 * ON_ERROR_STOP stays the real parser.
 */
export function copySanityCheck(filePath: string, columnCount: number): string | null {
	const size = statSync(filePath).size;
	if (size === 0) return null; // valid empty export
	// Bounded read: only the first 512 KiB, never the whole (possibly huge) file.
	const fd = openSync(filePath, 'r');
	const buffer = Buffer.alloc(Math.min(size, 512 * 1024));
	try {
		readSync(fd, buffer, 0, buffer.length, 0);
	} finally {
		closeSync(fd);
	}
	if (buffer.includes(0)) return 'payload carries NUL bytes — not COPY text';
	const sample = buffer.toString('utf8');
	const lines = sample.split('\n').filter((line) => line !== '');
	const expectedTabs = columnCount - 1;
	for (const line of lines.slice(0, COPY_SANITY_LINES)) {
		// The final sampled line may be truncated mid-row — tolerate fewer
		// tabs there; every complete line must match exactly.
		const tabs = line.split('\t').length - 1;
		if (tabs !== expectedTabs && line !== lines[lines.length - 1]) {
			return `line arity mismatch: expected ${expectedTabs} tabs, found ${tabs}`;
		}
	}
	return null;
}

// ---------------------------------------------------------------------------
// 5. import_from_copy_file (the backup::import_from_copy_file twin)
// ---------------------------------------------------------------------------

export interface ImportCopyFileOptions {
	/** Required unless deleteTable=true — scopes the DELETE. */
	sectionTipo?: string;
	/** A `.copy.gz` (gunzipped here under caps) or an uncompressed `.copy`. */
	filePath: string;
	matrixTable: 'matrix_ontology' | 'matrix_dd';
	/** true = whole-table replace (matrix_dd); false = scoped DELETE. */
	deleteTable?: boolean;
	/**
	 * What a ZERO-BYTE file MEANS — the two callers disagree, so each says it (U-17):
	 *  - `'nothing_to_import'` (default — the IMPORT path): an empty package is a
	 *    no-op and the slice keeps its rows (PHP backup::import_from_copy_file
	 *    parity). Kept deliberately: an empty `.copy` reaching an import is far
	 *    more likely a truncated/failed export on the master than a master that
	 *    really emptied a whole TLD, and the import path must never wipe a TLD on
	 *    that guess. A master that wants a TLD gone deletes its registry row.
	 *  - `'empty_slice'` (the RESTORE path — ontology_update restoreSnapshots): the
	 *    file is a snapshot of what the slice WAS, and empty means "had no rows".
	 *    The scoped DELETE runs and nothing is copied back — restoring a TLD that
	 *    was empty before the import leaves it empty. (Skipping it was defect D9: a
	 *    restore that kept the imported rows while reporting them restored.)
	 */
	emptyFile?: 'nothing_to_import' | 'empty_slice';
	/** Test/scratch-DB seam; defaults to the configured live DB. */
	conn?: DbConnDescriptor;
}

/** The option checks of importFromCopyFile (PHP parity + allowlists); null = valid. */
function importOptionsRefusal(
	options: ImportCopyFileOptions,
	deleteTable: boolean,
): { msg: string; error: string } | null {
	if (!IMPORT_TABLE_ALLOWLIST.has(options.matrixTable)) {
		return {
			msg: 'Error. Invalid matrix_table',
			error: `matrix_table not allowlisted: ${options.matrixTable}`,
		};
	}
	const tipo = options.sectionTipo;
	if (!deleteTable && (tipo === undefined || !isSafeSectionTipo(tipo))) {
		return {
			msg: 'Error. Invalid section_tipo',
			error: 'section_tipo is mandatory when delete_table is false',
		};
	}
	return filePathRefusal(options.filePath);
}

/** The staged file must be a screened path that exists (it is inlined into a `\copy`). */
function filePathRefusal(filePath: string): { msg: string; error: string } | null {
	if (/^[a-zA-Z0-9_/.-]+$/.test(filePath) && existsSync(filePath)) return null;
	return { msg: 'Error. Invalid file_path', error: `file_path is not valid: ${filePath}` };
}

/** A failed psql import (P2-23): psql's own text to the log, the issue naming the file to the report. */
function psqlImportIssue(stderr: string, filePath: string): ReportIssue {
	return reportIssue(new Error(`psql import failed: ${stderr.trim()}`), {
		subsystem: 'ontology_data_io',
		subject: `psql import failed: ${basename(filePath)}`,
		code: 'maintenance.action_failed',
	});
}

/** The plain `.copy` to load: a `.gz` is gunzipped next to it under caps (`temp`: remove after). */
async function uncompressedCopyFile(
	filePath: string,
): Promise<{ path: string; temp: boolean } | { error: ReportIssue }> {
	if (!filePath.endsWith('.gz')) return { path: filePath, temp: false };
	const path = filePath.slice(0, -'.gz'.length);
	try {
		await gunzipWithCaps(filePath, path);
		return { path, temp: true };
	} catch (error) {
		return {
			error: reportIssue(error, {
				subsystem: 'ontology_data_io',
				subject: `decompress failed: ${basename(filePath)}`,
				code: 'maintenance.action_failed',
			}),
		};
	}
}

/**
 * The two lines that load a staged `.copy` into a transaction-local stage table
 * shaped like `table` — shared by the scoped import and the import census
 * (`stagedOntologyDiff`), so both read the file through the same statement.
 * `uncompressed` is a regex-screened, confined path, quoted for psql's `\copy`
 * lexer by pg_quote.psqlCopyFile (psql cannot interpolate inside it).
 */
function stageCopyLines(table: string, uncompressed: string): string[] {
	const columnsList = MATRIX_COPY_COLUMNS.map(pgIdent).join(',');
	return [
		`CREATE TEMP TABLE dd_import_stage (LIKE ${pgIdent(table)} INCLUDING DEFAULTS) ON COMMIT DROP;`,
		`\\copy dd_import_stage (${columnsList}) FROM ${psqlCopyFile(uncompressed)}`,
	];
}

/**
 * DELETE + `\copy FROM` one staged ontology file in ONE psql transaction
 * (PHP backup::import_from_copy_file, atomicity added — WC-023 D7). PHP msg
 * bytes preserved on the empty-export and success paths. A zero-byte file
 * follows `options.emptyFile` (see ImportCopyFileOptions).
 */
export async function importFromCopyFile(
	options: ImportCopyFileOptions,
): Promise<OntologyIoResponse> {
	const response: OntologyIoResponse = { ok: false, msg: '', errors: [] };
	const started = Date.now();
	const conn = options.conn ?? connFromConfig();
	const deleteTable = options.deleteTable === true;

	const refusal = importOptionsRefusal(options, deleteTable);
	if (refusal !== null) {
		response.errors.push(refusal.error);
		response.msg = refusal.msg;
		return response;
	}
	const source = await uncompressedCopyFile(options.filePath);
	if ('error' in source) {
		response.errors.push(source.error);
		response.msg = 'Error. Failed to decompress file';
		return response;
	}

	try {
		// -- an empty IMPORT is a no-op (PHP: skip the DELETE entirely); an empty
		//    RESTORE still runs it (ImportCopyFileOptions.emptyFile).
		if (statSync(source.path).size === 0 && options.emptyFile !== 'empty_slice') {
			response.ok = true;
			response.msg = `OK. Empty export, nothing to import [import_from_copy_file] ${basename(options.filePath)}`;
			return response;
		}

		// -- COPY-shape sanity BEFORE the destructive statement (an empty file passes)
		const sanity = copySanityCheck(source.path, MATRIX_COPY_COLUMNS.length);
		if (sanity !== null) {
			response.errors.push(`copy sanity check failed: ${sanity}`);
			response.msg = 'Error. Staged file failed the COPY sanity check';
			return response;
		}

		// -- one transaction: DELETE (scoped or whole) + \copy FROM the staged
		//    file. Identifiers are static; the tipo rides a psql variable.
		//
		// SECTION-SCOPED IMPORT LANDS IN THE TARGET SECTION, BY CONSTRUCTION.
		//
		// A `.copy.gz` carries the `section_tipo` it was EXPORTED with, while the
		// caller's `sectionTipo` is recomputed from the validated target tld. A
		// straight `\copy` into the table honoured the FILE and ignored the target:
		// importing an `objet0` export as tld `object` deleted the (empty) object0,
		// re-inserted the rows as `objet0` — duplicating them, or violating the
		// (section_id, section_tipo) unique index if objet0 still existed — and left
		// the target section empty. Every downstream guard then looked correct while
		// operating on nothing.
		//
		// Staging through a TEMP table and projecting `:'tipo'` over the file's own
		// column makes the target authoritative: the rows land where the caller said,
		// which is what makes export-as-X / import-as-Y a real tld rename rather than
		// a duplication. The whole-table path (matrix_dd) has no single target tipo
		// and keeps the direct COPY.
		const uncompressed = source.path;
		const columnsList = MATRIX_COPY_COLUMNS.map(pgIdent).join(',');
		const projected = MATRIX_COPY_COLUMNS.map((column) =>
			column === 'section_tipo' ? `:'tipo'` : pgIdent(column),
		).join(',');
		const script = deleteTable
			? [
					'BEGIN;',
					`DELETE FROM ${pgIdent(options.matrixTable)};`,
					`\\copy ${pgIdent(options.matrixTable)} (${columnsList}) FROM ${psqlCopyFile(uncompressed)}`,
					'COMMIT;',
					'',
				].join('\n')
			: [
					'BEGIN;',
					`DELETE FROM ${pgIdent(options.matrixTable)} WHERE section_tipo = :'tipo';`,
					...stageCopyLines(options.matrixTable, uncompressed),
					`INSERT INTO ${pgIdent(options.matrixTable)} (${columnsList}) SELECT ${projected} FROM dd_import_stage;`,
					'COMMIT;',
					'',
				].join('\n');
		const scriptPath = `${uncompressed}.import.sql`;
		if (confinedPath(resolve(uncompressed, '..'), basename(scriptPath)) === null) {
			response.errors.push('unconfined staging path');
			response.msg = 'Error. Unconfined staging path';
			return response;
		}
		await Bun.write(scriptPath, script);
		try {
			const args = ['-v', 'ON_ERROR_STOP=1'];
			if (!deleteTable) args.push('-v', `tipo=${options.sectionTipo}`);
			args.push('-f', scriptPath);
			const run = await runPsql(conn, args);
			if (run.exitCode !== 0) {
				response.errors.push(psqlImportIssue(run.stderr, options.filePath));
				response.msg = 'Error. Failed to copy data from file';
				return response;
			}
		} finally {
			rmSync(scriptPath, { force: true });
		}

		// -- sequence bump (PHP parity; non-fatal)
		const setval = await runPsqlScript(
			conn,
			`SELECT setval(${pgLiteral(pgIdent(`${options.matrixTable}_id_seq`))}, (SELECT MAX(id) FROM ${pgIdent(options.matrixTable)})+1);`,
		);
		if (setval.exitCode !== 0) {
			console.warn(`[data_io_import] sequence bump failed (non-fatal): ${setval.stderr.trim()}`);
		}

		response.ok = true;
		response.msg = `OK. Request done successfully [import_from_copy_file] ${basename(options.filePath)} | ${Date.now() - started} ms`;
		return response;
	} finally {
		if (source.temp) rmSync(source.path, { force: true });
	}
}

// ---------------------------------------------------------------------------
// 5b. The import CENSUS — what a staged package would remove or re-model (U-14)
// ---------------------------------------------------------------------------

/** A model reference as stored (the record's ontology6 locator); null = none. */
export type StoredModelLocator = { section_tipo?: unknown; section_id?: unknown } | null;

/** One node of `<tld>0` the staged package drops (`to` null) or re-models. */
export interface StagedSliceChange {
	sectionId: number;
	kind: 'removed' | 'remodelled';
	from: StoredModelLocator;
	to: StoredModelLocator;
}

/**
 * The census diff of one staged ontology package against the CURRENT rows of
 * its section, READ-ONLY (D-6: report, never refuse). Answers the section_ids
 * present now and absent from the package (`removed`), and the ones whose model
 * reference (ontology6 — the relation the parser reads the model from) differs
 * (`remodelled`), with both stored locators; null when the diff itself failed.
 * Resolving a locator to a model is the caller's (parser helpers).
 *
 * WHY A TEMP TABLE IN THE DATABASE, not a JS read of the file: the staged file
 * is COPY TEXT (backslash escapes, `\N`), and the only parser of it this module
 * trusts is the server's own COPY — the same `stageCopyLines` statement the
 * import runs, so the census reads exactly what the import would load. The
 * diff is then one hash join in SQL over two narrow projections, one psql
 * round trip per TLD, with no row ever shipped to the engine: an import
 * without removals pays one COPY of its package into a session-local table.
 * Writes nothing shared: the stage is `TEMP … ON COMMIT DROP`, the diff runs
 * after `SET TRANSACTION READ ONLY` (so a stray write would fail, not land),
 * and the transaction ROLLS BACK. (`BEGIN READ ONLY` is not usable: it refuses
 * the CREATE TEMP TABLE.)
 *
 * Identity: a node's tipo is `<tld><section_id>` on both sides — the import
 * projects the target section over the file's and normalizes ontology7 to the
 * target tld, so section_id is the join key. A zero-byte package imports
 * nothing (importFromCopyFile's import semantics), so it removes nothing: [].
 */
export async function stagedOntologyDiff(
	sectionTipo: string,
	stagedPath: string,
	conn: DbConnDescriptor = connFromConfig(),
): Promise<StagedSliceChange[] | null> {
	if (!isSafeSectionTipo(sectionTipo) || !/^[a-zA-Z0-9_/.-]+$/.test(stagedPath)) return null;
	if (!existsSync(stagedPath)) return null;
	if (statSync(stagedPath).size === 0) return [];
	const model = `relation->'${ONTOLOGY_MODEL}'->0`;
	const script = [
		'BEGIN;',
		...stageCopyLines('matrix_ontology', stagedPath),
		'SET TRANSACTION READ ONLY;',
		`SELECT coalesce(json_agg(json_build_object(
		         'sectionId', cur.section_id,
		         'kind', CASE WHEN stg.section_id IS NULL THEN 'removed' ELSE 'remodelled' END,
		         'from', cur.m, 'to', stg.m) ORDER BY cur.section_id), '[]'::json)
		   FROM (SELECT section_id, ${model} AS m FROM matrix_ontology WHERE section_tipo = :'tipo') cur
		   LEFT JOIN (SELECT DISTINCT ON (section_id) section_id, ${model} AS m FROM dd_import_stage) stg
		     ON stg.section_id = cur.section_id
		  WHERE stg.section_id IS NULL
		     OR (cur.m->>'section_tipo', cur.m->>'section_id') IS DISTINCT FROM (stg.m->>'section_tipo', stg.m->>'section_id');`,
		'ROLLBACK;',
		'',
	].join('\n');
	const run = await runPsqlScript(conn, script, {
		flags: ['-q', '-t', '-A', '-v', `tipo=${sectionTipo}`],
	});
	if (run.exitCode !== 0) return null;
	return parseJsonLine<StagedSliceChange[]>(run.stdout);
}

/** The single JSON value a `-q -t -A` psql run printed; null when it is not one. */
function parseJsonLine<T>(stdout: string): T | null {
	try {
		return JSON.parse(stdout.trim()) as T;
	} catch {
		return null;
	}
}

/**
 * How many records each section tipo stores, summed over `tables` (the caller
 * passes the matrix record-table allowlist, db/matrix.ts) — READ-ONLY, ONE
 * statement: the tables that do not exist on this install are skipped by the
 * information_schema join, so no per-install list is needed. Null on failure.
 * Every tipo and table is screened before it is inlined (no psql variable can
 * carry an array into `format()`); `format('%I', '%L')` quotes them again.
 */
export async function countRecordsBySectionTipo(
	tipos: readonly string[],
	tables: readonly string[],
	conn: DbConnDescriptor = connFromConfig(),
): Promise<Record<string, number> | null> {
	if (tipos.length === 0) return {};
	const safeTables = tables.filter((table) => /^[a-z_]+$/.test(table));
	if (!tipos.every(isSafeSectionTipo) || safeTables.length === 0) return null;
	const array = (values: readonly string[]) => `ARRAY[${pgLiteralList(values)}]::text[]`;
	const script = `BEGIN READ ONLY;
SELECT coalesce(json_object_agg(tipo, n), '{}'::json) FROM (
  SELECT s.tipo, sum((xpath('/row/c/text()', query_to_xml(
           format('SELECT count(*) AS c FROM %I WHERE section_tipo = %L', t.table_name, s.tipo),
           false, true, '')))[1]::text::bigint) AS n
    FROM information_schema.tables t CROSS JOIN unnest(${array(tipos)}) AS s(tipo)
   WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE'
     AND t.table_name = ANY(${array(safeTables)})
   GROUP BY s.tipo) q;
ROLLBACK;
`;
	const run = await runPsqlScript(conn, script, { flags: ['-q', '-t', '-A'] });
	if (run.exitCode !== 0) return null;
	return parseJsonLine<Record<string, number>>(run.stdout);
}

// ---------------------------------------------------------------------------
// 6. import_from_file / import_private_lists_from_file + counter consolidation
// ---------------------------------------------------------------------------

/**
 * Re-sync one section's matrix_counter row to MAX(section_id) after a COPY
 * load (PHP counter::consolidate_counter; the hierarchy_import GREATEST
 * upsert, scoped to one tipo).
 */
export async function consolidateSectionCounter(
	sectionTipo: string,
	matrixTable: string,
	conn: DbConnDescriptor = connFromConfig(),
): Promise<boolean> {
	if (!isSafeSectionTipo(sectionTipo) || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(matrixTable))
		return false;
	// The already-validated tipo is inlined as a pg_quote literal (psql never
	// substitutes inside one) — no `-v tipo=` variable for a one-statement script.
	// High-water mark, not MAX(live section_id) — see hierarchy_import and
	// matrix_write.ts counterFloorExpression (P0-14): a counter row this CREATES
	// must not restart inside the ids of records deleted before the import.
	const sql = `INSERT INTO matrix_counter (tipo, value)
SELECT live.section_tipo,
       GREATEST(live.max_id, COALESCE((SELECT MAX(tm.section_id) FROM matrix_time_machine tm WHERE tm.section_tipo = live.section_tipo), 0))
  FROM (SELECT section_tipo, MAX(section_id) AS max_id FROM ${pgIdent(matrixTable)} WHERE section_tipo = ${pgLiteral(sectionTipo)} GROUP BY section_tipo) live
ON CONFLICT (tipo) DO UPDATE SET value = GREATEST(matrix_counter.value, EXCLUDED.value);`;
	const run = await runPsqlScript(conn, sql);
	return run.exitCode === 0;
}

/**
 * THE ONT-TLD POST-COPY NORMALIZATION — and the one door a global TLD RENAME
 * actually goes through.
 *
 * A `.copy.gz` carries whatever `ontology7` its rows were EXPORTED with, while
 * the import recomputes `section_tipo` from the TARGET tld. Export `objet` and
 * import it as `object` — which is exactly how a tld is renamed in the ontology
 * master and redistributed — and every row lands in section `object0` still
 * declaring `objet`. The parser derives a node's identity from the record's own
 * `ontology7`, not from its section, so the whole ontology would parse into the
 * OLD namespace: `ontology_state`'s `foreign` drift, a thousand rows at a time.
 *
 * Forcing the target tld here makes export-as-X / import-as-Y a first-class
 * rename instead of a trap. It is also the only enforcement this door can have:
 * the COPY streams straight into the table through `psql`, so neither the birth
 * stamp (record_defaults.ts) nor the save refusal (save_component.ts) ever sees
 * these rows.
 *
 * TWO DELIBERATE LIMITS:
 *  - rows with NO `string` column at all are left alone. Those carry no term and
 *    no properties — contentless shells, not nodes — and stamping a tld on one
 *    would MATERIALIZE a nameless node in the ontology tree, which is worse than
 *    the invisibility it fixes. `ontology_state`'s `tldless` drift reports them
 *    instead. ("Has a `string` column" is a sound proxy for "is a real node":
 *    both `ontology5` and `ontology7` live there.)
 *  - the RESTORE path (ontology_update's snapshot rollback) does NOT call this.
 *    A restore's contract is "put back exactly what was here", not "improve it";
 *    silently rewriting values during a rollback would make the rollback a lie.
 *
 * Driven by the TARGET SECTION, not by the manifest's tld string: the section is
 * where the rows actually landed, and `requiredOntologyTld` is the one place the
 * rule lives. That also makes the not-governed cases fall out for free rather
 * than needing a caller-side list — `localontology0`, and the whole-table
 * manifest entries `matrix` / `matrix_dd`, whose section tipo is not `<tld>0`
 * shaped at all. Returns 0 for those: nothing to normalize is not a failure.
 *
 * The derived tld is `safeTld`-validated by construction (`^[a-z]{2,}$`), so it
 * and the section tipo are safe to inline — the same posture as
 * consolidateSectionCounter above.
 * Returns the number of rows rewritten, or null when the statement failed.
 */
export async function normalizeOntologyTld(
	sectionTipo: string,
	conn: DbConnDescriptor = connFromConfig(),
): Promise<number | null> {
	const tld = requiredOntologyTld(sectionTipo);
	if (tld === null) return 0;
	const item = `[{"id": 1, "lang": "${DATA_NOLAN}", "value": "${tld}"}]`;
	// THE SHAPE TEST IS "IS THIS A NODE", NOT "IS `string` NON-NULL".
	//   - `jsonb_typeof(...) = 'object'` — a row whose `string` is a JSON SCALAR
	//     makes jsonb_set raise "cannot set path in scalar", and ON_ERROR_STOP
	//     then aborts the WHOLE section's normalization for one bad row.
	//   - `EXISTS (… keys except ontology7)` — the contentless-shell skip the
	//     header promises. `IS NOT NULL` only skipped SQL NULL, so `{}` and a row
	//     carrying nothing but its own ontology7 still got stamped and
	//     MATERIALIZED as a nameless node in the ontology tree — the outcome the
	//     skip exists to prevent. A real node always carries at least one other
	//     component (its ontology5 term).
	const statement = `WITH upd AS (
  UPDATE "matrix_ontology"
     SET "string" = jsonb_set("string", '{${ONTOLOGY_TLD}}', ${pgLiteral(item)}::jsonb)
   WHERE section_tipo = ${pgLiteral(sectionTipo)}
     AND jsonb_typeof("string") = 'object'
     AND EXISTS (
           SELECT 1 FROM jsonb_object_keys("string") AS k(key)
            WHERE k.key <> '${ONTOLOGY_TLD}'
         )
     AND ("string"->'${ONTOLOGY_TLD}'->0->>'value') IS DISTINCT FROM ${pgLiteral(tld)}
  RETURNING 1
) SELECT count(*) FROM upd;`;
	// runPsqlScript's `-X`: a server-side ~/.psqlrc (\timing, \pset …) prints banners
	// on STDOUT, which is the only thing this function reads. Without it a developer's
	// rc file turned a successful rewrite into an unparseable count — and, before the
	// callers were made fatal, into a silently skipped normalization.
	const run = await runPsqlScript(conn, statement, { flags: ['-t', '-A'] });
	if (run.exitCode !== 0) return null;
	const rewritten = Number.parseInt(run.stdout.trim(), 10);
	return Number.isFinite(rewritten) ? rewritten : null;
}

/**
 * Import one TLD's staged file into matrix_ontology (PHP import_from_file):
 * scoped DELETE + COPY, then ONT-TLD normalization + counter consolidation.
 * `section_tipo` is RECOMPUTED from the validated tld (never trusted from the
 * manifest).
 */
export async function importOntologyFile(
	fileItem: { tld: string; filePath: string },
	conn: DbConnDescriptor = connFromConfig(),
): Promise<OntologyIoResponse> {
	if (!safeTld(fileItem.tld)) {
		return { ok: false, msg: `Error. Invalid tld: ${fileItem.tld}`, errors: ['invalid tld'] };
	}
	const sectionTipo = `${fileItem.tld}0`;
	const imported = await importFromCopyFile({
		sectionTipo,
		filePath: fileItem.filePath,
		matrixTable: 'matrix_ontology',
		conn,
	});
	if (imported.ok === true) {
		// ONT-TLD before the counter: a row whose tld still names the EXPORT's
		// namespace is not this tld's node at all (see normalizeOntologyTld).
		const rewritten = await normalizeOntologyTld(sectionTipo, conn);
		if (rewritten === null) {
			// FATAL, not a warning. An un-normalized import is an ontology whose
			// every node declares the wrong namespace — the caller must not go on to
			// re-derive dd_ontology from it and report success.
			imported.ok = false;
			imported.errors.push(`ontology7 normalization failed for ${sectionTipo}`);
			imported.msg = `Error. ONT-TLD normalization failed for ${sectionTipo} — the imported rows may declare another tld`;
			return imported;
		}
		imported.tld_normalized = rewritten;
		if (rewritten > 0) {
			imported.msg = `${imported.msg} (rewrote ontology7 on ${rewritten} row(s) to '${fileItem.tld}')`;
		}
		const counter = await consolidateSectionCounter(sectionTipo, 'matrix_ontology', conn);
		if (!counter) imported.errors.push(`counter consolidation failed for ${sectionTipo}`);
		// Machine names (P3): the lossless class, after COPY + ONT-TLD, before any
		// re-derive (machine_name_reconcile.ts — non-fatal, a no-op unarmed).
		imported.msg += (await importedMachineNameMessages(sectionTipo))
			.map((line) => ` (${line})`)
			.join('');
	}
	return imported;
}

/**
 * Import the private lists dump into matrix_dd (PHP
 * import_private_lists_from_file): whole-table replace, no counter step.
 */
export async function importPrivateListsFile(
	filePath: string,
	conn: DbConnDescriptor = connFromConfig(),
): Promise<OntologyIoResponse> {
	return importFromCopyFile({ filePath, matrixTable: 'matrix_dd', deleteTable: true, conn });
}
