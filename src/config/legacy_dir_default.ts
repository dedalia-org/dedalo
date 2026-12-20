/**
 * THE LEGACY-AWARE DEFAULT DIRECTORY — and the sticky record of its decision.
 *
 * A config-layer module: it imports `env.ts`, node and the durable-write
 * primitive core/files/durable.ts, never the catalog. That last import is a
 * config → core edge — OPEN DEBT, not a rule: the config-as-leaf work (plan
 * Q2.8) owns the config → core edges and the gate that will hold them.
 * TWO doors, kept apart on purpose:
 *  - `legacyAwareDefaultDir` — a PURE question: reads the sticky record,
 *    derives the answer when there is none, writes nothing. The catalog's
 *    default thunks and the runtime-path census use it.
 *  - `recordLegacyAwareDefaultDir` — the same answer, RECORDED in ts_state.json
 *    when it was derived. Its callers are the boot-time consumers only
 *    (config.ts buildMediaConfig, config.ts recordOntologyDataIoDefault).
 * The catalog (`src/config/catalog/**`) may import the pure door only — the
 * catalog-purity gate (test/unit/config_catalog_purity_tripwire.test.ts)
 * checks it by binding, and by evaluating every catalog default.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeFileDurably } from '../core/files/durable.ts';
import { privateDir, projectRoot, readEnv } from './env.ts';

/**
 * Legacy-dir probe (2026-08-23 review, FINDING 1). Three honest answers:
 *  - 'content':    the dir exists and holds ANY entry — dot-entries INCLUDED.
 *    `.publication` (the media ACCESS-CONTROL marker tree,
 *    core/media/protection.ts) lives at `<mediaRoot>/.publication`, and so does
 *    anything else an operator put there; the old non-dotfile filter read a
 *    marker-only legacy dir as "empty" and silently repointed the root,
 *    orphaning the access-control state.
 *  - 'empty':      the dir does not exist, or exists and is empty.
 *  - 'unreadable': the dir exists but readdir failed (EACCES, an NFS blip) —
 *    NEVER "empty": a transient error must not repoint a live media root.
 */
export type LegacyDirProbe = 'content' | 'empty' | 'unreadable';

function probeLegacyDir(path: string): LegacyDirProbe {
	if (!existsSync(path)) return 'empty';
	try {
		return readdirSync(path).length > 0 ? 'content' : 'empty';
	} catch {
		return 'unreadable';
	}
}

/**
 * Where the boot-resolved facts live: a mirror of core/resolve/server_state.ts
 * `statePath()` WITHOUT its mkdir side effect — the runtime-path census calls
 * through here as a PURE question, and server_state's `statePath()` creates the
 * private dir (a write the pure question must not make); importing core from
 * config is open debt besides (plan Q2.8). Extra keys in
 * ts_state.json survive server_state's read-spread/write cycle, so the two
 * writers coexist. One difference from `statePathOf()`, kept as it was: an
 * EMPTY override counts as unset here.
 */
function stateFilePath(): string {
	const override = readEnv('DEDALO_TS_STATE_PATH');
	if (override !== undefined && override !== '') return override;
	return join(privateDir, 'ts_state.json');
}

type LegacyDirDecision = 'legacy' | 'modern';

/** The recorded (sticky) legacy-vs-modern decisions, keyed by config key. */
function readStickyDecisions(): Record<string, LegacyDirDecision> {
	try {
		const state = JSON.parse(readFileSync(stateFilePath(), 'utf8')) as {
			legacy_dir_fallback?: Record<string, LegacyDirDecision>;
		};
		const map = state.legacy_dir_fallback;
		return map !== null && typeof map === 'object' ? map : {};
	} catch {
		return {};
	}
}

/**
 * The state file as an object to merge into: `{}` when it does not exist yet,
 * 'unreadable' when it exists but is not a JSON object (torn by a crash under
 * the pre-atomic writer, hand-edited, unreadable). An unreadable file is NEVER
 * overwritten from `{}`: that would turn server_state's deliberate fail-closed
 * read (maintenance on) into a valid file with every other boot-resolved fact
 * erased (2026-12-20, review of the Q3.10 move).
 */
function stateForMerge(path: string): Record<string, unknown> | 'unreadable' {
	const read = readStateText(path);
	if (read.kind === 'absent') return {};
	if (read.kind === 'unreadable') return 'unreadable';
	return parseStateObject(read.text);
}

type StateRead = { kind: 'text'; text: string } | { kind: 'absent' } | { kind: 'unreadable' };

