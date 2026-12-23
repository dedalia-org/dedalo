/**
 * COPY-MODE MEDIA COMMANDS — media.put / media.delete / media.mark / media.manifest
 * (spec §5.2, §6). Every one is refused (409 media_mode) unless MEDIA_MODE=copy.
 *
 * THE INVARIANT — what makes an unpublish safe against an in-flight put: a file LANDS only
 * while its record's marker `pub/<key>` exists, and that check and the final rename run
 * under the SAME per-key lock media.mark takes. Once `mark {key, published:false}` has
 * answered, no put for that key can land, whatever was already streaming. The engine
 * orders publish as mark(true) → puts and unpublish as mark(false) → delete → manifest
 * (verified absence). Between mark(false) and the delete the gate already answers 404: the
 * copy root is served by the publication_host profile, whose Rule B stats pub/<key>.
 *
 * PUT: shape check (media/grammar.ts) → marker present → confined → (size, sha) already
 * there? answer `unchanged` with the body unread → stream into
 * <root>/.publication/copy/incoming/<random>.part (same filesystem, so the rename is
 * atomic; `.publication/` is never served) → size + sha256 verified → per-key lock: marker
 * re-checked, confined mkdir, rename, sha index. The temp file is removed on every path.
 *
 * MODES ARE APPLIED, NOT REQUESTED (fs_modes.ts, T0-6). The unit runs the agent under
 * UMask=0027, so a mode passed to mkdir/writeFile landed `mode & ~0027`: media dirs,
 * `.publication/` and `pub/` came out 0750, the web user (not in the agent's group) could not
 * stat a marker nor traverse a dir, and every published file 404'd. Every level a put or a
 * mark walks is now asserted on a descriptor — media dirs, `.publication`, `pub` 0755, the
 * marker and the landed file 0644, `copy/` and `incoming/` 0700, a temp body 0600 — existing
 * levels included, so a put repairs the chain it lands in (the after-listen pass, repair.ts,
 * repairs the rest). A symlinked level is refused, never followed; a level the agent does not
 * own is never chmodded — judged by need (o+x public, nothing for others private), and one that
 * fails it refuses the put/mark 409 `media_level_foreign`.
 *
 * CONFINEMENT: the grammar refuses absolute, `.`/`..` and empty segments (and, for a put,
 * hidden ones; for a delete, the reserved top-level names); then the REAL path of the
 * deepest existing ancestor must lie inside the real root BEFORE anything is created, and
 * again before the rename / unlink. A symlinked directory inside the root can never carry a
 * write or a delete outside it; a symlink that IS the named path is unlinked as itself.
 *
 * MANIFEST — NOTHING IS INVISIBLE but RESERVED_TOP_LEVEL. One path-ordered walk: a regular
 * file with no hidden segment is an `entries` row (sha256 from the index, else re-hashed —
 * the disk is the truth); EVERY other non-directory entry (a symlink, never followed nor
 * descended; a fifo, socket or device; a hidden file; a file under a hidden directory) is
 * an `irregular` path on the page where it falls. A planted link or dotfile is therefore
 * visible to reconcile and to deletion verification, and deletable. A leaf whose path is
 * OUTSIDE the shared path grammar (a C0/DEL byte, a backslash, over 1024 bytes — what the
 * engine can neither put nor name in a delete) is neither: it is counted in `unaddressable`
 * `{count, sample}` on the page where it falls — the exact count, the first
 * UNADDRESSABLE_SAMPLE_MAX names, and one `[media.manifest] unaddressable` journal line (W8b
 * #9/#11: a whole-name list had no bound, so a root of such names outgrew the 16 MB cap again)
 * — never counts toward the limit and never becomes a cursor (RCX-205: one
 * such name in `entries` made the engine refuse the WHOLE manifest, stopping that host's media
 * copy until someone removed the file by hand). An entry whose NAME IS NOT VALID UTF-8 is counted
 * there too (RDA-786): it is listed under a name with U+FFFD in it that opens nothing, so the file
 * read as gone and a directory as empty. A directory of such a name counts as ONE: nothing below
 * it can be named. It is reported, not deleted: it is not a file
 * the engine put, and the operator decides. An unreadable
 * directory FAILS the call: a shorter list would let the engine record an unpublish as
 * verified while the bytes are still there.
 *
 * AUDIT: every put, delete and mark is audited (actor = X-Dedalo-Actor), including a put's
 * path refusal (what a put of a master looks like). A wrong media mode, malformed headers
 * or body and a busy path are refused before any work and are not audited (the phase-2
 * release routes' rule).
 *
 * MARKERS, PAGED (RCX-210): the manifest's first page carried EVERY marker, so past ~0.8–1M
 * published keys the page outgrew the engine's 16 MB response cap and the host never converged
 * again. `media.markers {cursor, limit}` pages them by key (cursor = the last key of the page);
 * `media.manifest` with `markers=0` leaves them off its first page. A manifest asked without it
 * keeps the old shape (an engine that has not moved yet).
 *
 * Module state: `keyLocks` (per-key promise chains, shape copied from
 * src/diffusion/targets/mediastore/media_index.ts withKeyLock — entries deleted once their
 * chain drains), `puttingPaths` (single-flight per path), and the marker snapshot
 * (`markerSnapshot` + `markerGeneration`: the sorted pub/ list a markers walk pages through,
 * dropped at the walk's last page or after its TTL — see markerKeys). No request identity is
 * held.
 */

