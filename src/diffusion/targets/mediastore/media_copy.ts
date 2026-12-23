/**
 * MEDIA_COPY — the publication-host `copy` target (engineering/PUBLICATION_HOST_SPEC.md
 * §5.2). This file holds the desired set, the local sha cache, the planner and the REAL
 * bindings of a copy round (realCopyDeps / applyCopy / syncHost). The apply itself
 * (media_copy_apply.ts), the per-host worker (media_copy_worker.ts) and the pub/
 * transition seam (pub_transitions.ts) live beside this code.
 *
 * THE DESIRED SET IS RULE B'S OWN DECISION, not a second definition of "public": a file
 * whose path matches the generated Rule B pattern itself (protection.ts ruleBPathPattern for
 * the host's public qualities — an initial_media_path crossed, never a master tier, a hidden
 * or a deleted/ segment, never a private tier's public-named bucket; RCZ-271) and whose
 * record key has a pub/ marker. The walk visits each TYPE folder once (so it reaches a
 * section's initial_media_path files) and never lists what Rule B can never serve
 * (copy_scope.ts). MINUS, so that "everything present on a copy host is public" holds
 * literally and every round can converge:
 *   - what the hardening block 404s for everyone (working, script and active-document
 *     extensions; a `deleted` segment at any depth — the soft-delete and bulk stores);
 *   - what the agent's media.put refuses to hold (its grammar.ts): a hidden segment, a
 *     master-tier segment below the quality, a control character, > 1024 bytes.
 * Both cuts only NARROW the copy (the safe direction). media_protection_tripwire runs CASES
 * and the RCY-219/RCX-254 GATE_CASES through the classifier and the walk scope.
 *
 * SYMLINKS ARE NEVER FOLLOWED inside a quality folder: a link could point at a master.
 * The apply opens a file only when NO link lies between the media root's realpath and the
 * file (media_copy_apply.ts openLocalMediaFile), and the PLANNER applies the same rule: a
 * quality folder reached through a link (the folder itself or a directory above it, e.g.
 * `av/` kept on another volume) is still walked as DESIRED — so its keys stay marked and
 * the copies the agent already holds are never deleted — but its files are never hashed
 * nor put: they go to `plan.linked`, and the round settles `failed` / `linked_quality`
 * (media_copy_apply.ts LINKED_QUALITY) so the panel names why. A link at ANY DEPTH below
 * a quality folder (RCZ-195: a per-thousand bucket `av/404/1000` or one file kept on another
 * volume) is neither walked nor dropped: the walk names it (its relpath joins `plan.linked`),
 * the agent's copies under it stay out of `del` — even when the link is broken (its volume
 * unmounted) — and their keys stay desired while published here, the round settles
 * `failed` / `linked_quality`, and the link counts as evidence for the vanished-quality
 * floor (a quality made only of links is not an unmounted one). NARROWING, LEDGERED HERE:
 * copy is narrower than a FollowSymLinks shared host (the safe direction); a linked
 * quality is copied only once the operator mounts it in place (a bind mount is not a
 * link).
 *
 * THE SHA CACHE is advisory, never authoritative: `(path, size, mtimeMs) → sha256` in
 * <private>/media_copy/sha_cache.ndjson (0700 dir, 0600 file), append + periodic
 * compaction, so multi-GB AV is not rehashed every round. A file that is not what the
 * walk saw (changed mid-hash, gone) hashes to null and is DEFERRED, never cached. ONE
 * COMPACTION AT A TIME (RCX-203): hosts plan concurrently in one process and a CLI
 * reconcile plans in another, so a compaction holds `sha_cache.ndjson.lock` (flock —
 * atomic_json holdFileLock: across processes AND within one) and a busy lock SKIPS it
 * (another planner is compacting); under the lock it re-reads the file (lines other
 * planners appended since it opened), sweeps temp siblings a crashed compaction left,
 * and writes through a UNIQUE temp ('wx', temp_path.ts) — never a shared
 * `<file>.<pid>.tmp` two compactions truncate and rename under each other. A planner
 * appending DURING a compaction can still lose its line — that costs a rehash, never a
 * wrong byte (the key includes size+mtime). A same-size rewrite inside the same mtime
 * tick is the residual blind spot of any (size, mtime) cache; the agent's own sha256 is
 * computed from the bytes it received, so a put is always verified.
 *
 * ASYNC ONLY. This module is reached from server.ts (the copy worker) and from dispatch
 * (the media_copy reconcile), and Bun serves every request from one event loop: a sync
 * read of a large ndjson, or a sync lstat per walked file, would stall the whole
 * installation. Only node:fs/promises and Bun.file streams are used
 * (sync_io_on_request_path_tripwire; media_copy_native pins "no *Sync( call").
 *
 * A VANISHED TREE IS NOT "NOTHING IS PUBLIC" (RCY-096/RCX-063). The desired set is read
 * from the local media tree, so a dropped external volume, or a media root briefly pointing
 * at an empty mount, would read as "nothing is public": every marker withdrawn and every
 * file deleted on every copy host, on the auto-applied period — the public sites lose all
 * media and recovery is a full re-transfer. So a plan is REFUSED (nothing sent, the round
 * fails with `media.not_configured`, the panel red, retried each period) when the tree it
 * was read from cannot be the real one (refuseVanishedTree): the media root is not a
 * directory; the marker store's `pub/` is absent while the host holds anything; the
 * store is not the one this work machine has been publishing from — its identity
 * (media_index.ts THE STORE IDENTITY) is not the witness kept under mediaCopyStateDir,
 * as a store the writers re-created on a bare mount point during an outage is (RCZ-163:
 * a publish recreates `pub/` there, so "pub/ exists" alone is fabricable); or a public
 * quality folder holds NO file here while the host holds a file under it of a record still
 * published here and that file (by name) is nowhere in its quality here — an unmounted volume (a
 * folder emptied by a record deletion, an unpublish or a moved initial_media_path passes:
 * refuseVanishedQualities). withdrawStrayMarkers applies the same floor to its
 * markers. Absence is read only from ENOENT/ENOTDIR; any other errno throws (RCY-250).
 * A PARTLY vanished tree passes those structural floors (one sub-folder of a quality on a
 * dropped volume), so the SHARE floor (refuseMassDeletion) judges the outcome by the one
 * signature a vanished file leaves: a deletion whose record is STILL PUBLISHED here (its
 * pub/ marker stands, its file is gone). A plan deleting more such files than
 * DEDALO_MEDIA_COPY_MAX_DELETE_SHARE of the files the host holds (and at least
 * MEDIA_COPY_DELETE_SHARE_MIN_FILES of them) is refused the same way. An unpublish (no
 * pub/ marker), a narrowed quality list (no public key) and drift never count, so a
 * deliberate mass unpublish passes; a mass removal of published records' files (a
 * re-encode under new names) is the operator's to let through (raise the key). Marker
 * withdrawals are never held by it: consent withdrawal goes out outside the plan
 * (withdrawNowWith, withdrawStrayMarkers) — the floor holds file DELETIONS, which cost a
 * full re-transfer, never an unpublish.
 *
 * THE PLANNER writes nothing to the agent and takes no lock. It diffs the desired set
 * against the agent's media.manifest: `put` / `del` / `mark` (withdrawals FIRST). Every
 * `irregular` agent path (a link, a fifo, a dotfile) is drift and goes to `del`; a desired
 * path the agent holds irregularly is deferred, so a put never lands over a link in the
 * same round as its deletion.
 */

