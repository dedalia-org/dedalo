/**
 * PUBLICATION-HOST RUNTIME STATE — the last OBSERVED result per paired host for phases 4–6:
 * the API releases pushed (v1/v2), the media-copy progress and its verified deletions, and
 * the public-URL probe verdict. ONE FILE PER HOST (RCZ-164, owner ruling 2026-12-18):
 * `<dir of the registry>/publication_hosts_runtime/<name>.json` (directory 0700, file 0600,
 * envelope `{"version":1,"host":HostRuntime}`), each with its OWN lock and its OWN
 * RUNTIME_MAX_BYTES. A host's pending deletions grow with what its agent cannot delete; in
 * one shared file that debt refused EVERY host's writes (`too_large`) — one stuck host
 * stopped the others' probes, API records and copy rounds. Now a host past its bound is
 * refused alone, and only its own growth is refused.
 *
 * SEPARATE FROM THE REGISTRY (registry.ts) ON PURPOSE: the registry is what the operator
 * DECLARED (paired by the root CLI, rarely written); this file is what the engine OBSERVED
 * (rewritten by every reconcile and probe). Both are read, written and locked ONLY through
 * the atomic JSON kernel (core/files/atomic_json.ts): regular 0600 engine-owned file, no
 * symlink, bounded read AND write, temp→fsync→rename→dir-fsync, flock — one implementation
 * (pinned by publication_host_runtime_native.test.ts).
 *
 * ASYNC ON PURPOSE. The publication_hosts widget and the reconcile definitions reach this
 * module from the API dispatch table, and the file grows with pending_deletions: it is read
 * with the kernel's ASYNC reader and locked with the kernel's ASYNC lock (its bounded wait
 * yields the event loop). The transform `fn` stays SYNCHRONOUS: one read, one pure
 * transform, one write under the lock — never an agent call, and never a nested update
 * (the lock is not re-entrant: a nested update is refused as `locked`).
 *
 * CORRUPT IS LOUD, NEVER A RESET. A file that cannot be read, does not parse or does not
 * have the exact shape (strict keys, like the registry) rejects with RuntimeStateError from
 * load, and update REFUSES to overwrite it. Silently resetting would erase pending
 * deletions the panel must show red (Review Focus 3). Deleting a host's file (or the whole
 * directory) by hand is always SAFE: every field is re-derived by the next reconcile/probe
 * from ground truth.
 *
 * A FILE LIVES AS LONG AS ITS PAIRING (RDA-489). Removing a host, or pairing another agent
 * under its name, deletes its file whatever it holds (`forgetHostRuntime`): what was observed
 * of one machine is never read as another's. The panel reads the REGISTERED hosts' files only,
 * so a file nobody owns (left by a crash, or written by a round that outlived the removal)
 * can never turn the panel `runtime_invalid`; the next pairing under that name drops it.
 *
 * Request-independent: no module state; every call reads the files.
 */

import type { Stats } from 'node:fs';
import { chmod, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isJsonObject } from '../concepts/guards.ts';
import { reportDegraded } from '../errors/swallow.ts';
import {
	JsonFileError,
	readPrivateJsonText,
	withJsonFileLockAsync,
	writeJsonFileAtomic,
} from '../files/atomic_json.ts';
import { syncPathAsync } from '../files/durable_async.ts';
import { HOST_NAME, registryPath } from './registry.ts';

export const RUNTIME_DIR_NAME = 'publication_hosts_runtime';
/**
 * The most bytes ONE HOST's runtime read accepts and write produces. Sized for a large
 * unpublish (~100 bytes per pending deletion → ~160k paths); past it that host's update is
 * refused loudly (`too_large`), its file stays readable — never a file every later read
 * refuses — and no other host is touched (each has its own file).
 */
export const RUNTIME_MAX_BYTES = 16 * 1024 * 1024;

export type PublicationApi = 'v1' | 'v2';

export interface ApiRuntime {
	state: 'ok' | 'failed' | 'pending' | 'unknown';
	release: string | null;
	error: string | null;
	at: string | null;
}

export interface MediaCopyRuntime {
	state: 'ok' | 'pending' | 'failed' | 'n/a';
	desired: number;
	present: number;
	pending_puts: number;
	pending_deletions: { path: string; since: string }[];
	last_verified_at: string | null;
	error: string | null;
}