import { randomBytes } from 'node:crypto';
import { type Dirent, existsSync, type Stats, statSync } from 'node:fs';
import {
  type FileHandle,
  lstat,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  unlink,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { type AuditAction, audit } from '../audit';
import { config } from '../config';
import { ApiError, ConflictError, RefusedError, ValidationError } from '../errors';
import { BODY_IDLE_MS, bodyWithin, mediaBodyMs } from '../util/body';
import {
  createFileExact,
  ensureDirExact,
  escapesRoot,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  PUBLIC_DIR_MODE,
  PUBLIC_FILE_MODE,
} from './fs_modes';
import {
  classifyMediaPath,
  MARKER_KEY,
  MAX_MEDIA_FILE_BYTES,
  type MediaPathVerdict,
  RESERVED_TOP_LEVEL,
} from './grammar';
import { PUB_DIR } from './probe';
import { COPY_STATE_DIR, ensureCopyStateDir, forgetSha, lookupSha, recordSha } from './sha_index';

export interface CopyTarget {
  mode: 'shared' | 'copy' | 'none';
  root: string | null;
}

export const INCOMING_DIR = join(COPY_STATE_DIR, 'incoming');
export const MAX_DELETE_PATHS = 1000;
export const MANIFEST_DEFAULT_LIMIT = 1000;
export const MANIFEST_MAX_LIMIT = 5000;
/**
 * How many unaddressable names one manifest page names (W8b #9/#11). The COUNT is exact; the
 * names are a sample, so a page stays bounded whatever the root holds — at most this many
 * paths (each ≤ PATH_MAX, ≤ 6 JSON bytes a byte) ≈ 2.4 MB worst case, far under the engine's
 * 16 MB response cap.
 */
export const UNADDRESSABLE_SAMPLE_MAX = 100;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const CURSOR = /^[A-Za-z0-9_-]{1,2000}$/;

// ── the target ───────────────────────────────────────────────────────────────

/** The configured media mode and root. No route takes a root. */
export function configuredCopyTarget(): CopyTarget {
  return { mode: config.MEDIA_MODE, root: config.MEDIA_ROOT ?? null };
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The copy root, or 409 media_mode: a shared or none host never runs a media command. */
export function requireCopyRoot(target: CopyTarget): string {
  if (target.mode !== 'copy' || target.root === null) {
    throw new ConflictError(
      `media commands run only on a copy-mode host; this agent is MEDIA_MODE=${target.mode}`,
      'media_mode',
    );
  }
  if (!isDirectory(target.root)) {
    throw new ConflictError(`the copy root ${target.root} is not a directory; nothing was done`, 'media_mode');
  }
  return target.root;
}

function errnoOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown';
}

// ── serialization ────────────────────────────────────────────────────────────

const keyLocks = new Map<string, Promise<void>>();

/** Runs `fn` after every earlier holder of `key` has settled (a throwing holder releases too). */
export async function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = keyLocks.get(key) ?? Promise.resolve();
  const next = previous.then(fn);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  keyLocks.set(key, settled);
  try {
    return await next;
  } finally {
    if (keyLocks.get(key) === settled) keyLocks.delete(key);
  }
}

