/**
 * THE HOST-MAP ONESHOT'S NAMESPACE (render/host_map_unit.ts) — measured by OUTCOME: what its
 * `nginx -t` may open for writing, read through a model of systemd's filesystem directives over
 * the RENDERED unit (never its spelling).
 *
 * RCY-105: root's map oneshot runs `nginx -t` as a direct child, inside its own namespace. nginx -t
 * opens every log file of the host's WHOLE configuration — each instance's declared `web.log_dirs`
 * (the agent unit's nginxLogWritePaths) and any other vhost's, which no declaration names. The unit
 * is host-wide (one body, rendered by whichever instance applies last), so the body ANY instance
 * renders must leave writable every path ANY instance declares, and a path no one declares.
 *
 * RCY-106: a oneshot has no start timeout by default; a renderer run that hangs would hold the
 * host web lock without bound. TimeoutStartSec= bounds it, above the run's own bounded worst case.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACTIVE_CHECK_TIMEOUT_MS, COMMAND_TIMEOUT_MS, type RendererExec } from '../src/exec';
import type { AgentLayout } from '../src/provision/layout';
import { derive } from '../src/provision/layout';
import { LOCK_WAIT_MS } from '../src/provision/lock';
import { HOST_MAP_TIMEOUT_START_SEC, hostMapUnitBody } from '../src/provision/render/host_map_unit';
import {
	NGINX_CONFIGTEST_WRITE_PATHS,
	nginxLogWritePaths,
} from '../src/provision/render/unit_agent';
import { RELOAD_ACTIVE_POLL, runTxn, txnPaths } from '../src/rules/txn';
import { tlsDeclaration, unixDeclaration } from './fixtures/provision_declaration';

type Access = 'rw' | 'ro' | 'none';

/** systemd's filesystem directives → (path prefix, access) rules; the longest matching prefix decides. */
const PROTECT_SYSTEM: Readonly<Record<string, readonly string[]>> = {
	yes: ['/usr', '/boot', '/efi'],
	full: ['/usr', '/boot', '/efi', '/etc'],
	strict: ['/'],
};
const PROTECT_HOME: Readonly<Record<string, Access>> = {
	yes: 'none',
	'read-only': 'ro',
	tmpfs: 'ro',
};
const HOMES = ['/home', '/root', '/run/user'];

function rulesOf(body: string): Array<{ prefix: string; access: Access }> {
	const rules: Array<{ prefix: string; access: Access }> = [];
	for (const line of body.split('\n')) {
		const [key, value = ''] = line.split(/=(.*)/s);
		if (key === 'ProtectSystem')
			for (const prefix of PROTECT_SYSTEM[value] ?? []) rules.push({ prefix, access: 'ro' });
		if (key === 'ProtectHome' && PROTECT_HOME[value] !== undefined)
			for (const prefix of HOMES) rules.push({ prefix, access: PROTECT_HOME[value] as Access });
		const listed: Record<string, Access> = {
			ReadWritePaths: 'rw',
			ReadOnlyPaths: 'ro',
			InaccessiblePaths: 'none',
		};
		if (key !== undefined && listed[key] !== undefined) {
			for (const word of value.split(/\s+/).filter(Boolean))
				rules.push({ prefix: word.replace(/^[-+]+/, ''), access: listed[key] as Access });
		}
	}
	return rules;
}

function under(path: string, prefix: string): boolean {
	return prefix === '/' || path === prefix || path.startsWith(`${prefix}/`);
}

function writable(body: string, path: string): boolean {
	let best: { prefix: string; access: Access } | null = null;
	for (const rule of rulesOf(body)) {
		if (under(path, rule.prefix) && (best === null || rule.prefix.length >= best.prefix.length))
			best = rule;
	}
	return best === null || best.access === 'rw';
}

const nginx = (logDirs: string[], base = tlsDeclaration()): AgentLayout =>
	derive({
		...base,
		web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d', log_dirs: logDirs },
	});

/** Declarations a host may carry: distribution logs, a home vhost (Virtualmin/ISPConfig), /srv, a source build under /usr/local, /opt. */
const DECLARATIONS: AgentLayout[] = [
	nginx([]),
	nginx(['/var/log/nginx/example.org']),
	nginx(['/home/example.org/logs'], unixDeclaration()),
	nginx(['/srv/www/example.org/logs']),
	nginx(['/usr/local/nginx/logs']),
	nginx(['/opt/nginx/logs', '/var/log/virtualmin']),
];

/** What `nginx -t` opens for writing on behalf of one declaration (the agent unit's own list). */
const writesOf = (layout: AgentLayout) =>
	[...NGINX_CONFIGTEST_WRITE_PATHS, ...nginxLogWritePaths(layout)].map((path) =>
		path.replace(/^-/, ''),
	);

