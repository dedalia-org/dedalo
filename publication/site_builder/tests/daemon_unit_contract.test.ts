/**
 * WHAT A RENDERED UNIT STATES IS WHAT ITS PROGRAM READS AND NEEDS — the class of RC1's F2 and F3.
 *
 * The two defects this file exists for passed every test that read the unit as text, or a model of
 * systemd: the unit named its settings by a directive the program ignores, and carried a sandbox line
 * that forbids what the program does. So here the unit is asked the other way round:
 *
 *   §1 the daemon's REAL configuration module is started with exactly what the unit gives it — the
 *      rendered `Environment=` lines, `$CREDENTIALS_DIRECTORY`, and nothing else;
 *   §2 every `Environment=` key of every rendered unit is one the program that unit starts names;
 *   §3 no unit carries `RestrictSUIDSGID=yes` over a program that sets a setgid or setuid mode.
 *
 * What only a kernel and PID 1 can show is `deploy/probes/provisioned_site_probe.sh`, on a real host.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { agentSliceNames } from '../src/drivers/agent_slice';
import { derive, type InstanceLayout } from '../src/provision/layout';
import { type Artifact, renderAll } from '../src/provision/render';
import { parseManifest } from '../src/provision/schema';
import { SCRATCH_ROOT } from './fixtures/instance';

const PACKAGE_DIR = join(import.meta.dir, '..');
const ROOTS_COPY = '/opt/dedalo/provision';
/** The same file of this checkout. */
const here = (path: string) =>
	path.replace(`${ROOTS_COPY}/`, `${resolve(PACKAGE_DIR, '..', '..')}/`);
const SCRATCH = join(SCRATCH_ROOT, 'daemon-unit-contract');
const FACTS = {
	agentIdentities: new Map([
		['one', 1],
		['two', 2],
	]),
	systemdVersion: 257,
	identityEpoch: 1,
};

afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

function museum(): { layout: InstanceLayout; artifacts: Artifact[] } {
	const manifest = parseManifest(
		{
			instance: 'gate',
			engine: {
				private_dir: '/srv/dedalo/gate/private',
				group: 'dedalo-gate',
				// Root's copy, never this checkout: the CI image keeps it under /home, which is refused.
				checkout_dir: ROOTS_COPY,
				bun_bin: '/opt/dedalo/provision/bin/bun',
			},
			paths: { config_base: join(SCRATCH, 'etc') },
			web: { server: 'nginx', group: 'www-data' },
			publication_api: {
				url: 'http://127.0.0.1:3100/publication/server_api/v2',
				public_url: 'https://data.example.org/publication/server_api/v2',
			},
			sites: [
				{ slug: 'one', domain: 'one.example.org' },
				{ slug: 'two', domain: 'two.example.org' },
			],
			serving: {
				preprod: { enabled: true, auth: { mode: 'none' } },
				prod: { tls: { mode: 'none' } },
			},
			agent: { driver: 'claude_code', bins: { claude_code: '/usr/local/bin/claude' } },
		},
		{ source: 'the unit contract gate' },
	);
	const layout = derive(manifest);
	return { layout, artifacts: renderAll(layout, manifest, FACTS) };
}

/** The values of one directive, in file order. */
function values(body: string, key: string): string[] {
	return body
		.split('\n')
		.filter((line) => line.startsWith(`${key}=`))
		.map((line) => line.slice(key.length + 1));
}

function environmentOf(body: string): Record<string, string> {
	return Object.fromEntries(
		values(body, 'Environment').map((line) => [
			line.slice(0, line.indexOf('=')),
			line.slice(line.indexOf('=') + 1),
		]),
	);
}

/** Every rendered unit that starts a program of this package, with the program's entry module. */
function programUnits(artifacts: readonly Artifact[]) {
	return artifacts
		.filter(({ path }) => path.endsWith('.service'))
		.map((unit) => {
			const start = values(unit.body, 'ExecStart')[0] ?? '';
			const entry = start.split(' ').find((word) => word.endsWith('.ts')) ?? '';
			return { unit, entry: here(resolve(values(unit.body, 'WorkingDirectory')[0] ?? '/', entry)) };
		});
}

/* ── the modules a program loads ───────────────────────────────────────────────────── */

const transpiler = new Bun.Transpiler({ loader: 'ts' });