const puttingPaths = new Set<string>();

/** Claimed SYNCHRONOUSLY, so two puts of one path in the same tick cannot both pass. */
function claimPath(path: string): () => void {
  if (puttingPaths.has(path)) {
    throw new ConflictError(`a put of ${path} is already running; this one was refused. Retry when it finishes.`, 'busy');
  }
  puttingPaths.add(path);
  return () => {
    puttingPaths.delete(path);
  };
}

// ── confinement ──────────────────────────────────────────────────────────────

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  return lstat(path).catch(() => null);
}

async function exists(path: string): Promise<boolean> {
  return (await lstatOrNull(path)) !== null;
}

async function deepestExisting(dir: string): Promise<string> {
  let current = dir;
  while (!(await exists(current))) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

async function assertConfined(root: string, dir: string, path: string): Promise<void> {
  const realRoot = await realpath(root);
  const realDir = await realpath(await deepestExisting(dir)).catch(() => null);
  if (realDir === null || !inside(realRoot, realDir)) throw escapesRoot(path);
}

function pathRefused(label: string, verdict: MediaPathVerdict, extensions: Record<string, unknown> = {}): RefusedError {
  const reason = verdict.ok ? 'grammar' : verdict.reason;
  const detail = verdict.ok ? 'it names no record' : verdict.detail;
  return new RefusedError(`${label} was refused: ${detail}; nothing was changed`, 'media_path_refused', {
    path_reason: reason,
    ...extensions,
  });
}

// ── audit ────────────────────────────────────────────────────────────────────

async function auditFailure(
  action: AuditAction,
  actor: string,
  detail: Record<string, unknown>,
  error: unknown,
): Promise<void> {
  const refused = error instanceof ApiError && error.status < 500;
  await audit({
    actor,
    action,
    outcome: refused ? 'refused' : 'failed',
    detail: {
      ...detail,
      reason: error instanceof ApiError ? (error.extensions?.reason ?? null) : null,
      error: error instanceof Error ? error.message : String(error),
    },
  });
}

// ── media.put ────────────────────────────────────────────────────────────────

export interface PutRequest {
  path: string;
  sha256: string;
  size: number;
  actor: string;
  body: ReadableStream<Uint8Array> | null;
  /** How long the whole body may take: the engine's own deadline for this size, unless a gate gives another. */
  bodyMs?: number;
  /** How long the sender may stay silent: BODY_IDLE_MS, unless a gate gives another. */
  bodyIdleMs?: number;
}

export interface PutResult {
  path: string;
  key: string;
  size: number;
  sha256: string;
  replaced: boolean;
  unchanged: boolean;
}

export async function putMediaFile(target: CopyTarget, req: PutRequest): Promise<PutResult> {
  const root = requireCopyRoot(target);
  validatePutHeaders(req);
  const key = await acceptPutPath(req);
  const release = claimPath(req.path);
  try {
    const result = await putClaimed(root, key, req);
    await audit({
      actor: req.actor,
      action: 'media.put',
      outcome: 'ok',
      detail: { path: req.path, key, size: req.size, sha256: req.sha256, replaced: result.replaced, unchanged: result.unchanged },
    });
    return result;
  } catch (error) {
    await auditFailure('media.put', req.actor, { path: req.path, key, size: req.size, sha256: req.sha256 }, error);
    throw error;
  } finally {
    release();
  }
}

function validatePutHeaders(req: PutRequest): void {
  if (!SHA256_HEX.test(req.sha256)) {
    throw new ValidationError('X-Sha256 must be 64 lowercase hex characters', 'body_invalid');
  }
  if (!Number.isSafeInteger(req.size) || req.size < 0 || req.size > MAX_MEDIA_FILE_BYTES) {
    throw new ValidationError(`X-Size must be an integer from 0 to ${MAX_MEDIA_FILE_BYTES}`, 'body_invalid');
  }
}

/** A path refusal IS audited: it is what a put of a master or of a hidden file looks like. */
async function acceptPutPath(req: PutRequest): Promise<string> {
  const verdict = classifyMediaPath(req.path, 'put');
  if (verdict.ok && verdict.key !== null) return verdict.key;
  const error = pathRefused('the media path', verdict);
  await auditFailure('media.put', req.actor, { path: req.path }, error);
  throw error;
}

function assertMarked(root: string, key: string, path: string): void {
  if (existsSync(join(root, PUB_DIR, key))) return;
  throw new ConflictError(
    `${path}: record ${key} is not marked published on this host (media.mark first); a file never lands for an unpublished record`,
    'key_unpublished',
  );
}

async function putClaimed(root: string, key: string, req: PutRequest): Promise<PutResult> {
  assertMarked(root, key, req.path);
  const finalPath = join(root, req.path);
  await assertConfined(root, dirname(finalPath), req.path);
  if (await isUnchanged(root, finalPath, req)) {
    await req.body?.cancel().catch(() => undefined);
    return withKeyLock(key, async () => {
      assertMarked(root, key, req.path);
      return putResult(key, req, true, true);
    });
  }
  const temp = await receive(root, req);
  try {
    return await withKeyLock(key, () => land(root, key, finalPath, temp, req));
  } finally {
    await rm(temp, { force: true });
  }
}

async function isUnchanged(root: string, finalPath: string, req: PutRequest): Promise<boolean> {
  const st = await lstatOrNull(finalPath);
  if (st === null || !st.isFile() || st.size !== req.size) return false;
  return lookupSha(root, req.path, st.size, st.mtimeMs) === req.sha256;
}

function boundedBody(req: PutRequest): ReadableStream<Uint8Array> | null {
  if (req.body === null) return null;
  return bodyWithin(req.body, { totalMs: req.bodyMs ?? mediaBodyMs(req.size), idleMs: req.bodyIdleMs ?? BODY_IDLE_MS });
}

async function receive(root: string, req: PutRequest): Promise<string> {
  ensureCopyStateDir(root);
  ensureDirExact(join(root, COPY_STATE_DIR), 'incoming', PRIVATE_DIR_MODE);
  const temp = join(root, INCOMING_DIR, `${randomBytes(12).toString('hex')}.part`);
  try {
    assertReceived(await writeBody(temp, boundedBody(req), req.size), req);
    return temp;
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
    offset += bytesWritten;
  }
}

async function writeBody(
  temp: string,
  body: ReadableStream<Uint8Array> | null,
  cap: number,
): Promise<{ bytes: number; sha256: string }> {
  const handle = await createFileExact(temp, PRIVATE_FILE_MODE);
  const hasher = new Bun.CryptoHasher('sha256');
  let bytes = 0;
  try {
    if (body !== null) {
      for await (const chunk of body) {
        bytes += chunk.byteLength;
        if (bytes > cap) {
          throw new RefusedError(`the body is longer than the declared X-Size ${cap}; nothing was changed`, 'size_mismatch');
        }
        hasher.update(chunk);
        await writeAll(handle, chunk);
      }
    }
    await handle.chmod(PUBLIC_FILE_MODE);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return { bytes, sha256: hasher.digest('hex') };
}

function assertReceived(received: { bytes: number; sha256: string }, req: PutRequest): void {
  if (received.bytes !== req.size) {
    throw new RefusedError(`received ${received.bytes} bytes, X-Size declared ${req.size}; nothing was changed`, 'size_mismatch');
  }
  if (received.sha256 !== req.sha256) {
    throw new RefusedError(`the body hashes to ${received.sha256}, not the declared X-Sha256; nothing was changed`, 'hash_mismatch');
  }
}

/** Runs under the key lock: the marker is re-checked HERE, after the whole body arrived. */
async function land(root: string, key: string, finalPath: string, temp: string, req: PutRequest): Promise<PutResult> {
  assertMarked(root, key, req.path);
  const dir = dirname(finalPath);
  await assertConfined(root, dir, req.path);
  ensureDirExact(root, dirname(req.path), PUBLIC_DIR_MODE);
  await assertConfined(root, dir, req.path);
  const replaced = await exists(finalPath);
  await rename(temp, finalPath);
  const landed = await stat(finalPath);
  recordSha(root, req.path, { size: landed.size, mtimeMs: landed.mtimeMs, sha256: req.sha256 });
  return putResult(key, req, replaced, false);
}

function putResult(key: string, req: PutRequest, replaced: boolean, unchanged: boolean): PutResult {
  return { path: req.path, key, size: req.size, sha256: req.sha256, replaced, unchanged };
}

// ── media.delete ─────────────────────────────────────────────────────────────

export interface DeleteResult {
  deleted: string[];
  absent: string[];
  failed: { path: string; error: string }[];
}

/** Shape-checks EVERY path first (one refusal refuses the request, nothing deleted), then deletes. */
export async function deleteMediaFiles(target: CopyTarget, paths: unknown, actor: string): Promise<DeleteResult> {
  const root = requireCopyRoot(target);
  const accepted = acceptDeletePaths(paths);
  const result: DeleteResult = { deleted: [], absent: [], failed: [] };
  for (const entry of accepted) {
    await withKeyLock(entry.key ?? `path:${entry.path}`, () => deleteOne(root, entry.path, result));
  }
  await audit({
    actor,
    action: 'media.delete',
    outcome: result.failed.length === 0 ? 'ok' : 'failed',
    detail: { deleted: result.deleted, absent: result.absent, failed: result.failed },
  });
  return result;
}

function acceptDeletePaths(paths: unknown): { path: string; key: string | null }[] {
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_DELETE_PATHS) {
    throw new ValidationError(`paths must be an array of 1 to ${MAX_DELETE_PATHS} strings`, 'body_invalid');
  }
  const accepted = new Map<string, { path: string; key: string | null }>();
  for (const [index, raw] of paths.entries()) {
    if (typeof raw !== 'string') throw new ValidationError(`paths[${index}] must be a string`, 'body_invalid');
    const verdict = classifyMediaPath(raw, 'delete');
    if (!verdict.ok) throw pathRefused(`paths[${index}]`, verdict, { index });
    accepted.set(verdict.path, { path: verdict.path, key: verdict.key });
  }
  return [...accepted.values()];
}

/** unlink removes the named entry itself: a symlink goes, its target is never touched. */
async function deleteOne(root: string, path: string, result: DeleteResult): Promise<void> {
  const full = join(root, path);
  try {
    await assertConfined(root, dirname(full), path);
    await unlink(full);
    forgetSha(root, path);
    result.deleted.push(path);
  } catch (error) {
    noteDeleteFailure(root, path, error, result);
  }
}

function noteDeleteFailure(root: string, path: string, error: unknown, result: DeleteResult): void {
  if (errnoOf(error) === 'ENOENT') {
    forgetSha(root, path);
    result.absent.push(path);
    return;
  }
  result.failed.push({ path, error: error instanceof RefusedError ? 'escapes_root' : errnoOf(error) });
}

// ── media.mark ───────────────────────────────────────────────────────────────

export interface MarkResult {
  key: string;
  published: boolean;
  changed: boolean;
}

export async function markKey(target: CopyTarget, key: unknown, published: unknown, actor: string): Promise<MarkResult> {
  const root = requireCopyRoot(target);
  if (typeof key !== 'string' || !MARKER_KEY.test(key)) {
    throw new RefusedError(`key must match ${MARKER_KEY.source} (the record a media filename names)`, 'key_invalid');
  }
  if (typeof published !== 'boolean') throw new ValidationError('published must be a boolean', 'body_invalid');
  try {
    const changed = await withKeyLock(key, () => setMarker(root, key, published));
    await audit({ actor, action: 'media.mark', outcome: 'ok', detail: { key, published, changed } });
    return { key, published, changed };
  } catch (error) {
    await auditFailure('media.mark', actor, { key, published }, error);
    throw error;
  }
}

/** lstat, not existsSync: a dangling or foreign marker link is present and removed by mark(false). */
async function setMarker(root: string, key: string, published: boolean): Promise<boolean> {
  try {
    return await writeMarker(root, key, published);
  } finally {
    markerGeneration += 1; // after the write: a marker list read before it is no longer reused
  }
}

async function writeMarker(root: string, key: string, published: boolean): Promise<boolean> {
  const marker = join(root, PUB_DIR, key);
  const st = await lstatOrNull(marker);
  const present = st !== null && !st.isDirectory();
  if (present === published) return false;
  if (!published) {
    await unlink(marker);
    return true;
  }
  ensureDirExact(root, PUB_DIR, PUBLIC_DIR_MODE);
  await (await createFileExact(marker, PUBLIC_FILE_MODE)).close();
  return true;
}

// ── media.manifest ───────────────────────────────────────────────────────────

export interface ManifestEntry {
  path: string;
  size: number;
  sha256: string;
}

export interface ManifestPage {
  /** Regular files with no hidden segment, with their sha256. */
  entries: ManifestEntry[];
  /** Every other non-directory entry on this page (symlink, fifo, socket, device, hidden). */
  irregular: string[];
  /** Every non-directory `pub/` entry named like a key, sorted — first page only; later pages carry []. */
  markers: string[];
  /** Leaves on this page's range whose path is outside the shared grammar (RCX-205): reported only. */
  unaddressable: UnaddressableTally;
  next: string | null;
}

/** The exact count of unaddressable leaves on a page, and the first UNADDRESSABLE_SAMPLE_MAX of them in path order. */
export interface UnaddressableTally {
  count: number;
  sample: string[];
}

function emptyTally(): UnaddressableTally {
  return { count: 0, sample: [] };
}

function tally(into: UnaddressableTally, path: string): void {
  into.count += 1;
  if (into.sample.length < UNADDRESSABLE_SAMPLE_MAX) into.sample.push(path);
}

/** `first` precedes `then` in path order, so its sample is full whenever `then` could add to it. */
function joinTallies(first: UnaddressableTally, then: UnaddressableTally): UnaddressableTally {
  return {
    count: first.count + then.count,
    sample: [...first.sample, ...then.sample].slice(0, UNADDRESSABLE_SAMPLE_MAX),
  };
}

/**
 * The journal line (the agent's log convention: `[<command>] <json>`, captured by systemd), so
 * an operator learns of the names whatever the engine does with the key. JSON-escaped: a
 * name's C0 bytes cannot forge a line.
 */
function logUnaddressable(found: UnaddressableTally): void {
  if (found.count > 0) console.warn(`[media.manifest] unaddressable ${JSON.stringify(found)}`);
}

export function encodeCursor(path: string): string {
  return Buffer.from(path, 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): string {
  const path = CURSOR.test(cursor) ? Buffer.from(cursor, 'base64url').toString('utf8') : '';
  if (!classifyMediaPath(path, 'delete').ok) {
    throw new ValidationError('cursor is not a manifest cursor from this agent', 'body_invalid');
  }
  return path;
}

interface Listed {
  path: string;
  irregular: boolean;
}

export async function mediaManifest(
  target: CopyTarget,
  cursor: string | null,
  limit: number,
  withMarkers = true,
): Promise<ManifestPage> {
  const root = requireCopyRoot(target);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MANIFEST_MAX_LIMIT) {
    throw new ValidationError(`limit must be an integer from 1 to ${MANIFEST_MAX_LIMIT}`, 'body_invalid');
  }
  const after = cursor === null ? null : decodeCursor(cursor);
  const out: WalkOut = { listed: [], limit, onPage: emptyTally(), pastLast: emptyTally() };
  await walk(root, '', false, after, out);
  const page = out.listed.slice(0, limit);
  const { entries, irregular } = await describePage(root, page);
  const last = page[page.length - 1];
  const next = out.listed.length > limit && last !== undefined ? last.path : null;
  // past the page's last leaf, the next page walks them again: each is counted on exactly one page
  const unaddressable = next === null ? joinTallies(out.onPage, out.pastLast) : out.onPage;
  logUnaddressable(unaddressable);
  return {
    entries,
    irregular,
    markers: after === null && withMarkers ? await listMarkers(root) : [],
    unaddressable,
    next: next === null ? null : encodeCursor(next),
  };
}

/** A path the engine can name (put, delete, verify): the agent's own delete grammar (RCX-205). */
function addressable(path: string): boolean {
  return classifyMediaPath(path, 'delete').ok;
}

async function describePage(root: string, page: Listed[]): Promise<{ entries: ManifestEntry[]; irregular: string[] }> {
  const entries: ManifestEntry[] = [];
  const irregular: string[] = [];
  for (const item of page) {
    const described = item.irregular ? 'irregular' : await describeFile(root, item.path);
    if (described === 'irregular') irregular.push(item.path);
    else if (described !== null) entries.push(described);
  }
  return { entries, irregular };
}

interface Child {
  name: string;
  /** `misnamed`: a name that is not valid UTF-8, so no path spells this entry (a directory included). */
  kind: 'dir' | 'file' | 'irregular' | 'misnamed';
}

/** A directory sorts as `name/`, so the depth-first order IS the full-path string order. */
function sortKey(child: Child): string {
  return child.kind === 'dir' ? `${child.name}/` : child.name;
}

/** Dirents never follow links: a symlink (to a dir too) is a leaf, never descended. */
function childKind(dirent: Dirent): Child['kind'] {
  if (dirent.isDirectory()) return 'dir';
  return dirent.isFile() && !dirent.name.startsWith('.') ? 'file' : 'irregular';
}

function isReservedTopLevel(rel: string, name: string): boolean {
  return rel === '' && (RESERVED_TOP_LEVEL as readonly string[]).includes(name);
}

/**
 * Which of `names` (as readdir decoded them) are not the entry's own name: U+FFFD stands for bytes
 * that are not UTF-8. A name that really holds U+FFFD is in `raw` byte for byte, once.
 */
export function misnamedEntries(names: readonly string[], raw: readonly Uint8Array[]): boolean[] {
  const real = new Set(raw.map(bytes => ({ bytes, text: Buffer.from(bytes).toString('utf8') })).filter(({ bytes, text }) => Buffer.from(text, 'utf8').equals(bytes)).map(({ text }) => text));
  return names.map(name => name.includes('\uFFFD') && !real.delete(name));
}

/** The raw names are read only when a decoded one is in doubt. */
async function kindsOf(dir: string, dirents: readonly Dirent[]): Promise<Child['kind'][]> {
  const names = dirents.map(d => d.name);
  const doubted = names.some(name => name.includes('\uFFFD'));
  const misnamed = doubted ? misnamedEntries(names, await readdir(dir, { encoding: 'buffer' })) : [];
  return dirents.map((d, i) => (misnamed[i] === true ? 'misnamed' : childKind(d)));
}

async function children(root: string, rel: string): Promise<Child[]> {
  const dir = rel === '' ? root : join(root, rel);
  let kinds: Child['kind'][];
  let dirents: Dirent[];
  try {
    dirents = await readdir(dir, { withFileTypes: true });
    kinds = await kindsOf(dir, dirents);
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return [];
    throw error;
  }
  return dirents
    .map((d, i) => ({ name: d.name, kind: kinds[i] as Child['kind'] }))
    .filter(child => !isReservedTopLevel(rel, child.name))
    .sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : 0));
}

