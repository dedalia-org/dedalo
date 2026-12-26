/**
 * Tool path & URL resolution (PHP tools/tool_common/class.tool_paths.php).
 *
 * Tools may live in several roots: the in-repo `tools/` root is ALWAYS index 0
 * and wins name collisions; extra roots come from config.tools.additionalRoots
 * (PHP DEDALO_ADDITIONAL_TOOLS). Every filesystem access is realpath-confined to
 * a root (TOCTOU-safe: we resolve the canonical path and prefix-check it against
 * the canonical root, never the raw path).
 *
 * RULE (ported): never build a tool URL from a base constant inline — always go
 * through getToolUrl so additional-root tools resolve to their own URL, and the
 * client's DEDALO_TOOLS_URLS map (getAdditionalToolsUrlMap) stays in lockstep.
 */

import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, sep } from 'node:path';
import { config } from '../../config/config.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { registerToolCacheReset } from './cache.ts';

/** Web base for primary-root tool assets (PHP DEDALO_TOOLS_URL; single-root install). */
export const TOOLS_URL_BASE = '/dedalo/tools';

/** A resolved tool root: canonical filesystem path + the URL it is served at. */
export interface ToolRoot {
	/** Canonical (realpath) directory holding tool packages. */
	readonly path: string;
	/** Root-relative URL prefix the tools under `path` are served at. */
	readonly url: string;
	/** True for the in-repo primary root (index 0). */
	readonly primary: boolean;
}

/** Absolute path of the in-repo primary tools root (repo-root `tools/`). */
const PRIMARY_ROOT_PATH = resolve(import.meta.dir, '../../../tools');

/**
 * The directory backing the /dedalo/core/tools_common/ URL. It is ordinary
 * CLIENT source (client/dedalo/core/tools_common/, moved there 2026-08-16 —
 * WC-006): the generic client handler serves it like every other file under
 * /dedalo/core/, so nothing here resolves it any more. Kept only because the
 * get_dedalo_files manifest walks it as its own block, to hold the PHP entry
 * ORDER and the tools filter rule (core/api/dedalo_files.ts).
 */
export const TOOL_COMMON_CLIENT_DIR = resolve(
	import.meta.dir,
	'../../../client/dedalo/core/tools_common',
);

/**
 * Forbidden root policy (PHP tool_paths::root_is_forbidden): a tools root must
 * not be a system temp dir — an attacker who can drop files in /tmp must not be
 * able to get tool server code loaded. Compared on canonical paths.
 */
function rootIsForbidden(canonicalPath: string): boolean {
	const forbidden = [safeRealpath('/tmp'), safeRealpath(tmpdir())].filter(
		(p): p is string => p !== null,
	);
	return forbidden.some((f) => canonicalPath === f || canonicalPath.startsWith(f + sep));
}

/**
 * realpathSync that returns null instead of throwing on a missing path.
 * Exported because the CLIENT static handler (src/server.ts serveClientAsset)
 * needs the SAME canonicalisation: since 2026-08-16 it serves the tool_common
 * subtree that used to have its own confineUnder-based route (WC-006), and a
 * lexical `resolve()` alone follows a symlink straight out of the tree.
 */
export function safeRealpath(path: string): string | null {
	try {
		return realpathSync(path);
	} catch {
		// swallow:probe missing or inaccessible path maps to null
		return null;
	}
}

/** True when `path` is an existing directory. */
function isDirectory(path: string): boolean {
	return safeStat(path)?.isDirectory() ?? false;
}

function safeStat(path: string): ReturnType<typeof statSync> | null {
	try {
		return statSync(path);
	} catch {
		// swallow:probe missing or inaccessible path maps to null stat
		return null;
	}
}

/**
 * The canonical directory of the package `name` in `root`, or null: absent, not a
 * directory, or a LINK OUT of the root. Only what lives inside a declared root is a tool
 * (owner decision 2026-12-26); code kept elsewhere is declared as an additional root.
 */
export function toolPackageDir(root: Pick<ToolRoot, 'path'>, name: string): string | null {
	const canonical = safeRealpath(resolve(root.path, name));
	if (canonical === null || !canonical.startsWith(root.path + sep)) return null;
	return isDirectory(canonical) ? canonical : null;
}

let rootsCache: ToolRoot[] | null = null;

/**
 * The resolved tool roots in priority order (PHP tool_paths::get_roots),
 * memoized. Index 0 is always the in-repo primary root. Additional roots that
 * are missing, forbidden, or not a directory are logged and skipped.
 */
export function getRoots(): ToolRoot[] {
	if (rootsCache !== null) return rootsCache;
	const roots: ToolRoot[] = [];
	const primaryCanonical = safeRealpath(PRIMARY_ROOT_PATH) ?? PRIMARY_ROOT_PATH;
	roots.push({ path: primaryCanonical, url: TOOLS_URL_BASE, primary: true });

	for (const extra of config.tools.additionalRoots) {
		const canonical = safeRealpath(extra.path);
		if (canonical === null || !isDirectory(canonical)) {
			console.warn(`[tools] additional root skipped (missing/not a dir): ${extra.path}`);
			continue;
		}
		if (rootIsForbidden(canonical)) {
			console.warn(`[tools] additional root skipped (forbidden location): ${extra.path}`);
			continue;
		}
		if (roots.some((r) => r.path === canonical)) continue; // dedupe
		roots.push({ path: canonical, url: extra.url, primary: false });
	}
	rootsCache = roots;
	return roots;
}

/** Reset the roots memo (config/tests). */
function resetPathsCache(): void {
	rootsCache = null;
	rootResolutionCache.clear();
}
registerToolCacheReset(resetPathsCache);

const rootResolutionCache = new Map<string, ToolRoot | null>();

