/**
 * THE DOCKER / TRIAL STACK'S OWN FILES SAY WHAT THE CONTAINERS NEED
 * (install campaign 3, 2026-10-13; src/core/install/host/stack/ +
 * host/web/nginx.ts, docker-compose*.yml). Pure renders and the stack files,
 * parsed — plus, where this machine has Docker, Docker itself reading them.
 *
 * WHAT IS MEASURED (outcomes):
 *  (a) C3-2 — the full stack's generated nginx site includes EXACTLY the two
 *      rule files the engine writes into its media root (the names taken from
 *      the engine's own writer, src/core/media/protection.ts ruleFilePaths),
 *      under the container's /srv/dedalo/media: the map at http scope, the
 *      rules in the https server — and nothing under /etc/nginx/dedalo (the
 *      production host's root-owned copies, which do not exist in the
 *      container: nginx crash-looped on every docker install). The media gate
 *      off: BOTH includes still (the engine writes the OFF render — hardening,
 *      no access gate — in every mode). A production site includes its own copies,
 *      with the same lines as before. With Docker: `nginx -t` in nginx:alpine
 *      over rule files the ENGINE wrote accepts the rendered site.
 *  (b) C3-22 — the trial publishes only its HTTP port and mounts no
 *      certificate: its override REPLACES nginx's ports and volumes
 *      (`!override`), the volumes being the simple stack file's minus the three
 *      certificate ones; .dedalo.env carries no HTTPS port; with Docker,
 *      `compose config` resolves no 443 and no Let's Encrypt volume. Compose
 *      older than 2.24.4 (no `!override`) is refused at the System check.
 *  (c) C3-59 — every long-running shell loop a stack container runs as its
 *      foreground (the backup service, the certbot renewal) traps TERM: sh as
 *      PID 1 ignores a signal it has no handler for, and `compose stop` then
 *      kills it (exit 137).
 *  (d) C3-52 — the images an abort says it keeps are the stack files' own.
 *  (e) C3-48 — the image step says pull or build; deploy/certs is made once
 *      (by stack_tls when it writes a certificate there, else by stack_files
 *      on the docker route), never on the trial.
 *  (f) C3-13 — the chain walk (host/tls_trust.ts) over real openssl-minted
 *      chains: a leaf + CA trusted only when the store holds that CA (a CA
 *      with the same NAME but another key does not vouch for it), refused
 *      naming the CA and how to trust it; no system bundle: a warning.
 *
 * DB-FREE, network-free (the Docker checks run only where Docker answers, and
 * say so in their names).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { HostPlanCtx } from '../../src/core/install/host/contract.ts';
import { siteText } from '../../src/core/install/host/production/web.ts';
import { stackImages } from '../../src/core/install/host/stack/database.ts';
import {
	renderEnvFile,
	renderOverride,
	renderStackNginx,
} from '../../src/core/install/host/stack/files.ts';
import { imageLabel } from '../../src/core/install/host/stack/image.ts';
import { serviceImages, stackServiceImage } from '../../src/core/install/host/stack/images.ts';
import {
	CERT_DIR,
	CONTAINER,
	CONTAINER_MEDIA_RULES,
	TRIAL_NGINX_VOLUMES,
} from '../../src/core/install/host/stack/layout.ts';
import { composeAtLeast, MIN_COMPOSE } from '../../src/core/install/host/stack/preflight.ts';
import { renderRecordedStackSite } from '../../src/core/install/host/stack/site_rerender.ts';
import { STACK_HOST_STEPS } from '../../src/core/install/host/stack/table.ts';
import {
	chainTrustVerdict,
	pemCertificates,
	SYSTEM_CA_BUNDLES,
	TRUST_CA_HOWTO,
	untrustedIssuer,
} from '../../src/core/install/host/tls_trust.ts';
import { nginxRuleCopies } from '../../src/core/install/host/web/nginx.ts';
import type { StackHostStepId } from '../../src/core/install/install_plan.ts';
import {
	type InstallState,
	type PlanFile,
	planHash,
} from '../../src/core/install/run_files_core.ts';
import {
	overrideMediaProtectionPathsForTests,
	ruleFilePaths,
	writeRuleFiles,
} from '../../src/core/media/protection.ts';
import {
	HOST_VARIANTS,
	mintCertificate,
	productionPlanCtx,
	REPO_ROOT,
	scratchFilePaths,
	stackPlanCtx,
} from '../helpers/install_host_scratch.ts';
import { PINNED_IDENTITY, pinInstallerIdentity } from '../helpers/installer_identity.ts';
import { scratchMediaRoot } from '../helpers/media_scratch_root.ts';

// The installer's release identity is the checkout's (a tagged commit says `-beta.N`, the
// next commit `.dev`) and the image decisions follow its kind: these cases are written for
// a STABLE installer, so they pin one (test/helpers/installer_identity.ts).
pinInstallerIdentity(PINNED_IDENTITY.stable);

const scratch = mkdtempSync(join(tmpdir(), 'dedalo_install_stack_nginx_'));
afterAll(() => {
	overrideMediaProtectionPathsForTests(null);
	rmSync(scratch, { recursive: true, force: true });
});

const NAME = 'dedalo.example.org';
const TRIAL = { route: 'trial', entity: 'trial_museum' };
const DOCKER_PLANS: readonly Record<string, unknown>[] = [
	{ route: 'docker', entity: 'museo', server_name: NAME, letsencrypt_email: 'ops@example.org' },
	{ route: 'docker', entity: 'museo', server_name: NAME, tls_mode: 'local_ca' },
	{
		route: 'docker',
		entity: 'museo',
		server_name: NAME,
		tls_mode: 'files',
		tls_cert_path: '/etc/ssl/museo/fullchain.pem',
		tls_key_path: '/etc/ssl/museo/privkey.pem',
	},
];

/** The include directives of a site, trimmed, in order. */
function includes(site: string): string[] {
	return site
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line.startsWith('include '));
}