/** Every string with prefix `prefix` sorts before `after` — the whole subtree is already paged. */
function subtreeBefore(prefix: string, after: string | null): boolean {
  return after !== null && prefix < after && !after.startsWith(prefix);
}

interface WalkOut {
  /** Addressable leaves, path order; the page limit counts these only (the walk stops at limit + 1). */
  listed: Listed[];
  limit: number;
  /** Leaves outside the shared grammar, and misnamed entries, met before the page's last leaf (never a cursor). Tallied, never listed whole. */
  onPage: UnaddressableTally;
  /** …and after it: on this page only if no further leaf follows, else the next page's. */
  pastLast: UnaddressableTally;
}

/** `hidden`: an ancestor segment starts with '.' — every leaf below it is irregular. */
async function walk(
  root: string,
  rel: string,
  hidden: boolean,
  after: string | null,
  out: WalkOut,
): Promise<void> {
  for (const child of await children(root, rel)) {
    if (out.listed.length > out.limit) return;
    const path = rel === '' ? child.name : `${rel}/${child.name}`;
    if (child.kind !== 'dir') {
      if (after !== null && path <= after) continue;
      if (child.kind === 'misnamed' || !addressable(path)) tally(out.listed.length < out.limit ? out.onPage : out.pastLast, path);
      else out.listed.push({ path, irregular: hidden || child.kind === 'irregular' });
      continue;
    }
    if (!subtreeBefore(`${path}/`, after)) await walk(root, path, hidden || child.name.startsWith('.'), after, out);
  }
}

