/**
 * GEOIP — country database download + decompression.
 *
 * Fetches the DB-IP IP-to-Country Lite database (CC-BY-4.0, no signup) and
 * gunzips it into the geoip cache dir. Mirrors the hardened remote-file posture
 * of the ontology downloader (src/core/ontology/data_io_import.ts, WC-023):
 * TLS peer verification stays ON, redirects are refused, the stream runs under
 * byte + stall ceilings, decompression is capped (zip-bomb guard), and the
 * target path is confined. Kept self-contained (its own copies of the confine
 * helper + caps) so the lean geoip subsystem does not pull in the ontology /
 * DB / install import graph — the same "duplicate the tiny confine helper
 * rather than cross-import a module-private one" choice data_io_import.ts made.
 *
 * Source URL: https://download.db-ip.com/free/dbip-country-lite-YYYY-MM.mmdb.gz
 * (plain gzip of the .mmdb, NOT a tarball — a single gunzip yields the DB). The
 * current month is tried first, then the previous month (DB-IP publishes monthly
 * and the new file can lag in the first days). An operator override URL bypasses
 * the month logic entirely.
 *
 * COVERAGE POSTURE (rewrite/CRAP_COVERAGE_PLAN.md §3.15): every decision — URL
 * policy, response policy, byte/stall ceilings, zip-bomb caps, month fallback,
 * path confinement — is an exported, injectable seam gated by
 * test/unit/geoip_download_native.test.ts. What stays EXEMPT is the
 * `validate → fetch → assert → pump` composition inside `streamToFile` (4 lines,
 * each step separately gated) — a real network fetch is never made in a test.
 *
 * `gunzipWithCaps` here is deliberately a SECOND implementation, not a re-export
 * of src/core/ontology/data_io_import.ts's: different ceilings, different message
 * text, and importing the ontology one would drag the ontology / DB / install
 * graph into the lean geoip subsystem (see the paragraph above).
 *
 * REST INTEGRITY (2026-09-04, P1-25). DB-IP publishes no checksum and rotates the
 * file monthly, so there is NO upstream pin to verify a download against — that
 * is stated, not hidden. What CAN be guaranteed is that the file loaded at boot
 * is the file this install decompressed: the sha256 of the `.mmdb` is written to
 * a `<mmdb>.sha256` sidecar at download, `verifyCountryDb` re-hashes before
 * `loadReader`, and a mismatch quarantines the pair and treats the cache as
 * absent (re-download). The digest helpers are the artifact-integrity leaf
 * `core/files/integrity.ts` (node-only imports; no model_store/ graph comes with it).
 */

import { randomUUID } from 'node:crypto';
import {
	createWriteStream,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createGunzip } from 'node:zlib';
import { readEnv } from '../../config/env.ts';
import { quarantineFile, SHA256_HEX, sha256File } from '../files/integrity.ts';

const DOWNLOAD_TIMEOUT_MS = 600_000; // total per-file deadline
const DOWNLOAD_STALL_TIMEOUT_MS = 60_000; // per-read idle guard
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024; // .mmdb.gz is ~8 MB; generous ceiling
const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024; // the .mmdb is ~15 MB
const MAX_DECOMPRESSION_RATIO = 100; // out/in ceiling once in > 1 MiB

/** DB-IP free download host — the only origin the default URL may point at. */
const DBIP_ORIGIN = 'https://download.db-ip.com';

/** Stable on-disk name of the decompressed database (month-independent). */
export const DB_BASENAME = 'dbip-country-lite.mmdb';

/** The rest-integrity sidecar beside the database: its sha256, hex, one line. */
export function sidecarPath(mmdbPath: string): string {
	return `${mmdbPath}.sha256`;
}

/** Hash the decompressed database and write the sidecar. Throws on I/O failure. */
export async function writeDigestSidecar(mmdbPath: string): Promise<string> {
	const digest = await sha256File(mmdbPath);
	writeFileSync(sidecarPath(mmdbPath), sidecarLine(digest, basename(mmdbPath)));
	return digest;
}

/** The sidecar's one line: `<sha256>  <database file name>`. */
function sidecarLine(digest: string, mmdbName: string): string {
	return `${digest}  ${mmdbName}\n`;
}

/** What the cached database can be said to be, at rest. */
export type CountryDbVerdict = 'ok' | 'mismatch' | 'unpinned' | 'absent';

/**
 * Re-hash the cached database against its sidecar. `unpinned` is a cache
 * written before sidecars existed (loaded as-is — the next refresh pins it);
 * `mismatch` is a file that is not the one this install decompressed.
 */