/** The package's own modules reachable from `entry` (type-only imports are gone, as at run time). */
function closureOf(entry: string): string[] {
	const seen = new Set<string>();
	const pending = [entry];
	for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
		if (seen.has(file)) continue;
		seen.add(file);
		for (const { path } of transpiler.scanImports(readFileSync(file, 'utf8'))) {
			if (path.startsWith('.')) pending.push(Bun.resolveSync(path, dirname(file)));
		}
	}
	return [...seen].sort();
}

/** The code of a module: comments gone, so a mode or a key named in prose is not one in use. */
function codeOf(file: string): string {
	return transpiler.transformSync(readFileSync(file, 'utf8'));
}

/** The transpiler prints a number in decimal; a mode with the setuid or setgid bit is one of these. */
function specialModesIn(code: string): number[] {
	return [...code.matchAll(/(?<!& ?)\b\d{4}\b/g)]
		.map(([digits]) => Number(digits))
		.filter((n) => n >= 0o2000 && n < 0o7777 && (n & 0o6000) !== 0 && (n & 0o700) === 0o700);
}

/** Modules that hold such a mode AND change modes. `src/provision` runs as root, in no unit. */
function specialModeSetters(entry: string): string[] {
	return closureOf(entry)
		.filter((file) => !relative(join(PACKAGE_DIR, 'src', 'provision'), file).match(/^[^.]/))
		.filter((file) => {
			const code = codeOf(file);
			return /\bf?chmod(Sync)?\(/.test(code) && specialModesIn(code).length > 0;
		})
		.map((file) => relative(PACKAGE_DIR, file));
}

/** The units whose sandbox refuses a mode their own program sets. */
function contradictions(artifacts: readonly Artifact[]): string[] {
	return programUnits(artifacts)
		.filter(({ unit }) => values(unit.body, 'RestrictSUIDSGID').includes('yes'))
		.flatMap(({ unit, entry }) =>
			specialModeSetters(entry).map((module) => `${unit.path}: ${module}`),
		);
}

/* ── §1 ────────────────────────────────────────────────────────────────────────────── */

/** `src/config.ts` in a fresh process whose environment is `env` and nothing more. */
function startConfig(env: Record<string, string>) {
	const script =
		"const { config } = await import('./src/config.ts'); console.log(JSON.stringify({ instance: config.DEDALO_SITE_INSTANCE, socket: config.LISTEN_SOCKET, token: config.SERVICE_TOKEN }));";
	const run = Bun.spawnSync([process.execPath, '--no-env-file', '-e', script], {
		cwd: PACKAGE_DIR,
		env,
	});
	return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
}

describe('§1 the daemon starts on what its unit gives it, and on nothing else', () => {
	const { layout, artifacts } = museum();
	const credentials = join(SCRATCH, 'credentials');
	const token = 'gate-token-'.repeat(4);
	mkdirSync(credentials, { recursive: true });
	writeFileSync(join(credentials, 'SERVICE_TOKEN'), token);
	const settings = artifacts.find(({ kind }) => kind === 'env') as Artifact;
	mkdirSync(dirname(settings.path), { recursive: true });
	writeFileSync(settings.path, settings.body);
	const unit = artifacts.find(({ kind }) => kind === 'unit') as Artifact;

	test('the rendered Environment= lines are enough', () => {
		const run = startConfig({ ...environmentOf(unit.body), CREDENTIALS_DIRECTORY: credentials });
		expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: '' });
		expect(JSON.parse(run.out)).toEqual({ instance: 'gate', socket: layout.socketPath, token });
	}, 30_000);

	test('CONTROL: the older unit (the same values, loaded by EnvironmentFile=) does not start', () => {
		const loaded = Object.fromEntries(
			settings.body
				.split('\n')
				.filter((line) => /^[A-Z]/.test(line))
				.map((line) => [
					line.slice(0, line.indexOf('=')),
					line.slice(line.indexOf('=') + 1).replace(/^"|"$/g, ''),
				]),
		);
		const run = startConfig({
			...loaded,
			DEDALO_SITE_INSTANCE: 'gate',
			CREDENTIALS_DIRECTORY: credentials,
		});
		expect(run.code).not.toBe(0);
	}, 30_000);
});

/* ── §2 ────────────────────────────────────────────────────────────────────────────── */

