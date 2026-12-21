/**
 * THE SERVED KEY AND CERTIFICATE, AS THE GENERATOR LAYS THEM OUT (P3-18, 2026-12-20) —
 * both routes' checks of a local-CA or institution certificate directory read the pair
 * through this one judge.
 *
 * deploy/dedalo-tls-rotate.sh publishes the pair as ONE generation directory behind ONE
 * relative link: `<dir>/served/gen-<stamp>-<pid>/{privkey,fullchain}.pem`, reached through
 * `<dir>/served/current`, with fixed names pointing through it (`served/privkey.pem ->
 * current/privkey.pem`, and the top-level `privkey.pem -> served/privkey.pem` a native site
 * names). A check must judge the FILES a web server ends up opening — a link has no mode
 * of its own worth reading — and must never be walked out of the directory by a link. So:
 *
 *  - EXACTLY ONE LINK is followed: `served/current`, which must name ONE relative
 *    component (`gen-…`); the path-confinement judge (`resolveInside`, canonical) must land
 *    on `<dir>/served/<that name>` itself — a real directory, no other link on the way. The pair is that directory's two files, each a REGULAR
 *    file (no link). Anything else — a dangling link, one leaving the directory, a chain
 *    through another link, a file where the generation should be — is no pair (null).
 *  - A FLAT install (before 2026-12-20: the two names are files; the generator moves them
 *    into a generation on its next run) is read where it is, the same no-link rule — unless
 *    the caller says `flat: false` (the docker stack: nginx mounts served/ only, so a flat
 *    pair serves nothing there).
 *
 * PURE over the given fs.
 */

import { readlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { resolveInside } from '../../security/path_confinement.ts';
import type { HostFs } from './fs.ts';

/** The directory of the served pair, inside the certificate directory. */
export const SERVED_DIR = 'served';

/** The served pair's two files (host paths). */
export interface ServedPair {
	key: string;
	fullchain: string;
}

/** A regular file, not a link (lstat). */
function isPlainFile(fs: HostFs, path: string): boolean {
	const stat = fs.stat(path);
	return stat?.isFile === true && !stat.isSymlink;
}

/** What `served/current` may name: ONE relative path component, a generation's name. */
const GENERATION_NAME = /^gen-[A-Za-z0-9._:-]+$/;

/**
 * The generation `served/current` names, as a host path — or null (see the header).
 * Exactly one link is followed: `current` must name a single relative component, and the
 * confinement judge must land on `<real dir>/served/<that name>` itself — so `served/`
 * is no link, the generation is no link, and nothing resolves outside the directory.
 */
function currentGeneration(fs: HostFs, dir: string): string | null {
	const realDir = fs.real(dir);
	let target: string;
	let canonicalDir: string;
	try {
		target = readlinkSync(fs.real(`${dir}/${SERVED_DIR}/current`));
		canonicalDir = realpathSync(realDir);
	} catch {
		// swallow:probe absent or unreadable current link means no served generation to judge
		return null;
	}
	if (!GENERATION_NAME.test(target)) return null;
	const canonical = resolveInside(realDir, `${SERVED_DIR}/${target}`, { realpath: true });
	if (canonical !== join(canonicalDir, SERVED_DIR, target)) return null;
	const generation = `${dir}/${SERVED_DIR}/${target}`;
	const stat = fs.stat(generation);
	return stat?.isDirectory === true && !stat.isSymlink ? generation : null;
}

/**
 * The files of the pair a web server reads from `dir` — the current generation's, or a
 * flat install's — or null when there is none to judge (nothing published, or a layout
 * the judge refuses: see the header).
 */
function pairBase(fs: HostFs, dir: string, flat: boolean): string | null {
	const current = fs.stat(`${dir}/${SERVED_DIR}/current`);
	if (current === null) return flat ? dir : null;
	return current.isSymlink ? currentGeneration(fs, dir) : null;
}

export function servedPair(
	fs: HostFs,
	dir: string,
	options: { flat?: boolean } = {},
): ServedPair | null {
	const base = pairBase(fs, dir, options.flat !== false);
	if (base === null) return null;
	const pair = { key: `${base}/privkey.pem`, fullchain: `${base}/fullchain.pem` };
	return isPlainFile(fs, pair.key) && isPlainFile(fs, pair.fullchain) ? pair : null;
}

/**
 * Every path under `<dir>/served` (deepest first), for an undo that removes the served
 * pair THIS install created: the generations' files, the generations, the links. The
 * caller removes them in order and the directory last.
 */
export function servedTree(fs: HostFs, dir: string): string[] {
	const served = `${dir}/${SERVED_DIR}`;
	const out: string[] = [];
	for (const name of fs.list(served)) {
		const path = `${served}/${name}`;
		const stat = fs.stat(path);
		if (stat?.isDirectory === true && !stat.isSymlink) {
			for (const file of fs.list(path)) out.push(`${path}/${file}`);
		}
		out.push(path);
	}
	return out;
}
