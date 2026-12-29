/**
 * THE APACHE SITE FILE OF ONE INSTANCE (terminal installer phase 4,
 * 2026-10-12) — one file holding this instance's two <VirtualHost>s:
 * Debian `/etc/apache2/sites-available/dedalo-<i>.conf` (enabled with
 * `a2ensite dedalo-<i>` — our site only), EL `/etc/httpd/conf.d/dedalo-<i>.conf`.
 *
 * THE HOST NEVER OPENS AN INSTANCE'S FILE (owner ruling E4, 2026-12-11): the
 * https vhost is TLS + THE NAME GUARD (nameGuard: any Host but the site's own
 * is refused with 421; campaign 3 C3-30) + the body limits + the security
 * headers, and proxies EVERYTHING to the instance's own backend httpd
 * (`dedalo-web@<i>` on 127.0.0.1:<port>, its own account — web/apache_backend.ts),
 * sending the per-instance proxy secret from a root-only include. The host's
 * Apache account is therefore in no instance's group.
 *
 * THE BACKEND serves what this file used to (apacheBackendRoutes, rendered into
 * the backend's configuration): ProxyPass of the engine's routes before the
 * aliases, `Alias /dedalo/media` before `Alias /dedalo`, an EMPTY DocumentRoot
 * (L89), a CSP-free client Directory.
 *
 * THE MEDIA GATE IS ROOT'S COPY (owner ruling RCX-245, 2026-12-10): the media
 * <Directory> has `AllowOverride None` and INCLUDES the root-owned render of the
 * engine's .htaccess (/etc/<apache>/dedalo/<i>/media_protection.conf, made by
 * deploy/dedalo-media-rules.sh --apache — byte-equal to this release's
 * generator, addons a closed grammar). The instance user writes the .htaccess
 * in MEDIA_PATH, so reading it let a compromised instance switch on
 * `SetHandler server-status` (every vhost's live requests) or CGI. Always
 * included, whatever the mode (RCY-058): with the gate off it is the OFF render.
 *
 * THE APP PAGE IS THE ENGINE'S (RCY-057): HTML documents and directory URLs
 * under /dedalo/ are proxied (ProxyPassMatch before `ProxyPass /dedalo !`), so
 * the engine's own Content-Security-Policy reaches the browser
 * (web/site.ts enginePagePattern — the one pattern).
 *
 * MODULES ARE THE SYSADMIN'S (owner): ssl, headers, http2, rewrite, proxy and
 * proxy_http are CHECKED on the host (`-M` through the row's query binary —
 * EL: httpd) and the exact enabling command TOLD; the installer never enables
 * one (REQUIRED_APACHE_MODULES, the host steps). The backend loads its own
 * (apache_backend.ts BACKEND_MODULES) from the distribution's module dir.
 *
 * PURE.
 */

import type { ApacheBackend } from './apache_backend.ts';
import { apacheBodyLimitLines, proxyBodyLimits } from './body_limits.ts';
import {
	ENGINE_PREFIXES,
	enginePagePattern,
	httpsOrigin,
	type MediaRules,
	PROXY_SITE_HEADERS,
	type SiteInput,
	siteHeader,
	siteNames,
} from './site.ts';

/** The modules the vhost needs (checked, told — never enabled by the installer). */
export const REQUIRED_APACHE_MODULES: readonly string[] = Object.freeze([
	'ssl',
	'headers',
	'http2',
	'rewrite',
	'proxy',
	'proxy_http',
]);

/** The shared EMPTY DocumentRoot (nothing is ever served from it). */
export const APACHE_EMPTY_ROOT = '/var/www/empty';

/** `unix:<socket>|http://localhost<path>` — this instance's socket. */
function backend(input: SiteInput, path: string): string {
	return `unix:${input.paths.socket}|http://localhost${path}`;
}

/**
 * THE NAME GUARD (campaign 3 C3-30): Apache answers a name no vhost declares
 * with the FIRST vhost loaded for that port — on a host whose only sites are
 * instances, an instance (`https://<any other name of this host>/` served
 * museo). Each vhost therefore refuses any Host but its own with 421
 * Misdirected Request before anything is served or proxied. (nginx gets the
 * host-wide catch-all site instead — web/catch_all.ts: it needs no
 * certificate there, while an Apache catch-all on 443 would; Apache gets one
 * only while an instance claims an IPv4 address, with that instance's.)
 */
function nameGuard(names: readonly string[], port: string): string[] {
	const escaped = names.map((name) => name.replace(/[.^$*+?()[\]{}|\\]/g, '\\$&'));
	// One name: the guard as it always was; several (a local CA's extra addresses): any of them.
	const pattern = escaped.length === 1 ? escaped[0] : `(${escaped.join('|')})`;
	return [
		"\t# Only this site's own name: any other Host is refused (421), never served.",
		`\tRewriteCond %{HTTP_HOST} !^${pattern}(:${port})?$ [NC]`,
		'\tRewriteRule ^ - [R=421,L]',
	];
}

