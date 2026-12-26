/**
 * Permanent regression gate for Dédalo v7.0.0 Security Audit Wave 3:
 *   - SEC7-003 (S1) / SEC7-008: MODES.apiRoot is root:root 0755; current/scratch
 *     live under agent-owned links/ (MODES.apiLinks).
 *   - SEC7-008 / SEC7-042 / SEC7-044: rules/ and rulesBackend are root-owned;
 *     rules_staging/ is agent-owned; unit_agent has NoNewPrivileges=yes and no
 *     sudo/backend/nginx-configtest write paths; sudoersRenderer appliesTo()=false;
 *     polkit starts rules-apply oneshot instead of reloading web; rules_apply_main
 *     re-validates with refuseDirectives. (The privilege drop of root's backend configtest
 *     is gated on the real executor: publication/host_agent/tests/exec.test.ts.)
 *   - SEC7-043: host_map_main short-circuits unchanged effective map{} body
 *     (ignoring leading # comment/hash lines) without nginx -t or reload.
 *   - SEC7-050: readPanelKit opens no symlink and never waits on a FIFO. (The 0700/0600 of a
 *     running build and the sidecar: publication_host_unreleased_kit_native.test.ts.)
 *   - SEC7-052: directives.ts unescapes nginx quoted strings and rejects (?J)/(?|.
 *   - SEC7-053: plan.ts sweeps dot-prefixed dirs. (Their removal, on a real tree with planted
 *     directories and over-long names: publication/host_agent/tests/provision_host_io.test.ts.)
 *   - SEC7-054: site_builder buildOutputSchema rejects ., .., .git, .builder/*.
 */

import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STATE_TREE_OWNERSHIP } from '../../publication/host_agent/src/instance/roots.ts';
import { MODES } from '../../publication/host_agent/src/provision/layout.ts';
import {
	type ContributionFacts,
	contributionJunk,
} from '../../publication/host_agent/src/provision/plan.ts';
import { sudoersRenderer } from '../../publication/host_agent/src/provision/render/sudoers.ts';
import { refuseDirectives } from '../../publication/host_agent/src/rules/directives.ts';
import { runRulesApply } from '../../publication/host_agent/src/rules/rules_apply_main.ts';
import { buildOutputSchema } from '../../publication/site_builder/src/sites/manifest.ts';
import { readPanelKit } from '../../src/core/publication_host/kit_build.ts';
import { answeredWithoutWaiting } from '../helpers/fifo_read.ts';

const REPO_ROOT = join(import.meta.dir, '../..');

function stamped(body: string): string {
	const hash = createHash('sha256').update(body, 'utf8').digest('hex');
	return `# config-hash: ${hash}\n${body}\n`;
}

