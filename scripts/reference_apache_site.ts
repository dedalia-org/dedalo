/**
 * deploy/apache.conf AND deploy/apache-backend.conf ARE THE INSTALLER'S RENDER
 * (RCY-193, 2026-12-11; owner ruling E4 the same day: every Apache instance
 * runs its own backend httpd — the host vhost proxies to it).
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
 *   bun run scripts/reference_apache_site.ts           # re-render both files
 *   bun run scripts/reference_apache_site.ts --check   # exit 1 when it is stale
 *
 * Gate: test/unit/reference_apache_site_tripwire.test.ts (byte-equal, plus the
 * red legs).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { instancePaths } from '../src/core/install/host/layout.ts';
import { apacheMediaRules, renderApacheSite } from '../src/core/install/host/web/apache.ts';
import {
	type ApacheBackend,
	BACKEND_PORT_FIRST,
	backendFiles,
	renderApacheBackend,
} from '../src/core/install/host/web/apache_backend.ts';
import { DEFAULT_BODY_CAPS } from '../src/core/install/host/web/body_limits.ts';
import { type SiteInput, siteHeader } from '../src/core/install/host/web/site.ts';
import type { InstallAnswers } from '../src/core/install/install_plan.ts';

/** The generated files: the host's site, the instance's own backend. */
export const REFERENCE_APACHE = join(import.meta.dir, '..', 'deploy', 'apache.conf');
export const REFERENCE_APACHE_BACKEND = join(
	import.meta.dir,
	'..',
	'deploy',
	'apache-backend.conf',
);

/** The reference host's backend (Debian layout; the first port of the range). */
export function referenceApacheBackend(): ApacheBackend {
	const dir = '/etc/apache2/dedalo/dedalo';
	return {
		instance: 'dedalo',
		port: BACKEND_PORT_FIRST,
		files: backendFiles(dir),
		dir,
		moduleDir: '/usr/lib/apache2/modules',
	};
}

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
			clientRoot: '/opt/dedalo/master_dedalo/client/dedalo',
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
	'# THE HOST NEVER READS THE INSTANCE’S FILES (owner ruling E4): this vhost is TLS +',
	'# the name guard + the body limits + the headers, and proxies everything to the',
	'# instance’s OWN backend httpd — deploy/apache-backend.conf, run by',
	'# deploy/systemd/dedalo-web@.service as an account whose ONLY group is the',
	'# instance’s (docs/install/reverse_proxy.md: the account, the unit, the secret).',
	'#',
	'# Modules: ssl headers http2 rewrite proxy proxy_http (a2enmod on Debian/Ubuntu).',
	'# (http2: `Protocols h2` multiplexes the 37-module client boot graph.)',
	'#',
	'# Substitutions (search for these):',
	'#   dedalo.example.org (and its RewriteCond form dedalo\\.example\\.org)   your domain',
	'#   /run/dedalo/dedalo_ts.sock         SERVER_UNIX_SOCKET',
	'#   /opt/dedalo/master_dedalo/client   the client the engine publishes',
	'#   /srv/dedalo/media                  MEDIA_PATH',
	'#',
	'',
];

/** The backend file's operator header. */
const BACKEND_HEADER = [
	'# Dédalo v7 — reference configuration of an instance’s OWN web backend (owner',
	'# ruling E4). GENERATED: do not edit — bun run scripts/reference_apache_site.ts.',
	'# Run by deploy/systemd/dedalo-web@.service (drop-in: User=dw_dedalo,',
	'# Group=<the instance group>, ExecStart=/usr/sbin/apache2 -DFOREGROUND -f',
	'# /etc/apache2/dedalo/dedalo/backend.conf — RHEL: /usr/sbin/httpd, module dir',
	'# /usr/lib64/httpd/modules, /etc/httpd/dedalo). The account dw_dedalo has the',
	'# instance group as its ONLY group. Operator guide: docs/install/reverse_proxy.md.',
	'#',
	'# Substitutions: as deploy/apache.conf, plus 648 (the 127.0.0.1 port; the host',
	'# vhost names the same one).',
	'#',
	'# TRANSPORT — A RECORDED DECISION, NOT AN OVERSIGHT: plain HTTP/1.1 on 127.0.0.1,',
	'# no TLS, no `Protocols h2`. Browsers never reach this listener: they talk to the',
	'# host vhost (deploy/apache.conf), which terminates TLS and multiplexes the boot',
	'# graph with h2. This hop is loopback, and the host reaches it through',
	'# mod_proxy_http, which speaks HTTP/1.1 to a backend — h2 here would serve no one.',
	'#',
	'# The proxy secret: one random value in two root-owned includes —',
	'#   frontend_secret.conf (0600 root:root):  RequestHeader set X-Dedalo-Backend "<64 hex>"',
	'#   backend_secret.conf  (0640 root:<group>):',
	'#     RewriteCond %{HTTP:X-Dedalo-Backend} !=<64 hex>',
	'#     RewriteRule ^ - [F,L]',
	'#',
	'# The media gate is ROOT’S OWN RENDER of the engine’s .htaccess, never the file',
	'# in MEDIA_PATH (the service user writes it). Create it, and again after every',
	'# change of the media access mode:',
	'#   install -d -o root -g root -m 0755 /etc/apache2/dedalo',
	'#   <bin>/dedalo-media-rules.sh --source /srv/dedalo/media \\',
	'#       --dest /etc/apache2/dedalo/dedalo --media-dir media --apache \\',
	'#       --reload /usr/sbin/apache2 dedalo-web@dedalo.service \\',
	'#       --config /etc/apache2/dedalo/dedalo/backend.conf',
	'# (<bin>: a root-owned copy of deploy/dedalo-media-rules.sh).',
	'',
];

/** deploy/apache.conf as it must read. */
export function referenceApacheSite(): string {
	const input = referenceApacheInput();
	const rendered = renderApacheSite(input, referenceApacheBackend())
		.split('\n')
		.slice(siteHeader(input).length);
	return `${[...HEADER, ...rendered].join('\n').replace(/\n+$/, '')}\n`;
}

/** deploy/apache-backend.conf as it must read (the installer's header lines replaced). */
export function referenceApacheBackendConf(): string {
	const input = referenceApacheInput();
	const rendered = renderApacheBackend(input, referenceApacheBackend()).split('\n');
	const body = rendered.slice(rendered.findIndex((line) => line.startsWith('ServerRoot ')));
	return `${[...BACKEND_HEADER, ...body].join('\n').replace(/\n+$/, '')}\n`;
}

/** Every generated file and its render. */
function generated(): [string, string][] {
	return [
		[REFERENCE_APACHE, referenceApacheSite()],
		[REFERENCE_APACHE_BACKEND, referenceApacheBackendConf()],
	];
}

if (import.meta.main) {
	for (const [path, want] of generated()) {
		let have: string | null = null;
		try {
			have = readFileSync(path, 'utf8');
		} catch {}
		if (have === want) continue;
		if (process.argv.includes('--check')) {
			console.error(`${path} is stale: run bun run scripts/reference_apache_site.ts`);
			process.exit(1);
		}
		writeFileSync(path, want);
		console.log(`${path} re-rendered`);
	}
}
