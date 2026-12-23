/**
 * TS-NATIVE runtime state (the TS equivalent of PHP's config_core.php custom
 * overrides — DEDALO_MAINTENANCE_MODE_CUSTOM / DEDALO_NOTIFICATION_CUSTOM).
 * The PHP widgets write the PHP install's config file; a
 * coexisting TS server must not touch that, so the TS server keeps its OWN
 * state in <private>/ts_state.json and honors it in its own login flow:
 * maintenance mode refuses non-superuser logins.
 */

import {
	accessSync,
	chmodSync,
	closeSync,
	constants,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	statSync,
	unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { privateDir, readEnv } from '../../config/env.ts';
import { type LegacyDirDecision, legacyDirStateFilePath } from '../../config/legacy_dir_default.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { type FileOwner, writeFileDurably } from '../files/durable.ts';
import { emit } from '../log/emit.ts';

export interface ServerState {
	maintenance_mode: boolean;
	/** Login-page notification message; false/'' disables it. */
	notification: string | boolean;
	/** Runtime area deny/allow lists; null = the static config defaults. */
	areas_deny: string[] | null;
	areas_allow: string[] | null;
	/** Runtime menu skip tipos; null = the static config defaults. */
	menu_skip_tipos: string[] | null;
	/**
	 * Runtime media access mode override (the TS-native equivalent of PHP's
	 * DEDALO_MEDIA_ACCESS_MODE_CUSTOM), written by the root-only media_control widget.
	 * It lives HERE and not in `.env` because `../private/.env` is append-only, so a
	 * UI-settable value cannot go there. `null` = no override → the .env value wins.
	 * `false` = protection explicitly OFF, which is NOT the same as "no override".
	 * Resolved by core/media/protection.ts `resolveMediaAccessMode()`.
	 */
	media_access_mode?: 'private' | 'publication' | false | null;
	/**
	 * Install lifecycle, written ONLY by the terminal installer
	 * (scripts/install.ts → core/install/executor.ts). Absent on a box the
	 * installer never touched (a fresh box, a migrated one) →
	 * `terminal_installing` once persist_config wrote `.env` → `sealed` at
	 * install_finish (the executor's finish mark).
	 *
	 * Any value present and not `sealed` REFUSES THE BOOT
	 * (src/config/install_state.ts notInstalledRefusal, exit 78): the database
	 * is not the install's yet, and an unfinished install is resumed with
	 * the installer's `--resume` (per route), never by starting the server.
	 */
	install_status?: 'terminal_installing' | 'sealed';
	/** Install fingerprint captured at persist_config (PHP state.information). */
	information?: string;
	/** Install fingerprint key captured at persist_config (PHP state.info_key). */
	info_key?: string;
}

const DEFAULT_STATE: ServerState = {
	maintenance_mode: false,
	notification: false,
	areas_deny: null,
	areas_allow: null,
	menu_skip_tipos: null,
	media_access_mode: null,
};

/** The EFFECTIVE deny list: runtime override, else the static config value. */
export function getEffectiveAreasDeny(staticDefault: readonly string[]): string[] {
	return getServerState().areas_deny ?? [...staticDefault];
}

/** The EFFECTIVE menu skip tipos: runtime override, else the static config value. */
export function getEffectiveMenuSkipTipos(staticDefault: readonly string[]): string[] {
	return getServerState().menu_skip_tipos ?? [...staticDefault];
}

/** The EFFECTIVE allow list: runtime override, else empty (no static config source). */
export function getEffectiveAreasAllow(): string[] {
	return getServerState().areas_allow ?? [];
}

/**
 * Can the state file be written (the TS analog of PHP config_local_writer::
 * is_writable, which the widgets surface as `writable` so the client disables
 * Save instead of failing it).
 */
export function isStateWritable(): boolean {
	try {
		const path = statePath();
		accessSync(existsSync(path) ? path : dirname(path), constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * State path (S1-18 precedent): the live file in <private>/ts_state.json by
 * default; the DEDALO_TS_STATE_PATH override exists so `bun test` (bunfig
 * [test].preload → test/preload/session_db.ts) points the WHOLE test process
 * at a per-run scratch file — a test flipping maintenance_mode must never put
 * the LIVE server into maintenance mode (and a killed run must not leave it
 * there).
 */
export function statePath(): string {
	const path = statePathOf();
	if (readEnv('DEDALO_TS_STATE_PATH') !== undefined) return path;
	// The ONE private-dir resolution (src/config/env.ts), which honors
	// DEDALO_PRIVATE_DIR. This used to fall back to `process.cwd()` when the
	// private dir did not exist — under systemd cwd IS the code tree, so the
	// state file landed inside projectRoot and a code-update tree swap carried
	// it away (runtime-path census, 2026-08-23). A missing private dir is now
	// CREATED, and a private dir that cannot be created is a loud typed refusal,
	// never a silent write into the code tree.
	if (!existsSync(privateDir)) {
		try {
			mkdirSync(privateDir, { recursive: true });
		} catch (error) {
			throw new DedaloError('internal.invariant', {
				message: `server_state: the private directory '${privateDir}' does not exist and cannot be created (${(error as Error).message}); refusing to place ts_state.json inside the code tree`,
				coordinates: { module: 'core/resolve/server_state.ts', path: privateDir },
				cause: error,
			});
		}
	}
	return path;
}

/**
 * The state file's path WITHOUT creating anything — the ONE resolution
 * statePath() also answers (DEDALO_TS_STATE_PATH, else <private>/ts_state.json).
 * For a read-only reader (the installer's System check, install/installed_here.ts)
 * that must never mkdir the private dir it is only looking at.
 */
export function statePathOf(): string {
	return readEnv('DEDALO_TS_STATE_PATH') ?? join(privateDir, 'ts_state.json');
}

/**
 * The state when the file EXISTS but cannot be read as a state object (torn by a
 * crash mid-write under the pre-atomic writer, hand-edited into invalid JSON,
 * unreadable): FAIL CLOSED. Maintenance mode is a gate on every route — the
 * dispatcher's Gate 2b and every non-dispatch route through
 * security/session_gate.ts — and the writers that set it (an update run, a
 * restore) are exactly the ones a crash interrupts; answering the defaults
 * would re-open the installation to every session mid-window, silently. Root
 * still enters. Media goes to `private`, the strictest mode, for the same reason
 * (RDA-319): the lost override may have been the one that closed it, and "no override"
 * would make the next boot or login write the weaker .env rules. Saving the maintenance widget rewrites a torn file clean (a file
 * the process may not read is never replaced: refuseMergeOverUnreadFile).
 * Gate: test/unit/server_state_torn_native.test.ts.
 */
const UNREADABLE_STATE: ServerState = {
	...DEFAULT_STATE,
	maintenance_mode: true,
	media_access_mode: 'private',
};

/** Said once per distinct damage (the read is per request), never per call. */
let lastUnreadableReport: string | null = null;

function unreadableState(path: string, why: string): ServerState {
	const report = `${path}\n${why}`;
	if (report !== lastUnreadableReport) {
		lastUnreadableReport = report;
		emit({
			severity: 'error',
			subsystem: 'server_state',
			event: 'state_file_unreadable',
			fields: {
				path,
				why,
				effect:
					"FAILING CLOSED: maintenance mode is ON for every non-root session and media access is 'private' until the file is repaired",
				repair:
					'if its settings are lost, root saves the maintenance settings again (which rewrites a damaged file), then sets the media access mode and the area lists again',
			},
		});
	}
	return { ...UNREADABLE_STATE };
}

/** The file's text; null when there is no file (the legitimate first state); the read's own Error otherwise. */
function readStateText(path: string): string | null | Error {
	try {
		return readFileSync(path, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		return error as Error;
	}
}

/**
 * THE wire shape of the operator's notification banner (RCX-139,
 * WC-2026-12-06-notification-banner-shape): `{ msg, class_name }` while a
 * message is set, `false` otherwise. The stored state is the bare string the
 * check_config widget writes (`set_notification`); every door that tells the
 * client about the banner — the environment's `page_globals.dedalo_notification`
 * and every `update_lock_components_state` answer — serves THIS shape, so the
 * banner shows the operator's text and a component activation never clears it.
 */
export function currentNotification(): false | { msg: string; class_name: 'warning' } {
	const message = notificationMessage(getServerState().notification);
	return message !== null ? { msg: message, class_name: 'warning' } : false;
}

/**
 * THE blank rule of the notification (one place): a stored value is a message
 * only when it is a string with a non-whitespace character. The writer
 * (check_config set_notification) stores `false` for anything else, and every
 * reader — the banner shape above, the environment's DEDALO_NOTIFICATION, the
 * check_config status — asks this, so they cannot disagree on a "   ".
 */
export function notificationMessage(value: unknown): string | null {
	return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * The stored state object — or why the text is not one: an engine sentence, or
 * the parser's own SyntaxError VALUE (P2-23: carried, never its text as data —
 * the one consumer, unreadableState, logs it). JSON.parse never yields an Error
 * instance, so the three cases cannot be confused.
 */
function parseStateText(raw: string): object | string | Error {
	if (raw.trim() === '') return 'the file is empty';
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return error as Error;
	}
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return 'the content is not a JSON object';
	}
	return parsed;
}

export function getServerState(): ServerState {
	const path = statePath();
	const text = readStateText(path);
	if (text === null) {
		lastUnreadableReport = null;
		return { ...DEFAULT_STATE };
	}
	if (text instanceof Error) return unreadableState(path, text.message);
	const parsed = parseStateText(text);
	if (typeof parsed === 'string') return unreadableState(path, parsed);
	if (parsed instanceof Error) return unreadableState(path, parsed.message);
	lastUnreadableReport = null;
	// `recovery_mode` is RETIRED (WC-2026-11-12-recovery-mode-retired): a file written
	// before keeps it, so it is dropped here — the next setServerState rewrites it clean.
	const { recovery_mode: _retired, ...stored } = parsed as Partial<ServerState> & {
		recovery_mode?: unknown;
	};
	return { ...DEFAULT_STATE, ...stored };
}

/** SEC7-227: ts_state.json holds v6 secrets (information/info_key) — always 0o600. */
const STATE_FILE_MODE = 0o600;
const STATE_DIR_MODE = 0o700;

/** Ensure state dir permissions and perform one-shot stale-lock reclamation (PERF-13). */
function prepareStateLock(path: string, lockPath: string): void {
	mkdirSync(dirname(path), { recursive: true, mode: STATE_DIR_MODE });
	try {
		chmodSync(dirname(path), STATE_DIR_MODE);
	} catch {
		// swallow:cleanup best-effort chmod when directory is read-only or foreign-owned
	}
	// One-shot stale-lock reclamation BEFORE the loop (avoids statSync inside loop per PERF-13).
	try {
		if (Date.now() - statSync(lockPath).mtimeMs > 30_000) unlinkSync(lockPath);
	} catch {
		// swallow:cleanup stale lock absent or released concurrently
	}
}

/** Acquire exclusive lockfile fd, retrying on EEXIST until deadline. */
function acquireStateLockFd(lockPath: string): number {
	const deadline = Date.now() + 5_000;
	let fd: number | null = null;
	while (fd === null) {
		try {
			fd = openSync(lockPath, 'wx', 0o600);
		} catch (error) {
			// swallow:probe EEXIST waits and retries lock acquisition until deadline
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== 'EEXIST') throw error;
			if (Date.now() >= deadline) {
				throw new DedaloError('internal.invariant', {
					message: `Timed out acquiring state lock '${lockPath}'`,
					coordinates: { module: 'core/resolve/server_state.ts', path: lockPath },
				});
			}
			Bun.sleepSync(10);
		}
	}
	return fd;
}

/** Close lock fd and best-effort unlink lockfile. */
function releaseStateLock(fd: number, lockPath: string): void {
	try {
		closeSync(fd);
	} finally {
		try {
			unlinkSync(lockPath);
		} catch {
			// swallow:cleanup state lock file already removed by owner
		}
	}
}

/** Simple exclusive cross-process lockfile helper for ts_state.json RMW. */
function withStateLock<T>(path: string, run: () => T): T {
	const lockPath = `${path}.lock`;
	prepareStateLock(path, lockPath);
	const fd = acquireStateLockFd(lockPath);
	try {
		return run();
	} finally {
		releaseStateLock(fd, lockPath);
	}
}

/**
 * Whose the state file is when ROOT writes it (a restore run from a root shell): the
 * replaced file's owner, or its directory's when there is none or root already took it.
 * The file is 0600, so left to root the service could not read it: it would fail closed,
 * without the stored media access mode (RDA-188). Undefined: the process writes its own.
 */
function stateFileOwner(
	path: string,
	uid: number | undefined = process.getuid?.(),
): FileOwner | undefined {
	if (uid !== 0) return undefined;
	const previous = statSync(path, { throwIfNoEntry: false });
	const { uid: owner, gid } =
		previous !== undefined && previous.uid !== 0 ? previous : statSync(dirname(path));
	return { uid: owner, gid };
}

/** Both writers' one replace: atomic, durable, 0600, and the service's own. */
function writeStateFile(path: string, state: object): void {
	writeFileDurably(path, `${JSON.stringify(state, null, '\t')}\n`, {
		mode: STATE_FILE_MODE,
		owner: stateFileOwner(path),
	});
	chmodSync(path, STATE_FILE_MODE);
}

/**
 * A file this process may not READ is not a damaged one: its settings are intact, and a
 * save merges over what it read, so it would replace them all with the defaults. Refused,
 * saying what to repair. A torn file has nothing to keep: saving rewrites it clean.
 */
function refuseMergeOverUnreadFile(path: string): void {
	const text = readStateText(path);
	if (!(text instanceof Error)) return;
	const message = `the server state file '${path}' cannot be read by the engine (${text.message}): nothing was saved, so its settings are kept. Give it back to the account the engine runs as`;
	throw new DedaloError('internal.invariant', {
		message,
		publicMessage: message,
		coordinates: { module: 'core/resolve/server_state.ts', path },
		cause: text,
	});
}

/**
 * ATOMIC AND DURABLE (core/files/durable.ts writeFileDurably: sibling temp →
 * fsync → rename → directory fsync): a reader, or a boot after a crash, sees the
 * previous state or the new one — never a truncated file. Mode is ALWAYS 0o600
 * and RMW is serialized across processes via lockfile (SEC7-227).
 */
export function setServerState(patch: Partial<ServerState>): ServerState {
	const path = statePath();
	return withStateLock(path, () => {
		refuseMergeOverUnreadFile(path);
		const next = { ...getServerState(), ...patch };
		writeStateFile(path, next);
		return next;
	});
}

/**
 * Read `path` as a JSON object to merge into: `{}` on ENOENT, `null` when the
 * file exists but is unreadable or not a JSON object (left untouched).
 */
function readStateObjectForMerge(path: string): Record<string, unknown> | null {
	const raw = readStateText(path);
	if (raw === null) return {};
	if (raw instanceof Error) return null;
	const parsed = parseStateText(raw);
	return typeof parsed === 'string' || parsed instanceof Error
		? null
		: (parsed as Record<string, unknown>);
}

/**
 * Record one legacy-dir sticky decision durably into `ts_state.json`
 * (`legacy_dir_fallback`), reusing this module's single-writer path so
 * existing keys survive with mode 0o600 under lock (SEC7-227). An unreadable
 * or non-object state file is left untouched (the server reads it fail-closed).
 */
export function recordLegacyDirDecision(key: string, decision: LegacyDirDecision): void {
	const path = legacyDirStateFilePath();
	try {
		withStateLock(path, () => {
			const state = readStateObjectForMerge(path);
			if (state === null) {
				console.warn(
					`[config] the ${key} legacy-dir decision ('${decision}') was NOT recorded: '${path}' exists but is not a readable state object — it is left untouched (the server reads it fail-closed); the decision holds for this process and is re-derived at next boot.`,
				);
				return;
			}
			const previous = (state.legacy_dir_fallback ?? {}) as Record<string, LegacyDirDecision>;
			state.legacy_dir_fallback = { ...previous, [key]: decision };
			writeStateFile(path, state);
		});
	} catch (error) {
		console.warn(
			`[config] could not record the ${key} legacy-dir decision ('${decision}') in '${path}' (${(error as Error).message}) — the decision holds for this process but will be re-derived at next boot.`,
		);
	}
}

/** Reached by the gates only. */
export const __test = { stateFileOwner };
