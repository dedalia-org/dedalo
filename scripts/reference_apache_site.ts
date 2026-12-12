/**
 * deploy/apache.conf IS THE INSTALLER'S RENDER (RCY-193, 2026-12-11).
 *
 * The reference Apache site used to be a hand-written twin of the installer's
 * renderer, and every policy fixed in one stayed open in the other (the
 * post-.htaccess re-merge, the root-owned media rules copy, the engine-served
 * page). It is now GENERATED: `src/core/install/host/web/apache.ts`
 * `renderApacheSite` over the reference host's layout (the single-instance
 * layout of a hand-written host: `MEDIA_PATH=/srv/dedalo/media`, the socket
 * `/run/dedalo/dedalo_ts.sock`, the client at `/opt/dedalo/master_dedalo/client`),
 * under this file's own operator header in place of the installer's.
 *
 *   bun run scripts/reference_apache_site.ts           # re-render deploy/apache.conf
 *   bun run scripts/reference_apache_site.ts --check   # exit 1 when it is stale
 *
 * Gate: test/unit/reference_apache_site_tripwire.test.ts (byte-equal, plus the
 * red legs).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { instancePaths } from '../src/core/install/host/layout.ts';
import { apacheMediaRules, renderApacheSite } from '../src/core/install/host/web/apache.ts';
import { DEFAULT_BODY_CAPS } from '../src/core/install/host/web/body_limits.ts';
import { type SiteInput, siteHeader } from '../src/core/install/host/web/site.ts';
import type { InstallAnswers } from '../src/core/install/install_plan.ts';

/** The generated file. */
export const REFERENCE_APACHE = join(import.meta.dir, '..', 'deploy', 'apache.conf');

/** The reference host: one instance named `dedalo`, the single-instance layout. */
export function referenceApacheInput(): SiteInput {
	const answers = {
		instance: 'dedalo',
		install_dir: '/opt/dedalo/instances/dedalo',
		service_user: 'dedalo',
		service_group: 'dedalo',
		media_path: '/srv/dedalo/media',
		unix_socket: '/run/dedalo/dedalo_ts.sock',
		backup_dir: '/var/backups/dedalo',
		backup_site_builder: false,
		server_name: 'dedalo.example.org',
		http_port: '80',
		https_port: '443',
		media_access_mode: 'publication',
		tls_mode: 'files',
		tls_extra_names: '',
	} as unknown as InstallAnswers;
	return {
		paths: {
			...instancePaths(answers, 'reference', 'dedalo'),
			clientPublish: '/opt/dedalo/master_dedalo/client',
		},
		answers,
		stamp: '# dedalo reference',
		cert: {
			fullchain: '/etc/letsencrypt/live/dedalo.example.org/fullchain.pem',
			key: '/etc/letsencrypt/live/dedalo.example.org/privkey.pem',
		},
		acme: false,
		logDir: '/var/log/apache2',
		mediaRules: apacheMediaRules('/etc/apache2/dedalo/dedalo'),
		bodyCaps: DEFAULT_BODY_CAPS,
	};
}

/** The operator header that replaces the installer's (the file's first lines). */
const HEADER = [
	'# Dédalo v7 — reference Apache configuration. GENERATED: do not edit.',
	'# bun run scripts/reference_apache_site.ts renders it from the installer’s own',
	'# renderer (src/core/install/host/web/apache.ts), so a hand-written host gets the',
	'# same site an installed one does. Operator guide: docs/install/reverse_proxy.md',
	'#',
	'# Drop this in as:',
	'#   Debian/Ubuntu : /etc/apache2/sites-available/dedalo.conf  (a2ensite dedalo)',
	'#   RHEL family   : /etc/httpd/conf.d/dedalo.conf (and /etc/httpd/dedalo for the',
	'#                   media rules copy, in place of /etc/apache2/dedalo)',
	'#',
	'# Modules: ssl headers http2 rewrite proxy proxy_http (a2enmod on Debian/Ubuntu).',
	'# (http2: `Protocols h2` multiplexes the 36-module client boot graph.)',
	'#',
	'# Substitutions (search for these):',
	'#   dedalo.example.org (and its RewriteCond form dedalo\\.example\\.org)   your domain',
	'#   /run/dedalo/dedalo_ts.sock         SERVER_UNIX_SOCKET',
	'#   /opt/dedalo/master_dedalo/client   the client the engine publishes',
	'#   /srv/dedalo/media                  MEDIA_PATH',
	'#',
	'# The media gate is ROOT’S OWN RENDER of the engine’s .htaccess, never the file',
	'# in MEDIA_PATH (the service user writes it). Create it, and again after every',
	'# change of the media access mode:',
	'#   install -d -o root -g root -m 0755 /etc/apache2/dedalo',
	'#   <bin>/dedalo-media-rules.sh --source /srv/dedalo/media \\',
	'#       --dest /etc/apache2/dedalo/dedalo --media-dir media --apache',
	'# (<bin>: a root-owned copy of deploy/dedalo-media-rules.sh).',
	'',
];

/** deploy/apache.conf as it must read. */
export function referenceApacheSite(): string {
	const input = referenceApacheInput();
	const rendered = renderApacheSite(input).split('\n').slice(siteHeader(input).length);
	return `${[...HEADER, ...rendered].join('\n').replace(/\n+$/, '')}\n`;
}

if (import.meta.main) {
	const want = referenceApacheSite();
	const have = readFileSync(REFERENCE_APACHE, 'utf8');
	if (process.argv.includes('--check')) {
		if (have !== want) {
			console.error('deploy/apache.conf is stale: run bun run scripts/reference_apache_site.ts');
			process.exit(1);
		}
	} else if (have !== want) {
		writeFileSync(REFERENCE_APACHE, want);
		console.log('deploy/apache.conf re-rendered');
	}
}