/** A scratch media root the ENGINE's rule writer may write (declared, marked). */
function engineMediaRoot(): string {
	const root = scratchMediaRoot('dedalo_stack_media_');
	overrideMediaProtectionPathsForTests({ mediaRoot: root, authStorePath: join(root, '.auth') });
	return root;
}

/** Does `docker` answer here (and, when named, is the image present)? */
function dockerReady(image?: string): boolean {
	const info = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 20_000 });
	if (info.status !== 0) return false;
	if (image === undefined) return true;
	return spawnSync('docker', ['image', 'inspect', image], { timeout: 20_000 }).status === 0;
}

// ── (a) C3-2 ─────────────────────────────────────────────────────────────────

// RCZ-030: the image update asks the NEW image to render the site again from the
// install record — the same bytes stack_files wrote for those answers, never a value
// invented at update time (src/core/install/host/stack/site_rerender.ts).
describe('the site re-rendered from the install record (RCZ-030)', () => {
	const recordOf = (ctx: HostPlanCtx, answers?: Record<string, unknown>) => {
		const plan = { ...ctx.plan, ...(answers === undefined ? {} : { answers }) };
		return {
			plan: { ...plan, plan_hash: planHash(plan) } as PlanFile,
			state: { preflight: { host: { facts: ctx.facts } } } as unknown as InstallState,
		};
	};

	test('the record renders exactly what stack_files wrote, stamp included', () => {
		for (const raw of DOCKER_PLANS) {
			const ctx = stackPlanCtx(raw);
			const site = renderRecordedStackSite(recordOf(ctx), REPO_ROOT);
			expect(site).toBe(renderStackNginx(ctx));
			expect(site).toContain(`# dedalo-install docker `);
		}
	});

	// review 2 #0: the updater tells the installer's site from a hand-written one by its
	// FIRST LINE against SITE_STAMP_RE — read from the script, never restated here. A
	// renderer stamp that drifted from it would make every update keep every site, green.
	test("the updater's stamp grammar (SITE_STAMP_RE) matches the first line of every render", () => {
		const script = readFileSync(join(REPO_ROOT, 'deploy', 'dedalo-image-update.sh'), 'utf8');
		const spelled = /^SITE_STAMP_RE='([^']+)'$/m.exec(script)?.[1];
		expect(spelled, 'SITE_STAMP_RE in deploy/dedalo-image-update.sh').toBeDefined();
		// bash ERE as written there is a valid JS regex (anchors, a class, a bound)
		const stamp = new RegExp(spelled as string);
		expect(DOCKER_PLANS.length).toBeGreaterThan(1);
		for (const raw of DOCKER_PLANS) {
			const ctx = stackPlanCtx(raw);
			const first = renderRecordedStackSite(recordOf(ctx), REPO_ROOT).split('\n')[0] ?? '';
			expect(first, 'the stamp is the first line').toMatch(stamp);
			expect(first).toBe(renderStackNginx(ctx).split('\n')[0] ?? '');
		}
		// controls: a wider digest, a renamed route, the stamp moved down a line
		expect('# dedalo-install docker 0123456789abcdef0').not.toMatch(stamp);
		expect('# dedalo-install stack 0123456789abcdef').not.toMatch(stamp);
		expect('# a header\n# dedalo-install docker 0123456789abcdef'.split('\n')[0]).not.toMatch(
			stamp,
		);
	});

	// RDA-274: the plain-HTTP redirect answers with the address the visitor typed — a declared
	// extra one (a LAN IP with no DNS name) never lands on a name they cannot resolve.
	test('every declared address keeps itself on the redirect to https; any other Host is dropped', () => {
		for (const [https_port, suffix] of [
			['443', ''],
			['8443', ':8443'],
		] as const) {
			const site = renderStackNginx(
				stackPlanCtx({
					...DOCKER_PLANS[1],
					tls_extra_names: '192.168.1.20,dedalo.lan',
					https_port,
				}),
			);
			const servers = site.split(/^server \{$/m).slice(1);
			const plain = servers.filter((server) => /listen 80;/.test(server));
			expect(plain).toHaveLength(1);
			expect(plain[0]).toContain(`server_name ${NAME} 192.168.1.20 dedalo.lan;`);
			const target = /return 301 (\S+);/.exec(plain[0] ?? '')?.[1] ?? '';
			for (const host of [NAME, '192.168.1.20', 'dedalo.lan'])
				expect(target.replace('$host', host).replace('$request_uri', '/dedalo/')).toBe(
					`https://${host}${suffix}/dedalo/`,
				);
			expect(site).toMatch(/listen 80 default_server;[\s\S]*?server_name _;\n\treturn 444;/);
		}
	});

	// RDA-883: the limits the operator recorded reach the site; line 2 proves nobody edited it.
	test('the recorded body limits are the ones rendered; a record no limit fits is refused', () => {
		const ctx = stackPlanCtx(DOCKER_PLANS[1] as Record<string, unknown>);
		const caps = (limits: string): string[] =>
			renderRecordedStackSite({ ...recordOf(ctx), body_limits: limits }, REPO_ROOT)
				.split('\n')
				.map((line) => line.trim())
				.filter((line) => line.startsWith('client_max_body_size '));
		const mib = (n: number): number => n * 1024 * 1024;
		expect(caps('')).toEqual(caps(`api=${mib(9)},upload=${mib(288)}`));
		for (const [api, upload] of [
			[2, 3],
			[9, 288],
			[10, 289],
			[37, 577],
			[1000, 2048],
		] as const)
			expect([...new Set(caps(`api=${mib(api)},upload=${mib(upload)}`))]).toEqual([
				`client_max_body_size ${api}m;`,
				`client_max_body_size ${upload}m;`,
			]);
		for (const wrong of ['18m', 'api=9437185,upload=301989888', `api=${mib(1)},upload=${mib(9)}`])
			expect(() => caps(wrong), wrong).toThrow(/DEDALO_PROXY_BODY_LIMITS/);
	});

	test('the second line is the sha256 of every line below it', () => {
		for (const raw of DOCKER_PLANS) {
			const [, second, ...rest] = renderStackNginx(stackPlanCtx(raw)).split('\n');
			const digest = createHash('sha256').update(rest.join('\n')).digest('hex');
			expect(second).toBe(`# render sha256 ${digest}`);
		}
	});

	test('a modified record, a trial record, a record without facts: refused', () => {
		const ctx = stackPlanCtx(DOCKER_PLANS[1] as Record<string, unknown>);
		const tampered = recordOf(ctx);
		const forged = {
			...tampered,
			plan: {
				...tampered.plan,
				answers: { ...tampered.plan.answers, server_name: 'evil.example' },
			},
		};
		expect(() => renderRecordedStackSite(forged, REPO_ROOT)).toThrow(/plan hash mismatch/);
		const trial = recordOf(ctx, { ...ctx.plan.answers, route: 'trial' });
		expect(() => renderRecordedStackSite(trial, REPO_ROOT)).toThrow(/only the docker route/);
		expect(() => renderRecordedStackSite({ plan: tampered.plan, state: null }, REPO_ROOT)).toThrow(
			/no measured host facts/,
		);
		expect(() => renderRecordedStackSite({ plan: null, state: null }, REPO_ROOT)).toThrow(
			/no install plan/,
		);
	});

	test('a recorded answer the site needs is absent: refused, naming it; one it does not need: rendered', () => {
		const ctx = stackPlanCtx(DOCKER_PLANS[1] as Record<string, unknown>);
		const { server_name: _name, ...noName } = ctx.plan.answers as Record<string, unknown>;
		expect(() => renderRecordedStackSite(recordOf(ctx, noName), REPO_ROOT)).toThrow(
			/no answer for [^—]*server_name/,
		);
		const { smtp_host: _smtp, ...noSmtp } = ctx.plan.answers as Record<string, unknown>;
		expect('smtp_host' in noSmtp).toBe(false);
		expect(renderRecordedStackSite(recordOf(ctx, noSmtp), REPO_ROOT)).toContain('server {');
	});

	test('the in-image entry renders the same bytes from the record on stdin', () => {
		const ctx = stackPlanCtx(DOCKER_PLANS[0] as Record<string, unknown>);
		const record = recordOf(ctx);
		const run = Bun.spawnSync([process.execPath, 'run', 'scripts/ops/stack_site_render.ts'], {
			cwd: REPO_ROOT,
			stdin: new TextEncoder().encode(JSON.stringify(record)),
		});
		expect(run.stderr.toString()).toBe('');
		expect(run.exitCode).toBe(0);
		expect(run.stdout.toString()).toBe(renderStackNginx(ctx));
		const refused = Bun.spawnSync([process.execPath, 'run', 'scripts/ops/stack_site_render.ts'], {
			cwd: REPO_ROOT,
			stdin: new TextEncoder().encode(JSON.stringify({ plan: record.plan, state: null })),
		});
		expect(refused.exitCode).toBe(1);
		expect(refused.stdout.toString()).toBe('');
		expect(refused.stderr.toString()).toContain('no measured host facts');
	});
});

