/**
 * EVERY APACHE INSTANCE RUNS ITS OWN BACKEND httpd (owner ruling E4,
 * 2026-12-11, refined the same day; RCY-059/060/193) — the topology, its names
 * and the backend's configuration. PURE.
 *
 * WHY. The host's Apache serves every instance's media and client from disk as
 * ONE account (www-data / apache), so that account had to be in EVERY
 * instance's group: a link instance A plants in its own tree, to a file of B,
 * was refused only by SymLinksIfOwnerMatch — which Apache documents as racy (a
 * check-then-open: swap the link between the two and B's file is served under
 * A's gate). No directive closes that race; an identity does. So no
 * account reads two instances' trees:
 *
 *   HOST Apache (the system service, its own account, in NO instance group):
 *     the instance's <VirtualHost> = TLS + the name guard + the body limits +
 *     the security headers, and `ProxyPass / http://127.0.0.1:<port>/` — it
 *     never opens a file of any instance (web/apache.ts renderApacheSite);
 *   BACKEND httpd `dedalo-web@<i>` (systemd template deploy/systemd/
 *     dedalo-web@.service, run ENTIRELY as its own unprivileged account
 *     `dw_<i>` whose ONLY group is the instance's): listens on
 *     127.0.0.1:<port>, serves the media (root's copy of the media gate
 *     included) and the published client, proxies the engine's routes to the
 *     instance's socket (renderApacheBackend). A link to another instance's
 *     file is then refused by the KERNEL (dw_<i> cannot read it), whatever
 *     Apache follows. SymLinksIfOwnerMatch stays as defence in depth.
 *
 * Always — a single-instance host too (no direct topology to fall back to,
 * and none to convert to when a second instance arrives). An existing beta
 * Apache install converts through `--refresh-units`, one instance at a time,
 * never another instance's (production/web_backend.ts).
 *
 * THE LOOPBACK PORT IS NOT A DOOR (proxy secret). Any local account can
 * connect to 127.0.0.1:<port> (none can LISTEN on it — a privileged port, see
 * BACKEND_PORT_FIRST), and the backend trusts the X-Forwarded-For the
 * host's proxy writes (mod_remoteip — the engine's throttle and audit key on
 * the client address). So the host's vhost sets a per-instance random header
 * (`X-Dedalo-Backend`, from a root-only include) and the backend refuses (403)
 * every request without it, before any route; it drops the header before the
 * engine. The secret is judged only after the request line and headers are read,
 * so the read itself is bounded by mod_reqtimeout (BACKEND_READ_BOUND, RCZ-155): a slow
 * client cannot hold a worker past the module's header/body limits. The secret keeps
 * a local account from being SERVED, not from connecting.
 * The secret lives in two root-owned files: the host side 0600
 * root:root (read by the host's root parent), the backend side 0640
 * root:<instance group> (dw_<i> reads it; so can the instance's own service
 * user — its own backend, nothing new). Never in the site file (0644).
 *
 * TWO NAME-BASED VHOSTS ON THE ONE LISTENER (owner pick (a), 2026-12-13 — a
 * one-machine publication host in `shared` media mode). The host Apache reads
 * no instance file, so the PUBLICATION site's media gate (Rule B only — engineering/
 * PUBLICATION_HOST_SPEC.md §5.1) must run here too, where the files can be read:
 *   - the FIRST vhost is the default: the WORK site, everything above. An
 *     unknown Host is the work site, as before;
 *   - the second answers only `PUBLICATION_MEDIA_HOST`, a reserved name the
 *     publication vhost SETS on its media proxy (a client cannot choose it).
 *     It needs no secret — it serves published media alone, which is public —
 *     and includes nothing but the publication agent's pushed media include
 *     (`publicationRules`, absent until the first push: then nothing is served).
 *     A work-site client forging that Host only LOWERS itself to Rule B.
 * The work media <Directory> lives INSIDE the work vhost: a main-server
 * <Directory> merges into every vhost (mod_headers appends, mod_rewrite's
 * per-directory rules are replaced) — two profiles never merge.
 *
 * THE CLIENT ADDRESS: the host drops the client's own X-Forwarded-For (`early`)
 * and its proxy writes the peer address; the backend's mod_remoteip takes that
 * one entry from 127.0.0.1 and passes the engine exactly the client's address
 * (TRUSTED_PROXY_HOPS stays 1, as behind nginx). Without the drop, a client on
 * the loopback could forge its address: 127.0.0.1 is trusted to present the
 * entry before it.
 */

