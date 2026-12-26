/**
 * THE DRILL EXPECTS WHAT THE PROVISIONER RENDERS (VM tests 2026-12-25, F2).
 *
 * THE FINDING. scripts/publication_host_init_drill.ts still asked v2 on a TCP port, pointed v1's
 * `current` where it no longer is and measured the boolean of a TCP proxy eight days after the server had
 * moved to a unix socket. Only a real VM could say so, and the VMs run rarely.
 *
 * WHAT IS ASSERTED here, on what the package renders today, for every shape of instance the EL drill
 * installs: the socket, the health URL and v1's `current` the drill uses are the ones in the unit, the
 * web include and the agent's env file; its minimal v2 release RUNS with the variables the rendered
 * ExecStart gives and is found by the drill's own wait; it turns off no boolean that governs a TCP proxy
 * while the proxy is a socket. And the uninstall leg's verdict sees each thing that can be left behind.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	type AgentLayout,
	derive,
	type HostDeclaration,
	PLANNED_UNIT_PATTERN,
	UNIT_NAME_PATTERN,
	UNIX_NAME_PATTERN,
	V2_ENV_FILE_NAME,
} from '../../publication/host_agent/src/provision/layout.ts';
import { v2ExecStart } from '../../publication/host_agent/src/provision/render/unit_v2.ts';
import { apacheWebInclude } from '../../publication/host_agent/src/provision/render/web_include.ts';
import { unixDeclaration } from '../../publication/host_agent/tests/fixtures/provision_declaration.ts';
import {
	DOMAIN,
	declarationFacts,
	INSTANCE,
	LONG_INSTANCE,
	MEASURED_BOOLEANS,
	miniV2Server,
	rotationHold,
	stampedUnitFilesScript,
	type UninstallTraces,
	uninstallVerdict,
	v2AnswersScript,
	v2EnvOf,
	v2TreeOf,
} from '../../scripts/publication_host_init_drill.ts';

const scratch = mkdtempSync(join(tmpdir(), 'dd_drill_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** The first EL site as init declares it (home layout, v1 and v2), under any instance name. */
const declarationOf = (instance: string): HostDeclaration => ({
	...unixDeclaration(),
	instance,
	agent_dir: `/home/${DOMAIN}/host_agent`,
	state_root: `/home/${DOMAIN}/dedalo`,
	bun_bin: `/home/${DOMAIN}/.bun/bin/bun`,
	web: { server: 'apache', unit: 'httpd' },
	site: { domain: DOMAIN, os_family: 'el', fpm: { flavor: 'el', version: '8.3' } },
});

/** The variables the rendered ExecStart sets by env(1). */
function execStartEnv(layout: AgentLayout): Record<string, string> {
	const words = v2ExecStart(layout).split(' ');
	return Object.fromEntries(
		words.flatMap((word) => {
			const pair = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(word);
			return pair === null ? [] : [[pair[1] as string, pair[2] as string]];
		}),
	);
}

async function sh(script: string): Promise<{ code: number; out: string }> {
	const child = Bun.spawn(['sh', '-c', script], { stdout: 'pipe', stderr: 'pipe' });
	const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
	return { code, out };
}

describe('the places the drill uses are the rendered ones', () => {
	test.each([INSTANCE, LONG_INSTANCE])(
		'%s: v2 over its socket, v1 through its links',
		async (instance) => {
			const declaration = declarationOf(instance);
			const layout = derive(declaration);
			const facts = await declarationFacts(JSON.stringify(declaration), `/etc/${instance}.json`);
			const include = apacheWebInclude(layout);
			expect(execStartEnv(layout).UNIX_SOCKET).toBe(facts.v2Socket);
			expect(include).toContain(`unix:${facts.v2Socket}|`);
			expect(new URL(facts.v2HealthUrl).port).toBe('');
			expect(facts.v1Current).toMatch(/\/links\/current$/);
			expect(include).toContain(facts.v1Current as string);
			expect(v2TreeOf(instance)).toBe(layout.state.apis.v2.root);
			expect(v2EnvOf(instance)).toBe(join(layout.state.apis.v2.shared, V2_ENV_FILE_NAME));
		},
	);

	test('no boolean of a TCP proxy is measured while v2 is proxied over a socket', () => {
		const targets = [
			...apacheWebInclude(derive(declarationOf(INSTANCE))).matchAll(/^\s*ProxyPass\s+(\S+)/gm),
		];
		expect(targets.length).toBeGreaterThan(0);
		for (const [, target] of targets) expect(target).toStartWith('unix:');
		expect(MEASURED_BOOLEANS.length).toBeGreaterThan(0);
		for (const { name } of MEASURED_BOOLEANS) expect(name).not.toContain('network');
	});

	test('the long name is one init accepts, and its audit timer passes the limit of a declared unit', () => {
		const timer = `${derive(declarationOf(LONG_INSTANCE)).agentUnitName}-audit-rotate.timer`;
		expect([
			UNIX_NAME_PATTERN.test(`${LONG_INSTANCE}_agent`),
			UNIT_NAME_PATTERN.test(timer),
			PLANNED_UNIT_PATTERN.test(timer),
		]).toEqual([true, false, true]);
	});
});