export interface ProbeRuntime {
	state: 'ok' | 'failed' | 'unknown';
	at: string | null;
	published_status: number | null;
	unpublished_status: number | null;
	detail: string | null;
}

export interface HostRuntime {
	apis: Record<PublicationApi, ApiRuntime>;
	media_copy: MediaCopyRuntime;
	probe: ProbeRuntime;
}

export type RuntimeStateReason =
	| 'unreadable'
	| 'too_large'
	| 'invalid_json'
	| 'invalid_shape'
	| 'invalid_name'
	| 'locked';

export class RuntimeStateError extends Error {
	readonly reason: RuntimeStateReason;
	readonly path: string;

	constructor(reason: RuntimeStateReason, path: string, detail: string) {
		super(`publication host runtime state (${path}): ${reason} — ${detail}`);
		this.name = 'RuntimeStateError';
		this.reason = reason;
		this.path = path;
	}
}

const FILE_OPTIONS = { maxBytes: RUNTIME_MAX_BYTES } as const;

const ENVELOPE_KEYS = ['host', 'version'] as const;
const DIR_MODE = 0o700;
/** A host's runtime file name: `<name>.json` (its lock and the kernel's temps never match). */
const HOST_FILE = /^([a-z][a-z0-9_]{1,31})\.json$/;
const HOST_KEYS = ['apis', 'media_copy', 'probe'] as const;
const APIS_KEYS = ['v1', 'v2'] as const;
const API_KEYS = ['at', 'error', 'release', 'state'] as const;
const MEDIA_COPY_KEYS = [
	'desired',
	'error',
	'last_verified_at',
	'pending_deletions',
	'pending_puts',
	'present',
	'state',
] as const;
const DELETION_KEYS = ['path', 'since'] as const;
const PROBE_KEYS = ['at', 'detail', 'published_status', 'state', 'unpublished_status'] as const;

const API_STATES: ReadonlySet<unknown> = new Set(['ok', 'failed', 'pending', 'unknown']);
const MEDIA_COPY_STATES: ReadonlySet<unknown> = new Set(['ok', 'pending', 'failed', 'n/a']);
const PROBE_STATES: ReadonlySet<unknown> = new Set(['ok', 'failed', 'unknown']);

/** Beside the registry, so any registry relocation (and the test seam) carries the runtime with it. */
export function runtimeDir(): string {
	return join(dirname(registryPath()), RUNTIME_DIR_NAME);
}

/** The runtime file of one host in `dir`. */
export function hostRuntimePath(dir: string, name: string): string {
	return join(dir, `${name}.json`);
}

/** A host nothing has been observed for yet. A fresh object every call. */
export function defaultHostRuntime(): HostRuntime {
	return {
		apis: { v1: unknownApi(), v2: unknownApi() },
		media_copy: {
			state: 'n/a',
			desired: 0,
			present: 0,
			pending_puts: 0,
			pending_deletions: [],
			last_verified_at: null,
			error: null,
		},
		probe: {
			state: 'unknown',
			at: null,
			published_status: null,
			unpublished_status: null,
			detail: null,
		},
	};
}

function unknownApi(): ApiRuntime {
	return { state: 'unknown', release: null, error: null, at: null };
}

/** Every host file, or only those of `names` (the panel: the registered hosts). */
export function loadRuntime(names?: readonly string[]): Promise<Record<string, HostRuntime>> {
	return loadRuntimeAt(runtimeDir(), names);
}

/** One host's runtime, reading ONLY its own file: another host's bad file never hides it. */
export function loadHostRuntime(name: string): Promise<HostRuntime | null> {
	return loadHostRuntimeAt(runtimeDir(), name);
}

export function updateHostRuntime(
	name: string,
	fn: (cur: HostRuntime) => HostRuntime,
): Promise<HostRuntime> {
	return updateHostRuntimeAt(runtimeDir(), name, fn);
}

export function removeHostRuntime(name: string): Promise<void> {
	return removeHostRuntimeAt(runtimeDir(), name);
}

/**
 * removeHostRuntime for a caller whose own work is already done (a host removed or paired):
 * null when nothing is left, else the sentence that names the file to delete by hand.
 */