export async function verifyCountryDb(mmdbPath: string): Promise<CountryDbVerdict> {
	if (!existsSync(mmdbPath)) return 'absent';
	const expected = readSidecarDigest(mmdbPath);
	if (expected === null) return 'unpinned';
	if (!SHA256_HEX.test(expected)) return 'mismatch'; // a sidecar that is not a digest is not a pin
	try {
		return (await sha256File(mmdbPath)) === expected ? 'ok' : 'mismatch';
	} catch {
		return 'absent';
	}
}

/** The sidecar's first token, lowercased; null when there is no readable sidecar. */
function readSidecarDigest(mmdbPath: string): string | null {
	try {
		return (readFileSync(sidecarPath(mmdbPath), 'utf8').split(/\s+/)[0] ?? '').toLowerCase();
	} catch {
		return null;
	}
}

/**
 * Move a mismatching database and its sidecar under `<dir>/.quarantine/` so the
 * evidence stays and nothing loads it. Best-effort on the sidecar (it may be the
 * thing that was wrong).
 */
export function quarantineCountryDb(mmdbPath: string): string | null {
	const dir = dirname(mmdbPath);
	const moved = quarantineFile(dir, basename(mmdbPath));
	quarantineFile(dir, basename(sidecarPath(mmdbPath)));
	return moved;
}

/** Result of a download attempt. */
export interface GeoipDownloadResult {
	ok: boolean;
	mmdbPath?: string;
	/**
	 * Why it failed: the thrown VALUE (or an engine sentence when nothing threw) —
	 * for the consumer's LOG only (ensure.ts warns with it), never its text as data
	 * (P2-23).
	 */
	error?: unknown;
}

/**
 * Refuse to run with process-wide TLS verification disabled — that env var
 * silently drops peer verification for every fetch (same guard as the ontology
 * ingest, WC-023 D1).
 */
function assertTlsVerificationOn(): void {
	if (readEnv('NODE_TLS_REJECT_UNAUTHORIZED') === '0') {
		throw new Error(
			'geoip download refused: NODE_TLS_REJECT_UNAUTHORIZED=0 disables TLS peer verification process-wide. Remove it; pin private CAs via NODE_EXTRA_CA_CERTS instead.',
		);
	}
}

/** Confine a filename under a base dir, rejecting traversal / shell-hostile bytes. */
export function confinedPath(baseDir: string, fileName: string): string | null {
	if (fileName.includes('/') || fileName.includes('..') || fileName.includes('\0')) return null;
	const resolved = resolve(join(baseDir, fileName));
	if (!resolved.startsWith(resolve(baseDir) + sep)) return null;
	return resolved;
}

/**
 * Is an operator override URL configured? ONE reading of the rule, shared by
 * `candidateUrls` (which URLs to try) and `downloadCountryDb` (whether to
 * origin-pin), so the two can never disagree about what "an override" is.
 */
function hasOperatorOverride(override: string | undefined): boolean {
	return override !== undefined && override.trim() !== '';
}

/** The default DB-IP monthly URL for a given year/month. */
function dbipUrl(year: number, month: number): string {
	const mm = String(month).padStart(2, '0');
	return `${DBIP_ORIGIN}/free/dbip-country-lite-${year}-${mm}.mmdb.gz`;
}

/**
 * Candidate URLs to try in order: an operator override if set, else the current
 * month followed by the previous month.
 */
export function candidateUrls(override: string | undefined, now: Date = new Date()): string[] {
	if (hasOperatorOverride(override)) {
		return [(override as string).trim()];
	}
	const year = now.getUTCFullYear();
	const month = now.getUTCMonth() + 1; // 1-12
	const prevYear = month === 1 ? year - 1 : year;
	const prevMonth = month === 1 ? 12 : month - 1;
	return [dbipUrl(year, month), dbipUrl(prevYear, prevMonth)];
}

/**
 * Stream one URL to `destPath` under byte + stall ceilings, refusing redirects.
 * The default DB-IP URLs are additionally origin-pinned to download.db-ip.com;
 * an operator override is trusted to its own (https) origin. Returns the byte
 * count on success, or throws. `notFound` is signalled so the caller can try the
 * next candidate month.
 */
async function streamToFile(url: string, destPath: string, pinToDbip: boolean): Promise<number> {
	const parsed = validateDownloadUrl(url, pinToDbip);
	const remote = await fetch(parsed, {
		redirect: 'error',
		signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
	});
	const body = assertAcceptableResponse(remote, url);
	return await pumpToFile(body, destPath);
}