import type { InstallAnswers } from '../../install_plan.ts';
import { hostRefuse } from '../refuse.ts';
import { APACHE_EMPTY_ROOT, apacheBackendRoutes } from './apache.ts';
import type { SiteInput } from './site.ts';

/**
 * The ports a backend may take (127.0.0.1 only; allocated lowest free —
 * allocateBackendPort). PRIVILEGED (below 1024; review E4 #1): while a backend
 * is down — a restart, a crash, a stop — any local account could bind an
 * unprivileged 127.0.0.1 port in its place and read every request the host's
 * proxy sends it: the proxy secret, the users' credentials and cookies. Below
 * the kernel's `net.ipv4.ip_unprivileged_port_start` only root (or a process
 * holding CAP_NET_BIND_SERVICE — the unit grants the backend that one
 * capability, nothing else) may bind, so a squatter cannot take its place
 * (host_preflight refuses a host whose limit is at or below the port —
 * privilegedPortProblem). The run is 648–704: the longest one in which the
 * SELinux targeted policy (corenetwork) defines no port of its own, so the
 * installer's `semanage port -a -t dedalo_web_port_t` relabels nobody's port.
 */
export const BACKEND_PORT_FIRST = 648;
export const BACKEND_PORT_LAST = 704;

/** Where the kernel says from which port an unprivileged account may bind. */
export const UNPRIVILEGED_PORT_START_PATH = '/proc/sys/net/ipv4/ip_unprivileged_port_start';

/**
 * Why `port` is not a door only the backend can open, or null: the kernel's
 * unprivileged limit (null: unreadable) must lie ABOVE it.
 */
export function privilegedPortProblem(start: number | null, port: number): string | null {
	if (start !== null && start > port) return null;
	const measured =
		start === null
			? `${UNPRIVILEGED_PORT_START_PATH} is unreadable`
			: `net.ipv4.ip_unprivileged_port_start is ${start}`;
	return `${measured}: any local account could bind 127.0.0.1:${port}, the instance's web backend port, while the backend is down and read what the site sends it (the proxy secret, sign-ins) — set it above ${BACKEND_PORT_LAST} (the default is 1024: sysctl -w net.ipv4.ip_unprivileged_port_start=1024, and in /etc/sysctl.d/), then run it again`;
}

/** The kernel's unprivileged-port limit as `text` (the /proc file) says, or null. */
export function parseUnprivilegedPortStart(text: string | null): number | null {
	const value = text?.trim() ?? '';
	return /^\d+$/.test(value) ? Number(value) : null;
}

/** The header the host's vhost sets and the backend requires. */
export const BACKEND_SECRET_HEADER = 'X-Dedalo-Backend';

/** The secret's shape: 64 hex digits (32 random bytes). */
export const BACKEND_SECRET_PATTERN = /^[0-9a-f]{64}$/;

/**
 * The backend's account: `dw_<i>` ("Dédalo web"). An instance name is at most 28
 * characters (INSTANCE_PATTERN), so this is at most 31 — under Linux's 32.
 */
export function backendUser(instance: string): string {
	return `dw_${instance}`;
}

/** The backend's unit (deploy/systemd/dedalo-web@.service). */
export function backendUnit(instance: string): string {
	return `dedalo-web@${instance}.service`;
}

/** The backend's runtime dir (the unit's RuntimeDirectory=dedalo-web-%i: pid, mutex). */
export function backendRuntimeDir(instance: string): string {
	return `/run/dedalo-web-${instance}`;
}