describe("the full stack's nginx site includes validated root-owned rule copies (SEC7-009 / SEC7-056)", () => {
	test('the stack includes /etc/nginx/dedalo/docker copies, never engine-writable /srv/dedalo/media includes', () => {
		engineMediaRoot();
		const engine = ruleFilePaths();
		overrideMediaProtectionPathsForTests(null);
		expect(engine).not.toBeNull();
		expect(String(CONTAINER_MEDIA_RULES.server)).toBe(
			'/etc/nginx/dedalo/docker/media_protection.conf',
		);
		expect(String(CONTAINER_MEDIA_RULES.map)).toBe(
			'/etc/nginx/dedalo/docker/media_protection_map.conf',
		);
		expect(String(CONTAINER_MEDIA_RULES.server)).not.toContain(CONTAINER.media);
		expect(String(CONTAINER_MEDIA_RULES.map)).not.toContain(CONTAINER.media);
		void basename;
	});

	for (const raw of DOCKER_PLANS) {
		test(`docker (${String(raw.tls_mode ?? 'letsencrypt')}): the map at http scope, the rules in the https server, never from /srv/dedalo/media`, () => {
			const site = renderStackNginx(stackPlanCtx(raw));
			expect(includes(site)).toEqual([
				`include ${CONTAINER_MEDIA_RULES.map};`,
				`include ${CONTAINER_MEDIA_RULES.server};`,
			]);
			expect(site).toContain('/etc/nginx/dedalo/docker/');
			expect(site).not.toContain('/srv/dedalo/media/dedalo_media_protection');
			const lines = site.split('\n');
			const map = lines.indexOf(`include ${CONTAINER_MEDIA_RULES.map};`);
			const https = lines.findIndex((line) => line.includes('listen 443 ssl;'));
			const rules = lines.indexOf(`\tinclude ${CONTAINER_MEDIA_RULES.server};`);
			expect(map).toBeLessThan(lines.indexOf('server {'));
			expect(rules).toBeGreaterThan(https);
		});
	}

	test('the media gate off: both includes still — validated OFF render (hardening) in every mode', () => {
		const off = renderStackNginx(
			stackPlanCtx({ ...(DOCKER_PLANS[1] as Record<string, unknown>), media_access_mode: 'false' }),
		);
		const on = renderStackNginx(stackPlanCtx(DOCKER_PLANS[1] as Record<string, unknown>));
		expect(off).not.toContain('MEDIA ACCESS CONTROL IS OFF');
		expect(includes(off)).toEqual(includes(on));
		expect(includes(off).length).toBe(2);
		expect(off).toContain('/etc/nginx/dedalo/docker/');
		expect(off).not.toContain('/srv/dedalo/media/dedalo_media_protection');
	});

	test('a production site still includes its root-owned copies, with its own lines', () => {
		const variant = HOST_VARIANTS.find((entry) => entry.web === 'nginx');
		expect(variant).toBeDefined();
		const ctx = productionPlanCtx(variant as (typeof HOST_VARIANTS)[number]);
		const site = siteText(ctx, { fullchain: '/x/fullchain.pem', key: '/x/privkey.pem' });
		const copy = nginxRuleCopies(ctx.paths.instance).server;
		expect(copy).toStartWith('/etc/nginx/dedalo/');
		expect(site).toContain(
			[
				"\t# The media gate: root's own render of the rules the engine generates",
				'\t# (deploy/dedalo-media-rules.sh — never the instance-writable file itself). Always',
			].join('\n'),
		);
		expect(site).toContain(`\n\tinclude ${copy};\n`);
		expect(site).not.toContain('/srv/dedalo/media/dedalo_media_protection');
	});

	/** The full stack's own pinned nginx (T1-17: never a second spelling). */
	const NGINX_IMAGE = stackServiceImage(REPO_ROOT, 'docker-compose.yml', 'nginx');

	/** docker-compose.yml's nginx `command:`, its variables at their defaults. */
	function nginxCommand(): string {
		const compose = readFileSync(join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
		return String(servicesOf(compose).nginx?.command).replace(/\$\{\w+:-([^}]*)\}/g, '$1');
	}

	/** A docker call that must succeed; its stdout. */
	function docker(args: string[], input?: string): string {
		const run = spawnSync('docker', args, { encoding: 'utf8', timeout: 60_000, input });
		if (run.status !== 0) throw new Error(`docker ${args.join(' ')}: ${run.stderr}`);
		return run.stdout;
	}

	/** The engine's two nginx rule files for `mode`, as the container's engine writes them. */
	function engineRules(mode: 'off' | 'private'): { server: string; map: string } {
		const media = engineMediaRoot();
		expect(writeRuleFiles(mode)).toBe(true);
		const text = (name: string) =>
			readFileSync(join(media, name), 'utf8').split(media).join(CONTAINER.media);
		const rules = {
			server: text('dedalo_media_protection.nginx.conf'),
			map: text('dedalo_media_protection_map.nginx.conf'),
		};
		overrideMediaProtectionPathsForTests(null);
		return rules;
	}

	// G2 #2-1, #2-2, #2-3, #2-6: the service's REAL command in the REAL image. Reading the
	// script's text is what let `setsid -w` (absent from BusyBox) stop every full stack.
	test.skipIf(!dockerReady(NGINX_IMAGE))(
		`the nginx service's own command in ${NGINX_IMAGE}: a gate from the first second, mode changes and certificates picked up, a restart survived (skipped without Docker or the image)`,
		async () => {
			const name = `dedalo-gate-nginx-${process.pid}`;
			const volumes = { media: `${name}-media`, rules: `${name}-rules`, certs: `${name}-certs` };
			const root = (script: string, input?: string) =>
				docker(['exec', '-i', name, 'sh', '-c', script], input);
			// written beside and renamed, by the engine's uid — the volumes are read-only in nginx's service
			const helper = (script: string, input: string) =>
				docker(
					[
						'run',
						'--rm',
						'-i',
						'-v',
						`${volumes.media}:/m`,
						'-v',
						`${volumes.certs}:/c`,
						'--entrypoint',
						'sh',
						NGINX_IMAGE,
						'-c',
						script,
					],
					input,
				);
			const engineWrites = (rules: { server: string; map: string }) => {
				for (const [file, text] of [
					['dedalo_media_protection_map.nginx.conf', rules.map],
					['dedalo_media_protection.nginx.conf', rules.server],
				] as const) {
					helper(
						`cat > /m/.new && chown 1000:1000 /m/.new && chmod 640 /m/.new && mv /m/.new /m/${file}`,
						text,
					);
				}
			};
			const installCertificate = () => {
				const { cert, key } = mintCertificate(NAME);
				helper('cat > /c/privkey.pem', key);
				helper('cat > /c/fullchain.pem', cert);
			};
			/** What an anonymous visitor gets for a media file that exists. */
			const anonymous = (): string =>
				root(
					`curl -sk -o /dev/null -w '%{http_code}' --resolve ${NAME}:443:127.0.0.1 https://${NAME}/dedalo/media/image/thumb/0/a.jpg || true`,
				);
			/** The certificate nginx presents (PEM). */
			const served = (): string =>
				root(
					`curl -sk -o /dev/null -w '%{certs}' --resolve ${NAME}:443:127.0.0.1 https://${NAME}/ || true`,
				);
			const until = async (what: string, ok: () => boolean) => {
				const deadline = Date.now() + 25_000;
				while (!ok()) {
					if (Date.now() > deadline) {
						throw new Error(
							`${what}: never — ${spawnSync('docker', ['logs', name], { encoding: 'utf8' }).stderr}`,
						);
					}
					await Bun.sleep(500);
				}
			};
			try {
				helper(
					'mkdir -p /m/image/thumb/0 && echo x > /m/image/thumb/0/a.jpg && chown -R 1000:1000 /m && chmod -R u=rwX,g=rX,o= /m',
					'',
				);
				installCertificate();
				const site = join(scratch, 'site.conf');
				writeFileSync(
					site,
					renderStackNginx(stackPlanCtx(DOCKER_PLANS[1] as Record<string, unknown>)),
				);
				docker([
					...['run', '-d', '--name', name, '--network', 'none'],
					...['-v', `${site}:/etc/nginx/conf.d/default.conf:ro`],
					...['-v', `${volumes.media}:${CONTAINER.media}:ro`],
					...['-v', `${volumes.rules}:/etc/nginx/dedalo/docker`],
					...['-v', `${volumes.certs}:/etc/dedalo/certs:ro`],
					...[
						'-v',
						`${join(REPO_ROOT, 'deploy/dedalo-media-rules.sh')}:/usr/local/bin/dedalo-media-rules.sh:ro`,
					],
					...['--entrypoint', 'sh', NGINX_IMAGE, '-c', `exec ${nginxCommand()}`],
				]);
				// the engine has not booted: nginx serves, media closed to the public
				await until('nginx answers before the engine wrote its rules', () => anonymous() === '404');

				// the engine writes its rules, then the operator changes the mode: no command, no restart
				engineWrites(engineRules('off'));
				await until('the OFF rules reach nginx', () => anonymous() === '200');
				engineWrites(engineRules('private'));
				await until('the PRIVATE rules reach nginx', () => anonymous() === '404');

				// a file that is not the generator's is refused: the running gate stays, and a
				// certificate renewed meanwhile is served all the same
				const off = engineRules('off');
				const before = served();
				expect(before).toContain('BEGIN CERTIFICATE');
				engineWrites({ ...off, server: `${off.server}# not the generator's\n` });
				installCertificate();
				await until('the renewed certificate is served', () => served() !== before);
				expect(anonymous()).toBe('404');

				// a restart over the refused file: nginx is back, and closed
				docker(['restart', '-t', '2', name]);
				await until('nginx answers after a restart', () => anonymous() === '404');
				expect(docker(['inspect', '--format', '{{.State.Status}} {{.RestartCount}}', name])).toBe(
					'running 0\n',
				);
				// the engine's file is this release's again: the retry takes it
				engineWrites(off);
				await until('the accepted rules reach nginx', () => anonymous() === '200');
			} finally {
				spawnSync('docker', ['rm', '-f', '-v', name]);
				spawnSync('docker', ['volume', 'rm', ...Object.values(volumes)]);
			}
		},
		150_000,
	);

	test("Let's Encrypt: the override mounts the certificates and leaves the service's command alone", () => {
		const override = servicesOf(
			renderOverride(stackPlanCtx(DOCKER_PLANS[0] as Record<string, unknown>)),
		);
		expect(Object.keys(override.nginx ?? {})).toEqual(['volumes']);
		expect(override.nginx?.volumes).toContain(`letsencrypt:${CONTAINER.letsencrypt}:ro`);
		expect(nginxCommand()).toContain(`${CONTAINER.letsencrypt}/live`);
	});
});