async function hashFile(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256');
  for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
  return hasher.digest('hex');
}

/**
 * null = vanished between the listing and the stat (gone: truthful). 'irregular' = it is no
 * longer a regular file (swapped for a link or a fifo): reported, never hidden.
 */
async function describeFile(root: string, path: string): Promise<ManifestEntry | 'irregular' | null> {
  const full = join(root, path);
  const st = await lstatOrNull(full);
  if (st === null) return null;
  if (!st.isFile()) return 'irregular';
  const cached = lookupSha(root, path, st.size, st.mtimeMs);
  if (cached !== null) return { path, size: st.size, sha256: cached };
  const sha256 = await hashFile(full);
  recordSha(root, path, { size: st.size, mtimeMs: st.mtimeMs, sha256 });
  return { path, size: st.size, sha256 };
}

export interface MarkersPage {
  /** `pub/` markers named like a key, sorted, after the cursor. */
  markers: string[];
  /** The last key of this page when more follow, else null. */
  next: string | null;
}

/** media.markers (RCX-210): the markers, `limit` at a time, by key; the cursor is the last key seen. */
export async function mediaMarkers(target: CopyTarget, cursor: string | null, limit: number): Promise<MarkersPage> {
  const root = requireCopyRoot(target);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MANIFEST_MAX_LIMIT) {
    throw new ValidationError(`limit must be an integer from 1 to ${MANIFEST_MAX_LIMIT}`, 'body_invalid');
  }
  if (cursor !== null && !MARKER_KEY.test(cursor)) {
    throw new ValidationError('cursor is not a marker key', 'body_invalid');
  }
  const keys = await markerKeys(root, cursor === null);
  const start = cursor === null ? 0 : firstAfter(keys, cursor);
  const page = keys.slice(start, start + limit);
  const more = keys.length > start + limit;
  if (!more) markerSnapshot = null; // the walk is done: release the list
  return { markers: page, next: more ? (page[page.length - 1] ?? null) : null };
}