export async function forgetHostRuntime(name: string): Promise<string | null> {
	const [removed] = await Promise.allSettled([removeHostRuntime(name)]);
	if (removed.status === 'fulfilled') return null;
	reportDegraded('publication_host', 'runtime_forget', removed.reason, { host: name });
	return (
		`the last observed results of '${name}' could not be deleted ` +
		`(${hostRuntimePath(RUNTIME_DIR_NAME, name)} in the private directory). Delete that file by hand.`
	);
}

/**
 * Every host's runtime (of `names`, when given): absent directory → {}; any host file read that is
 * not exactly the shape → RuntimeStateError (never a partial map — the panel shows the store
 * invalid).
 */
export async function loadRuntimeAt(
	dir: string,
	names?: readonly string[],
): Promise<Record<string, HostRuntime>> {
	if (!(await runtimeDirPresent(dir))) return {};
	const hosts: Record<string, HostRuntime> = {};
	for (const entry of (await listRuntimeDir(dir)).sort()) {
		const name = HOST_FILE.exec(entry)?.[1];
		if (name === undefined || names?.includes(name) === false) continue;
		const runtime = await readHostFile(hostRuntimePath(dir, name));
		if (runtime !== null) hosts[name] = runtime;
	}
	return hosts;
}

export async function loadHostRuntimeAt(dir: string, name: string): Promise<HostRuntime | null> {
	assertHostName(dir, name);
	if (!(await runtimeDirPresent(dir))) return null;
	return readHostFile(hostRuntimePath(dir, name));
}

/**
 * Load → fn(copy) → validate → atomic write of THIS host's file, under ITS lock. Resolves to
 * a copy of what was written.
 */
export async function updateHostRuntimeAt(
	dir: string,
	name: string,
	fn: (cur: HostRuntime) => HostRuntime,
): Promise<HostRuntime> {
	assertHostName(dir, name);
	await ensureRuntimeDir(dir);
	const path = hostRuntimePath(dir, name);
	return kernelCall(path, () => withJsonFileLockAsync(path, () => applyHostUpdate(path, name, fn)));
}

/** Delete `name`'s file whatever it holds: its pairing is gone, so nothing in it is anybody's debt. */
export async function removeHostRuntimeAt(dir: string, name: string): Promise<void> {
	assertHostName(dir, name);
	if (!(await runtimeDirPresent(dir))) return;
	const path = hostRuntimePath(dir, name);
	// the lock file stays: deleting it would let two writers lock two inodes
	await kernelCall(path, () => withJsonFileLockAsync(path, () => applyHostRemoval(path)));
}

async function applyHostRemoval(path: string): Promise<void> {
	await rm(path, { force: true });
	await syncPathAsync(dirname(path), true);
}

async function applyHostUpdate(
	path: string,
	name: string,
	fn: (cur: HostRuntime) => HostRuntime,
): Promise<HostRuntime> {
	const next = fn(structuredClone((await readHostFile(path)) ?? defaultHostRuntime()));
	if (!isHostRuntime(next)) {
		throw new RuntimeStateError(
			'invalid_shape',
			path,
			`the update for '${name}' produced an invalid runtime record — nothing written`,
		);
	}
	writeJsonFileAtomic(path, { version: 1, host: next }, FILE_OPTIONS);
	return structuredClone(next);
}

/** The runtime directory's entries; a directory that cannot be listed is `unreadable`, never a crash. */
async function listRuntimeDir(dir: string): Promise<string[]> {
	try {
		return await readdir(dir);
	} catch (error) {
		throw new RuntimeStateError('unreadable', dir, String(error));
	}
}

/** One host file: absent → null; anything not exactly the shape → RuntimeStateError. */
async function readHostFile(path: string): Promise<HostRuntime | null> {
	const text = await kernelCall(path, () => readPrivateJsonText(path, FILE_OPTIONS));
	return text === null ? null : parseHostFile(text, path);
}

function assertHostName(dir: string, name: string): void {
	if (!HOST_NAME.test(name)) {
		throw new RuntimeStateError('invalid_name', dir, `'${name}' is not a publication host name`);
	}
}

/**
 * The runtime directory, judged WITHOUT following a link: absent → false; a real 0700
 * directory → true; a symlink, a file or a widened directory → RuntimeStateError
 * (`unreadable`) — never written through, never repaired.
 */