// ── (b) C3-22 ────────────────────────────────────────────────────────────────

/** A compose file's services, parsed. */
function servicesOf(text: string): Record<string, Record<string, unknown>> {
	return (Bun.YAML.parse(text) as { services: Record<string, Record<string, unknown>> }).services;
}

/** Is a volume entry one of the certificate mounts the trial does without? */
function certificateVolume(entry: string): boolean {
	return /^(letsencrypt|certbot_www):|^\.\/deploy\/certs\/served:/.test(entry);
}

describe('the trial publishes plain HTTP only (C3-22)', () => {
	const override = renderOverride(stackPlanCtx(TRIAL));
	const simple = readFileSync(join(REPO_ROOT, 'docker-compose.simple.yml'), 'utf8');

	test("its override REPLACES nginx's ports and volumes: the HTTP port, the stack file's volumes minus the certificate ones", () => {
		expect(override).toContain('    ports: !override\n');
		expect(override).toContain('    volumes: !override\n');
		const nginx = servicesOf(override).nginx ?? {};
		expect(nginx.ports).toEqual(['${DEDALO_HTTP_PORT:-80}:80']);
		const base = (servicesOf(simple).nginx?.volumes ?? []) as string[];
		const dropped = base.filter(certificateVolume);
		expect(dropped.length).toBe(3);
		expect(nginx.volumes).toEqual(base.filter((entry) => !certificateVolume(entry)));
		expect(nginx.volumes).toEqual([...TRIAL_NGINX_VOLUMES]);
	});

	test('.dedalo.env: no HTTPS port on the trial; the docker route keeps it', () => {
		expect(renderEnvFile(stackPlanCtx(TRIAL), 'pw')).not.toContain('DEDALO_HTTPS_PORT=');
		expect(renderEnvFile(stackPlanCtx(DOCKER_PLANS[0] as Record<string, unknown>), 'pw')).toContain(
			'DEDALO_HTTPS_PORT=443',
		);
	});

	test(`Compose ${MIN_COMPOSE.join('.')} or newer (the override's \`!override\` tag)`, () => {
		const cases: [string | null, boolean][] = [
			['2.24.3', false],
			['2.24.4', true],
			['2.39.1', true],
			['2.3', false],
			['5.5.1', true],
			['2.29.1-desktop.1', true],
			[null, false],
		];
		for (const [version, ok] of cases)
			expect([version, composeAtLeast(version, MIN_COMPOSE)]).toEqual([version, ok]);
	});

	test.skipIf(!dockerReady())(
		"compose config: the trial stack resolves no 443 and no Let's Encrypt volume (skipped without Docker)",
		() => {
			const dir = join(scratch, 'trial');
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, 'compose.override.yaml'), override);
			writeFileSync(join(dir, '.dedalo.env'), renderEnvFile(stackPlanCtx(TRIAL), 'pw'));
			const run = spawnSync(
				'docker',
				[
					'compose',
					'-f',
					join(REPO_ROOT, 'docker-compose.simple.yml'),
					'-f',
					join(dir, 'compose.override.yaml'),
					'--env-file',
					join(dir, '.dedalo.env'),
					'config',
					'--format',
					'json',
				],
				{ encoding: 'utf8', timeout: 60_000 },
			);
			expect(run.stderr).not.toContain('error');
			const config = JSON.parse(run.stdout) as {
				services: Record<string, { ports?: { target: number }[] }>;
				volumes: Record<string, unknown>;
			};
			expect((config.services.nginx?.ports ?? []).map((port) => port.target)).toEqual([80]);
			expect(Object.keys(config.volumes).sort()).toEqual([
				'backups',
				'client',
				'media',
				'pgdata',
				'private',
				'socket',
			]);
		},
		90_000,
	);
});

