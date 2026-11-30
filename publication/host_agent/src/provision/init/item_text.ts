/**
 * THE WORDS EVERY INIT QUESTION SHARES (clarity plan §3.2, P2) — one place, so compare.ts, draft.ts
 * and pair.ts cannot each invent a different sentence for the same answer:
 *   - the "by hand" and "leave it" options, each with what choosing it does;
 *   - WHY: why each item matters at all, by item id. A decision's `facts` say what is wrong on
 *     THIS host; its `why` says why the operator should care, and that does not change with the
 *     host. compare.ts item() reads it when the call site states none, and throws when an id that
 *     became a decision has no entry (item_rules.ts assertExplained).
 *
 * Written for an administrator who knows the server and nothing of this program: no item id, no
 * option code, no plan or spec reference (tests/init_jargon_tripwire.test.ts holds the closed list).
 *
 * PURE, ZERO-DEPENDENCY.
 */
import type { ItemOption } from './types';

/* ── the shared options ───────────────────────────────────────────────────────────── */

export const BY_HAND_LABEL = "I'll do it by hand";

/** "By hand" beside an option init could take: the rest of the run goes on. */
export const BY_HAND: ItemOption = Object.freeze({
	id: 'manual',
	label: BY_HAND_LABEL,
	resolves: 'manual',
	effect:
		'init does not do this one and shows you the commands. It goes on with everything that does not depend on it; do it, then run init again to finish',
});

/** "By hand" as the ONLY answer to something that stops the run: init cannot do it. */
export const BY_HAND_ONLY_STOP: ItemOption = Object.freeze({
	id: 'manual',
	label: BY_HAND_LABEL,
	resolves: 'manual',
	effect:
		'init cannot do this for you, and changes nothing on this server until it is done. Do it (the commands are shown), then run init again',
});

/** "By hand" as the only answer to something the rest of the run does not wait for. */
export const BY_HAND_ONLY: ItemOption = Object.freeze({
	id: 'manual',
	label: BY_HAND_LABEL,
	resolves: 'manual',
	effect:
		'init cannot do this for you. It finishes everything else and shows the commands again at the end',
});

/** "Leave it": only ever beside an OPTIONAL item (item_rules.ts assertNoSkipTrap). */
export function leaveIt(effect: string, label = 'Leave it as it is'): ItemOption {
	return Object.freeze({ id: 'skip', label, resolves: 'skip', effect });
}

/* ── why each item matters ────────────────────────────────────────────────────────── */

export const SOCKET_GROUP_WHY =
	'the Dédalo work system on this server talks to the publication agent through a socket file that only one group may open. Every account in that group could give orders to the agent, so it must hold the account that runs Dédalo and nobody else. init creates that group only when it is the one named after that account; it never takes an account out of a group and never changes the web server account';

const OWN_ACCOUNT_WHY =
	'the agent and each Publication API run under their own locked system account, so a fault in one cannot touch the others or the website. init creates the accounts that are missing and never changes one that already exists';

const DB_CONFIG_WHY =
	'this file holds the database account the Publication API reads the published data with; without it the API cannot answer';

const PAIR_WHY =
	"pairing tells the Dédalo work system how to reach this server's publication agent and hands it the agent's access token. Until it is done nothing can be published to this server";

