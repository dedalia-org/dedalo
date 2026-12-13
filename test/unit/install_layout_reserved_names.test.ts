/**
 * RCX-241 — NO INSTANCE NAME IS ONE OF THE INSTALLER'S OWN DIRECTORIES.
 *
 * Every instance's run dir is `<INSTALL_STATE_ROOT>/<instance>`, beside fixed
 * children of the same root (acme, instances, release, backup, bun, selinux).
 * An instance named `acme` shared the HTTP-01 parent and made it 0700 on every
 * run. INSTANCE_PATTERN refuses RESERVED_INSTANCE_NAMES; this gate DERIVES the
 * fixed children — from the layout (every path pathsFor/instancePaths gives,
 * for a probe instance) and from every shipped `/var/lib/dedalo-install/<x>`
 * literal — and holds them equal to the list, so a new child is red until it
 * is reserved. The root bootstrap `install.sh` builds its children through
 * variables (`private_dir "$3/release"`, `_dir=$4/bun/$2`), so its children are
 * derived by following the cache root: `$CACHE` / `$ROOT_CACHE` paths, and
 * every positional parameter a function receives `$CACHE` (or an already
 * cache-carrying positional) in, transitively (W8 review2 #3).
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { INSTALL_STATE_ROOT, instancePaths } from '../../src/core/install/host/layout.ts';
import type { InstallAnswers } from '../../src/core/install/install_plan.ts';
import {
	INSTANCE_PATTERN,
	RESERVED_INSTANCE_NAMES,
	RESERVED_INSTANCE_NAMESPACES,
} from '../../src/core/install/instance_name.ts';

/** The install-state root's reserved names (the other namespaces: install_instance_namespaces_native). */
const STATE_ROOT_NAMES =
	RESERVED_INSTANCE_NAMESPACES.find(({ entry }) => entry === `${INSTALL_STATE_ROOT}/<i>`)?.names ??
	[];

const REPO = join(import.meta.dir, '..', '..');
const PROBE = 'zzreservedprobe';

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (name === 'node_modules' || name.startsWith('.')) continue;
		const path = join(dir, name);
		if (statSync(path).isDirectory()) walk(path, out);
		else if (/\.(ts|sh|service|timer|conf|path)$/.test(name)) out.push(path);
	}
	return out;
}

/** First segment under the state root, minus the instance's own and `release-<i>`. */
function childOf(path: string): string | null {
	if (!path.startsWith(`${INSTALL_STATE_ROOT}/`)) return null;
	const segment = path.slice(INSTALL_STATE_ROOT.length + 1).split('/')[0] ?? '';
	if (segment === PROBE || segment === `release-${PROBE}` || !/^[a-z_]+$/.test(segment))
		return null;
	return segment;
}