/**
 * The root a tool lives in (first-root-wins, PHP resolve_tool_root), memoized.
 * Returns null when no root contains a directory named `name`.
 */
export function resolveToolRoot(name: string): ToolRoot | null {
	const cached = rootResolutionCache.get(name);
	if (cached !== undefined) return cached;
	let found: ToolRoot | null = null;
	for (const root of getRoots()) {
		if (toolPackageDir(root, name) !== null) {
			found = root;
			break;
		}
	}
	rootResolutionCache.set(name, found);
	return found;
}

/**
 * The web base URL for one tool's assets (PHP tool_paths::get_tool_url). Tools in
 * an additional root resolve to that root's URL; primary-root tools (and tools
 * whose files are not on disk) resolve to the default /dedalo/tools base.
 */
export function getToolUrl(name: string): string {
	const root = resolveToolRoot(name);
	if (root !== null && !root.primary) return `${root.url}/${name}`;
	return `${TOOLS_URL_BASE}/${name}`;
}

/**
 * name → base-URL map for tools living in ADDITIONAL roots only (PHP
 * tool_paths::get_additional_tools_url_map). The client uses this as
 * DEDALO_TOOLS_URLS; primary-root tools are absent and fall back to the
 * /dedalo/tools/<name> relative path in the client (instances.js).
 */
export function getAdditionalToolsUrlMap(): Record<string, string> {
	const map: Record<string, string> = {};
	for (const root of getRoots()) {
		if (root.primary) continue;
		// Enumerate the tool dirs physically present in this additional root.
		let entries: string[];
		try {
			entries = readdirSync(root.path).filter((name) => /^tool_[a-z0-9_]+$/.test(name));
		} catch (error) {
			reportDegraded('tools', 'additional_root_readdir_failed', error);
			continue;
		}
		for (const name of entries) {
			// First-root-wins: only map it here if THIS root actually owns the tool.
			if (resolveToolRoot(name)?.path === root.path && map[name] === undefined) {
				map[name] = `${root.url}/${name}`;
			}
		}
	}
	return map;
}

/**
 * Confine `restPath` under `baseDir` and return the CANONICAL absolute path, or
 * null to 404. Two checks, both required:
 *
 *  1. LEXICAL — `resolve` normalizes `..`, so a traversal is caught before the
 *     filesystem is touched at all;
 *  2. CANONICAL (realpath) — the resolved target is realpath'd and re-checked
 *     against the realpath'd base, so a SYMLINK inside the tree cannot point out
 *     of it. This is the check the lexical one cannot make: `resolve()` does not
 *     follow links, so `<tool>/js/x.json -> ../../../package.json` normalizes to
 *     a path that is legitimately under the tool dir and used to be served
 *     (found 2026-07-28 — the "realpath-confined" claim was true of loader.ts and
 *     only lexically true here). It matters because a tool package in an
 *     ADDITIONAL root is third-party code: dropping in a symlink must not turn
 *     the asset route into an arbitrary-file reader.
 *
 * The BASE is realpath'd too, so a package linked from elsewhere INSIDE its root is
 * served. One linked from outside never gets here: resolveToolRoot does not own it
 * (toolPackageDir), so it has no assets, no server module and no registry entry.
 */
function confineUnder(baseDir: string, restPath: string): string | null {
	const canonicalBase = safeRealpath(baseDir);
	if (canonicalBase === null) return null;
	const requested = resolve(canonicalBase, restPath);
	if (requested !== canonicalBase && !requested.startsWith(canonicalBase + sep)) return null;
	if (!existsSync(requested)) return null;
	const canonical = safeRealpath(requested);
	if (canonical === null) return null;
	if (canonical !== canonicalBase && !canonical.startsWith(canonicalBase + sep)) return null;
	return canonical;
}

/**
 * Is this CANONICAL path inside the package's `server/` subtree?
 *
 * Compared against the CANONICAL base, because `confined` is canonical too — a
 * symlinked package would otherwise compare two different spellings of the same
 * directory and let the subtree through.
 */
function isUnderServerSubtree(packageDir: string, canonicalPath: string): boolean {
	const canonicalBase = safeRealpath(packageDir);
	if (canonicalBase === null) return true; // cannot prove it is outside — refuse
	const serverDir = resolve(canonicalBase, 'server');
	return canonicalPath === serverDir || canonicalPath.startsWith(serverDir + sep);
}

/**
 * Resolve a request path `/dedalo/tools/<name>/<rest>` (or an additional-root
 * URL) to a confined absolute asset path, or null when it must 404. Fail-closed:
 * denies the `server/` subtree, path traversal, symlink escapes, and anything
 * not under the owning root's canonical directory.
 */
export function resolveToolAssetPath(name: string, restPath: string): string | null {
	if (!/^tool_[a-z0-9_]+$/.test(name)) return null;
	const root = resolveToolRoot(name);
	if (root === null) return null;

	// CONFINE FIRST, THEN JUDGE THE CANONICAL PATH (CARRY-09).
	//
	// This denial used to read the RAW first segment: `restPath.split('/')[0] ===
	// 'server'`. `server/x` was refused and `js/../server/x` was SERVED — its
	// first segment is `js`, and `confineUnder` then resolved it to
	// `<package>/server/x`, which is legitimately inside the package, so nothing
	// downstream objected. The tool servers' TypeScript source was readable over
	// the asset route. (Proven by execution 2026-08-31:
	// `js/../server/tool_time_machine.ts` resolved.)
	//
	// A path is only what it RESOLVES to, so the test belongs after resolution.
	const packageDir = resolve(root.path, name);
	const confined = confineUnder(packageDir, restPath);
	if (confined === null) return null;

	// Never serve TS server code, however the request spelled its way there.
	return isUnderServerSubtree(packageDir, confined) ? null : confined;
}