import { type Dirent, promises as fs, type Stats } from 'node:fs';
import path from 'node:path';
import { config } from '../../../config/config.ts';
import { privateDir } from '../../../config/env.ts';
import {
	mediaCopyTargetLockKey,
	withTargetLock,
} from '../../../core/diffusion_bridge/target_lock.ts';
import { DedaloError } from '../../../core/errors/index.ts';
import { holdFileLock } from '../../../core/files/atomic_json.ts';
import { syncPathAsync } from '../../../core/files/durable_async.ts';
import { isTempSibling, tempPathFor } from '../../../core/files/temp_path.ts';
import {
	filterPublicQualities,
	getPublicQualities,
	MEDIA_SCRIPT_DENY_PATTERN,
	MEDIA_WORKING_FILE_EXTENSIONS,
	mediaRoot,
	refusedSegmentMatcher,
	ruleBPathPattern,
} from '../../../core/media/protection.ts';
import { MEDIA_ACTIVE_DOCUMENT_EXTENSIONS } from '../../../core/media/svg_safety.ts';
import {
	hostMediaDelete,
	hostMediaManifest,
	hostMediaMark,
	hostMediaMarkers,
	hostMediaPut,
	isAgentMarkerKey,
	type MediaManifest,
} from '../../../core/publication_host/agent_client.ts';
import { getHost, RegistryError } from '../../../core/publication_host/registry.ts';
import { pairingOf, updateRuntimeOfPairing } from '../../../core/publication_host/same_pairing.ts';
import { isAgentMediaRelpath } from '../../../core/publication_host/transport.ts';
import { engineFailure, hostError, registryError } from '../../../core/publication_host/wire.ts';
import { type CopyScope, copyScopeJudge, qualityFolderJudge } from './copy_scope.ts';
import { isLocalFileError } from './local_file_error.ts';
import {
	type ApplyPlan,
	applyCopyWith,
	type CopyApplyReport,
	type CopyDeps,
	hostTakesCopy,
	MEDIA_COPY_LOCK_BOUND_MS,
	openLocalMediaFile,
	recordRoundFailure,
	syncHostWith,
	withdrawNowWith,
} from './media_copy_apply.ts';
import {
	hasPubMarker,
	type MarkerStoreIdentity,
	makeMarkerKey,
	markerStoreBase,
	readMarkerStoreIdentity,
} from './media_index.ts';
import { type PubTransitionSink, registerPubTransitionSink } from './pub_transitions.ts';

export interface DesiredFile {
	/** Media-root-relative, '/'-separated — the agent's path and the URL tail after /dedalo/<mediaDir>/. */
	path: string;
	/** {section_tipo}_{section_id}: the pub/ marker this file is gated by. */
	key: string;
	size: number;
	mtimeMs: number;
	/**
	 * Reached through a link (its type folder or quality folder is one — header): named in
	 * plan.linked, never hashed nor put. Absent when no link lies between the root and it.
	 */
	linked?: true;
}

// ---------------------------------------------------------------------------
// Classification — Rule B, minus the hardening denials and what the agent refuses
// ---------------------------------------------------------------------------

/** Everything the hardening block 404s for EVERYONE (htaccessHardeningBlock / nginxHardeningLocations). */
const HARDENING_DENIED = new RegExp(
	`\\.(?:${[...MEDIA_WORKING_FILE_EXTENSIONS, ...MEDIA_ACTIVE_DOCUMENT_EXTENSIONS].join('|')}|${MEDIA_SCRIPT_DENY_PATTERN})$`,
	'i',
);

const SHA256_HEX = /^[0-9a-f]{64}$/;
/** The agent's RESERVED_TOP_LEVEL (grammar.ts): never a media path, never in a manifest. */
const AGENT_RESERVED_TOP_LEVEL: ReadonlySet<string> = new Set([
	'.publication',
	'.dedalo_host_agent_instance',
]);

/**
 * Paths this module accepts: EXACTLY the door's grammar (transport.ts isAgentMediaRelpath —
 * relative, no empty/./.. segment, no backslash, no C0/DEL, ≤ the agent's 1024 BYTES).
 * One grammar: a path planned here is never refused by the door it is sent through.
 */
function isSafeRelpath(relpath: string): boolean {
	return isAgentMediaRelpath(relpath);
}

function isReservedRelpath(relpath: string): boolean {
	return AGENT_RESERVED_TOP_LEVEL.has(relpath.split('/', 1)[0] ?? '');
}

/** A relpath with a segment no surface serves (protection.ts refusedSegmentMatcher). */
function refusedSegmentTest(): (relpath: string) => boolean {
	const isRefused = refusedSegmentMatcher();
	return (relpath) => relpath.split('/').some(isRefused);
}

/** Rule B compiled once for a quality list: relpath → record key, or null (not public). */
export function publicFileClassifier(
	qualities: readonly string[],
): (relpath: string) => string | null {
	const allowed = filterPublicQualities(qualities);
	if (allowed.length === 0) return () => null;
	// THE generated Rule B (RCZ-271): an initial_media_path crossed, never a master tier, a
	// hidden or a deleted/ segment, never a quality-position name before the quality
	const rule = new RegExp(`^(?:${ruleBPathPattern(allowed)})`);
	const hasRefusedSegment = refusedSegmentTest();
	return (relpath) => {
		if (!isSafeRelpath(relpath) || HARDENING_DENIED.test(relpath) || hasRefusedSegment(relpath))
			return null;
		const match = rule.exec(relpath);
		return match === null ? null : `${match[1]}_${match[2]}`;
	};
}

export function publicFileKey(relpath: string, qualities: readonly string[]): string | null {
	return publicFileClassifier(qualities)(relpath);
}

/** A manifest marker must be exactly a key media_index.ts would write. */
function isMarkerKey(key: string): boolean {
	const cut = key.lastIndexOf('_');
	return cut > 0 && makeMarkerKey(key.slice(0, cut), key.slice(cut + 1)) === key;
}