// ── (c) C3-59 ────────────────────────────────────────────────────────────────

/** The shell script of an entrypoint/command (`sh -c "<script>"` or [sh, -c, script]). */
function scriptOf(value: unknown): string {
	if (Array.isArray(value)) return String(value.at(-1) ?? '');
	return String(value ?? '')
		.replace(/^\s*sh -c "/, '')
		.replace(/"\s*$/, '');
}

/** Does a script run a loop as its FOREGROUND (it ends with the loop's `done`)? */
function loopsInForeground(script: string): boolean {
	const code = script
		.split('\n')
		.filter((line) => !line.trim().startsWith('#'))
		.join('\n')
		.trim();
	return /\bwhile\b/.test(code) && /\bdone;?$/.test(code);
}

describe('a long-running shell loop stops on SIGTERM (C3-59)', () => {
	const sources: [string, string][] = [
		['docker-compose.yml', readFileSync(join(REPO_ROOT, 'docker-compose.yml'), 'utf8')],
		[
			'docker-compose.simple.yml',
			readFileSync(join(REPO_ROOT, 'docker-compose.simple.yml'), 'utf8'),
		],
		[
			"the Let's Encrypt override",
			renderOverride(stackPlanCtx(DOCKER_PLANS[0] as Record<string, unknown>)),
		],
	];
	const loops = sources.flatMap(([file, text]) =>
		Object.entries(servicesOf(text)).flatMap(([service, spec]) =>
			[spec.entrypoint, spec.command]
				.map(scriptOf)
				.filter(loopsInForeground)
				.map((script) => ({ where: `${file} ${service}`, script })),
		),
	);

	test('the census finds the loops (backup in both stacks, the certbot renewals)', () => {
		expect(loops.map((loop) => loop.where).sort()).toEqual([
			'docker-compose.simple.yml backup',
			'docker-compose.simple.yml certbot',
			'docker-compose.yml backup',
			// T1-17: the full stack's renewal lives in the stack file (the override only enables it).
			'docker-compose.yml certbot',
		]);
	});

	test('each traps TERM', () => {
		const untrapped = loops.filter((loop) => !/\btrap\b[^\n;]*\bTERM\b/.test(loop.script));
		expect(untrapped.map((loop) => loop.where)).toEqual(
			loops.slice(0, 0).map((loop) => loop.where),
		);
		expect(loops.length).toBeGreaterThanOrEqual(4);
	});
});

// ── (d) C3-52, (e) C3-48 ─────────────────────────────────────────────────────

describe('the abort names the images it keeps (C3-52)', () => {
	test("the service images are the stack files' own (no profile, not the Dédalo image)", () => {
		const routes = {
			'docker-compose.yml': DOCKER_PLANS[1] as Record<string, unknown>,
			'docker-compose.simple.yml': TRIAL,
		};
		for (const [file, variant] of Object.entries(routes)) {
			const images = Object.values(servicesOf(readFileSync(join(REPO_ROOT, file), 'utf8')))
				.filter((spec) => spec.profiles === undefined)
				.map((spec) => String(spec.image ?? ''))
				.filter((image) => image !== '' && !image.includes('DEDALO_IMAGE'));
			const derived = serviceImages(stackPlanCtx(variant));
			expect(images.length).toBeGreaterThanOrEqual(2);
			expect([file, [...new Set(images)].sort()]).toEqual([file, [...derived].sort()]);
		}
		const kept = stackImages(stackPlanCtx(TRIAL));
		for (const image of serviceImages(stackPlanCtx(TRIAL))) expect(kept).toContain(image);
		expect(kept.join(' ')).not.toContain('certbot');
	});
});

/** The deploy/certs mkdirs among every planned stack step's commands. */
function certDirMakes(ctx: HostPlanCtx, dir: string = CERT_DIR): number {
	return (ctx.plan.steps as StackHostStepId[])
		.flatMap((step) => STACK_HOST_STEPS[step].commands(ctx))
		.filter((command) => command.kind === 'mkdir' && command.path.endsWith(`/${dir}`)).length;
}

describe('route- and source-specific steps (C3-48)', () => {
	test('deploy/certs: never on the trial, once on the docker route whatever the certificate source', () => {
		expect(certDirMakes(stackPlanCtx(TRIAL))).toBe(0);
		for (const raw of DOCKER_PLANS)
			expect([raw.tls_mode, certDirMakes(stackPlanCtx(raw))]).toEqual([raw.tls_mode, 1]);
	});

	test('deploy/certs/served — the one directory nginx mounts (P3-20) — made with it, 0755, so compose never makes it as root', () => {
		const served = `${CERT_DIR}/served`;
		expect(certDirMakes(stackPlanCtx(TRIAL), served)).toBe(0);
		for (const raw of DOCKER_PLANS) {
			const ctx = stackPlanCtx(raw);
			expect([raw.tls_mode, certDirMakes(ctx, served)]).toEqual([raw.tls_mode, 1]);
			const made = (ctx.plan.steps as StackHostStepId[])
				.flatMap((step) => STACK_HOST_STEPS[step].commands(ctx))
				.find((command) => command.kind === 'mkdir' && command.path.endsWith(`/${served}`));
			expect(made?.kind === 'mkdir' ? made.mode : null).toBe(0o755);
		}
	});

	test('the image step says pull and verify, pull from your registry, or build here', () => {
		const label = (raw: Record<string, unknown>) => imageLabel(stackPlanCtx(raw).answers);
		expect(label(TRIAL)).toStartWith('pull the image ');
		expect(label(TRIAL)).toContain("verify Dédalo's signature");
		expect(label({ ...TRIAL, image_source: 'build' })).toStartWith(
			'build the image localhost/dedalo:',
		);
		expect(
			label({
				...TRIAL,
				image_source: 'custom',
				image_repository: 'registry.example.org/heritage/dedalo',
			}),
		).toContain('from your registry (no Dédalo signature to check)');
	});

	test("the health step says it probes the engine's socket, then the published address", () => {
		const trial = stackPlanCtx(TRIAL);
		expect(STACK_HOST_STEPS.stack_health.label(trial.plan)).toBe(
			"/health on the engine's socket and through http://localhost (the trial stack: NO media protection)",
		);
		const docker = stackPlanCtx(DOCKER_PLANS[0] as Record<string, unknown>);
		expect(STACK_HOST_STEPS.stack_health.label(docker.plan)).toBe(
			`/health on the engine's socket and through https://${NAME}, and the media gate`,
		);
	});
});

// ── C3-13: the chain walk against a trust store ──────────────────────────────

/** A CA and a leaf it signed (openssl, in the scratch dir). */
function mintChain(caName: string, leafName: string): { ca: string; leaf: string } {
	const dir = mkdtempSync(join(scratch, 'chain_'));
	const run = (args: string[]) => {
		const result = spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' });
		if (result.status !== 0) throw new Error(`openssl ${args[0]} failed: ${result.stderr}`);
	};
	const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
	run([
		'req',
		'-x509',
		...ec,
		'-keyout',
		'ca.key',
		'-out',
		'ca.pem',
		'-subj',
		`/CN=${caName}`,
		'-days',
		'30',
	]);
	run([
		'req',
		'-new',
		...ec,
		'-keyout',
		'leaf.key',
		'-out',
		'leaf.csr',
		'-subj',
		`/CN=${leafName}`,
	]);
	run([
		'x509',
		'-req',
		'-in',
		'leaf.csr',
		'-CA',
		'ca.pem',
		'-CAkey',
		'ca.key',
		'-CAcreateserial',
		'-out',
		'leaf.pem',
		'-days',
		'30',
	]);
	return {
		ca: readFileSync(join(dir, 'ca.pem'), 'utf8'),
		leaf: readFileSync(join(dir, 'leaf.pem'), 'utf8'),
	};
}

describe("tls_trust: does this machine's store vouch for the chain (C3-13)", () => {
	const { ca, leaf } = mintChain('Museo Internal CA', NAME);
	const stranger = mintChain('Some Other CA', 'other.example.org').ca;

	// The chains the trust tests read are real files openssl wrote into the scratch tree:
	// an empty listing would mean no fixture was minted and every verdict below vacuous.
	test('the minted chains are on disk (anti-vacuity)', () => {
		const listed = scratchFilePaths(scratch).filter((path) => path.endsWith('.pem'));
		expect(listed.length).toBeGreaterThan(3);
	});

	test('leaf + its CA, the CA in the store: trusted; not in the store: refused naming the CA', () => {
		expect(chainTrustVerdict(`${leaf}${ca}`, [`${stranger}${ca}`])).toEqual({
			problem: null,
			warning: null,
		});
		const refused = chainTrustVerdict(`${leaf}${ca}`, [stranger]).problem ?? '';
		expect(refused).toContain(
			'its chain ends at CN=Museo Internal CA, which this machine does not trust',
		);
		expect(refused).toContain(TRUST_CA_HOWTO);
	});

	test('a leaf alone, its issuer in the store: trusted (the anchor signs it)', () => {
		expect(untrustedIssuer(pemCertificates(leaf), pemCertificates(ca))).toBeNull();
		expect(untrustedIssuer(pemCertificates(leaf), pemCertificates(stranger))).toBe(
			'CN=Museo Internal CA',
		);
	});

	test('a CA NAMED like the issuer but holding another key does not vouch for it', () => {
		const impostor = mintChain('Museo Internal CA', 'x.example.org').ca;
		expect(untrustedIssuer(pemCertificates(leaf), pemCertificates(impostor))).toBe(
			'CN=Museo Internal CA',
		);
	});

	test('no system bundle at all: a warning, never a refusal', () => {
		const verdict = chainTrustVerdict(`${leaf}${ca}`, [null, null, null]);
		expect(verdict.problem).toBeNull();
		expect(verdict.warning).toContain('no system CA bundle found');
		expect(SYSTEM_CA_BUNDLES.length).toBe(3);
	});
});
