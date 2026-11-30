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
 * is reserved.
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { INSTALL_STATE_ROOT, instancePaths } from '../../src/core/install/host/layout.ts';
import type { InstallAnswers } from '../../src/core/install/install_plan.ts';
import { INSTANCE_PATTERN, RESERVED_INSTANCE_NAMES } from '../../src/core/install/instance_name.ts';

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
		const literal = /\/var\/lib\/dedalo-install\/([a-z_]+)/g;
		for (const root of ['src', 'deploy', 'scripts']) {
			for (const file of walk(join(REPO, root))) {
				for (const match of readFileSync(file, 'utf8').matchAll(literal)) {
					children.add(match[1] as string);
				}
			}
		}
		expect(children.size).toBeGreaterThan(3);
		expect([...children].sort()).toEqual([...RESERVED_INSTANCE_NAMES].sort());
	});

	test('a reserved name is refused; an ordinary one is not', () => {
		for (const name of RESERVED_INSTANCE_NAMES) expect(INSTANCE_PATTERN.test(name)).toBe(false);
		for (const name of ['museo', 'acme2', 'bun_x', 'releases']) {
			expect(INSTANCE_PATTERN.test(name)).toBe(true);
		}
	});
});