/** Read by Bun or by every program, not by a module of this package. */
const READ_BY_THE_RUNTIME = [
	'BUN_RUNTIME_TRANSPILER_CACHE_PATH',
	'HOME',
	'PATH',
	'XDG_CONFIG_HOME',
];

function unreadKeys(body: string, entry: string): string[] {
	const code = closureOf(entry).map(codeOf).join('\n');
	return Object.keys(environmentOf(body)).filter(
		(key) => !READ_BY_THE_RUNTIME.includes(key) && !new RegExp(`["'.]${key}\\b`).test(code),
	);
}

describe('§2 no unit states a setting its program does not read', () => {
	const units = programUnits(museum().artifacts);

	test('the daemon and every (site, door) are looked at', () => {
		expect(units.length).toBe(1 + 2 * 3);
	});

	test('every Environment= key is named by the program; none is loaded behind its back', () => {
		for (const { unit, entry } of units) {
			expect({
				unit: unit.path,
				unread: unreadKeys(unit.body, entry),
				loaded: [...values(unit.body, 'EnvironmentFile'), ...values(unit.body, 'PassEnvironment')],
			}).toEqual({ unit: unit.path, unread: [], loaded: [] });
		}
	});

	test('CONTROL: a key no module names is found', () => {
		const { unit, entry } = units[0] as (typeof units)[number];
		expect(unreadKeys(`${unit.body}\nEnvironment=DEDALO_SITE_NOBODY=1`, entry)).toEqual([
			'DEDALO_SITE_NOBODY',
		]);
	});
});

/* ── §3 ────────────────────────────────────────────────────────────────────────────── */

describe('§3 no sandbox line forbids a mode the program sets', () => {
	const { artifacts } = museum();

	test('RestrictSUIDSGID=yes stands on every agent unit, and over no program that sets such a mode', () => {
		expect(contradictions(artifacts)).toEqual([]);
		for (const { unit } of programUnits(artifacts)) {
			const wanted = unit.kind === 'unit' ? [] : ['yes'];
			expect({ unit: unit.path, line: values(unit.body, 'RestrictSUIDSGID') }).toEqual({
				unit: unit.path,
				line: wanted,
			});
		}
	});

	test('CONTROL: on the daemon unit the same line is a contradiction, named by module', () => {
		const planted = artifacts.map((artifact) =>
			artifact.kind === 'unit'
				? { ...artifact, body: `${artifact.body}\nRestrictSUIDSGID=yes\n` }
				: artifact,
		);
		expect(contradictions(planted).map((line) => line.split(': ')[1])).toContain(
			'src/util/shared_tree.ts',
		);
	});
});

/* ── the probe that proves the rest ─────────────────────────────────────────────────── */

test('the real-host probe declares a museum the schema accepts, and names what the layout derives', () => {
	const probe = readFileSync(
		join(PACKAGE_DIR, 'deploy', 'probes', 'provisioned_site_probe.sh'),
		'utf8',
	);
	const constants = new Map(
		[...probe.matchAll(/^([A-Z]+)=(\S+)$/gm)].map(([, name, value]) => [name, value] as const),
	);
	const expand = (text: string): string =>
		text.replace(/\$\{PROBE_COPY:-([^}]+)\}/g, '$1').replace(/\$([A-Z_]+)/g, (_, name) => {
			// Set by the host the probe runs on.
			const observed: Record<string, string> = { PATHS: '', WEB: 'nginx', WEB_GROUP: 'nginx' };
			return observed[name] ?? expand(constants.get(name) ?? `(unset ${name})`);
		});
	const declaration = /instance\.json" <<EOF\n([\s\S]*?)\nEOF\n/.exec(probe)?.[1] ?? '';
	const layout = derive(parseManifest(JSON.parse(expand(declaration)), { source: 'the probe' }));
	const named = (name: string) => expand(`$${name}`);
	expect({
		config: named('CONFIG'),
		state: named('STATE'),
		unit: named('UNIT'),
		socket: named('SOCKET'),
		webspace: named('WEBSPACE'),
		slices: { machine: named('MACHINE'), runs: named('RUNS') },
	}).toEqual({
		config: layout.configDir,
		state: layout.stateDir,
		unit: layout.unitName,
		socket: layout.socketPath,
		webspace: layout.sites[0]?.webspace as string,
		slices: agentSliceNames(layout.instance),
	});
	expect(probe).toContain(`systemd-tmpfiles --create ${layout.agentTmpfilesPath}`);
});