/** By fixed item id; a family (`web.vhost.<sha8>`) by its prefix, dot included. */
const WHY: Readonly<Record<string, string>> = Object.freeze({
	'host.os':
		'the publication agent and its services are built and tested for specific operating system releases; on any other, init cannot promise an install that works',
	'host.panel':
		"a hosting panel rewrites the web server's files itself: what init writes there could be overwritten, or could break the panel",
	'host.systemd':
		'the agent and the Publication API run as systemd services, and the protections they are started with need this systemd version',
	'host.polkit':
		'the agent may reload the web server only through one narrow polkit permission. Without a working polkit it could never apply a media rule',
	'host.mariadb':
		'the public APIs read the published data from MariaDB, and they are configured against one this server can reach. Installing a database server is yours to do: init installs none. Once MariaDB is here, init creates the databases and the read-only account of the public APIs itself',
	'host.sudo':
		"the agent tests the web server's configuration through one sudo rule kept in its own file: sudo has to be installed and has to read that directory",
	'host.web':
		'the website and its Publication APIs are served by a web server that already runs on this machine. init configures it and never installs one',
	'host.fpm_install':
		'the older Publication API (v1) is written in PHP and runs in a PHP-FPM pool of its own, so a PHP-FPM of a supported version has to be installed',
	'host.web_version': 'the lines init adds to the web server need this version or a newer one',
	'host.kernel':
		'Bun, the runtime the agent and the Publication API v2 run on, does not support older kernels',
	'host.noexec':
		"root runs the agent's code and Bun from these directories, and a filesystem mounted noexec refuses to run anything stored on it",
	'host.fapolicyd_mounts':
		'fapolicyd checks either the sandboxed services too or not at all, and the web server that serves the site is one of them: checked, it is denied the files it serves',
	'host.fapolicyd_work':
		"the pairing runs the work system's own Bun on this server, and fapolicyd denies an unprivileged account every program and script it does not trust: without a rule for that Bun the pairing cannot run",
	'host.unit_sandbox':
		"the web server (and PHP-FPM, for v1) run inside a systemd sandbox that hides some directories. They have to see this install's files, or the site answers with errors",
	'host.remi_label':
		'with SELinux on, the web server reaches PHP-FPM through a socket in this directory, and the wrong label on it means the connection is denied',
	'host.fpm_config_test':
		"init reads the PHP-FPM pools through PHP-FPM's own configuration test. While that test fails, PHP-FPM itself could not restart either",
	'host.fpm_cli':
		"the v1 API's maintenance commands run with the PHP command-line program of the same PHP version",
	'host.cpu':
		'Bun, the runtime the agent runs on, is published only for some processors and C libraries',
	'host.tools': 'init unpacks the verified Bun download with unzip',
	'host.chattr':
		"the agent's audit trail is made append-only with chattr, so that even a compromised agent could not rewrite its own history",
	'host.selinux':
		'SELinux decides what the web server and the services may read. init manages its labels only in the configuration it knows',
	'host.selinux_tools': 'init sets and checks the SELinux labels with these tools',
	'host.root_context':
		'with SELinux on, a confined root shell is not allowed to do what the install needs',
	'declaration.fields':
		"init fills this install's settings from what it finds on the server. A setting it cannot work out, or a combination that is refused, has to be corrected in the draft",
	'declaration.layout':
		"this decides where everything this install owns is kept (its state, Bun and the agent's code): inside the site's home directory, or in system directories",
	'declaration.fpm':
		'the v1 API runs in one PHP-FPM, and several are installed: init has to know which one',
	'declaration.vhost':
		'init adds two lines to the web server block (the vhost) that serves this domain, so that the site also serves the Publication APIs. It has to be exactly one existing block: init never creates one and never guesses',
	'declaration.work_unit':
		'on one machine this server is published to by a Dédalo work system that runs here. init pairs with one of them, and takes its account and group from it',
	'declaration.v2_port':
		'the Publication API v2 listens on a local port that only the web server talks to, and that port has to be free',
	'declaration.home':
		"with the home layout the site's home directory becomes this install's own. A directory other sites are also served from cannot be taken",
	'declaration.v1_user':
		"the v1 API runs under an account of its own, so that a fault in it cannot touch the website's files or another site's",
	'declaration.state_root':
		'the state directory holds everything the agent manages. init never takes over a directory something else created',
	'declaration.layout_dirs':
		"init installs Bun and the agent's code in directories only root can change. A directory that already exists and belongs to another account is never taken over",
	'declaration.shared_code':
		"another publication install on this server runs the same copy of the agent's code. After this update it keeps running the old code until its agent is restarted",
	'declaration.write':
		"the declaration is the file on this server that records this install's settings. Every later step, and every later run, reads it",
	'account.pubhost_group':
		'every publication agent on this server joins this one system group. A group of that name exists but is not a system group, and init never changes an existing group',
	'account.agent_user': OWN_ACCOUNT_WHY,
	'account.v2_user': OWN_ACCOUNT_WHY,
	'account.v1_user': OWN_ACCOUNT_WHY,
	'account.engine_group': SOCKET_GROUP_WHY,
	'selinux.proxy_connect':
		'with SELinux on, the web server may open a network connection only where a setting allows it. It has to reach the Publication API v2 on its local port, or every API request answers 503',
	'api_config.v1_db_transport':
		"the v1 API reads the published data from MariaDB. init writes how to reach MariaDB into v1's configuration file",
	'selinux.db_connect':
		'with SELinux on, PHP run by the web server may connect to a database over the network only when a setting allows it',
	'selinux.media_access':
		'the website serves the media files (images, audio, video, documents) from this directory. With SELinux on, the web server reads only what is labelled for it',
	'selinux.v2_policy':
		"with SELinux on, systemd has to be able to read the Publication API v2's files to start it. init installs a small policy module for that, and never replaces one it did not write",
	'account.media_access':
		"this host serves the work system's own media directory, and the agent checks it for the work system: that it is there, that it cannot be written from here, and which records are published. The agent runs as its own account, which has to be able to enter that directory. The directories are yours, so init names what to grant and changes nothing",
	'account.media_web_access':
		"the website serves the media files straight from the work system's media directory, and the generated media rules look in it for the mark of each published record. The web server runs as its own account, which has to be able to pass every directory down to it, or every media file answers 404. The directories are yours, so init names what to grant and changes nothing",
	'home.root':
		"in the home layout root runs Bun and the agent's code from inside the site's home. Whoever owns a directory can replace what is in it, so the home has to be root's or the site's account could change what root runs. init never changes the owner of a directory of yours without asking",
	'bun.install':
		'the agent and the Publication API v2 run on Bun, at one exact version whose download is verified',
	'code.install':
		"the agent's code is installed from the copy you brought. That copy has to hold exactly the production packages, or what root runs is not what was verified",
	'provision.apply':
		'this step writes the service files, the permissions and the web server include from the declaration. Nothing is served until it has run',
	'api_config.database_account':
		"the public APIs read the published data as a MariaDB account of their own, one that can only read. That account already exists here, so its password is somebody's: init never changes the password of an account it did not just create unless you say so, because whatever else connects with it would stop working. If an earlier run of init created the account and stopped before it wrote the API configuration, nobody knows its password: give it a new one",
	'api_config.v2_env': DB_CONFIG_WHY,
	'api_config.v1_config': DB_CONFIG_WHY,
	'web.modules':
		'the lines init adds to the site use these Apache modules. Without them Apache refuses its configuration',
	'web.manual_lines.':
		'these lines were added by hand, following the manual guide. The file init manages now does the same job, and with both in place the APIs are configured twice',
	'web.nginx_manual_map.':
		'nginx accepts two maps of the same variable without a word and uses only the one it loads last. Left beside the map init manages, this hand-placed one either hides it, so the media rules the Dédalo panel applies never take effect here, or is hidden by it',
	'web.vhost.':
		'the site serves the Publication APIs, and protects unpublished media, only once its web server block loads the file init manages. This is the one edit init makes to a file of yours: two lines',
	'web.nginx_map':
		"nginx needs one shared map file to protect unpublished media. It has to be loaded from nginx's main configuration, which init never edits",
	'web.logs':
		"a log file that nothing rotates grows until the disk is full, and one under the site's home is a file root writes inside a directory the site account controls. init read where this site logs and what the system rotates: the files listed are the ones no rotation covers",
	'pair.engine': PAIR_WHY,
	'pair.instructions': PAIR_WHY,
	'pair.package':
		"the package holds this agent's access token and its TLS key. Once the work system is paired nothing needs it, and every copy of it is a copy of those secrets",
});