/** The backend's files, all root-owned in the instance's rules dir (os row rulesDir). */
export interface BackendFiles {
	/** The backend's whole configuration (0644 root — no secret in it). */
	readonly conf: string;
	/**
	 * The publication agent's directory on a one-machine publication host in `shared` mode:
	 * made by that host's provisioner (the agent's account, the instance group, setgid 2750),
	 * never by this installer. Absent on every other host.
	 */
	readonly publicationDir: string;
	/** The agent's pushed media include there (its RULES_FILE_PREFIX + `.apache.conf`). */
	readonly publicationRules: string;
	/** The backend-side secret check (0640 root:<instance group>). */
	readonly backendSecret: string;
	/** The host-side secret header (0600 root:root). */
	readonly frontendSecret: string;
}

export function backendFiles(rulesDir: string): BackendFiles {
	return {
		conf: `${rulesDir}/backend.conf`,
		publicationDir: `${rulesDir}/publication`,
		publicationRules: `${rulesDir}/publication/${PUBLICATION_RULES_FILE}`,
		backendSecret: `${rulesDir}/backend_secret.conf`,
		frontendSecret: `${rulesDir}/frontend_secret.conf`,
	};
}

/** What both renders need of the backend. */
export interface ApacheBackend {
	readonly instance: string;
	readonly port: number;
	readonly files: BackendFiles;
	/** The root-owned rules dir (the backend's ServerRoot). */
	readonly dir: string;
	/** Where the row's Apache modules live (os row web.apache.backend.moduleDir). */
	readonly moduleDir: string;
}

/**
 * The modules the backend loads (each guarded: a module the distribution builds
 * in — Debian's unixd, log_config — is not loaded twice). Its configuration is
 * its own: nothing of the host's (envvars, conf.modules.d, mods-enabled) is read.
 */
export const BACKEND_MODULES: readonly string[] = Object.freeze([
	'mpm_event',
	'unixd',
	'authz_core',
	'alias',
	'mime',
	'rewrite',
	'headers',
	// the media rules' addon grammar names it (`SetEnvIf … DEDALO_*`, media_protection.md's
	// CORS shape) — without it an <IfModule mod_setenvif.c> block is silently skipped
	// (review E4 #6; gate: every module the grammar names is loaded here)
	'setenvif',
	// DirectorySlash: a client directory requested without its slash is redirected
	'dir',
	'remoteip',
	'proxy',
	'proxy_http',
	// RCZ-155: the request-read bound. Any local account can connect to the loopback port,
	// and the proxy secret is judged only once the request line and headers are read; without
	// this module a worker waits `Timeout` (300 s) per read, so a few hundred slow
	// connections hold every worker — and then the host Apache's workers that proxy here.
	// Its limits are RENDERED (BACKEND_READ_BOUND), never left implicit — owner ruling
	// 2026-12-18: the module defaults, visible in the file and gated.
	'reqtimeout',
]);

/**
 * RCZ-155 owner ruling (2026-12-18): mod_reqtimeout's limits, written out — the request line
 * and headers within 20 s, extended to 40 s while the client sends at least 500 B/s; the body
 * within 20 s, extended at the same rate. They are the module's own defaults (the bound the
 * distributions give the host Apache), rendered so an operator reads them in the file and the
 * render tripwire pins them. `Timeout 300` stays for everything after the read (long uploads,
 * exports — the host's proxy waits as long, see web/apache.ts); MaxRequestWorkers is the MPM's
 * default, deliberately not rendered.
 */
export const BACKEND_READ_BOUND = 'RequestReadTimeout header=20-40,MinRate=500 body=20,MinRate=500';

/** The host-side include: the header the host's vhost sends the backend. */
export function renderFrontendSecret(secret: string): string {
	assertSecret(secret);
	return [
		"# The proxy secret of this instance's backend (web/apache_backend.ts) — root only.",
		`RequestHeader set ${BACKEND_SECRET_HEADER} "${secret}"`,
		'',
	].join('\n');
}

/**
 * The Host the one-machine publication vhost sets on its media proxy (RFC 2606 `.invalid`: never a
 * real site's). It selects the backend's publication vhost — Rule B, no secret.
 */