/** The local CA's extra addresses as a ServerAlias (none on every other mode). */
function serverAlias(input: SiteInput): string[] {
	const extra = siteNames(input.answers).slice(1);
	return extra.length === 0 ? [] : [`\tServerAlias ${extra.join(' ')}`];
}

/** The plain-HTTP vhost: the name guard, the challenge root (Let's Encrypt) and the redirect. */
function httpVhost(input: SiteInput): string[] {
	const { answers, paths } = input;
	const acme = input.acme
		? [
				`\tAlias /.well-known/acme-challenge/ ${paths.acmeDir}/.well-known/acme-challenge/`,
				`\t<Directory ${paths.acmeDir}>`,
				'\t\tRequire all granted',
				'\t</Directory>',
			]
		: [];
	const challenge = input.acme
		? ['\tRewriteCond %{REQUEST_URI} !^/\\.well-known/acme-challenge/']
		: [];
	return [
		`<VirtualHost *:${answers.http_port}>`,
		`\tServerName ${answers.server_name}`,
		...serverAlias(input),
		`\tDocumentRoot ${APACHE_EMPTY_ROOT}`,
		...acme,
		'\tRewriteEngine On',
		...nameGuard(siteNames(answers), answers.http_port),
		...challenge,
		// The requested name WITHOUT the port the Host header may carry (RDA-297): the guard
		// above let only this site's own names through, and none holds a colon.
		'\tRewriteCond %{HTTP_HOST} ^([^:]+)',
		`\tRewriteRule ^ https://%1${httpsOrigin(answers)}%{REQUEST_URI} [R=301,L]`,
		'</VirtualHost>',
		'',
	];
}

/** The ProxyPass lines (the engine's routes) — before every Alias. */
function proxyLines(input: SiteInput): string[] {
	const paths = ['/health', '/api/v1/', '/dedalo/core/api/', ...ENGINE_PREFIXES];
	return [
		'\tProxyPreserveHost On',
		'\tProxyTimeout 300',
		...[...paths, '/dedalo/core/component_text_area/tag/', '/dedalo/export/artifact/'].map(
			(path) => `\tProxyPass ${path} ${backend(input, path)}`,
		),
		`\tProxyPassReverse /health ${backend(input, '/health')}`,
		`\tProxyPass /dedalo/${input.paths.mediaDir} !`,
		'\t# The app page and every HTML document: the engine (its Content-Security-Policy — RCY-057).',
		`\tProxyPassMatch "${enginePagePattern(input.paths.mediaDir).replace(/^\^(.*)\$$/, '^($1)$')}" "${backend(input, '$1')}"`,
		'\tProxyPass /dedalo !',
		'\tRedirectMatch 302 "^/dedalo/?$" /dedalo/core/page/',
		'\tRedirectMatch 302 "^/dedalo/core/?$" /dedalo/core/page/',
		'\tRedirectMatch 302 "^/$" /dedalo/core/page/',
	];
}

/**
 * THE SYMLINK POLICY (RCX-085) of every directory the BACKEND serves — defence
 * in depth since E4: the backend's account (dw_<i>) reads only its own
 * instance's group, so a link to ANOTHER instance's file is refused by the
 * kernel; this policy still keeps a link the instance user plants to a file it
 * does not own (root's, its TLS key) from being served, and Apache documents it
 * as racy — which is why the identity, not the directive, is the boundary
 * (RCY-059). Apache's default (`<Directory />` usually FollowSymLinks) and a
 * relative `Options -Indexes` keep following links. SymLinksIfOwnerMatch follows a link
 * only when it and its target have one owner — the engine's client release link
 * still resolves, and mod_rewrite's per-directory rules (the included media
 * rules) keep the symlink option they require. No served directory reads an
 * .htaccess (AllowOverride None), so the instance cannot switch FollowSymLinks
 * back on. Gate: test/unit/web_symlink_plant_drill.test.ts (a real Apache).
 */
export const APACHE_SYMLINK_OPTIONS = '-FollowSymLinks +SymLinksIfOwnerMatch';

/** The root-owned directory of an instance's media-rule copy (os_support rulesDir). */
export function apacheMediaRules(rulesDir: string): MediaRules {
	return {
		server: `${rulesDir}/media_protection.conf`,
		map: null,
		note: [
			"The media gate: root's own render of the engine's .htaccess (deploy/dedalo-media-rules.sh",
			"--apache — RCX-245). The instance's own .htaccess is never read (AllowOverride None);",
			'always included — with the gate off it is the OFF render (RCY-058).',
		],
	};
}

/** The media directory: root's rendered copy of the gate, included (never an override); or open. */
function mediaLines(input: SiteInput): string[] {
	const media = input.paths.media;
	const rules = input.mediaRules;
	const gate =
		rules === null
			? ['\t\t# MEDIA ACCESS CONTROL IS OFF (media_access_mode false): every media file is public.']
			: [...rules.note.map((line) => `\t\t# ${line}`), `\t\tInclude ${rules.server}`];
	return [
		`\tAlias /dedalo/${input.paths.mediaDir} ${media}`,
		`\t<Directory ${media}>`,
		'\t\tAllowOverride None',
		`\t\tOptions -Indexes -ExecCGI ${APACHE_SYMLINK_OPTIONS}`,
		'\t\tRequire all granted',
		...gate,
		'\t</Directory>',
	];
}