/** Why the item `id` matters, or undefined when the table has no entry for it. */
export function whyOf(id: string): string | undefined {
	const exact = WHY[id];
	if (exact !== undefined) return exact;
	const family = Object.keys(WHY).find((key) => key.endsWith('.') && id.startsWith(key));
	return family === undefined ? undefined : WHY[family];
}

/** The ids and family prefixes that have an entry (the gate checks none is stale). */
export const WHY_KEYS: readonly string[] = Object.freeze(Object.keys(WHY));

/**
 * NO SERVICE RUNS DÉDALO, so init cannot restart it: what the operator does, exactly. A process
 * keeps the groups it was STARTED with, and so does the shell (or tmux/screen session) it is
 * started from: stopping Dédalo and starting it again from that same shell gives it the old
 * groups again (C6 Ubuntu 24.04: restarted in the same tmux, the panel stayed "unreachable").
 * ONE spelling: the plan's option says it before, the outcome line after.
 */
export function restartByHandLine(user: string, group: string): string {
	return `Dédalo has the group only once it is started again FROM A NEW LOGIN of ${user}: stop it, log out and in again (an open shell, or a tmux or screen session, keeps the groups it had), check that the command id names ${group}, then start Dédalo the way you start it. To start it without logging in again, give your start command, in quotes, to: sg ${group} -c`;
}