/**
 * URL policy: syntactically valid, https, and (for the default month URLs)
 * origin-pinned to DB-IP. An operator override is trusted to its own https
 * origin. Returns the parsed URL, or throws.
 */
export function validateDownloadUrl(url: string, pinToDbip: boolean): URL {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error(`invalid geoip download URL: ${url}`);
	}
	if (parsed.protocol !== 'https:') {
		throw new Error(`geoip download URL must be https: ${url}`);
	}
	if (pinToDbip && parsed.origin !== DBIP_ORIGIN) {
		throw new Error(`geoip download origin mismatch: ${parsed.origin} != ${DBIP_ORIGIN}`);
	}
	return parsed;
}

/**
 * Response policy: 404 is marked so a caller could try the next candidate month,
 * any other non-2xx is fatal, a declared content-length above the cap is refused
 * before a byte is read, and a null body is "empty data". Returns the body
 * stream, or throws.
 */
export function assertAcceptableResponse(
	remote: Response,
	url: string,
	maxBytes: number = MAX_DOWNLOAD_BYTES,
): ReadableStream<Uint8Array> {
	if (remote.status === 404) {
		// `notFound` is READ by downloadCountryDb's candidate loop (D11, wired
		// 2026-08-09): only a 404 — "this month is not published yet" — may
		// consume the next candidate month. Any other failure aborts the loop.
		throw Object.assign(new Error(`not found: ${url}`), { notFound: true });
	}
	if (!remote.ok) {
		throw new Error(`bad server response code: ${remote.status}`);
	}
	const declared = Number(remote.headers.get('content-length') ?? '0');
	if (declared > maxBytes) {
		throw new Error(`content-length ${declared} > ${maxBytes}`);
	}
	if (remote.body === null) {
		throw new Error('empty data');
	}
	return remote.body as ReadableStream<Uint8Array>;
}

/**
 * Drain `body` into `destPath` under a total-byte ceiling and a per-read idle
 * (stall) guard. Returns the byte count; throws on a cap trip, a stall, or an
 * empty stream.
 */
export async function pumpToFile(
	body: ReadableStream<Uint8Array>,
	destPath: string,
	maxBytes: number = MAX_DOWNLOAD_BYTES,
	stallMs: number = DOWNLOAD_STALL_TIMEOUT_MS,
): Promise<number> {
	const reader = body.getReader();
	const sink = createWriteStream(destPath);
	// A write stream with no 'error' listener turns its first I/O failure into an
	// UNCAUGHT exception — this boot task then killed the whole server ("Cannot call
	// write after a stream was destroyed", CI client lane). The error is recorded and
	// thrown into the loop instead, so the download fails soft like any other cause.
	const sinkFailure = watchSinkError(sink);
	let total = 0;
	let drained = false;
	try {
		total = await drainInto(reader, sink, maxBytes, stallMs, sinkFailure.promise);
		drained = true;
	} finally {
		await closeSink(sink);
		// P3-23: a download that stops early (a cap trip, a stall, a sink failure) CANCELS
		// the body — releasing the lock alone left the response streaming into nothing,
		// its socket held until the server gave up.
		if (!drained) await cancelQuietly(reader);
		reader.releaseLock();
	}
	if (sinkFailure.error !== null) throw sinkFailure.error;
	if (total === 0) {
		throw new Error('empty data');
	}
	return total;
}

/** Read `reader` to its end into `sink` under the byte cap; the byte count, or throws. */
async function drainInto(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	sink: ReturnType<typeof createWriteStream>,
	maxBytes: number,
	stallMs: number,
	sinkFailure: Promise<never>,
): Promise<number> {
	let total = 0;
	for (;;) {
		const chunk = await readWithStallGuard(reader, stallMs, sinkFailure);
		if (chunk.done) return total;
		total += chunk.value.byteLength;
		if (total > maxBytes) {
			throw new Error(`download exceeds the ${maxBytes}-byte cap`);
		}
		await writeWithBackpressure(sink, chunk.value, sinkFailure);
	}
}

/**
 * One read, raced against the per-read stall guard and the sink's failure. The guard's
 * timer is cleared however the race settles (P3-23: one armed timer per read was left
 * behind — on a large download, thousands of pending rejections kept alive).
 */