/** The state file's text; 'absent' on ENOENT only — any other read error is 'unreadable'. */
function readStateText(path: string): StateRead {
	try {
		return { kind: 'text', text: readFileSync(path, 'utf8') };
	} catch (error) {
		return { kind: (error as { code?: unknown }).code === 'ENOENT' ? 'absent' : 'unreadable' };
	}
}

/** The text as a JSON OBJECT (not an array, not null), else 'unreadable'. */
function parseStateObject(text: string): Record<string, unknown> | 'unreadable' {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text) as unknown;
	} catch {
		return 'unreadable';
	}
	const isObject = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
	return isObject ? (parsed as Record<string, unknown>) : 'unreadable';
}

/**
 * ts_state.json's mode on its FIRST write — core/resolve/server_state.ts
 * setServerState's, the file's other writer. A replace asks for the mode the
 * file already has (the rename replaces the inode, so it must be passed); like
 * server_state's write, the new file gets it up to what the process umask
 * allows (writeFileDurably creates the temp with that mode). Gate:
 * media_root_legacy_sticky_native (both writers agree on a first write; a
 * record keeps an existing mode).
 */
const STATE_FILE_FIRST_WRITE_MODE = 0o644;

function stateFileMode(path: string): number {
	try {
		return statSync(path).mode & 0o777;
	} catch {
		return STATE_FILE_FIRST_WRITE_MODE;
	}
}

/**
 * Record one decision DURABLY (merge-write through a temp sibling, fsync,
 * rename, directory fsync — the same primitive server_state writes with;
 * other ts_state.json keys survive; the file's mode is kept). An unreadable
 * state file is left alone: the decision holds for this process and is
 * re-derived at the next boot.
 */
function recordStickyDecision(key: string, decision: LegacyDirDecision): void {
	const path = stateFilePath();
	try {
		const state = stateForMerge(path);
		if (state === 'unreadable') {
			console.warn(
				`[config] the ${key} legacy-dir decision ('${decision}') was NOT recorded: '${path}' exists but is not a readable state object — it is left untouched (the server reads it fail-closed); the decision holds for this process and is re-derived at next boot.`,
			);
			return;
		}
		const previous = (state.legacy_dir_fallback ?? {}) as Record<string, LegacyDirDecision>;
		state.legacy_dir_fallback = { ...previous, [key]: decision };
		mkdirSync(dirname(path), { recursive: true });
		writeFileDurably(path, `${JSON.stringify(state, null, '\t')}\n`, {
			mode: stateFileMode(path),
		});
	} catch (error) {
		console.warn(
			`[config] could not record the ${key} legacy-dir decision ('${decision}') in '${path}' (${(error as Error).message}) — the decision holds for this process but will be re-derived at next boot.`,
		);
	}
}

/**
 * LEGACY-AWARE DEFAULT for a runtime data directory that historically lived
 * INSIDE the code tree (2026-08-23, the runtime-path census: a code update
 * renames the whole tree away, so in-tree defaults silently move an install's
 * data into the backup dir — src/core/install/runtime_paths.ts).
 *
 * The default is now `<private dir>/<privateRel>`, but a location change must
 * NEVER move anyone's files: when the key is unset and the legacy in-tree
 * directory still holds content, the legacy path keeps being used and a
 * one-line warning names the key that ends the fallback. Only an install with
 * no legacy data gets the new default. A key whose legacy dir SHIPS release
 * content passes its own `probe`, which answers 'empty' for what the release
 * ships (ONTOLOGY_DATA_IO_DIR: the vendored `install/import/ontology/7.0/`
 * seeds would otherwise make "legacy is non-empty" permanently true —
 * catalog/maintenance.ts probeOntologyLegacyDir). `preferPrivateWhenExists`
 * lets an operator end the fallback by creating the private-dir home.
 *
 * It lives in this config-layer LEAF (plan Q3.10, 2026-12-20): its callers
 * are both the catalog's default thunks (catalog/tools.ts,
 * catalog/maintenance.ts), config.ts's MEDIA_PATH default and the runtime-path
 * census (core/install/runtime_paths.ts). It used to live in catalog/media.ts
 * to dodge a cycle (in runtime_paths the census → typed readers → catalog →
 * runtime_paths loop closes); here it imports only `env.ts` and node, so every
 * caller reaches it without a cycle and the catalog itself holds no fs write
 * (gate: test/unit/config_catalog_purity_tripwire.test.ts).
 *
 * THIS function is the pure question: it never writes. The recording door is
 * recordLegacyAwareDefaultDir below.
 *
 * THE DECISION IS STICKY (2026-08-23 review, FINDING 1). Re-deriving it from
 * directory contents at every config build made the media root BISTABLE: a
 * legacy dir emptied of visible files (but still holding `.publication`, the
 * access-control marker tree) silently flipped the root to `<private>/media`;
 * a fresh install that later gained a stray `<root>/media` with files silently
 * repointed the live archive; and the boot-frozen `config.media.rootPath`
 * could disagree with the update-time census. So the first derivation is
 * RECORDED in ts_state.json (`legacy_dir_fallback`, the home of boot-resolved
 * facts) by the boot-time consumers (`recordLegacyAwareDefaultDir`: config.ts
 * buildMediaConfig and recordOntologyDataIoDefault), and every later call — config rebuilds, the census at update time — returns
 * the recorded answer. It changes only when an operator sets the key
 * explicitly, which bypasses this function entirely. Note
 * `DEDALO_TEST_MEDIA_ROOT` outranks all of this: both buildMediaConfig and the
 * census resolve it BEFORE ever reaching this default.
 */