/**
 * THE MARKER SNAPSHOT (W8b #15): a walk's first page (no cursor) always reads pub/ afresh and
 * keeps the sorted list; each later page slices it at the cursor (binary search) instead of
 * re-reading and re-sorting the whole directory — one convergence of 1M markers at 5000 a page
 * was 200 full reads and sorts. The list is reused only while nothing could have changed it:
 * same root, no media.mark since it was read (`markerGeneration`, bumped AFTER each marker write,
 * so a write racing the read invalidates it), pub/ itself unchanged (dev, ino, mtime and ctime
 * in ns: a marker added or removed by hand changes them), and younger than
 * MARKER_SNAPSHOT_TTL_MS. Anything else re-reads, as before. A walk that outlives one same-tick
 * hand edit behaves as if it had started a moment earlier; the next walk reads afresh.
 */
const MARKER_SNAPSHOT_TTL_MS = 10 * 60_000;

interface MarkerSnapshot {
  root: string;
  keys: string[];
  generation: number;
  identity: string;
  takenAt: number;
}

let markerSnapshot: MarkerSnapshot | null = null;
let markerGeneration = 0;

async function pubIdentity(root: string): Promise<string> {
  try {
    const st = await stat(join(root, PUB_DIR), { bigint: true });
    return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return 'absent';
    throw error;
  }
}