async function readWithStallGuard(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	stallMs: number,
	sinkFailure: Promise<never>,
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stalled = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error('download stalled')), stallMs);
	});
	try {
		return await Promise.race([reader.read(), stalled, sinkFailure]);
	} finally {
		clearTimeout(timer);
	}
}

/** Cancel a body the download stopped reading; its own failure changes nothing. */
async function cancelQuietly(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
	try {
		await reader.cancel();
	} catch {
		// swallow:cleanup the download already failed with its own cause; a body that cannot be cancelled is closed with its connection
	}
}

/**
 * Record a write stream's first 'error' (so it is never an uncaught exception) and
 * expose it as a promise that REJECTS with it — raced against the stream's other
 * waits. The promise never rejects unhandled: it carries its own no-op catch.
 */
function watchSinkError(sink: ReturnType<typeof createWriteStream>): {
	promise: Promise<never>;
	error: Error | null;
} {
	const watch: { promise: Promise<never>; error: Error | null } = {
		error: null,
		promise: new Promise<never>((_, reject) => {
			// `on`, not `once`: a SECOND error event with no listener would be uncaught.
			sink.on('error', (error: Error) => {
				if (watch.error !== null) return;
				watch.error = error;
				reject(error);
			});
		}),
	};
	watch.promise.catch(() => {});
	return watch;
}

/** Write one chunk; on backpressure wait for 'drain' — or for the sink's failure. */
async function writeWithBackpressure(
	sink: ReturnType<typeof createWriteStream>,
	chunk: Uint8Array,
	failure: Promise<never>,
): Promise<void> {
	if (sink.write(chunk)) return;
	await Promise.race([new Promise<void>((drain) => sink.once('drain', () => drain())), failure]);
}

/**
 * End (or, after a failure, settle) a file write stream and wait until its fd is
 * closed — also when it already closed, where a bare `once('close')` would wait forever.
 */
async function closeSink(sink: ReturnType<typeof createWriteStream>): Promise<void> {
	if (sink.closed) return;
	await new Promise<void>((closed) => {
		sink.once('close', () => closed());
		// An ended or destroyed stream closes on its own; only a live one is ended.
		if (!sink.destroyed && !sink.writableEnded) sink.end();
	});
}

/** Ceilings for `gunzipWithCaps`; each defaults to this module's constant. */
export interface GunzipCaps {
	maxBytes?: number;
	maxRatio?: number;
	ratioFloorBytes?: number;
}

/** Stream-gunzip `srcPath` to `destPath` under byte + ratio ceilings (zip-bomb guard). */
export async function gunzipWithCaps(
	srcPath: string,
	destPath: string,
	caps: GunzipCaps = {},
): Promise<number> {
	const maxBytes = caps.maxBytes ?? MAX_DECOMPRESSED_BYTES;
	const maxRatio = caps.maxRatio ?? MAX_DECOMPRESSION_RATIO;
	const ratioFloorBytes = caps.ratioFloorBytes ?? 1024 * 1024;
	const compressedSize = statSync(srcPath).size;
	const gunzip = createGunzip();
	const sink = createWriteStream(destPath);
	let out = 0;
	try {
		await new Promise<void>((resolveDone, reject) => {
			gunzip.on('data', (chunk: Buffer) => {
				out += chunk.byteLength;
				if (out > maxBytes) {
					gunzip.destroy(new Error(`decompressed output exceeds ${maxBytes} bytes`));
					return;
				}
				if (compressedSize > ratioFloorBytes && out / compressedSize > maxRatio) {
					gunzip.destroy(new Error(`decompression ratio exceeds ${maxRatio}x`));
					return;
				}
				if (!sink.write(chunk)) {
					gunzip.pause();
					sink.once('drain', () => gunzip.resume());
				}
			});
			gunzip.on('error', reject);
			// Without a listener a sink failure is an uncaught exception (see pumpToFile).
			sink.on('error', (error) => {
				gunzip.destroy();
				reject(error);
			});
			gunzip.on('end', () => sink.end(() => resolveDone()));
			gunzip.end(readFileSync(srcPath));
		});
		return out;
	} catch (error) {
		// `createWriteStream` opens the fd ASYNCHRONOUSLY. On a fast failure (a
		// non-gzip body errors on the first chunk) that open is still pending here,
		// so a bare rmSync deletes nothing and the open then RE-CREATES the file —
		// measured at 27-45% of failures. Wait for 'close', which fires only after
		// the pending open has resolved, so the unlink is deterministic.
		sink.destroy();
		await closeSink(sink);
		rmSync(destPath, { force: true });
		throw error;
	}
}