describe('RCY-105: the map oneshot lets nginx -t open every log the host configuration names', () => {
	test('the model reads the directives it is given (anti-vacuity)', () => {
		const fenced = 'ProtectSystem=strict\nProtectHome=read-only\nReadWritePaths=-/var/log/nginx';
		expect(writable(fenced, '/var/log/nginx/x.log')).toBe(true);
		expect(writable(fenced, '/home/u/logs/x.log')).toBe(false);
		expect(writable(fenced, '/usr/local/nginx/logs/x.log')).toBe(false);
		expect(writable('ProtectSystem=full', '/usr/local/nginx/logs')).toBe(false);
		expect(writable('ProtectSystem=full', '/var/log/x')).toBe(true);
	});

	test('the body ANY declaration renders covers every path ANY declaration (and the distribution) writes', () => {
		const misses: string[] = [];
		for (const renderer of DECLARATIONS) {
			const body = hostMapUnitBody(renderer);
			for (const declared of DECLARATIONS) {
				for (const path of writesOf(declared))
					if (!writable(body, `${path}/error.log`))
						misses.push(`${renderer.web.logDirs.join(',') || '(none)'} → ${path}`);
			}
		}
		expect(misses).toEqual([]);
	});

	test('a vhost no declaration names (a non-Dédalo site under a home) is writable too: nginx -t opens its log as well', () => {
		for (const renderer of DECLARATIONS)
			expect(writable(hostMapUnitBody(renderer), '/home/other.site/logs/access.log')).toBe(true);
	});
});

describe('RCY-106: a hung renderer cannot hold the host web lock without bound', () => {
	/**
	 * RCZ-294: the worst case is DERIVED from the run, not written by hand. runTxn (the renderer's one
	 * transaction, host_map_main.ts) is driven with a recording rendererExec on each of its paths; every
	 * spawn is charged its own kill bound (an is-active ACTIVE_CHECK_TIMEOUT_MS, every other command
	 * COMMAND_TIMEOUT_MS — exec.ts) and every sleep its milliseconds. A spawn added to the poll or the
	 * roll back, or a bound raised, moves the sum.
	 */
	async function boundedMs(script: {
		configtest: number[];
		reload: number;
		active: boolean[];
	}): Promise<number> {
		const dir = mkdtempSync(join(tmpdir(), 'host_map_worst_'));
		const configtest = [...script.configtest];
		const active = [...script.active];
		let total = 0;
		const exec: RendererExec = {
			webConfigtest: async () => {
				total += COMMAND_TIMEOUT_MS;
				return { code: configtest.shift() ?? 0, stdout: '', stderr: '' };
			},
			webReload: async () => {
				total += COMMAND_TIMEOUT_MS;
				return { code: script.reload, stdout: '', stderr: '' };
			},
			webRestart: async () => {
				total += COMMAND_TIMEOUT_MS;
				return { code: 0, stdout: '', stderr: '' };
			},
			webActive: async () => {
				total += ACTIVE_CHECK_TIMEOUT_MS;
				return active.shift() ?? true;
			},
			sleep: async (ms: number) => {
				total += ms;
			},
		};
		try {
			await runTxn(txnPaths(dir, join(dir, 'map.conf')), Buffer.from('x\n'), exec, {
				fileMode: 0o644,
				dirMode: 0o755,
				marker: 'h',
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		return total;
	}

	test('TimeoutStartSec= is rendered, and is above the run’s own bounded worst case (derived from runTxn)', async () => {
		const body = hostMapUnitBody(DECLARATIONS[0] as AgentLayout);
		expect(body.split('\n')).toContain(`TimeoutStartSec=${HOST_MAP_TIMEOUT_START_SEC}`);
		// the longest path: the poll finds nginx down at its LAST check, then the roll back (configtest, restart, is-active)
		const upUntilLast = [
			...Array.from({ length: RELOAD_ACTIVE_POLL.count }, () => true),
			false,
			true,
		];
		const paths = await Promise.all([
			boundedMs({ configtest: [0, 0], reload: 0, active: upUntilLast }),
			boundedMs({ configtest: [1, 0], reload: 0, active: [] }), // configtest refused: restore + second configtest
			boundedMs({ configtest: [0], reload: 1, active: [] }), // reload failed: no poll
			boundedMs({ configtest: [0], reload: 0, active: [] }), // applied: the full poll
		]);
		const worstMs = LOCK_WAIT_MS.web + Math.max(...paths);
		// the derivation counts what the run spawns: 21 polls + 1 after the restart, 4 bounded commands
		expect(paths[0]).toBe(
			4 * COMMAND_TIMEOUT_MS +
				(RELOAD_ACTIVE_POLL.count + 2) * ACTIVE_CHECK_TIMEOUT_MS +
				RELOAD_ACTIVE_POLL.count * RELOAD_ACTIVE_POLL.intervalMs,
		);
		expect(HOST_MAP_TIMEOUT_START_SEC * 1000).toBeGreaterThan(worstMs);
		expect(Number.isSafeInteger(HOST_MAP_TIMEOUT_START_SEC)).toBe(true);
	});
});
