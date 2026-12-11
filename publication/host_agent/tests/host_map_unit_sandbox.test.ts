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
import { COMMAND_TIMEOUT_MS } from '../src/exec';
import type { AgentLayout } from '../src/provision/layout';
import { derive } from '../src/provision/layout';
import { LOCK_WAIT_MS } from '../src/provision/lock';
import { HOST_MAP_TIMEOUT_START_SEC, hostMapUnitBody } from '../src/provision/render/host_map_unit';
import {
	NGINX_CONFIGTEST_WRITE_PATHS,
	nginxLogWritePaths,
} from '../src/provision/render/unit_agent';
import { RELOAD_ACTIVE_POLL } from '../src/rules/txn';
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
	test('TimeoutStartSec= is rendered, and is above the run’s own bounded worst case', () => {
		const body = hostMapUnitBody(DECLARATIONS[0] as AgentLayout);
		expect(body.split('\n')).toContain(`TimeoutStartSec=${HOST_MAP_TIMEOUT_START_SEC}`);
		// lock wait; configtest, reload, rollback configtest, restart (each a spawn bounded by COMMAND_TIMEOUT_MS,
		// plus the first failed-configtest restore's second configtest); two active polls.
		const worstMs =
			LOCK_WAIT_MS.web +
			5 * COMMAND_TIMEOUT_MS +
			2 * RELOAD_ACTIVE_POLL.count * RELOAD_ACTIVE_POLL.intervalMs;
		expect(HOST_MAP_TIMEOUT_START_SEC * 1000).toBeGreaterThan(worstMs);
		expect(Number.isSafeInteger(HOST_MAP_TIMEOUT_START_SEC)).toBe(true);
	});
});