/**
 * Download + decompress the country database into `dir`. Returns the path to the
 * ready-to-load .mmdb on success. Never throws — every failure is returned as
 * `{ ok:false, error }` so the boot task degrades soft.
 */
export async function downloadCountryDb(
	dir: string,
	urlOverride: string | undefined,
	deps: {
		streamToFile?: (url: string, destPath: string, pinToDbip: boolean) => Promise<number>;
		gunzipWithCaps?: (srcPath: string, destPath: string) => Promise<number>;
		/** The scratch-name token (a gate pins it to predict the names). */
		scratchToken?: string;
	} = {},
): Promise<GeoipDownloadResult> {
	const fetchFile = deps.streamToFile ?? streamToFile;
	const decompress = deps.gunzipWithCaps ?? gunzipWithCaps;
	try {
		assertTlsVerificationOn();
	} catch (error) {
		return { ok: false, error };
	}

	const paths = downloadPaths(dir, deps.scratchToken);
	if (paths === null) {
		return { ok: false, error: 'unconfined geoip download path' };
	}
	const { mmdbPath } = paths;

	const pinToDbip = !hasOperatorOverride(urlOverride);
	const urls = candidateUrls(urlOverride);

	try {
		mkdirSync(dir, { recursive: true });
	} catch (error) {
		// The fs error names the directory itself (`EACCES: …, mkdir '<dir>'`) in the log.
		return { ok: false, error };
	}
	sweepStaleScratch(dir);

	let lastError: unknown = 'no candidate URL';
	for (const url of urls) {
		const attempt = await attemptCandidate(url, paths, pinToDbip, fetchFile, decompress);
		if (attempt.ok) return { ok: true, mmdbPath };
		lastError = attempt.error;
		// D11 (wired 2026-08-09): ONLY a 404 — "this month is not published yet"
		// — falls through to the previous-month candidate. A hard failure
		// (origin mismatch, cap trip, stall, TLS refusal) is not month-specific:
		// retrying burns the fallback and reports the wrong cause, so it stops
		// here with its own message.
		if (!attempt.notFound) break;
	}
	return { ok: false, error: lastError };
}

/**
 * One candidate URL: fetch, decompress, publish, drop the .gz. On failure the partial
 * files are removed and the 404 marker (`notFound`) is surfaced so the caller can decide
 * whether the next candidate month is worth trying.
 */
async function attemptCandidate(
	url: string,
	paths: DownloadPaths,
	pinToDbip: boolean,
	fetchFile: (url: string, destPath: string, pinToDbip: boolean) => Promise<number>,
	decompress: (srcPath: string, destPath: string) => Promise<number>,
): Promise<{ ok: true } | { ok: false; error: unknown; notFound: boolean }> {
	const { gzPath, partPath, sidecarPartPath } = paths;
	try {
		await fetchFile(url, gzPath, pinToDbip);
		await decompress(gzPath, partPath);
		await publishDownload(paths);
		safeRemove(gzPath);
		return { ok: true };
	} catch (error) {
		safeRemove(gzPath);
		safeRemove(partPath);
		safeRemove(sidecarPartPath);
		return {
			ok: false,
			error,
			notFound: (error as { notFound?: boolean }).notFound === true,
		};
	}
}

/** A file's identity on disk — what was published, whatever name it is under now. */
interface FileIdentity {
	dev: number;
	ino: number;
}

function identityOf(path: string): FileIdentity {
	const stat = lstatSync(path);
	return { dev: stat.dev, ino: stat.ino };
}

/** Whether `path` names exactly `identity` now (false when absent; an unreadable name throws). */
function isSameFile(path: string, identity: FileIdentity): boolean {
	const now = lstatSync(path, { throwIfNoEntry: false });
	return now !== undefined && now.dev === identity.dev && now.ino === identity.ino;
}

/**
 * Publish THIS download's database and its sidecar under the shared names (P2-16).
 *
 * Both are complete BEFORE anything is published: the digest is taken from our own
 * `.part` (the bytes just decompressed — the only integrity claim this download can make,
 * see the file header) and written to our own scratch sidecar. Then two atomic renames.
 * The shared names may be written by another server on the same volume at any moment, so
 * nothing here reads the shared database (it may already be theirs), and a failure removes
 * ONLY what this download published, judged by INODE — never by name: a database under the
 * shared name that is not our inode is another process's good database and stays.
 */
