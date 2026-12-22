/**
 * deploy/nginx.docker.conf IS THE INSTALLER'S RENDER (P3-19, 2026-12-20).
 *
 * docker-compose.yml's DEFAULT proxy configuration used to be deploy/nginx.conf —
 * the reference for a HOST nginx, whose media gate includes root's copies under
 * /etc/nginx/dedalo/…, a directory no service of the stack mounts. A bare
 * `docker compose up -d` therefore started an nginx that could not load its own
 * configuration. The default is now this file: `src/core/install/host/stack/files.ts`
 * `renderDockerSite` — the renderer the installer writes
 * deploy/nginx.docker.generated.conf with — over a reference answer set (the
 * institution's own certificate, `tls_mode: files`, published by
 * deploy/dedalo-tls-rotate.sh into deploy/certs/served, mounted at /etc/dedalo/certs;
 * the media gate the engine writes into the mounted media volume), under this file's
 * own operator header in place of the installer's.
 *
 *   bun run scripts/reference_docker_site.ts           # re-render
 *   bun run scripts/reference_docker_site.ts --check   # exit 1 when it is stale
 *
 * Gate: test/unit/reference_docker_site_tripwire.test.ts (byte-equal, every include
 * resolves inside a mount of the stack, planted reds).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { instancePaths } from '../src/core/install/host/layout.ts';
import { renderDockerSite } from '../src/core/install/host/stack/files.ts';
import type { InstallAnswers } from '../src/core/install/install_plan.ts';

/** The generated file (docker-compose.yml's DEDALO_NGINX_CONF default). */
export const REFERENCE_DOCKER_SITE = join(import.meta.dir, '..', 'deploy', 'nginx.docker.conf');

/** The reference stack: the docker route, the institution's own certificate. */
export function referenceDockerAnswers(): InstallAnswers {
	return {
		route: 'docker',
		instance: 'dedalo',
		install_dir: '/opt/dedalo/master_dedalo',
		service_user: 'dedalo',
		service_group: 'dedalo',
		media_path: '/srv/dedalo/media',
		unix_socket: '/run/dedalo/dedalo_ts.sock',
		backup_dir: '/backups',
		backup_site_builder: false,
		server_name: 'dedalo.example.org',
		http_port: '80',
		https_port: '443',
		media_access_mode: 'publication',
		tls_mode: 'files',
		tls_extra_names: '',
	} as unknown as InstallAnswers;
}

/** The operator header that replaces the installer's. */
const HEADER = [
	'# Dédalo v7 — reference nginx site of the FULL docker stack. GENERATED: do not edit.',
	'# bun run scripts/reference_docker_site.ts renders it from the installer’s own renderer',
	'# (src/core/install/host/stack/files.ts renderDockerSite) — the site the installer',
	'# (docker route) writes as deploy/nginx.docker.generated.conf, over a reference answer',
	'# set. docker-compose.yml mounts it by default (DEDALO_NGINX_CONF); the installer points',
	'# that variable at its own render. Operator guide: docs/install/docker.md.',
	'#',
	'# Everything it reads is mounted by docker-compose.yml:',
	'#   /etc/dedalo/certs/{fullchain,privkey}.pem  deploy/certs/served — the pair',
	'#       deploy/dedalo-tls-rotate.sh publishes (`--mode existing --cert … --key …`, or',
	'#       `--mode local-ca --host <name>`); never copy files in by hand',
	'#   /etc/nginx/dedalo/docker/media_protection*.conf  the media gate, validated and',
	'#       rendered by deploy/dedalo-media-rules.sh into the nginx-only nginx_rules volume',
	'#   /run/dedalo/dedalo_ts.sock  the engine (socket volume)',
	'#',
	'# Substitution: dedalo.example.org — your domain (server_name).',
];

/** deploy/nginx.docker.conf as it must read. */
export function referenceDockerSite(): string {
	const answers = referenceDockerAnswers();
	const site = renderDockerSite(
		answers,
		instancePaths(answers, 'reference'),
		'# dedalo reference',
		HEADER,
	);
	return `${site.replace(/\n+$/, '')}\n`;
}

if (import.meta.main) {
	// `--out <path>`: another target (the tripwire drives `--check` on a scratch copy).
	const at = process.argv.indexOf('--out');
	const target = at === -1 ? REFERENCE_DOCKER_SITE : (process.argv[at + 1] ?? '');
	if (target === '') {
		console.error('--out needs a path');
		process.exit(2);
	}
	const want = referenceDockerSite();
	let have: string | null = null;
	try {
		have = readFileSync(target, 'utf8');
	} catch {}
	if (have !== want) {
		if (process.argv.includes('--check')) {
			console.error(`${target} is stale: run bun run scripts/reference_docker_site.ts`);
			process.exit(1);
		}
		writeFileSync(target, want);
		console.log(`${target} re-rendered`);
	}
}