function isEnoent(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/** Async lstat; absent → null, any other error propagates. */
async function lstatQuiet(abs: string): Promise<Stats | null> {
	try {
		return await fs.lstat(abs);
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

// ---------------------------------------------------------------------------
// The desired set
// ---------------------------------------------------------------------------

interface WalkContext {
	root: string;
	pubDir: string;
	classify: (relpath: string) => string | null;
	/** Where the walk may go, and which quality a path counts for (copy_scope.ts). */
	scopeOf: (relpath: string) => CopyScope;
	/** The quality folder a path sits in (copy_scope.ts) — the evidence unit. */
	folderOf: (relpath: string) => string | null;
	allowed: readonly string[];
	/** The media root's realpath (a root that is itself a link is storage layout). */
	realRoot: string;
	published: Map<string, boolean>;
	seen: Set<string>;
	/** Out: `<quality>|<file name>` of every desired file (presentKey) — the floor's "it is here elsewhere". */
	present: Set<string>;
}

function unconfigured(message: string): DedaloError {
	return new DedaloError('publication_host.unconfigured', { message });
}

function requireMediaStores(): { root: string; pubDir: string } {
	const root = mediaRoot();
	const base = markerStoreBase();
	if (root === null || base === null)
		throw unconfigured('media copy: the media root is not configured');
	return { root, pubDir: path.join(base, 'pub') };
}

function byName(a: Dirent, b: Dirent): number {
	if (a.name === b.name) return 0;
	return a.name < b.name ? -1 : 1;
}

/** A directory's entries, sorted by name; ENOENT → none, any other error propagates. */
async function readDirSorted(abs: string): Promise<Dirent[]> {
	try {
		return (await fs.readdir(abs, { withFileTypes: true })).sort(byName);
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

/**
 * Regular files in scope under root/rel, depth-first, sorted (RCZ-271: a path Rule B can
 * never serve — a master tier, a deleted/ store, a hidden or a private tier — is neither
 * listed nor descended). Sockets/fifos are skipped; a SYMLINK is never yielded nor descended
 * (it could point at a master) but NAMED: its relpath joins `links` (RCZ-195 — header), so
 * its held copies are kept and the round says why. A public quality folder that is itself a
 * link is walked (linkedQualities names its files: header).
 */
async function* walkFiles(
	ctx: WalkContext,
	rel: string,
	links: string[],
	viaLink: boolean,
): AsyncGenerator<WalkedFile> {
	for (const entry of await readDirSorted(path.join(ctx.root, rel))) {
		const child = `${rel}/${entry.name}`;
		const kind = ctx.scopeOf(child) === null ? 'skip' : walkKind(ctx, entry, child);
		const below = { relpath: child, viaLink: viaLinkBelow(viaLink, entry) };
		if (kind === 'descend') yield* walkFiles(ctx, below.relpath, links, below.viaLink);
		else if (kind === 'file') yield below;
		else if (kind === 'link') links.push(child);
	}
}

/** A link lies between the root and what is below `entry`: above it already, or `entry` itself. */
function viaLinkBelow(viaLink: boolean, entry: Dirent): boolean {
	return viaLink || entry.isSymbolicLink();
}

/** A walked file, and whether a link lies between the media root and it (never put then). */
interface WalkedFile {
	relpath: string;
	viaLink: boolean;
}

/** What the walk does with an in-scope entry; a public quality folder that is a link is walked. */
function walkKind(
	ctx: WalkContext,
	entry: Dirent,
	child: string,
): 'descend' | 'file' | 'link' | 'skip' {
	if (entry.isDirectory()) return 'descend';
	if (entry.isFile()) return 'file';
	if (!entry.isSymbolicLink()) return 'skip';
	return ctx.allowed.includes(child) ? 'descend' : 'link';
}

async function isPublished(ctx: WalkContext, key: string): Promise<boolean> {
	let published = ctx.published.get(key);
	if (published === undefined) {
		published = (await lstatQuiet(path.join(ctx.pubDir, key))) !== null;
		ctx.published.set(key, published);
	}
	return published;
}

async function toDesired(ctx: WalkContext, walked: WalkedFile): Promise<DesiredFile | null> {
	const { relpath } = walked;
	if (ctx.seen.has(relpath)) return null; // overlapping quality folders
	ctx.seen.add(relpath);
	const key = ctx.classify(relpath);
	if (key === null || !(await isPublished(ctx, key))) return null;
	const stat = await lstatQuiet(path.join(ctx.root, relpath));
	if (!stat?.isFile()) return null;
	const file: DesiredFile = { path: relpath, key, size: stat.size, mtimeMs: stat.mtimeMs };
	if (walked.viaLink) file.linked = true;
	ctx.present.add(presentKey(ctx.scopeOf(relpath), relpath));
	return file;
}

/** ENOENT → null; any other error propagates. */
async function realpathQuiet(abs: string): Promise<string | null> {
	try {
		return await fs.realpath(abs);
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

/**
 * The public quality folders reached through a link (the folder itself or a directory
 * between it and the media root): their realpath is not the lexical path under the root's
 * own realpath (a media root that is itself a link is storage layout). An absent folder
 * is not linked (it holds nothing). See the header: such a folder's files are never put.
 */
export async function linkedQualities(qualities: readonly string[]): Promise<string[]> {
	const { root } = requireMediaStores();
	const realRoot = await fs.realpath(root);
	const linked: string[] = [];
	for (const quality of filterPublicQualities(qualities)) {
		const real = await realpathQuiet(path.join(root, quality));
		if (real !== null && real !== path.join(realRoot, quality)) linked.push(quality);
	}
	return linked;
}

/**
 * pub/ ∩ public files, per quality folder in list order. An empty surviving quality list
 * is REFUSED: a host that may serve nothing is a misconfiguration, never a mode.
 */
/**
 * What the planning walk met, per public quality folder: the number of regular files
 * (published or not) and links (RCZ-195) — the evidence refuseVanishedTree judges an empty
 * folder by.
 */
export type WalkEvidence = Map<string, number>;

/**
 * THIS file of a public quality is here, in any folder of that quality: `<quality>|<file name>`.
 * The file name carries the component, the record and the language
 * (`{component_tipo}_{section_tipo}_{section_id}[_lg-xxx].ext`), so a moved
 * initial_media_path or bucket keeps it while another component's file never stands in
 * for it (review 3 of RCZ-271 — a record key did).
 */
function presentKey(quality: CopyScope, relpath: string): string {
	return `${String(quality)}|${path.posix.basename(relpath)}`;
}

export async function* desiredPublicFiles(
	qualities: readonly string[] = getPublicQualities(),
	evidence: WalkEvidence = new Map(),
	/** Out: every symlink the walk met below a quality folder (relpath), in walk order. */
	links: string[] = [],
	/** Out: presentKey of every desired file — read by refuseVanishedQualities. */
	present: Set<string> = new Set(),
): AsyncGenerator<DesiredFile> {
	const allowed = filterPublicQualities(qualities);
	if (allowed.length === 0) {
		throw unconfigured(
			'media copy: no public quality folder survives the filter (an empty list is a misconfiguration)',
		);
	}
	const stores = requireMediaStores();
	const ctx: WalkContext = {
		...stores,
		classify: publicFileClassifier(allowed),
		scopeOf: copyScopeJudge(allowed),
		folderOf: qualityFolderJudge(allowed),
		allowed,
		realRoot: await fs.realpath(stores.root),
		published: new Map(),
		seen: new Set(),
		present,
	};
	for (const quality of allowed) evidence.set(quality, evidence.get(quality) ?? 0);
	// RCZ-271: each TYPE folder once — its initial_media_path files are reached too
	for (const folder of new Set(allowed.map((quality) => quality.split('/', 1)[0] as string))) {
		yield* walkFolder(ctx, folder, evidence, links);
	}
}

/** One type folder's desired files; evidence counts each file and link for its quality. */
async function* walkFolder(
	ctx: WalkContext,
	folder: string,
	evidence: WalkEvidence,
	links: string[],
): AsyncGenerator<DesiredFile> {
	const linksBefore = links.length;
	// a type folder reached through a link (`av/` on another volume): every file is linked
	const real = await realpathQuiet(path.join(ctx.root, folder));
	const viaLink = real !== null && real !== path.join(ctx.realRoot, folder);
	for await (const walked of walkFiles(ctx, folder, links, viaLink)) {
		countEvidence(ctx, evidence, walked.relpath);
		const file = await toDesired(ctx, walked);
		if (file !== null) yield file;
	}
	for (const link of links.slice(linksBefore)) countEvidence(ctx, evidence, link);
}

/**
 * A file or link counts for the QUALITY FOLDER it sits in, and only that one (copy_scope.ts
 * qualityFolderJudge); one in the initial gap vouches for none — an unmounted quality volume
 * is never masked by files elsewhere in its type folder (review of RCZ-271).
 */
function countEvidence(ctx: WalkContext, evidence: WalkEvidence, relpath: string): void {
	const folder = ctx.folderOf(relpath);
	if (folder !== null) evidence.set(folder, (evidence.get(folder) ?? 0) + 1);
}

// ---------------------------------------------------------------------------
// The local sha cache (<private>/media_copy/sha_cache.ndjson)
// ---------------------------------------------------------------------------

const SHA_CACHE_FILE = 'sha_cache.ndjson';
/** Compact when the file holds more than 2× the live entries plus this slack. */
const COMPACT_SLACK = 256;

let stateDirOverrideForTests: string | null = null;

/** Test seam — temp-dir paths only, so a test can never write the real <private>/media_copy. */
export function overrideMediaCopyStateDirForTests(dir: string | null): void {
	if (dir !== null && !/\/(tmp|T)\//.test(dir) && !dir.startsWith('/tmp')) {
		throw new DedaloError('internal.invariant', {
			message: 'overrideMediaCopyStateDirForTests only accepts temp-dir paths',
		});
	}
	stateDirOverrideForTests = dir;
}

/** Censused as `media_copy_state_dir` (src/core/install/runtime_paths.ts). */
export function mediaCopyStateDir(): string {
	return stateDirOverrideForTests ?? path.join(privateDir, 'media_copy');
}

/**
 * Create the copy round's state dir (the sha cache, the store witness) — owner-only: engine
 * state outside the served tree. THE one mode literal of this file (the MEDIA_DIR_MODE census
 * registers it, media_tree_provision_native).
 */
async function ensureMediaCopyStateDir(dir: string): Promise<void> {
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
}

interface ShaEntry {
	p: string;
	s: number;
	m: number;
	h: string;
}

export interface ShaCache {
	/** null = the file is no longer what the walk saw (changed or gone); never cached. */
	sha256(file: DesiredFile): Promise<string | null>;
	maybeCompact(): Promise<boolean>;
	/** Entries kept; null = another compaction held the lock (skipped). */
	compact(): Promise<number | null>;
	readonly stats: { hits: number; misses: number; unstable: number; skipped_lines: number };
}

function isShaEntry(value: unknown): value is ShaEntry {
	const e = value as Partial<ShaEntry> | null;
	return (
		typeof e?.p === 'string' &&
		isSafeRelpath(e.p) &&
		Number.isSafeInteger(e.s) &&
		(e.s as number) >= 0 &&
		Number.isFinite(e.m) &&
		typeof e.h === 'string' &&
		SHA256_HEX.test(e.h)
	);
}

function parseShaLine(line: string): ShaEntry | null {
	try {
		const value: unknown = JSON.parse(line);
		return isShaEntry(value) ? { p: value.p, s: value.s, m: value.m, h: value.h } : null;
	} catch {
		return null;
	}
}

async function statMatches(abs: string, seen: { size: number; mtimeMs: number }): Promise<boolean> {
	const stat = await lstatQuiet(abs);
	return stat?.isFile() === true && stat.size === seen.size && stat.mtimeMs === seen.mtimeMs;
}

/** sha256 of the bytes, or null when the file is not (or no longer) what the walk saw. */
async function hashStable(
	abs: string,
	seen: { size: number; mtimeMs: number },
): Promise<string | null> {
	if (!(await statMatches(abs, seen))) return null;
	const hasher = new Bun.CryptoHasher('sha256');
	try {
		for await (const chunk of Bun.file(abs).stream()) hasher.update(chunk);
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
	return (await statMatches(abs, seen)) ? hasher.digest('hex') : null;
}

/**
 * UNIQUE tmp (0600, 'wx': never an existing file) → write → fsync → rename: a reader sees
 * the old file or the new, never a torn one; a failure removes the tmp. Called ONLY under
 * its file's lock (the sha cache's compaction lock, the witness lock), so a temp sibling of
 * THAT file it finds is one a crashed writer left: swept first (temp siblings are only ever
 * created here).
 */
async function writeAtomic(file: string, text: string): Promise<void> {
	const prefix = `${path.basename(file)}.`;
	for (const name of await fs.readdir(path.dirname(file))) {
		if (name.startsWith(prefix) && isTempSibling(name)) {
			await fs.rm(path.join(path.dirname(file), name), { force: true });
		}
	}
	const tmp = tempPathFor(file);
	const handle = await fs.open(tmp, 'wx', 0o600);
	try {
		try {
			await handle.writeFile(text);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await fs.rename(tmp, file);
	} catch (error) {
		await fs.rm(tmp, { force: true });
		throw error;
	}
}

async function readCacheText(file: string): Promise<string> {
	try {
		return await fs.readFile(file, 'utf8');
	} catch (error) {
		if (isEnoent(error)) return '';
		throw error;
	}
}

class NdjsonShaCache implements ShaCache {
	readonly stats = { hits: 0, misses: 0, unstable: 0, skipped_lines: 0 };
	readonly #entries = new Map<string, ShaEntry>();
	readonly #root: string;
	readonly #file: string;
	#lines = 0;

	private constructor(root: string, file: string) {
		this.#root = root;
		this.#file = file;
	}

	/** Create the 0700 state dir and load the ndjson — asynchronously. */
	static async open(root: string, dir: string): Promise<NdjsonShaCache> {
		await ensureMediaCopyStateDir(dir);
		const cache = new NdjsonShaCache(root, path.join(dir, SHA_CACHE_FILE));
		for (const line of (await readCacheText(cache.#file)).split('\n')) cache.#ingest(line);
		return cache;
	}

	#ingest(line: string): void {
		if (line === '') return;
		this.#lines++;
		const entry = parseShaLine(line);
		if (entry === null) {
			this.stats.skipped_lines++;
			return;
		}
		this.#entries.set(entry.p, entry);
	}

	async sha256(file: DesiredFile): Promise<string | null> {
		const cached = this.#entries.get(file.path);
		if (cached !== undefined && cached.s === file.size && cached.m === file.mtimeMs) {
			this.stats.hits++;
			return cached.h;
		}
		this.stats.misses++;
		const hash = await hashStable(path.join(this.#root, file.path), file);
		if (hash === null) {
			this.stats.unstable++;
			return null;
		}
		await this.#record({ p: file.path, s: file.size, m: file.mtimeMs, h: hash });
		return hash;
	}

	async #record(entry: ShaEntry): Promise<void> {
		this.#entries.set(entry.p, entry);
		await fs.appendFile(this.#file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
		this.#lines++;
	}

	async maybeCompact(): Promise<boolean> {
		if (this.#lines <= 2 * this.#entries.size + COMPACT_SLACK) return false;
		return (await this.compact()) !== null;
	}

	/**
	 * Rewrites the file with one line per entry whose file still matches size+mtime —
	 * under the compaction lock (header). Entries kept, or null when another compaction
	 * holds the lock (skipped: it is doing the same work).
	 */
	async compact(): Promise<number | null> {
		const lock = holdFileLock(`${this.#file}.lock`);
		if (lock === null) return null;
		try {
			this.#entries.clear();
			for (const line of (await readCacheText(this.#file)).split('\n')) this.#ingest(line);
			const kept = await this.#stillMatching();
			await writeAtomic(this.#file, kept.map((e) => `${JSON.stringify(e)}\n`).join(''));
			this.#entries.clear();
			for (const entry of kept) this.#entries.set(entry.p, entry);
			this.#lines = kept.length;
			return kept.length;
		} finally {
			lock.release();
		}
	}

	async #stillMatching(): Promise<ShaEntry[]> {
		const kept: ShaEntry[] = [];
		for (const entry of this.#entries.values()) {
			if (await statMatches(path.join(this.#root, entry.p), { size: entry.s, mtimeMs: entry.m }))
				kept.push(entry);
		}
		return kept;
	}
}

/** Async load — no sync I/O on the request path. */
export async function openShaCache(): Promise<ShaCache> {
	return NdjsonShaCache.open(requireMediaStores().root, mediaCopyStateDir());
}

// ---------------------------------------------------------------------------
// The planner
// ---------------------------------------------------------------------------

export interface AgentManifestView {
	entries: ReadonlyMap<string, { size: number; sha256: string }>;
	/** Non-regular agent paths (links, fifos, dotfiles): always drift, always deleted. */
	irregular: ReadonlySet<string>;
	markers: ReadonlySet<string>;
}

export interface CopyPlan {
	put: DesiredFile[];
	/** Agent paths outside the desired set, plus every irregular path — sorted. */
	del: string[];
	/** Withdrawals ({published:false}) FIRST, then grants — M2's unpublish order. */
	mark: { key: string; published: boolean }[];
	/** Desired files that changed while hashed, or that the agent holds irregularly: not put this round. */
	deferred: string[];
	/** Desired files under a quality folder reached through a link: never hashed nor put (see the header). */
	linked: string[];
	desired: number;
	present: number;
}

/** What a view built without a host in hand names in the log coordinates. */
const UNNAMED_HOST = '<media.manifest>';

function manifestInvalid(hostName: string, detail: string): DedaloError {
	return engineFailure(hostName, 'unreadable_body', {
		message: `publication host '${hostName}': media.manifest: ${detail}`,
		coordinates: { command: 'media.manifest' },
	});
}

function validEntry(entry: MediaManifest['entries'][number]): boolean {
	return (
		isSafeRelpath(entry.path) &&
		!isReservedRelpath(entry.path) &&
		Number.isSafeInteger(entry.size) &&
		entry.size >= 0 &&
		SHA256_HEX.test(entry.sha256)
	);
}

function viewEntries(
	raw: MediaManifest,
	hostName: string,
): Map<string, { size: number; sha256: string }> {
	const entries = new Map<string, { size: number; sha256: string }>();
	for (const entry of raw.entries) {
		if (!validEntry(entry) || entries.has(entry.path)) {
			throw manifestInvalid(hostName, `invalid or duplicate entry ${JSON.stringify(entry.path)}`);
		}
		entries.set(entry.path, { size: entry.size, sha256: entry.sha256 });
	}
	return entries;
}

function viewIrregular(
	raw: MediaManifest,
	entries: ReadonlyMap<string, unknown>,
	hostName: string,
): Set<string> {
	const irregular = new Set<string>();
	for (const p of raw.irregular) {
		if (!isSafeRelpath(p) || isReservedRelpath(p) || entries.has(p) || irregular.has(p)) {
			throw manifestInvalid(
				hostName,
				`invalid, duplicate or reserved irregular path ${JSON.stringify(p)}`,
			);
		}
		irregular.add(p);
	}
	return irregular;
}

/** Semantic validation of an agent manifest. Anything odd aborts the plan — never a partial diff. */
export function toManifestView(
	raw: MediaManifest,
	hostName: string = UNNAMED_HOST,
): AgentManifestView {
	const entries = viewEntries(raw, hostName);
	const irregular = viewIrregular(raw, entries, hostName);
	const bad = raw.markers.find((key) => !isMarkerKey(key));
	if (bad !== undefined) throw manifestInvalid(hostName, `invalid marker ${JSON.stringify(bad)}`);
	return { entries, irregular, markers: new Set(raw.markers) };
}

/** A file's own hash; null = it changed while read; 'unreadable' = put, the round names it (RDA-554). */
async function localSha(
	file: DesiredFile,
	sha: (file: DesiredFile) => Promise<string | null>,
): Promise<string | null> {
	try {
		return await sha(file);
	} catch (error) {
		// swallow:probe the file is put, and the round names it — never a plan that fails
		if (isLocalFileError(error)) return 'unreadable'; // no sha256 equals it
		throw error;
	}
}

async function classifyDesired(
	plan: CopyPlan,
	file: DesiredFile,
	agent: AgentManifestView,
	sha: (file: DesiredFile) => Promise<string | null>,
): Promise<void> {
	if (agent.irregular.has(file.path)) {
		plan.deferred.push(file.path); // deleted this round, put the next: never over a link
		return;
	}
	const held = agent.entries.get(file.path);
	if (held === undefined || held.size !== file.size) {
		plan.put.push(file); // decided without hashing
		return;
	}
	const local = await localSha(file, sha);
	if (local === null) plan.deferred.push(file.path);
	else if (local === held.sha256) plan.present++;
	else plan.put.push(file);
}

function markDiff(desiredKeys: ReadonlySet<string>, held: ReadonlySet<string>): CopyPlan['mark'] {
	const withdraw = [...held].filter((key) => !desiredKeys.has(key)).sort();
	const grant = [...desiredKeys].filter((key) => !held.has(key)).sort();
	return [
		...withdraw.map((key) => ({ key, published: false })),
		...grant.map((key) => ({ key, published: true })),
	];
}

/**
 * The links the walk met below the quality folders (RCZ-195): `prefixes` is filled while the
 * desired set is walked (read after it), `keyOf` answers a held path's record key when that
 * record is published here (null otherwise).
 */
export interface DeepLinks {
	prefixes: readonly string[];
	keyOf: (relpath: string) => Promise<string | null>;
}

const underPrefix = (p: string, prefix: string): boolean =>
	p === prefix || p.startsWith(`${prefix}/`);

/**
 * The held paths outside the desired set that are STALE (to delete). RCZ-195: a held copy
 * under a link is kept instead, and its key joins `keys` — while its record is published here.
 * Withdrawn, it is stale like any other (RDA-404): the decision reads `pub/`, never the linked
 * volume, so a broken link takes nothing away.
 */
async function heldOutsideDesired(
	held: Iterable<string>,
	paths: ReadonlySet<string>,
	keys: Set<string>,
	deepLinks: DeepLinks,
): Promise<string[]> {
	const linkedHere = (p: string) => deepLinks.prefixes.some((prefix) => underPrefix(p, prefix));
	const stale: string[] = [];
	for (const heldPath of held) {
		if (paths.has(heldPath)) continue;
		const key = linkedHere(heldPath) ? await deepLinks.keyOf(heldPath) : null;
		if (key === null) stale.push(heldPath);
		else keys.add(key);
	}
	return stale;
}

export async function diffCopyPlan(
	desired: AsyncIterable<DesiredFile> | Iterable<DesiredFile>,
	agent: AgentManifestView,
	sha: (file: DesiredFile) => Promise<string | null>,
	linkedQualities: readonly string[] = [],
	deepLinks: DeepLinks = { prefixes: [], keyOf: async () => null },
): Promise<CopyPlan> {
	const plan: CopyPlan = {
		put: [],
		del: [],
		mark: [],
		deferred: [],
		linked: [],
		desired: 0,
		present: 0,
	};
	const paths = new Set<string>();
	const keys = new Set<string>();
	const isLinked = (p: string) => linkedQualities.some((quality) => p.startsWith(`${quality}/`));
	for await (const file of desired) {
		plan.desired++;
		paths.add(file.path);
		keys.add(file.key);
		if (file.linked === true || isLinked(file.path)) plan.linked.push(file.path);
		else await classifyDesired(plan, file, agent, sha);
	}
	const stale = await heldOutsideDesired(agent.entries.keys(), paths, keys, deepLinks);
	plan.linked.push(...deepLinks.prefixes);
	plan.del = [...stale, ...agent.irregular].sort();
	plan.mark = markDiff(keys, agent.markers);
	return plan;
}

export interface CopyPlanDeps {
	qualities: (host: string) => readonly string[];
	manifest: (host: string) => Promise<MediaManifest>;
	/** The share floor (refuseMassDeletion); absent = DEDALO_MEDIA_COPY_MAX_DELETE_SHARE. */
	maxDeleteShare?: () => number;
}

function configuredMaxDeleteShare(): number {
	return config.media.copyMaxDeleteShare;
}

function registryHost(name: string): ReturnType<typeof getHost> {
	try {
		return getHost(name);
	} catch (error) {
		if (error instanceof RegistryError) throw registryError(error.reason);
		throw error;
	}
}

/** The host's quality override (phase-3 E9), else the engine's — filtered again by desiredPublicFiles. */
function hostQualities(name: string): readonly string[] {
	const record = registryHost(name);
	if (record === null) {
		throw hostError('publication_host.unconfigured', name, {
			message: `media copy: no publication host '${name}' in the registry`,
		});
	}
	return record.qualities ?? getPublicQualities();
}

const DEFAULT_PLAN_DEPS: CopyPlanDeps = { qualities: hostQualities, manifest: hostMediaManifest };

/** A directory (links followed: a linked media root is storage layout)? Absent → false; other errors throw. */
async function isDirectory(abs: string): Promise<boolean> {
	try {
		return (await fs.stat(abs)).isDirectory();
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | null)?.code;
		if (code === 'ENOENT' || code === 'ENOTDIR') return false;
		throw error;
	}
}

function vanishedTree(host: string, reason: string): DedaloError {
	return new DedaloError('media.not_configured', {
		message: `media copy '${host}': ${reason} — the plan is REFUSED, nothing is withdrawn or deleted on the host until the media tree is back (a vanished tree is not "nothing is public")`,
	});
}

/**
 * THE VANISHED-TREE FLOOR, before the walk (header): the media root must be a directory,
 * and the marker store's pub/ must exist while the host holds anything (`held` = its
 * files + markers). Throws media.not_configured; never decides "nothing is published".
 */
export async function refuseVanishedStores(host: string, held: number): Promise<void> {
	const { root, pubDir } = requireMediaStores();
	if (!(await isDirectory(root))) {
		throw vanishedTree(host, `the media root ${root} is not a directory here`);
	}
	if (held > 0 && !(await isDirectory(pubDir))) {
		throw vanishedTree(
			host,
			`the publication marker store ${pubDir} is absent while the host holds ${held} file(s)/marker(s)`,
		);
	}
	const foreign = await foreignStore(path.dirname(pubDir));
	if (held > 0 && foreign !== null) throw vanishedTree(host, foreign);
}

/** THE WITNESS: the store identity this work machine last published from (mediaCopyStateDir). */
const STORE_WITNESS_FILE = 'marker_store_witness.json';

async function readStoreWitness(): Promise<string | null> {
	try {
		const value = JSON.parse(
			await fs.readFile(path.join(mediaCopyStateDir(), STORE_WITNESS_FILE), 'utf8'),
		) as { id?: unknown } | null;
		return typeof value?.id === 'string' && value.id !== '' ? value.id : null;
	} catch (error) {
		if (isAbsentOrTorn(error)) return null; // a torn witness is re-taken from the store
		throw error;
	}
}

/** A missing witness (ENOENT/ENOTDIR) or a torn one (unparseable JSON). */
function isAbsentOrTorn(error: unknown): boolean {
	if (error instanceof SyntaxError) return true;
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return code === 'ENOENT' || code === 'ENOTDIR';
}

type WitnessVerdict = 'same' | 'adopt' | 'foreign' | 'unjudged';

/**
 * The store's identity against the witness: the same store; one to adopt (no witness yet, or a
 * deliberate rebuild); a foreign one (a writer identity that differs, or none under a witness);
 * or unjudged (neither — a store older than its identity: the other floors judge it).
 */
function judgeStoreWitness(
	identity: MarkerStoreIdentity | null,
	witness: string | null,
): WitnessVerdict {
	if (identity === null) return witness === null ? 'unjudged' : 'foreign';
	if (identity.id === witness) return 'same';
	return witness === null || identity.origin === 'rebuild' ? 'adopt' : 'foreign';
}

/**
 * Record `id` as the witness — under the witness's own flock (review of RCZ-163: rounds plan
 * concurrently in one process and a CLI reconcile in another; writeAtomic sweeps its temp
 * siblings, so two unlocked adopters deleted each other's temp). A busy lock skips: the
 * holder is adopting the same store. Durable: the state dir is fsynced after the rename, so
 * a power loss never reverts the witness to absent (which would adopt any store next boot).
 */
async function adoptStoreWitness(id: string): Promise<void> {
	const dir = mediaCopyStateDir();
	await ensureMediaCopyStateDir(dir);
	const witness = path.join(dir, STORE_WITNESS_FILE);
	const held = holdFileLock(`${witness}.lock`);
	if (held === null) return;
	try {
		if ((await readStoreWitness()) === id) return;
		await writeAtomic(witness, `${JSON.stringify({ id })}\n`);
		await syncPathAsync(dir, true);
	} finally {
		held.release();
	}
}

/**
 * Why the marker store at `base` is not the one this machine publishes from, or null
 * (RCZ-163, header). No witness yet → the store's identity is adopted (the first copy
 * round, or the first after an upgrade from a store without one). A store with no
 * identity while a witness exists is foreign (re-created, or never stamped). A
 * different identity is adopted ONLY from a complete rebuild (origin `rebuild`); one of
 * origin `writer` is a store the writers made on their own — on a bare mount point.
 */
async function foreignStore(base: string): Promise<string | null> {
	const identity = await readMarkerStoreIdentity(base);
	const witness = await readStoreWitness();
	const verdict = judgeStoreWitness(identity, witness);
	if (verdict === 'adopt' && identity !== null) await adoptStoreWitness(identity.id);
	if (verdict !== 'foreign') return null;
	return `the publication marker store ${base} is not the one this server has been publishing from (its identity is ${identity === null ? 'absent' : `'${identity.id}', written by a publish`}, the last one seen is '${witness}') — a media volume that is not mounted (a publish re-created the store on the bare mount point); once the volume is back the round passes, and for a store replaced on purpose run the media index rebuild (Maintenance → media control), which this floor adopts`;
}

/**
 * THE VANISHED-TREE FLOOR, after the walk (header), judged per QUALITY FOLDER —
 * `<type>/<quality>` and each `<type>/<initial…>/<quality>` the host holds files under — so
 * one volume's absence is never vouched for by files elsewhere in the type folder (review of
 * RCZ-271). A folder in which the walk met NO file is refused when the host holds a file
 * there whose record is STILL PUBLISHED here and has NO file of that quality anywhere here:
 * the one signature an unmounted volume leaves. A folder emptied on purpose passes and its
 * copies are deleted — a record deleted (its files moved to `deleted/`, its marker
 * withdrawn) or unpublished, or a section whose initial_media_path moved (the same file —
 * same name — is here, at the new path). Another component's file of the same record never
 * vouches for it. A held path under a link the walk named is kept (plan.linked),
 * never judged here.
 */
export async function refuseVanishedQualities(
	host: string,
	agent: AgentManifestView,
	evidence: WalkEvidence,
	scope: VanishedQualityScope,
): Promise<void> {
	const held = heldInEmptyFolders(agent, scope, evidence);
	const isVanished = vanishedFileJudge(scope);
	for (const folder of [...held.keys()].sort()) {
		const paths = held.get(folder) ?? [];
		const first = await findAsync(paths, isVanished); // the first one decides
		if (first !== undefined) {
			throw vanishedTree(
				host,
				`the public quality folder ${folder} holds no file here while the host holds ${paths.length} under it, among them ${first} of a record still published here with no such file here`,
			);
		}
	}
}

/** The first of `items` the async predicate holds for (one at a time; stops there). */
async function findAsync<T>(
	items: readonly T[],
	test: (item: T) => Promise<boolean>,
): Promise<T | undefined> {
	for (const item of items) if (await test(item)) return item;
	return undefined;
}

/** A held file a vanished volume took: its record is published here and THIS file (by name) is nowhere in its quality here. */
function vanishedFileJudge(scope: VanishedQualityScope): (heldPath: string) => Promise<boolean> {
	const scopeOf = copyScopeJudge(filterPublicQualities(scope.qualities));
	const classify = publicFileClassifier(filterPublicQualities(scope.qualities));
	return async (heldPath) => {
		if (classify(heldPath) === null) return false;
		if (scope.present.has(presentKey(scopeOf(heldPath), heldPath))) return false;
		return scope.stillPublished(heldPath);
	};
}

/** What refuseVanishedQualities judges a held folder by (planCopy fills it from the walk). */
export interface VanishedQualityScope {
	qualities: readonly string[];
	/** The links the walk named: held paths under one are kept, never judged. */
	links?: readonly string[];
	/** presentKey of every desired file (desiredPublicFiles' out-parameter). */
	present: ReadonlySet<string>;
	/** The path's record has its pub/ marker here (publishedKeyProbe). */
	stillPublished: (relpath: string) => Promise<boolean>;
}

/**
 * The host's held paths in each quality folder the walk found EMPTY, those under a walked
 * link left out. One linear pass, and only an empty folder's paths are kept (review 3 of
 * RCZ-271: a per-path array rebuild was O(n²) on the event loop for every round).
 */
function heldInEmptyFolders(
	agent: AgentManifestView,
	scope: Pick<VanishedQualityScope, 'qualities' | 'links'>,
	evidence: WalkEvidence,
): Map<string, string[]> {
	const folderOf = qualityFolderJudge(filterPublicQualities(scope.qualities));
	const links = scope.links ?? [];
	const held = new Map<string, string[]>();
	for (const heldPath of agent.entries.keys()) {
		const folder = folderOf(heldPath);
		if (folder !== null && isJudged(folder, heldPath, evidence, links)) {
			appendTo(held, folder, heldPath);
		}
	}
	return held;
}

/** A held path is judged when its folder is empty here and no walked link lies above it. */
function isJudged(
	folder: string,
	heldPath: string,
	evidence: WalkEvidence,
	links: readonly string[],
): boolean {
	if ((evidence.get(folder) ?? 0) > 0) return false;
	return !links.some((link) => underPrefix(heldPath, link));
}

function appendTo(map: Map<string, string[]>, key: string, value: string): void {
	const list = map.get(key);
	if (list === undefined) map.set(key, [value]);
	else list.push(value);
}

/**
 * THE SHARE FLOOR (header): below this many file deletions a plan is never judged by its
 * share — a small host losing a few files costs a few re-sends, and the structural floors
 * already refuse a whole vanished tree.
 */
export const MEDIA_COPY_DELETE_SHARE_MIN_FILES = 100;

/**
 * THE SHARE FLOOR, after the diff (header): the plan's deletions of files the host holds
 * whose record is still published here (`stillPublished` — a vanished file; irregular
 * paths, unpublished records and keys outside the public qualities never count) over the
 * files it holds. More than `maxShare` of them — and at least
 * MEDIA_COPY_DELETE_SHARE_MIN_FILES — refuses the plan (media.not_configured, nothing
 * sent), naming the key that lets a deliberate removal through.
 */
export async function refuseMassDeletion(
	host: string,
	agent: AgentManifestView,
	plan: Pick<CopyPlan, 'del'>,
	maxShare: number,
	stillPublished: (relpath: string) => Promise<boolean>,
): Promise<void> {
	const held = agent.entries.size;
	if (held === 0) return;
	const under = (count: number) =>
		count < MEDIA_COPY_DELETE_SHARE_MIN_FILES || count <= maxShare * held;
	const deleting = plan.del.filter((relpath) => agent.entries.has(relpath));
	if (under(deleting.length)) return; // not even every held deletion could cross the floor: no probe
	let vanishing = 0;
	for (const relpath of deleting) if (await stillPublished(relpath)) vanishing++;
	if (under(vanishing)) return;
	throw vanishedTree(
		host,
		`the plan would delete ${vanishing} of the ${held} files the host holds whose records are still published here (their files are missing), past DEDALO_MEDIA_COPY_MAX_DELETE_SHARE (${maxShare}) — a part of the media tree is missing here; for a deliberate removal raise the key (read at server start: a restart applies it) and lower it again after the round`,
	);
}

/** stillPublished for the share floor: the path's public record key has its pub/ marker here (one probe per key). */
/** The record key of a held path when it is published here (a pub/ marker), else null. */
function linkedKeyProbe(qualities: readonly string[]): (relpath: string) => Promise<string | null> {
	const published = publishedKeyProbe(qualities);
	const classify = publicFileClassifier(qualities);
	return async (relpath) => ((await published(relpath)) ? classify(relpath) : null);
}

function publishedKeyProbe(qualities: readonly string[]): (relpath: string) => Promise<boolean> {
	const classify = publicFileClassifier(qualities);
	const known = new Map<string, Promise<boolean>>();
	return (relpath) => {
		const key = classify(relpath);
		if (key === null) return Promise.resolve(false);
		let answer = known.get(key);
		if (answer === undefined) {
			answer = hasPubMarker(key);
			known.set(key, answer);
		}
		return answer;
	};
}

/** Plan one host: validated agent manifest × desired set × sha cache. Writes only the local cache. */
export async function planCopy(
	host: string,
	deps: CopyPlanDeps = DEFAULT_PLAN_DEPS,
): Promise<CopyPlan> {
	const qualities = deps.qualities(host);
	const agent = toManifestView(await deps.manifest(host), host);
	await refuseVanishedStores(host, agent.entries.size + agent.markers.size);
	const cache = await openShaCache();
	const evidence: WalkEvidence = new Map();
	const links: string[] = []; // filled by the walk, read by diffCopyPlan after it
	const present = new Set<string>();
	const stillPublished = publishedKeyProbe(qualities);
	const plan = await diffCopyPlan(
		desiredPublicFiles(qualities, evidence, links, present),
		agent,
		(file) => cache.sha256(file),
		await linkedQualities(qualities),
		{ prefixes: links, keyOf: linkedKeyProbe(qualities) },
	);
	await refuseVanishedQualities(host, agent, evidence, {
		qualities,
		links,
		present,
		stillPublished,
	});
	await refuseMassDeletion(
		host,
		agent,
		plan,
		(deps.maxDeleteShare ?? configuredMaxDeleteShare)(),
		stillPublished,
	);
	await cache.maybeCompact();
	return plan;
}

// ---------------------------------------------------------------------------
// The real bindings of a copy round (media_copy_apply.ts runs it)
// ---------------------------------------------------------------------------

/** The pub/ transition hook seam (decision M3): the copy worker registers here at boot. */
export function registerMediaCopySink(sink: PubTransitionSink): () => void {
	return registerPubTransitionSink(sink);
}

/** The agent manifest, semantically validated (toManifestView) before a round trusts it. */
async function validatedManifest(host: string): Promise<MediaManifest> {
	const raw = await hostMediaManifest(host);
	toManifestView(raw, host);
	return raw;
}

/**
 * The real dependencies of ONE copy round: the paired agent client, the marker store,
 * this host's Rule B (the same classifier and quality override the planner uses), a
 * per-round sha cache (opened lazily and asynchronously: it needs the media root), the
 * lock, the runtime file. Build it per round — never share it across rounds: it records only
 * while `host` still holds the pairing the round began under (publication_host/same_pairing.ts).
 */
export function realCopyDeps(host: string): CopyDeps {
	const pairing = pairingOf(host);
	let cache: Promise<ShaCache> | null = null;
	return {
		put: hostMediaPut,
		del: hostMediaDelete,
		mark: hostMediaMark,
		manifest: validatedManifest,
		isPublished: hasPubMarker,
		classifier: (host) => publicFileClassifier(hostQualities(host)),
		sha256: async (file) => {
			cache ??= openShaCache();
			return (await cache).sha256(file);
		},
		open: (relpath) => openLocalMediaFile(relpath),
		lock: (host, work) =>
			withTargetLock(mediaCopyTargetLockKey(host), work, {
				mode: { boundMs: MEDIA_COPY_LOCK_BOUND_MS },
			}),
		updateRuntime: async (name, fn) =>
			(
				await updateRuntimeOfPairing(name, pairing, (cur) => ({
					...cur,
					media_copy: fn(cur.media_copy),
				}))
			).media_copy,
		now: () => new Date(),
	};
}

/**
 * Apply one plan to one host (media_copy_apply.ts). RAW: the worker calls it from inside
 * the host lane; any other caller wraps plan + apply in inMediaCopyLane
 * (media_copy_worker.ts), so it never applies a stale plan beside a hook run.
 */
export async function applyCopy(
	host: string,
	plan: ApplyPlan,
	takeWithdrawn?: () => readonly string[],
): Promise<CopyApplyReport> {
	return applyCopyWith(realCopyDeps(host), host, plan, { takeWithdrawn });
}

/** Withdraw `keys` on `host` at once, outside the lane (media_copy_apply.ts withdrawNowWith). */
export async function withdrawNow(host: string, keys: readonly string[]): Promise<number> {
	const deps = realCopyDeps(host);
	return withdrawNowWith(
		{
			...deps,
			takesCopy: (name) => hostTakesCopy(name),
			markers: (name) => hostMediaMarkers(name),
		},
		host,
		keys,
	);
}

/**
 * WITHDRAW WHAT NO FLIP REACHED, OUTSIDE THE LANE: every marker the agent holds whose key
 * has no `pub/` marker here gets `mark false` at once (withdrawNow: recorded pending, no
 * lane, no lock — order-safe per withdrawNowWith). The pub/ seam only reaches sinks in
 * its own process, so a flip made elsewhere (a crashed runner, an out-of-machine runner,
 * a relay that ran out of time) is caught by the media_copy reconcile's apply, which
 * calls this BEFORE queueing behind a running lane unit (a long first copy or AV round),
 * never after it. Reads the agent's `pub/` markers only (hostMediaMarkers: media.markers,
 * paged, never the file list), within the manifest ceilings — the count and characters of
 * DEDALO_PUBLICATION_MEDIA_MANIFEST_MAX_* bound this walk too, past them it refuses (RCZ-188).
 * Not a copy host → 0.
 */
export async function withdrawStrayMarkers(host: string): Promise<number> {
	if (!(await hostTakesCopy(host))) return 0;
	const markers = await hostMediaMarkers(host);
	await refuseVanishedStores(host, markers.length); // a vanished pub/ is not "every marker is stray"
	const stray: string[] = [];
	for (const key of markers) {
		if (isAgentMarkerKey(key) && !(await hasPubMarker(key))) stray.push(key);
	}
	// what was SENT, never what was found: keys held back at the host's own bound wait
	return stray.length > 0 ? withdrawNow(host, stray) : 0;
}

/** One worker run for one host: withdraw the hook's keys first, then plan + apply. */
export async function syncHost(
	host: string,
	withdrawnKeys: readonly string[],
	takeWithdrawn?: () => readonly string[],
): Promise<CopyApplyReport | null> {
	const deps = realCopyDeps(host);
	return syncHostWith(
		{
			takesCopy: (name) => hostTakesCopy(name),
			plan: (name) => planCopy(name),
			apply: (name, plan, options) => applyCopyWith(deps, name, plan, options),
			recordFailure: (name, error) => recordRoundFailure(deps, name, error),
		},
		host,
		withdrawnKeys,
		takeWithdrawn,
	);
}