async function publishDownload(paths: DownloadPaths): Promise<void> {
	const { partPath, sidecarPartPath, mmdbPath } = paths;
	const digest = await sha256File(partPath);
	await writeFile(sidecarPartPath, sidecarLine(digest, basename(mmdbPath)));
	const database = identityOf(partPath);
	const sidecar = identityOf(sidecarPartPath);
	renameSync(partPath, mmdbPath);
	try {
		renameSync(sidecarPartPath, sidecarPath(mmdbPath));
	} catch (error) {
		// A database this download published but could not vouch for (no sidecar) must not
		// survive: a leftover file dates to NOW, so decideGeoipAction reads it as
		// present+fresh and suppresses the re-download for the whole REFRESH_AFTER_MS window.
		removeIfSameFile(mmdbPath, database);
		removeIfSameFile(sidecarPath(mmdbPath), sidecar);
		throw error;
	}
}

/** Remove `path` only while it is still `identity` — never another writer's file. */
function removeIfSameFile(path: string, identity: FileIdentity): void {
	if (isSameFile(path, identity)) safeRemove(path);
}

/**
 * The three files of one download in `dir`, each confined to it (null when any is
 * not). The .gz and the decompressed .part belong to THIS download (a random token,
 * not the pid — a container's server is often pid 1, so two containers on one shared
 * volume would collide again): two servers on one private dir (the CI lanes, a
 * restart overlap) booting together used to stream into the same fixed names and
 * clobber each other's partial bytes. Only the finished database is published under
 * the shared name, by an atomic rename.
 */
function downloadPaths(dir: string, token: string = randomUUID()): DownloadPaths | null {
	const gzPath = confinedPath(dir, downloadScratchName('gz', token));
	const partPath = confinedPath(dir, downloadScratchName('part', token));
	const sidecarPartPath = confinedPath(dir, downloadScratchName('sha256part', token));
	const mmdbPath = confinedPath(dir, DB_BASENAME);
	if (gzPath === null || partPath === null || sidecarPartPath === null || mmdbPath === null) {
		return null;
	}
	return { gzPath, partPath, sidecarPartPath, mmdbPath };
}

/** One download's files: its own scratch names, and the shared database name. */
interface DownloadPaths {
	gzPath: string;
	partPath: string;
	/** This download's sidecar, written before anything is published (P2-16). */
	sidecarPartPath: string;
	mmdbPath: string;
}

/** One download's scratch file name: `<db>.<token>.<kind>`. */
export function downloadScratchName(kind: 'gz' | 'part' | 'sha256part', token: string): string {
	return `${DB_BASENAME}.${token}.${kind}`;
}

/** A scratch file this old belongs to a download that died (a crash, a SIGKILL). */
const STALE_SCRATCH_MS = 24 * 60 * 60 * 1000;

/**
 * Remove scratch files a dead download left in `dir` (per-download names are never
 * overwritten, so nothing else would). Only files older than a day: a fresh one may
 * be another server's download in flight. Best-effort, never throws.
 */
export function sweepStaleScratch(dir: string, now: number = Date.now()): string[] {
	const removed: string[] = [];
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return removed;
	}
	for (const name of names.filter(isScratchName)) {
		const path = confinedPath(dir, name);
		if (path === null || !isOlderThan(path, now - STALE_SCRATCH_MS)) continue;
		safeRemove(path);
		removed.push(name);
	}
	return removed;
}

/**
 * A download scratch name (`<db>.<token>.gz|part|sha256part`) — never the database
 * itself, nor its published sidecar (`<db>.sha256`).
 */
function isScratchName(name: string): boolean {
	return name.startsWith(`${DB_BASENAME}.`) && /\.(gz|part|sha256part)$/.test(name);
}

/** Whether `path` was last modified before `cutoff` (false when it cannot be read). */
function isOlderThan(path: string, cutoff: number): boolean {
	try {
		return statSync(path).mtimeMs < cutoff;
	} catch {
		return false;
	}
}

/**
 * Best-effort unlink. `rmSync(force:true)` still throws on EACCES/EPERM/EBUSY
 * (a root-owned or read-only cache dir), which would break downloadCountryDb's
 * documented "never throws" contract and, through it, skip ensureGeoipDb's
 * load of a perfectly good pre-existing .mmdb (D13, fixed 2026-08-09).
 */
function safeRemove(path: string): void {
	try {
		rmSync(path, { force: true });
	} catch (error) {
		console.warn(`[geoip] could not remove ${path}: ${(error as Error).message}`);
	}
}