export const PUBLICATION_MEDIA_HOST = 'publication-media.dedalo.invalid';

/**
 * The publication agent's media include file name (publication/host_agent src/rules/apply.ts
 * RULES_FILE_PREFIX + `.apache.conf`; a gate holds the two equal).
 */
export const PUBLICATION_RULES_FILE = 'dedalo_media_publication.apache.conf';

/** The backend-side include: refuse (403) any request without the host's header. */
export function renderBackendSecret(secret: string): string {
	assertSecret(secret);
	return [
		"# The proxy secret (web/apache_backend.ts): only the host's vhost reaches this backend.",
		`RewriteCond %{HTTP:${BACKEND_SECRET_HEADER}} !=${secret}`,
		'RewriteRule ^ - [F,L]',
		'',
	].join('\n');
}

/** The secret a host-side include carries (null: absent or not one). */
export function secretOf(frontend: string | null): string | null {
	const found = /^RequestHeader set X-Dedalo-Backend "([0-9a-f]{64})"$/m.exec(frontend ?? '');
	return found?.[1] ?? null;
}

/** A secret that is not 64 hex digits is refused (typed; never echoing the value). */
function assertSecret(secret: string): void {
	if (!BACKEND_SECRET_PATTERN.test(secret)) {
		hostRefuse('install.invalid_input', "the backend's proxy secret is not 64 hex digits");
	}
}

/** The module lines (guarded). */
function moduleLines(moduleDir: string): string[] {
	return BACKEND_MODULES.map(
		(name) =>
			`<IfModule !${name}_module>\n\tLoadModule ${name}_module ${moduleDir}/mod_${name}.so\n</IfModule>`,
	);
}

/** The public origin the backend writes in a self-referential URL (the host's TLS name and port). */
function publicServerName(answers: InstallAnswers): string {
	return `https://${answers.server_name}:${answers.https_port}`;
}

/** The backend's whole configuration (run as `httpd -f <conf> -DFOREGROUND`, unprivileged). */
export function renderApacheBackend(input: SiteInput, backend: ApacheBackend): string {
	const runtime = backendRuntimeDir(backend.instance);
	return [
		input.stamp,
		`# Dédalo instance ${backend.instance} — ITS OWN WEB BACKEND (dedalo-web@${backend.instance},`,
		`# account ${backendUser(backend.instance)}, group ${input.paths.group} only — owner ruling E4).`,
		'# WRITTEN BY THE INSTALLER (scripts/install.ts, production route; --refresh-units) or by',
		'# docs/install/manual_install.md, which renders the same bytes. The host Apache proxies',
		"# this instance's site here and never reads its files (web/apache_backend.ts).",
		'',
		`ServerRoot ${backend.dir}`,
		`DefaultRuntimeDir ${runtime}`,
		`PidFile ${runtime}/httpd.pid`,
		`Mutex file:${runtime} default`,
		`Listen 127.0.0.1:${backend.port}`,
		...moduleLines(backend.moduleDir),
		'',
		`ServerName ${publicServerName(input.answers)}`,
		'UseCanonicalName Off',
		'ServerTokens Prod',
		'ServerSignature Off',
		'TraceEnable Off',
		'Timeout 300',
		BACKEND_READ_BOUND,
		'TypesConfig /etc/mime.types',
		'# The journal (journalctl -u dedalo-web@<i>): no log file this account must own.',
		'ErrorLog syslog:daemon',
		'LogLevel warn',
		"# The client address the host's proxy wrote (it alone reaches this port: the secret below).",
		// INTERNAL proxy, not trusted: a TrustedProxy's private/loopback entry is ignored as
		// "nonsensical" — every intranet client would reach the engine as 127.0.0.1.
		'RemoteIPHeader X-Forwarded-For',
		'RemoteIPInternalProxy 127.0.0.1',
		// Nothing outside the two trees is served; a link ABOVE them (/srv -> /data/srv) is
		// the operator's layout and is followed, as the distribution's own <Directory />
		// does — inside the trees their own blocks allow only owner-matched links.
		'<Directory />',
		'\tOptions FollowSymLinks',
		'\tAllowOverride None',
		'\tRequire all denied',
		'</Directory>',
		'',
		'# THE WORK SITE — the first vhost is the default: every Host but the one below.',
		`<VirtualHost 127.0.0.1:${backend.port}>`,
		`\tDocumentRoot ${APACHE_EMPTY_ROOT}`,
		'\tRewriteEngine On',
		`\tInclude ${backend.files.backendSecret}`,
		`\tRequestHeader unset ${BACKEND_SECRET_HEADER}`,
		...apacheBackendRoutes(input),
		'</VirtualHost>',
		'',
		...publicationVhost(input, backend),
		'',
	].join('\n');
}