/** The client tree (layout.ts clientRoot: the engine's published copy, or the code's own). */
function clientLines(input: SiteInput): string[] {
	const client = input.paths.clientRoot;
	return [
		`\tAlias /dedalo ${client}`,
		`\t<Directory ${client}>`,
		`\t\tOptions -Indexes ${APACHE_SYMLINK_OPTIONS}`,
		'\t\tAllowOverride None',
		'\t\tRequire all granted',
		'\t\tHeader set Cache-Control "no-cache"',
		'\t</Directory>',
	];
}

/**
 * What the BACKEND serves (web/apache_backend.ts renderApacheBackend): the
 * engine's routes, the media (root's copy of the gate) and the client tree —
 * vhost-indented lines.
 */
export function apacheBackendRoutes(input: SiteInput): string[] {
	return [...proxyLines(input), ...mediaLines(input), ...clientLines(input)];
}

/** The host vhost's proxy to the instance's backend (every path; the secret from a root-only include). */
function backendProxyLines(backend: ApacheBackend): string[] {
	const origin = `http://127.0.0.1:${backend.port}/`;
	return [
		`\t# THIS INSTANCE'S OWN BACKEND (dedalo-web@${backend.instance} — owner ruling E4): the host`,
		'\t# never reads its files; the include carries the proxy secret (root only).',
		`\tInclude ${backend.files.frontendSecret}`,
		"\t# The client's own X-Forwarded-For is dropped: the backend trusts this hop's",
		'\t# (mod_remoteip), so a forged list from a client on the loopback would be believed.',
		'\tRequestHeader unset X-Forwarded-For early',
		'\tProxyPreserveHost On',
		// RCZ-155 owner ruling (2026-12-18): a backend that is down fails in 5 s, not after the
		// whole wait; an answer is waited for as long as the backend's own `Timeout 300`
		// (long uploads, exports). On the worker, so the one proxy carries its own bounds.
		`\tProxyPass / ${origin} connectiontimeout=5 timeout=300`,
		`\tProxyPassReverse / ${origin}`,
	];
}

/** The https vhost (stage 2): TLS, the name guard, the body limits, the headers — and the backend. */
function httpsVhost(
	input: SiteInput,
	cert: { fullchain: string; key: string },
	backend: ApacheBackend,
): string[] {
	const { answers, paths } = input;
	return [
		`<VirtualHost *:${answers.https_port}>`,
		`\tServerName ${answers.server_name}`,
		...serverAlias(input),
		'\tProtocols h2 http/1.1',
		'\tSSLEngine on',
		`\tSSLCertificateFile    ${cert.fullchain}`,
		`\tSSLCertificateKeyFile ${cert.key}`,
		'\tSSLProtocol -all +TLSv1.2 +TLSv1.3',
		`\tDocumentRoot ${APACHE_EMPTY_ROOT}`,
		`\tErrorLog ${input.logDir}/dedalo-${paths.instance}.error.log`,
		`\tCustomLog ${input.logDir}/dedalo-${paths.instance}.access.log combined`,
		'\tRewriteEngine On',
		...nameGuard(siteNames(answers), answers.https_port),
		...apacheBodyLimitLines('\t', proxyBodyLimits(input.bodyCaps)),
		...backendProxyLines(backend),
		...PROXY_SITE_HEADERS.map(([name, value]) => `\tHeader always set ${name} "${value}"`),
		'</VirtualHost>',
		'',
	];
}

/** The whole site file (stage 1 without a certificate: the HTTP vhost only). */
export function renderApacheSite(input: SiteInput, backend: ApacheBackend): string {
	return [
		...siteHeader(input),
		...(input.answers.https_port === '443' && input.answers.http_port === '80'
			? []
			: [
					`# Listen ${input.answers.http_port} / ${input.answers.https_port}: non-standard ports need a Listen line in the global configuration (told by the installer, never edited).`,
				]),
		...httpVhost(input),
		...(input.cert === null ? [] : httpsVhost(input, input.cert, backend)),
	].join('\n');
}

/** The modules `-M` does not list, of the required ones. */
export function missingApacheModules(loaded: readonly string[]): string[] {
	return REQUIRED_APACHE_MODULES.filter((module) => !loaded.includes(module));
}

/**
 * The exact command that enables `missing` (told — the installer never runs
 * it). RESTART, as a2enmod itself advises: loading a module is a process
 * change, and a reload also applies every other pending configuration change.
 */
export function apacheModuleCommand(missing: readonly string[], debianLayout: boolean): string {
	return debianLayout
		? `a2enmod ${missing.join(' ')} && systemctl restart apache2`
		: `install the packages / LoadModule lines for: ${missing.join(', ')} (conf.modules.d), then systemctl restart httpd`;
}