async function runtimeDirPresent(dir: string): Promise<boolean> {
	let stat: Stats;
	try {
		stat = await lstat(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw new RuntimeStateError('unreadable', dir, String(error));
	}
	if (!stat.isDirectory() || (stat.mode & 0o777) !== DIR_MODE) {
		throw new RuntimeStateError('unreadable', dir, 'must be a real 0700 directory (not a link)');
	}
	return true;
}

/**
 * Create the runtime directory on the first write: non-recursive (its parent is the
 * registry's own directory), exactly 0700 whatever the umask, the creation made durable.
 * One a concurrent writer created is judged, never repaired.
 */
async function ensureRuntimeDir(dir: string): Promise<void> {
	if (await runtimeDirPresent(dir)) return;
	try {
		await mkdir(dir, { mode: DIR_MODE });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
			throw new RuntimeStateError('unreadable', dir, String(error));
		}
		if (await runtimeDirPresent(dir)) return;
	}
	// refuse a link BEFORE chmod (chmod follows one): a planted link is never written through
	if (!(await lstat(dir)).isDirectory()) {
		throw new RuntimeStateError('unreadable', dir, 'must be a real directory (not a link)');
	}
	await chmod(dir, DIR_MODE);
	await syncPathAsync(dirname(dir), true);
}

/** Runs a kernel call, translating its refusals into this store's vocabulary. */
async function kernelCall<T>(path: string, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof JsonFileError) {
			throw new RuntimeStateError(error.reason, path, error.message);
		}
		throw error;
	}
}

function parseHostFile(text: string, path: string): HostRuntime {
	const raw = parseJson(text, path);
	if (!hasExactKeys(raw, ENVELOPE_KEYS) || raw.version !== 1) {
		throw new RuntimeStateError('invalid_shape', path, 'expected exactly {"version":1,"host":{…}}');
	}
	if (!isHostRuntime(raw.host)) {
		throw new RuntimeStateError(
			'invalid_shape',
			path,
			'the host entry is not a valid runtime record',
		);
	}
	return raw.host;
}

function parseJson(text: string, path: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new RuntimeStateError('invalid_json', path, 'the file is not valid JSON');
	}
}

/** An object with EXACTLY these keys: a hand edit that adds a field is refused, not ignored. */
function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
	return isJsonObject(value) && Object.keys(value).sort().join(',') === keys.join(',');
}

function isHostRuntime(value: unknown): value is HostRuntime {
	if (!hasExactKeys(value, HOST_KEYS) || !hasExactKeys(value.apis, APIS_KEYS)) return false;
	return (
		isApiRuntime(value.apis.v1) &&
		isApiRuntime(value.apis.v2) &&
		isMediaCopyRuntime(value.media_copy) &&
		isProbeRuntime(value.probe)
	);
}

function isApiRuntime(value: unknown): boolean {
	return (
		hasExactKeys(value, API_KEYS) &&
		API_STATES.has(value.state) &&
		isNullableString(value.release) &&
		isNullableString(value.error) &&
		isNullableString(value.at)
	);
}

function isMediaCopyRuntime(value: unknown): boolean {
	return (
		hasExactKeys(value, MEDIA_COPY_KEYS) &&
		MEDIA_COPY_STATES.has(value.state) &&
		hasCopyCounts(value) &&
		isDeletionList(value.pending_deletions) &&
		isNullableString(value.last_verified_at) &&
		isNullableString(value.error)
	);
}

function hasCopyCounts(value: Record<string, unknown>): boolean {
	return isCount(value.desired) && isCount(value.present) && isCount(value.pending_puts);
}

function isDeletionList(value: unknown): boolean {
	return Array.isArray(value) && value.every(isDeletion);
}

function isDeletion(value: unknown): boolean {
	return (
		hasExactKeys(value, DELETION_KEYS) &&
		typeof value.path === 'string' &&
		typeof value.since === 'string'
	);
}

function isProbeRuntime(value: unknown): boolean {
	return (
		hasExactKeys(value, PROBE_KEYS) &&
		PROBE_STATES.has(value.state) &&
		isNullableString(value.at) &&
		isHttpStatus(value.published_status) &&
		isHttpStatus(value.unpublished_status) &&
		isNullableString(value.detail)
	);
}

function isCount(value: unknown): boolean {
	return Number.isInteger(value) && (value as number) >= 0;
}

function isHttpStatus(value: unknown): boolean {
	if (value === null) return true;
	return Number.isInteger(value) && (value as number) >= 100 && (value as number) <= 599;
}

function isNullableString(value: unknown): boolean {
	return value === null || typeof value === 'string';
}