/** Function bodies of a POSIX sh script: name → lines. */
function shFunctions(text: string): Map<string, string[]> {
	const out = new Map<string, string[]>();
	let current: string | null = null;
	for (const line of text.split('\n')) {
		const head = /^([a-z_][a-z0-9_]*)\(\)\s*\{/.exec(line);
		if (head !== null) {
			current = head[1] as string;
			out.set(current, []);
		} else if (line === '}') current = null;
		else if (current !== null) out.get(current)?.push(line);
	}
	return out;
}

/**
 * Children of the cache root a sh installer creates: `$CACHE/<x>` /
 * `$ROOT_CACHE/<x>` anywhere, plus `$k/<x>` inside every function whose k-th
 * argument carries the cache root (seeded by `"$CACHE"` at a call site,
 * propagated through `"$k"` re-passing). Only segments an instance name could
 * spell (`[a-z_]+`) are returned — `bun-shared` cannot collide.
 */
function installShChildren(text: string): Set<string> {
	const functions = shFunctions(text);
	const carriers = new Map<string, Set<number>>();
	const isCarrier = (scope: string | null, token: string): boolean => {
		const bare = token.replace(/^"|"$/g, '');
		if (bare === '$CACHE' || bare === '$ROOT_CACHE') return true;
		const pos = /^\$\{?([1-9])\}?$/.exec(bare);
		return scope !== null && pos !== null && (carriers.get(scope)?.has(Number(pos[1])) ?? false);
	};
	const scan = (scope: string | null, line: string): boolean => {
		let grew = false;
		const inner = line.replace(/^.*\$\(/, '').replace(/\).*$/, '');
		for (const candidate of [line.trim(), inner.trim()]) {
			const tokens = candidate.split(/\s+/);
			const callee = tokens[0] ?? '';
			if (!functions.has(callee)) continue;
			tokens.slice(1).forEach((token, index) => {
				if (!isCarrier(scope, token)) return;
				const set = carriers.get(callee) ?? new Set<number>();
				if (!set.has(index + 1)) {
					set.add(index + 1);
					carriers.set(callee, set);
					grew = true;
				}
			});
		}
		return grew;
	};
	const topLevel = text.split('\n');
	for (let changed = true; changed; ) {
		changed = false;
		for (const line of topLevel) if (scan(null, line)) changed = true;
		for (const [name, body] of functions)
			for (const line of body) if (scan(name, line)) changed = true;
	}
	const children = new Set<string>();
	const add = (segment: string | undefined) => {
		if (segment !== undefined && /^[a-z_]+$/.test(segment)) children.add(segment);
	};
	for (const m of text.matchAll(/\$\{?(?:ROOT_)?CACHE\}?\/([A-Za-z0-9_.-]+)/g)) add(m[1]);
	for (const [name, body] of functions) {
		for (const k of carriers.get(name) ?? []) {
			const at = new RegExp(`\\$\\{?${k}\\}?\\/([A-Za-z0-9_.-]+)`, 'g');
			for (const line of body) for (const m of line.matchAll(at)) add(m[1]);
		}
	}
	return children;
}

describe('instance names never collide with the install-state root (RCX-241)', () => {
	test('the fixed children (layout + shipped literals) are exactly the reserved names', () => {
		const answers = {
			instance: PROBE,
			install_dir: `/home/ded_${PROBE}`,
			media_path: '/srv/m',
			unix_socket: `/run/dedalo-${PROBE}/dedalo_ts.sock`,
			backup_dir: '/var/backups/x',
		} as InstallAnswers;
		const children = new Set<string>();
		for (const value of Object.values(instancePaths(answers, '1.0.0', `ded_${PROBE}`))) {
			const child = typeof value === 'string' ? childOf(value) : null;
			if (child !== null) children.add(child);
		}
		// The WHOLE segment (a file such as template_provenance.json is no name an
		// instance can spell: only a segment of the name grammar is a child it collides with).
		const literal = /\/var\/lib\/dedalo-install\/([A-Za-z0-9_.-]+)/g;
		for (const root of ['src', 'deploy', 'scripts']) {
			for (const file of walk(join(REPO, root))) {
				for (const match of readFileSync(file, 'utf8').matchAll(literal)) {
					if (/^[a-z_]+$/.test(match[1] as string)) children.add(match[1] as string);
				}
			}
		}
		const fromInstallSh = installShChildren(readFileSync(join(REPO, 'install.sh'), 'utf8'));
		// Anti-vacuity: the bootstrap's own release stage and Bun store are seen.
		expect([...fromInstallSh].sort()).toEqual(expect.arrayContaining(['bun', 'release']));
		for (const child of fromInstallSh) children.add(child);
		expect(children.size).toBeGreaterThan(3);
		expect(STATE_ROOT_NAMES.length).toBeGreaterThan(3);
		expect([...children].sort()).toEqual([...STATE_ROOT_NAMES].sort());
	});

	test('planted: a new install.sh child through the cache root surfaces', () => {
		const planted = [
			'helper() {',
			'\tprivate_dir "$2/zzchild"',
			'\tmkdir -p "$1/notcache"',
			'}',
			'outer() {',
			'\thelper "$SRC" "$3"',
			'}',
			'main() {',
			'\touter a b "$CACHE"',
			'\tmkdir "$CACHE/zzdirect" "$CACHE/bun-hyphen"',
			'}',
		].join('\n');
		expect([...installShChildren(planted)].sort()).toEqual(['zzchild', 'zzdirect']);
	});

	test('a reserved name is refused; an ordinary one is not', () => {
		for (const name of RESERVED_INSTANCE_NAMES) expect(INSTANCE_PATTERN.test(name)).toBe(false);
		for (const name of ['museo', 'acme2', 'bun_x', 'releases']) {
			expect(INSTANCE_PATTERN.test(name)).toBe(true);
		}
	});
});