describe('SEC7 Wave 3 — Publication host agent & site builder hardening', () => {
	test('SEC7-003/008: apiRoot, rules, and rulesBackend are root-owned; apiLinks and rulesStaging are agent-owned', () => {
		expect(MODES.apiRoot.owner).toBe('root');
		expect(MODES.apiLinks.owner).toBe('agent');
		expect(MODES.rules.owner).toBe('root');
		expect(MODES.rulesBackend.owner).toBe('root');
		expect(MODES.rulesStaging.owner).toBe('agent');
		expect(STATE_TREE_OWNERSHIP.rules).toBe('root');
		expect(STATE_TREE_OWNERSHIP.rulesStaging).toBe('agent');
	});

	test('SEC7-042/044: sudoers retired, unit_agent sets NoNewPrivileges=yes, polkit starts rules-apply oneshot', () => {
		expect(sudoersRenderer.appliesTo?.({} as never)).toBe(false);
		const agentUnit = readFileSync(
			join(REPO_ROOT, 'publication/host_agent/src/provision/render/unit_agent.ts'),
			'utf8',
		);
		expect(agentUnit).toContain('`NoNewPrivileges=yes`');
		expect(agentUnit).not.toContain('`NoNewPrivileges=no`');
		expect(agentUnit).not.toContain('layout.media.backend.rulesDir');
		expect(agentUnit).not.toContain('NGINX_CONFIGTEST_WRITE_PATHS,');

		const polkit = readFileSync(
			join(REPO_ROOT, 'publication/host_agent/src/provision/render/polkit.ts'),
			'utf8',
		);
		expect(polkit).toContain('const rulesUnit = `${layout.rulesUnitName}.service`;');
		expect(polkit).not.toContain('verb === "reload"');
	});

	test('SEC7-042/044: runRulesApply refuses disallowed directives before lock/configtest and uses O_NOFOLLOW', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'sec7-wave3-rules-'));
		const staging = join(dir, 'staging');
		const live = join(dir, 'live');
		mkdirSync(staging, { recursive: true });
		mkdirSync(live, { recursive: true });
		try {
			const candidate = join(staging, 'candidate.apache.conf');
			writeFileSync(candidate, stamped('LoadModule evil_module /tmp/evil.so'));
			let configtestCalled = 0;
			const res = await runRulesApply({
				config: {
					v: 1,
					instance: 'test',
					server: 'apache',
					webUnit: 'apache2',
					configtestBin: '/usr/sbin/apache2ctl',
					mediaRoot: '/srv/media',
					agentUid: process.getuid?.() ?? 0,
					liveDir: live,
					stagingDir: staging,
					locksDir: dir,
					backendConfig: null,
					backendUid: null,
					backendGid: null,
					backendGroupGid: null,
					fileMode: 0o644,
				},
				lockIo: {
					openLockFile: () => 1,
					tryFlock: () => true,
					unlock: () => {},
					readOwner: () => null,
					writeOwner: () => {},
					holderFromProcLocks: () => [],
					lstat: () => null,
					mkdir: () => {},
					now: () => 0,
					sleepSync: () => {},
					sleep: async () => {},
				},
				exec: {
					webConfigtest: async () => {
						configtestCalled++;
						return { code: 0, stdout: '', stderr: '' };
					},
					webReload: async () => ({ code: 0, stdout: '', stderr: '' }),
					webActive: async () => true,
					sleep: async () => {},
				},
				now: () => new Date('2026-12-22T00:00:00Z'),
				log: () => {},
			});
			expect(res.outcome).toBe('refused');
			expect(res.reason).toBe('directive_refused');
			expect(configtestCalled).toBe(0);

			// Symlink candidate must be refused (O_NOFOLLOW)
			rmSync(candidate, { force: true });
			const outside = join(dir, 'outside.conf');
			writeFileSync(outside, stamped('# clean'));
			symlinkSync(outside, candidate);
			const symRes = await runRulesApply({
				config: {
					v: 1,
					instance: 'test',
					server: 'apache',
					webUnit: 'apache2',
					configtestBin: '/usr/sbin/apache2ctl',
					mediaRoot: '/srv/media',
					agentUid: process.getuid?.() ?? 0,
					liveDir: live,
					stagingDir: staging,
					locksDir: dir,
					backendConfig: null,
					backendUid: null,
					backendGid: null,
					backendGroupGid: null,
					fileMode: 0o644,
				},
				lockIo: {
					openLockFile: () => 1,
					tryFlock: () => true,
					unlock: () => {},
					readOwner: () => null,
					writeOwner: () => {},
					holderFromProcLocks: () => [],
					lstat: () => null,
					mkdir: () => {},
					now: () => 0,
					sleepSync: () => {},
					sleep: async () => {},
				},
				exec: {
					webConfigtest: async () => {
						configtestCalled++;
						return { code: 0, stdout: '', stderr: '' };
					},
					webReload: async () => ({ code: 0, stdout: '', stderr: '' }),
					webActive: async () => true,
					sleep: async () => {},
				},
				now: () => new Date('2026-12-22T00:00:00Z'),
				log: () => {},
			});
			expect(symRes.outcome).toBe('refused');
			expect(symRes.reason).toBe('candidate_invalid');
			expect(configtestCalled).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('SEC7-043: host_map_main strips leading comments before deciding reload', () => {
		const hm = readFileSync(
			join(REPO_ROOT, 'publication/host_agent/src/rules/host_map_main.ts'),
			'utf8',
		);
		expect(hm).toContain('stripLeadingComments(existingMap) === stripLeadingComments(text)');
	});

	test('SEC7-052: directives.ts unescapes nginx quoted strings and blocks \\Q/\\E/\\c/(?J)/(?|', () => {
		const payloads = [
			'location ^~ /dedalo/media/ { location ~ "^/dedalo/media/a(?:\\\\Q/(?<arg_p>.*\\\\E)$" { alias /srv/media/$arg_p; } return 404; }',
			'location ^~ /dedalo/media/ { location ~ "^/dedalo/media/m\\\\c/(?<p>.*)$" { alias /srv/media/$p; } return 404; }',
			'location ^~ /dedalo/media/ { location ~ "^/dedalo/media/(?J)/(?<p>.*)$" { alias /srv/media/$p; } return 404; }',
			'location ^~ /dedalo/media/ { location ~ "^/dedalo/media/(?|/(?<p>a)|/(?<p>b))$" { alias /srv/media/$p; } return 404; }',
		];
		for (const body of payloads) {
			expect(refuseDirectives('nginx', stamped(body), '/srv/media')).not.toBeNull();
		}
	});

	test('SEC7-050: readPanelKit refuses symlinks and never waits on a FIFO', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'sec7-wave3-kit-'));
		try {
			const real = join(dir, 'real.tar.gz');
			const link = join(dir, 'link.tar.gz');
			const data = Buffer.from('test-kit-bytes');
			writeFileSync(real, data, { mode: 0o600 });
			symlinkSync(real, link);
			const sha = createHash('sha256').update(data).digest('hex');
			const read = (file: string) =>
				readPanelKit({
					name: 'test',
					instance: 'test',
					release: '7.0.0_abcdef0',
					kind: 'verified',
					sha256: sha,
					size: data.length,
					built_at: '2026-12-22T00:00:00Z',
					file_name: 'kit.tar.gz',
					file,
				});
			expect(await read(real)).toEqual(new Uint8Array(data)); // positive control: the same kit, read
			expect(await read(link)).toBeNull();
			const fifo = join(dir, 'fifo.tar.gz');
			expect(Bun.spawnSync(['mkfifo', fifo]).exitCode).toBe(0);
			expect(await answeredWithoutWaiting(read(fifo), fifo)).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('SEC7-053: a dot-prefixed directory or stray in contrib/ is swept', () => {
		const owners = new Map([['test', 990]]);
		const swept = (name: string, type: 'dir' | 'file', uid: number) =>
			contributionJunk({ name, type, uid } satisfies ContributionFacts, owners, 0) !== null;
		expect(swept('.flood', 'dir', 990)).toBe(true);
		expect(swept('.flood', 'file', 990)).toBe(true);
		// The declared agent's own contribution stays.
		expect(swept('test.json', 'file', 990)).toBe(false);
	});

	test('SEC7-054: site_builder buildOutputSchema rejects ., .., .git, and .builder/*', () => {
		for (const bad of [
			'.',
			'..',
			'.git',
			'.builder',
			'.builder/sessions',
			'.builder/builds',
			'a/.hidden',
			'/abs',
			'a\\b',
			'dist/..',
		]) {
			expect(buildOutputSchema.safeParse(bad).success).toBe(false);
		}
		for (const ok of ['dist', 'build/public', 'out_v1']) {
			expect(buildOutputSchema.safeParse(ok).success).toBe(true);
		}
	});
});