export function legacyAwareDefaultDir(
	key: string,
	legacyRel: readonly string[],
	privateRel: readonly string[],
	options: LegacyDirOptions = {},
): string {
	return resolveLegacyAwareDefaultDir(key, legacyRel, privateRel, options).dir;
}

/**
 * {@link legacyAwareDefaultDir}, with a DERIVED decision recorded in
 * ts_state.json (the sticky contract above). For the boot-time consumers only —
 * never a catalog default thunk: the sample.env renderer, the docs generator and
 * a refused install's preflight evaluate those, and must write nothing.
 */
export function recordLegacyAwareDefaultDir(
	key: string,
	legacyRel: readonly string[],
	privateRel: readonly string[],
	options: LegacyDirOptions = {},
): string {
	const resolved = resolveLegacyAwareDefaultDir(key, legacyRel, privateRel, options);
	if (resolved.derived !== null) recordStickyDecision(key, resolved.derived);
	return resolved.dir;
}

/** How one legacy-aware default is asked (see legacyAwareDefaultDir). */
export interface LegacyDirOptions {
	preferPrivateWhenExists?: boolean;
	warn?: boolean;
	probe?: (path: string) => LegacyDirProbe;
}

/**
 * The answer, and the decision when it was DERIVED now (null when it came from
 * the sticky record or the private home's existence) — PURE: the recording door
 * records `derived`, the pure door drops it. No path from here reaches the
 * writer (config_catalog_purity_tripwire, leg C).
 */
function resolveLegacyAwareDefaultDir(
	key: string,
	legacyRel: readonly string[],
	privateRel: readonly string[],
	options: LegacyDirOptions,
): { dir: string; derived: LegacyDirDecision | null } {
	const legacy = join(projectRoot, ...legacyRel);
	const modern = join(privateDir, ...privateRel);
	if (options.preferPrivateWhenExists === true && existsSync(modern)) {
		return { dir: modern, derived: null };
	}
	const { decision, derived } = recordedOrDerived(key, legacy, options.probe ?? probeLegacyDir);
	if (decision === 'modern') return { dir: modern, derived };
	if (options.warn === true) {
		console.warn(
			`[config] ${key} is unset and the LEGACY in-tree default '${legacy}' holds data — keeping it so nothing moves, but a code update renames the whole tree away. Set ${key} (e.g. to '${modern}') and move the directory to end this warning.`,
		);
	}
	return { dir: legacy, derived };
}

/** The recorded (sticky) decision; else one derived now, returned as `derived` too. */
function recordedOrDerived(
	key: string,
	legacy: string,
	probe: (path: string) => LegacyDirProbe,
): { decision: LegacyDirDecision; derived: LegacyDirDecision | null } {
	const sticky = readStickyDecisions()[key];
	if (sticky === 'legacy' || sticky === 'modern') return { decision: sticky, derived: null };
	const decision = deriveLegacyDecision(key, legacy, probe);
	return { decision, derived: decision };
}

/** First-time derivation from the legacy dir's contents. */
function deriveLegacyDecision(
	key: string,
	legacy: string,
	probeDir: (path: string) => LegacyDirProbe,
): LegacyDirDecision {
	const probe = probeDir(legacy);
	if (probe === 'unreadable') {
		// Assume-legacy on error: keeping a dir that turns out empty costs
		// nothing; repointing a root that turns out full loses the library.
		console.warn(
			`[config] ${key} is unset and the legacy in-tree directory '${legacy}' exists but CANNOT BE READ — assuming it holds data and keeping it (nothing moves on a guess). Fix its permissions, or set ${key} explicitly.`,
		);
		return 'legacy';
	}
	return probe === 'content' ? 'legacy' : 'modern';
}