/**
 * The publication media vhost: only the Host the one-machine publication vhost sets; no secret
 * (published media alone); the agent's pushed include or nothing; every other path 404.
 */
function publicationVhost(input: SiteInput, backend: ApacheBackend): string[] {
	return [
		"# THE PUBLICATION SITE'S MEDIA (a one-machine publication host, `shared` mode): only the",
		"# reserved Host its vhost sets; Rule B alone, from the publication agent's pushed include —",
		'# absent until the first push, and then nothing is served. No secret: published media only.',
		`<VirtualHost 127.0.0.1:${backend.port}>`,
		`\tServerName ${PUBLICATION_MEDIA_HOST}`,
		`\tDocumentRoot ${APACHE_EMPTY_ROOT}`,
		`\tRequestHeader unset ${BACKEND_SECRET_HEADER}`,
		`\tRedirectMatch 404 "^(?!/dedalo/${input.paths.mediaDir}/)"`,
		`\tIncludeOptional ${backend.files.publicationRules}`,
		'</VirtualHost>',
	];
}

/**
 * The backend unit's drop-in: its account, and the row's httpd on this configuration —
 * TESTED BY THE UNIT ITSELF before every start (RCZ-037): `ExecStartPre=<httpd> -t -f
 * <conf>` runs after systemd made the RuntimeDirectory the configuration names
 * (`DefaultRuntimeDir`, which httpd judges at parse time: a test run before the unit
 * ever started — a fresh install, a conversion, a stopped backend — fails on the absent
 * directory, never on the configuration), as dw_<i> inside the unit's own sandbox: what
 * it passes is exactly what the start then reads. A failed test fails the start
 * (`systemctl restart` exits non-zero). A root-side test is run only while the unit runs
 * (its directory exists), before a graceful reload (backend_refresh.ts startBackend).
 */
export function renderBackendDropin(
	stamp: string,
	backend: ApacheBackend,
	group: string,
	httpd: string,
): string {
	return [
		stamp,
		'[Service]',
		`User=${backendUser(backend.instance)}`,
		`Group=${group}`,
		`ExecStartPre=${httpd} -t -f ${backend.files.conf}`,
		'ExecStart=',
		`ExecStart=${httpd} -DFOREGROUND -f ${backend.files.conf}`,
		// its capability binds ITS port and no other (review E4 #1): never the host's
		// 80/443 while the host's Apache restarts, whatever its configuration says — where
		// systemd has its BPF framework (not RHEL 9 nor Ubuntu 24.04, which ignore both
		// lines: there the configuration's one Listen is what keeps it to its port)
		'SocketBindDeny=any',
		`SocketBindAllow=tcp:${backend.port}`,
		'',
	].join('\n');
}

/**
 * The lowest port of the range that nothing listens on (`listening`: the
 * host's TCP listeners, any address) and no other instance holds (`taken`).
 * null: the range is full.
 */
export function allocateBackendPort(
	listening: readonly string[],
	taken: readonly number[],
): number | null {
	const busy = new Set([...listening.map(Number), ...taken]);
	for (let port = BACKEND_PORT_FIRST; port <= BACKEND_PORT_LAST; port++)
		if (!busy.has(port)) return port;
	return null;
}