describe("the drill's minimal v2 release", () => {
	test('started as the rendered unit starts v2, it answers over the socket (0660) and the wait finds it', async () => {
		const layout = derive(declarationOf(INSTANCE));
		const v2Socket = join(scratch, 'v2.sock');
		const env = execStartEnv(layout);
		expect(Object.keys(env)).toContain('UNIX_SOCKET');
		const dir = join(scratch, 'release');
		mkdirSync(dir);
		writeFileSync(join(dir, 'index.ts'), miniV2Server('rel1'));
		const v2 = { v2Socket, v2HealthUrl: layout.v2.healthUrl, v2Unit: 'dd_no_unit' };
		const server = Bun.spawn(
			['sh', '-c', 'umask 077; exec "$0" "$1"', process.execPath, join(dir, 'index.ts')],
			{
				env: { ...env, UNIX_SOCKET: v2Socket },
				cwd: dir,
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);
		try {
			const found = await sh(v2AnswersScript(v2, 'rel1', 20));
			expect([found.code, found.out]).toEqual([0, '']);
			expect(statSync(v2Socket).mode & 0o777).toBe(0o660);
			// Another release is not taken for it, and the answer is shown.
			const other = await sh(v2AnswersScript(v2, 'rel2', 1));
			expect(other.code).toBe(1);
			expect(other.out).toContain('"release":"rel1"');
		} finally {
			server.kill();
			await server.exited;
		}
	});
});

describe('the audit rotation held while the rules are aside', () => {
	test('a runtime drop-in that names our unit, taken away by a release that may run twice', () => {
		const { hold, release } = rotationHold('dedalo-publication-host-test');
		const dir = '/run/systemd/system/dedalo-publication-host-test-audit-rotate.service.d';
		expect(hold).toContain(`> ${dir}/dd-hold.conf && systemctl daemon-reload`);
		expect(hold).not.toContain('mask');
		expect(release).toStartWith(`rm -rf ${dir}; systemctl daemon-reload; systemctl reset-failed `);
		expect(release).toEndWith('|| true');
	});

	test('what the hold writes is a condition systemd reads, one per line', async () => {
		const { hold } = rotationHold('dd');
		const printed = await sh(/printf '[^']*'/.exec(hold)?.[0] ?? 'exit 9');
		expect(printed).toEqual({ code: 0, out: '[Unit]\nConditionPathExists=/nonexistent/dd-hold\n' });
	});
});

test('the stamped unit files are listed with exit 0 beside the folders systemd keeps there (F12, GNU grep)', async () => {
	const dir = join(scratch, 'units');
	mkdirSync(join(dir, 'timers.target.wants'), { recursive: true });
	writeFileSync(join(dir, 'ours.service'), `# dedalo-provision: ${INSTANCE} abc\n[Unit]\n`);
	writeFileSync(join(dir, 'theirs.service'), '# dedalo-provision: another abc\n[Unit]\n');
	expect(await sh(stampedUnitFilesScript(INSTANCE, dir))).toEqual({
		code: 0,
		out: `${join(dir, 'ours.service')}\n`,
	});
});

describe('uninstallVerdict', () => {
	const DIR = '/etc/systemd/system';
	const agent = `dedalo-publication-host-${LONG_INSTANCE}`;
	const timer = `${agent}-audit-rotate.timer`;
	const scratchUnit = `dedalo-publication-api-v2-${LONG_INSTANCE}-scratch@.service`;
	const clean: UninstallTraces = {
		before: [`${agent}.service`, timer, scratchUnit].map((unit) => `${DIR}/${unit}`),
		files: [],
		dangling: [`${DIR}/multi-user.target.wants/dd_other.service`],
		listed:
			'httpd.service loaded active running The Apache HTTP Server\ndd-scratch@a.service static -\n',
	};

	test('nothing left: a dangling link or a unit of somebody else is not ours', () => {
		expect(uninstallVerdict(clean)).toBeNull();
	});

	test.each<[string, Partial<UninstallTraces>, string]>([
		['a unit file', { files: [`${DIR}/${agent}.service`] }, `${agent}.service`],
		[
			'the dangling link of the timer',
			{ dangling: [`${DIR}/timers.target.wants/${timer}`] },
			'timers.target.wants',
		],
		[
			'a failed timer systemd still knows',
			{ listed: `● ${timer} not-found failed failed ${timer}\n` },
			'not-found',
		],
		[
			'a started scratch unit',
			{ listed: `${scratchUnit.replace('@.', '@a.')} loaded active running v2\n` },
			'scratch@a',
		],
	])('%s is reported', (_what, left, named) => {
		expect(String(uninstallVerdict({ ...clean, ...left }))).toContain(named);
	});

	test('a list taken before that names no audit timer proves nothing', () => {
		expect(String(uninstallVerdict({ ...clean, before: [`${DIR}/${agent}.service`] }))).toContain(
			'prove nothing',
		);
	});
});