async function markerKeys(root: string, fresh: boolean): Promise<string[]> {
  const identity = await pubIdentity(root);
  const held = markerSnapshot;
  if (
    !fresh &&
    held !== null &&
    held.root === root &&
    held.generation === markerGeneration &&
    held.identity === identity &&
    Date.now() - held.takenAt < MARKER_SNAPSHOT_TTL_MS
  ) {
    return held.keys;
  }
  const generation = markerGeneration;
  const keys = await listMarkers(root);
  markerSnapshot = { root, keys, generation, identity, takenAt: Date.now() };
  return keys;
}

/** The index of the first key strictly after `cursor` in the sorted list. */
function firstAfter(keys: string[], cursor: string): number {
  let low = 0;
  let high = keys.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((keys[mid] as string) <= cursor) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Any non-directory entry named like a key: the gate follows a marker link, so the engine must see it. */
let markerScans = 0;
export function markerScansForTests(): number {
  return markerScans;
}

async function listMarkers(root: string): Promise<string[]> {
  markerScans += 1;
  let dirents: Dirent[];
  try {
    dirents = await readdir(join(root, PUB_DIR), { withFileTypes: true });
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return [];
    throw error;
  }
  return dirents
    .filter(d => !d.isDirectory() && MARKER_KEY.test(d.name))
    .map(d => d.name)
    .sort();
}
