#!/usr/bin/env bun
/**
 * THE PRODUCTION-ROUTE DRILL — the terminal installer's host steps (phase 4,
 * 2026-10-12; src/core/install/host/) on a REAL, DISPOSABLE Linux host: a
 * PRIVILEGED container with systemd as PID 1, of the newest supported release
 * (debian:13 by default; --os ubuntu → ubuntu:26.04, --os alma → almalinux:10).
 * Real apt/dnf, real useradd, a real PostgreSQL 18, the real engine install,
 * real systemd units, a real nginx reload, a real first boot, a real backup.
 *
 * OPT-IN, NEVER PART OF `bun test`: it needs a Docker daemon that may start
 * --privileged containers and the network (packages, Bun, npm). `bun run
 * drill:install-host` (engineering/CI.md, local-only drills — a row of
 * test/unit/tier_wiring_tripwire.test.ts LOCAL_ONLY_SCRIPTS). The container is
 * REMOVED in `finally` (unless --keep) — and on SIGINT/SIGTERM too (Bun does
 * not unwind a pending `finally` on a signal: a Ctrl-C would otherwise leave a
 * PRIVILEGED container running). Every drill container carries the label
 * `dedalo.install-drill`, so a leftover is found by
 * `docker ps -a --filter label=dedalo.install-drill`.
 *
 * WHAT IT DOES, as an operator would:
 *   1. copies THIS working tree (tracked + untracked-not-ignored files; no .git,
 *      no node_modules) into the container — the release the bootstrap starts;
 *   2. plants DECOYS: another site's nginx file, another local user;
 *   3. mints a drill CA + a certificate for drill.example.org (the institution's
 *      files mode — no Let's Encrypt from a container), the CA in a directory
 *      marked `.dedalo_install_drill` (the probe's CA seam accepts only that)
 *      AND in the system trust store, as the operator is told to (the System
 *      check refuses a chain the host does not trust — campaign 3 C3-13);
 *   4. runs `sh install.sh -- --answers <file> --execute` AS ROOT and KILLS it
 *      (DEDALO_INSTALL_FAULT=<step>:after) after EVERY host step in turn, each
 *      time resuming with `--resume` — then a final `--resume` to completion;
 *   5. checks the outcome from outside the installer: the units active, the
 *      watchdog and backup timers, `nginx -t`, /health over https through the
 *      drill CA, the decoys byte-equal;
 *   6. `--abort --confirm-database` on the LIVE instance: only the host steps
 *      after the engine are undone, the instance and the decoys stay.
 *   0. (default layout, first) an install killed after host_units — its engine
 *      install SEALED, its unit never started — and its `--abort`: removed
 *      whole, the engine's own install included (campaign 3 C3-11).
 *
 * --layout custom (owner decisions 2026-10-12): an EXISTING hosting account
 * (`drill.example.org`, created in the container beforehand, a login shell, its
 * own files in its home) is the service user, the install folder
 * /srv/sites/drill/dedalo sits under a ROOT-OWNED 0555 parent. Legs added: a
 * failed install (killed after host_database) --abort'ed — the account, its
 * group, its home and its files byte-equal, the parent's stat unchanged, the
 * folder and every drop-in gone, its database role dropped; then the killed /
 * resumed install; the folder `drill.example.org:… 750`, the units' User/Group/
 * WorkingDirectory, the engine process's owner, the PEER role (`select
 * current_user` as the account), the web user in the group, SELinux labels
 * when enforcing (said when not); two CLASHES refused before anything changes
 * (another instance with the same --service-user; a folder inside this one);
 * the live --abort keeps the account.
 *
 * Flags: --os debian|ubuntu|alma · --layout default|custom · --web nginx|apache (default nginx; Apache: when
 * the installer stops at the module check with the `a2enmod …` it TOLD, the drill
 * runs that command as the operator would and resumes) · --keep (leave the container) · --no-kills
 * (one uninterrupted run) · --plan (print the legs, touch nothing).
 * Exit: 0 every leg green · 1 a leg red · 2 the drill cannot run here (no
 * docker / no privilege) — RED, never a skip.
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { liveProcessEnv } from '../src/config/env.ts';
import { installerCommand } from '../src/config/units_refresh_command.ts';
import { apacheModuleCommand } from '../src/core/install/host/web/apache.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const TAG = '[install_host_drill]';
const INSTANCE = 'drill';
const SERVER_NAME = 'drill.example.org';
const DB = `dedalo_${INSTANCE}`;
const ROOT_PASSWORD = `Drill-${randomBytes(6).toString('hex')}-Pw9`;
const SRC = '/opt/dedalo-src';
const DRILL_DIR = '/root/drill';

/** --layout custom: an existing hosting account, a folder under a root-owned 0555 parent. */
const CUSTOM = Object.freeze({
	user: 'drill.example.org',
	home: '/home/drill.example.org',
	parent: '/srv/sites/drill',
	dir: '/srv/sites/drill/dedalo',
});

/** The production host steps, in order (a files-mode install plans no host_web_http). */
const STEPS = [
	'host_preflight',
	'host_packages',
	'host_identity',
	'host_runtime',
	'host_database',
	'host_engine',
	'host_units',
	'host_selinux',
	'host_first_boot',
	'host_watchdog',
	'host_tls',
	'host_web_site',
	'host_public_probe',
	'host_backup_verify',
] as const;

const IMAGES = {
	debian: { base: 'debian:13', family: 'apt' },
	ubuntu: { base: 'ubuntu:26.04', family: 'apt' },
	alma: { base: 'almalinux:10', family: 'dnf' },
} as const;

type OsKey = keyof typeof IMAGES;

type WebKind = 'nginx' | 'apache';

type LayoutKind = 'default' | 'custom';

interface Args {
	os: OsKey;
	web: WebKind;
	layout: LayoutKind;
	keep: boolean;
	kills: boolean;
	plan: boolean;
}

class CannotRun extends Error {}

function parseArgs(argv: readonly string[]): Args {
	const at = argv.indexOf('--os');
	const os = (at === -1 ? 'debian' : argv[at + 1]) as OsKey;
	if (!(os in IMAGES)) throw new CannotRun(`--os must be ${Object.keys(IMAGES).join('|')}`);
	const webAt = argv.indexOf('--web');
	const web = (webAt === -1 ? 'nginx' : argv[webAt + 1]) as WebKind;
	if (web !== 'nginx' && web !== 'apache') throw new CannotRun('--web must be nginx|apache');
	const layoutAt = argv.indexOf('--layout');
	const layout = (layoutAt === -1 ? 'default' : argv[layoutAt + 1]) as LayoutKind;
	if (layout !== 'default' && layout !== 'custom')
		throw new CannotRun('--layout must be default|custom');
	return {
		os,
		web,
		layout,
		keep: argv.includes('--keep'),
		kills: !argv.includes('--no-kills'),
		plan: argv.includes('--plan'),
	};
}

// ── processes ────────────────────────────────────────────────────────────────

interface Ran {
	code: number;
	out: string;
	err: string;
}

async function spawn(
	argv: string[],
	options: { stdin?: Uint8Array; timeoutMs?: number } = {},
): Promise<Ran> {
	const child = Bun.spawn(argv, {
		stdin: options.stdin ?? 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		// The LIVE env, never Bun's default (the ORIGINAL environ — a removed key would
		// still reach docker): install_child_env_tripwire's census (RCY-183).
		env: liveProcessEnv(),
	});
	const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 600_000);
	try {
		const [out, err, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		return { code, out, err };
	} finally {
		clearTimeout(timer);
	}
}

/** A shell command in the container, as root. */
function inContainer(name: string) {
	return (script: string, options: { env?: Record<string, string>; timeoutMs?: number } = {}) =>
		spawn(
			[
				'docker',
				'exec',
				...Object.entries(options.env ?? {}).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
				name,
				'sh',
				'-c',
				script,
			],
			{ timeoutMs: options.timeoutMs ?? 3_600_000 },
		);
}

// ── the container ────────────────────────────────────────────────────────────

/** The drill image: the base, systemd as PID 1, and what an operator's fresh host has. */
function dockerfile(os: OsKey): string {
	const { base, family } = IMAGES[os];
	const install =
		family === 'apt'
			? 'RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd systemd-sysv dbus ca-certificates curl unzip openssl procps iproute2 tar gzip && rm -rf /var/lib/apt/lists/*'
			: // selinux-policy-targeted: every real EL 10 host has the policy, and the SELinux
				// spelling leg (C3-3) reads its file_contexts.subs_dist — absent without it.
				'RUN dnf install -y systemd procps-ng iproute ca-certificates unzip openssl tar gzip findutils selinux-policy-targeted && dnf clean all';
	return [`FROM ${base}`, install, 'STOPSIGNAL SIGRTMIN+3', 'CMD ["/sbin/init"]', ''].join('\n');
}

/** The container to remove when the drill is interrupted (null: none, or --keep). */
const cleanup: { name: string | null; keep: boolean } = { name: null, keep: false };

/** Remove the drill container on SIGINT/SIGTERM (once; the drill's own exit codes 130/143). */
function armSignalCleanup(): void {
	const stop = (signal: 'SIGINT' | 'SIGTERM') => {
		if (cleanup.name !== null && !cleanup.keep) {
			console.error(`${TAG} ${signal}: removing container ${cleanup.name}`);
			Bun.spawnSync(['docker', 'rm', '-f', cleanup.name], {
				stdout: 'ignore',
				stderr: 'ignore',
				env: liveProcessEnv(),
			});
		}
		process.exit(signal === 'SIGINT' ? 130 : 143);
	};
	process.once('SIGINT', () => stop('SIGINT'));
	process.once('SIGTERM', () => stop('SIGTERM'));
}

async function startContainer(args: Args, scratch: string): Promise<string> {
	const version = await spawn(['docker', 'version', '--format', '{{.Server.Version}}']);
	if (version.code !== 0) throw new CannotRun(`no Docker daemon: ${version.err.trim()}`);
	const dir = join(scratch, 'image');
	mkdirSync(dir, { recursive: true });
	const text = dockerfile(args.os);
	writeFileSync(join(dir, 'Dockerfile'), text);
	const tag = `dedalo-install-drill:${createHash('sha256').update(text).digest('hex').slice(0, 12)}`;
	const built = await spawn(['docker', 'build', '-q', '-t', tag, dir], { timeoutMs: 1_800_000 });
	if (built.code !== 0) throw new Error(`docker build: ${built.err}`);
	const name = `dd-install-drill-${randomBytes(4).toString('hex')}`;
	const started = await spawn([
		'docker',
		'run',
		'-d',
		'--privileged',
		'--cgroupns=host',
		'-v',
		'/sys/fs/cgroup:/sys/fs/cgroup:rw',
		'--tmpfs',
		'/run',
		'--tmpfs',
		'/run/lock',
		// /tmp on its own filesystem, as on most real hosts (campaign 3c D12: Bun leaves a
		// marker there only when /tmp and its package cache are on different filesystems).
		'--tmpfs',
		'/tmp:rw,exec,mode=1777',
		'--label',
		'dedalo.install-drill=1',
		'--name',
		name,
		'--hostname',
		'drillhost',
		tag,
	]);
	cleanup.name = name;
	if (started.code !== 0)
		throw new CannotRun(`docker run --privileged refused: ${started.err.trim()}`);
	const sh = inContainer(name);
	const booted = await sh(
		'for i in $(seq 1 120); do s=$(systemctl is-system-running 2>/dev/null); [ "$s" = running ] || [ "$s" = degraded ] && exit 0; sleep 0.5; done; exit 1',
	);
	if (booted.code !== 0) throw new Error('systemd did not come up in the container');
	return name;
}

/** This working tree (tracked + untracked-not-ignored, present on disk) into the container. */
async function copySource(name: string, scratch: string): Promise<void> {
	const listed = await spawn([
		'git',
		'-C',
		REPO_ROOT,
		'ls-files',
		'-co',
		'--exclude-standard',
		'-z',
	]);
	if (listed.code !== 0) throw new Error(`git ls-files: ${listed.err}`);
	const files = listed.out
		.split('\0')
		.filter((path) => path !== '' && existsSync(join(REPO_ROOT, path)));
	const list = join(scratch, 'files.txt');
	writeFileSync(list, `${files.join('\n')}\n`);
	const archive = join(scratch, 'source.tar');
	const tar = await spawn(['tar', '-C', REPO_ROOT, '-cf', archive, '-T', list]);
	if (tar.code !== 0) throw new Error(`tar the working tree: ${tar.err}`);
	const copied = await spawn([
		'sh',
		'-c',
		`docker exec -i ${name} sh -c 'mkdir -p ${SRC} && tar -C ${SRC} --no-same-owner -xf -' < '${archive}'`,
	]);
	if (copied.code !== 0) throw new Error(`copy the source in: ${copied.err}`);
}

/** The decoys and the institution's certificate (a drill CA); answers the decoy digest. */
async function prepareHost(sh: ReturnType<typeof inContainer>, args: Args): Promise<string> {
	const script = [
		'set -e',
		'useradd --create-home --shell /bin/sh museum',
		...(args.layout === 'custom' ? customAccountScript() : []),
		'mkdir -p /etc/nginx/conf.d',
		"printf 'server {\\n\\tlisten 8081;\\n\\tserver_name shop.example.org;\\n\\treturn 200;\\n}\\n' > /etc/nginx/conf.d/museum-shop.conf",
		`mkdir -p ${DRILL_DIR} /etc/ssl/drill`,
		`touch ${DRILL_DIR}/.dedalo_install_drill`,
		`cd ${DRILL_DIR}`,
		'openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout ca.key -out ca.pem -subj /CN=dedalo-drill-ca -days 30 2>/dev/null',
		`openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout /etc/ssl/drill/privkey.pem -out leaf.csr -subj /CN=${SERVER_NAME} 2>/dev/null`,
		`printf 'subjectAltName=DNS:${SERVER_NAME}\\n' > leaf.ext`,
		'openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out leaf.pem -days 30 -extfile leaf.ext 2>/dev/null',
		'cat leaf.pem ca.pem > /etc/ssl/drill/fullchain.pem',
		'chmod 600 /etc/ssl/drill/privkey.pem',
		// The host TRUSTS the institution's CA, as docs/install/production.md tells an operator
		// to do: the System check refuses a chain this machine does not trust (campaign 3 C3-13).
		'if command -v update-ca-certificates >/dev/null; then cp ca.pem /usr/local/share/ca-certificates/dedalo-drill-ca.crt && update-ca-certificates >/dev/null; else cp ca.pem /etc/pki/ca-trust/source/anchors/dedalo-drill-ca.pem && update-ca-trust; fi',
		'sha256sum /etc/nginx/conf.d/museum-shop.conf | cut -d" " -f1',
	].join('\n');
	const prepared = await sh(script);
	if (prepared.code !== 0) throw new Error(`prepare the host: ${prepared.err}`);
	return prepared.out.trim();
}

/**
 * --layout custom: the hosting account an operator already has (a login shell,
 * its own files) and the root-owned 0555 parent of the install folder.
 */
function customAccountScript(): string[] {
	return [
		`useradd --create-home --shell /bin/bash ${CUSTOM.user} 2>/dev/null || useradd --badname --create-home --shell /bin/bash ${CUSTOM.user}`,
		`printf 'the account owner notes\\n' > ${CUSTOM.home}/notes.txt`,
		`chown ${CUSTOM.user}: ${CUSTOM.home}/notes.txt && chmod 600 ${CUSTOM.home}/notes.txt`,
		`mkdir -p ${CUSTOM.parent} && chmod 555 ${CUSTOM.parent}`,
	];
}

/** The hosting account's world: its entries, its home's and the parent's stat, its file's bytes. */
const ACCOUNT_WORLD = [
	`getent passwd ${CUSTOM.user}`,
	`getent group ${CUSTOM.user}`,
	`stat -c '%n %U:%G %a' ${CUSTOM.home} ${CUSTOM.parent} ${CUSTOM.home}/notes.txt`,
	`sha256sum ${CUSTOM.home}/notes.txt`,
].join(' && ');

/** The web server's own facts on the drill host: the site file and the configuration test. */
function webOf(args: Args): { site: string; test: string } {
	if (args.web === 'nginx')
		return { site: `/etc/nginx/conf.d/dedalo-${INSTANCE}.conf`, test: 'nginx -t' };
	return IMAGES[args.os].family === 'apt'
		? {
				site: `/etc/apache2/sites-available/dedalo-${INSTANCE}.conf`,
				test: 'apache2ctl configtest',
			}
		: { site: `/etc/httpd/conf.d/dedalo-${INSTANCE}.conf`, test: 'httpd -t' };
}

/** The answers file (no secret: the root password travels in the environment). */
async function writeAnswers(
	sh: ReturnType<typeof inContainer>,
	args: Args,
	file = 'answers.json',
	overrides: Record<string, unknown> = {},
): Promise<void> {
	const custom =
		args.layout === 'custom' ? { install_dir: CUSTOM.dir, service_user: CUSTOM.user } : {};
	const answers = {
		schema: 'dedalo.install.answers/1',
		answers: {
			route: 'production',
			instance: INSTANCE,
			entity: 'drill',
			entity_label: 'Drill Museum',
			...custom,
			server_name: SERVER_NAME,
			tls_mode: 'files',
			tls_cert_path: '/etc/ssl/drill/fullchain.pem',
			tls_key_path: '/etc/ssl/drill/privkey.pem',
			web_server: args.web,
			langs: ['lg-eng'],
			app_lang_default: 'lg-eng',
			data_lang_default: 'lg-eng',
			hierarchies: [],
			update_servers: false,
			...overrides,
		},
	};
	const json = JSON.stringify(answers).replace(/'/g, "'\\''");
	const written = await sh(`printf '%s' '${json}' > ${DRILL_DIR}/${file}`);
	if (written.code !== 0) throw new Error(`write the answers: ${written.err}`);
}

// ── the legs ─────────────────────────────────────────────────────────────────

interface Leg {
	name: string;
	ok: boolean;
	detail: string;
}

const ENV = {
	DEDALO_INSTALL_ROOT_PASSWORD: ROOT_PASSWORD,
	DEDALO_INSTALL_PROBE_CA_FILE: `${DRILL_DIR}/ca.pem`,
};

/** One installer run (through the bootstrap), optionally killed after `fault`. */
async function installer(
	sh: ReturnType<typeof inContainer>,
	args: string,
	fault: string | null,
	log: string[],
): Promise<Ran> {
	const run = await sh(`cd ${SRC} && ${installerCommand(`-- ${args}`)} </dev/null`, {
		env: fault === null ? ENV : { ...ENV, DEDALO_INSTALL_FAULT: `${fault}:after` },
		timeoutMs: 3 * 3_600_000,
	});
	log.push(
		`$ ${installerCommand(`-- ${args}`)}${fault === null ? '' : `   [DEDALO_INSTALL_FAULT=${fault}:after]`}`,
		run.out,
		run.err,
		`(exit ${run.code})`,
	);
	return run;
}

const FRESH = `--answers ${DRILL_DIR}/answers.json --execute`;

/**
 * The told module command's shape, from the installer's OWN sentence builder
 * (host/web/apache.ts apacheModuleCommand) — never a copy: a drill regex that
 * spelled `reload` after the installer moved to `restart` (C3-34) never matched,
 * and every `--web apache` drill stopped at the module check.
 */
const TOLD_MODULES = ((): RegExp => {
	const [before, after] = apacheModuleCommand(['MODULES'], true).split('MODULES');
	const quote = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return new RegExp(`${quote(before ?? '')}[a-z0-9_ ]+${quote(after ?? '')}`);
})();

/**
 * The installer TOLD a module command (Apache: enabling modules is the
 * administrator's) — the drill runs it EXACTLY as printed, as the operator
 * would; answers whether it did.
 */
async function enableToldModules(
	sh: ReturnType<typeof inContainer>,
	run: Ran,
	log: string[],
): Promise<boolean> {
	const told = TOLD_MODULES.exec(`${run.out}${run.err}`)?.[0];
	if (told === undefined) return false;
	const enabled = await sh(told);
	log.push(`$ ${told}`, enabled.out, enabled.err);
	return enabled.code === 0;
}
const RESUME = `--route production --instance ${INSTANCE} --resume`;

/** The install, killed after every step and resumed (or one uninterrupted run). */
async function installLegs(
	sh: ReturnType<typeof inContainer>,
	args: Args,
	log: string[],
): Promise<Leg[]> {
	const legs: Leg[] = [];
	if (!args.kills) {
		let run = await installer(sh, FRESH, null, log);
		if (run.code !== 0 && (await enableToldModules(sh, run, log)))
			run = await installer(sh, RESUME, null, log);
		return [{ name: 'install (uninterrupted)', ok: run.code === 0, detail: `exit ${run.code}` }];
	}
	for (const [index, step] of STEPS.entries()) {
		let run = await installer(sh, index === 0 ? FRESH : RESUME, step, log);
		if (run.code !== 0 && run.code !== 137 && (await enableToldModules(sh, run, log)))
			run = await installer(sh, RESUME, step, log);
		// Killed (137) after the step = it ran and checkpointed; a step not planned never reaches its fault.
		const killed = run.code === 137;
		legs.push({
			name: `kill after ${step}, then resume`,
			ok: killed || run.code === 0,
			detail: `exit ${run.code}`,
		});
		if (!killed && run.code !== 0) return legs;
	}
	const last = await installer(sh, RESUME, null, log);
	legs.push({ name: 'final resume completes', ok: last.code === 0, detail: `exit ${last.code}` });
	return legs;
}

/** The outcome, checked from outside the installer. */
async function outcomeLegs(
	sh: ReturnType<typeof inContainer>,
	decoy: string,
	args: Args,
): Promise<Leg[]> {
	const check = async (name: string, script: string): Promise<Leg> => {
		const run = await sh(script, { timeoutMs: 120_000 });
		return {
			name,
			ok: run.code === 0,
			detail: (run.out + run.err).trim().split('\n').slice(-3).join(' | '),
		};
	};
	return [
		await check('dedalo-ts@drill is active', `systemctl is-active dedalo-ts@${INSTANCE}.service`),
		await check(
			'the watchdog timer is active (armed after the first boot)',
			`systemctl is-active dedalo-ts-watchdog@${INSTANCE}.timer`,
		),
		await check(
			'the backup timer is enabled (after a verified first backup)',
			`systemctl is-enabled dedalo-backup@${INSTANCE}.timer`,
		),
		await check(`${webOf(args).test} passes with the decoy site beside ours`, webOf(args).test),
		await check(
			'/health over https, through the drill CA',
			`curl -fsS --resolve ${SERVER_NAME}:443:127.0.0.1 --cacert ${DRILL_DIR}/ca.pem https://${SERVER_NAME}/health`,
		),
		await check(
			'the decoy site is byte-equal',
			`[ "$(sha256sum /etc/nginx/conf.d/museum-shop.conf | cut -d' ' -f1)" = "${decoy}" ]`,
		),
		await check('the decoy user is untouched', 'getent passwd museum'),
		...(await campaign3Legs(check, args)),
	];
}

/**
 * The campaign-3 outcomes (2026-10-13), read from the real host: an unknown
 * name reaches no instance (nginx: the catch-all; Apache: 421), PUBLIC cannot
 * connect to the instance's database, the release tree stayed 0750, and — on
 * the RHEL family — the socket rule's spelling is the one THIS policy's
 * file_contexts.subs_dist accepts (computed by the installer's own code; a
 * container has no SELinux to enforce it, so the spec is checked, not used).
 */
async function campaign3Legs(
	check: (name: string, script: string) => Promise<Leg>,
	args: Args,
): Promise<Leg[]> {
	const dir = args.layout === 'custom' ? CUSTOM.dir : `/home/ded_${INSTANCE}`;
	const unknown =
		args.web === 'nginx'
			? '[ "$(curl -sk -o /dev/null -w %{http_code} --resolve other.invalid:443:127.0.0.1 https://other.invalid/health)" = 000 ]'
			: '[ "$(curl -sk -o /dev/null -w %{http_code} --resolve other.invalid:443:127.0.0.1 https://other.invalid/health)" = 421 ]';
	const subs = '/etc/selinux/targeted/contexts/files/file_contexts.subs_dist';
	const spec = `cd ${SRC} && /opt/dedalo/bun/*/bun -e 'import { readFileSync } from "node:fs"; import { parseSubs } from "./src/core/install/host/facts.ts"; import { canonicalSpelling } from "./src/core/install/host/production/selinux.ts"; console.log(canonicalSpelling("/run/dedalo-${INSTANCE}", parseSubs(readFileSync("${subs}", "utf8"))))'`;
	return [
		await check(
			`an unknown name reaches no instance (${args.web === 'nginx' ? 'the catch-all refuses the handshake' : '421'})`,
			unknown,
		),
		await check(
			'PUBLIC cannot connect to the instance database',
			`[ "$(runuser -u postgres -- psql -XAtc "SELECT has_database_privilege('public', '${DB}', 'CONNECT')")" = f ]`,
		),
		await check('the release tree stayed 0750', `[ "$(stat -c %a ${dir}/dedalo)" = 750 ]`),
		...(IMAGES[args.os].family === 'apt'
			? []
			: [
					await check(
						"the socket rule's spelling is the one this policy accepts (/run/…)",
						`test -s ${subs} && [ "$(${spec})" = /run/dedalo-${INSTANCE} ] && grep -qx '/var/run /run' ${subs}`,
					),
				]),
	];
}

/** --abort of the LIVE instance: only the host steps after the engine are undone. */
async function abortLegs(
	sh: ReturnType<typeof inContainer>,
	decoy: string,
	log: string[],
	args: Args,
): Promise<Leg[]> {
	const run = await installer(
		sh,
		`--route production --instance ${INSTANCE} --abort --confirm-database ${DB}`,
		null,
		log,
	);
	const check = async (name: string, script: string): Promise<Leg> => {
		const result = await sh(script, { timeoutMs: 120_000 });
		return {
			name,
			ok: result.code === 0,
			detail: (result.out + result.err).trim().split('\n').slice(-2).join(' | '),
		};
	};
	return [
		{
			name: '--abort of the live instance exits 0',
			ok: run.code === 0,
			detail: `exit ${run.code}`,
		},
		await check('the site file is gone', `[ ! -e ${webOf(args).site} ]`),
		await check(
			'the instance user is KEPT (a live instance)',
			`getent passwd ${args.layout === 'custom' ? CUSTOM.user : `ded_${INSTANCE}`}`,
		),
		await check(
			'its database is KEPT',
			`runuser -u postgres -- psql -XAtc "SELECT 1 FROM pg_database WHERE datname='${DB}'" | grep -q 1`,
		),
		await check(
			'the decoy site is byte-equal',
			`[ "$(sha256sum /etc/nginx/conf.d/museum-shop.conf | cut -d' ' -f1)" = "${decoy}" ]`,
		),
		await check(`${webOf(args).test} still passes`, webOf(args).test),
	];
}

// ── --layout custom ──────────────────────────────────────────────────────────

/** One shell check as a leg (exit 0 = PASS; the last lines as the detail). */
function checker(sh: ReturnType<typeof inContainer>) {
	return async (name: string, script: string): Promise<Leg> => {
		const run = await sh(script, { timeoutMs: 120_000 });
		return {
			name,
			ok: run.code === 0,
			detail: (run.out + run.err).trim().split('\n').slice(-3).join(' | '),
		};
	};
}

/** The PostgreSQL client of the row (Debian/Ubuntu: the PGDG layout; EL: /usr/pgsql-18). */
const PSQL = '$(ls /usr/lib/postgresql/18/bin/psql /usr/pgsql-18/bin/psql 2>/dev/null | head -1)';

/**
 * A FAILED install (killed after host_database: the engine never ran) and its
 * --abort: the existing account, its group, its home and files byte-equal, the
 * root-owned parent unchanged; the folder, the drop-ins and the role this
 * install created gone.
 */
async function failedAbortLegs(sh: ReturnType<typeof inContainer>, log: string[]): Promise<Leg[]> {
	const check = checker(sh);
	const world = (await sh(ACCOUNT_WORLD)).out;
	const killed = await installer(sh, FRESH, 'host_database', log);
	const aborted = await installer(
		sh,
		`--route production --instance ${INSTANCE} --abort --confirm-database ${DB}`,
		null,
		log,
	);
	const after = (await sh(ACCOUNT_WORLD)).out;
	return [
		{
			name: 'custom: a fresh install killed after host_database',
			ok: killed.code === 137,
			detail: `exit ${killed.code}`,
		},
		{
			name: 'custom: --abort --confirm-database of the failed install exits 0',
			ok: aborted.code === 0,
			detail: `exit ${aborted.code}`,
		},
		{
			name: 'custom: the existing account, its group, its home, its file and the 0555 parent are byte-equal',
			ok: world !== '' && world === after,
			detail: after.trim().split('\n').join(' | '),
		},
		await check(
			'custom: the install folder this install created is gone',
			`[ ! -e ${CUSTOM.dir} ]`,
		),
		await check(
			'custom: no dedalo drop-in remains',
			"! ls /etc/systemd/system | grep -q '^dedalo-.*\\.d$'",
		),
		await check(
			'custom: the database role this install created is dropped',
			`[ -z "$(runuser -u postgres -- ${PSQL} -XAtc "SELECT 1 FROM pg_roles WHERE rolname='${CUSTOM.user}'")" ]`,
		),
	];
}

/**
 * AN INSTANCE THAT NEVER SERVED is removed whole (campaign 3 C3-11): a fresh
 * install killed after host_units — the engine install SEALED, the unit never
 * started — then --abort: the engine child's own --abort (the host attests
 * unserved, the child proves its database unchanged since the seal), then the
 * database, the user, the folders and the record. Real psql, real userdel.
 */
async function unservedAbortLegs(
	sh: ReturnType<typeof inContainer>,
	log: string[],
): Promise<Leg[]> {
	const check = checker(sh);
	const killed = await installer(sh, FRESH, 'host_units', log);
	const aborted = await installer(
		sh,
		`--route production --instance ${INSTANCE} --abort --confirm-database ${DB}`,
		null,
		log,
	);
	return [
		{
			name: 'unserved: a fresh install killed after host_units (engine sealed, never started)',
			ok: killed.code === 137,
			detail: `exit ${killed.code}`,
		},
		{
			name: 'unserved: --abort --confirm-database exits 0 and says the seal was never served',
			ok: aborted.code === 0 && `${aborted.out}${aborted.err}`.includes('never served'),
			detail: `exit ${aborted.code}`,
		},
		await check(
			'unserved: the database is dropped',
			`[ -z "$(runuser -u postgres -- ${PSQL} -XAtc "SELECT 1 FROM pg_database WHERE datname='${DB}'")" ]`,
		),
		await check('unserved: the service user is removed', `! getent passwd ded_${INSTANCE}`),
		await check(
			'unserved: no tree of the instance remains',
			`[ ! -e /home/ded_${INSTANCE} ] && [ ! -e /srv/dedalo/${INSTANCE} ]`,
		),
		await check(
			'unserved: no file of a bare uid is left behind (/tmp included — campaign 3c D12)',
			`[ -z "$(find /srv /home /var/lib/dedalo-install /tmp -xdev -nouser -print -quit 2>/dev/null)" ]`,
		),
		await check(
			'unserved: the install record is gone',
			`[ ! -e /var/lib/dedalo-install/${INSTANCE}/install.state.json ]`,
		),
	];
}

/** The web server's user on this row (it joins the service group). */
function webUserOf(args: Args): string {
	if (IMAGES[args.os].family === 'dnf') return args.web === 'nginx' ? 'nginx' : 'apache';
	return 'www-data';
}

/** The custom layout, measured from outside the installer. */
async function customOutcomeLegs(sh: ReturnType<typeof inContainer>, args: Args): Promise<Leg[]> {
	const check = checker(sh);
	const unit = `dedalo-ts@${INSTANCE}.service`;
	return [
		await check(
			"custom: the folder is the account's, 0750",
			`[ "$(stat -c '%U:%G %a' ${CUSTOM.dir})" = "${CUSTOM.user}:${CUSTOM.user} 750" ]`,
		),
		await check(
			'custom: the 0555 root-owned parent is unchanged',
			`[ "$(stat -c '%U:%G %a' ${CUSTOM.parent})" = "root:root 555" ]`,
		),
		await check(
			'custom: the server unit runs as the account, in the folder',
			`systemctl show -p User,Group,WorkingDirectory ${unit} && [ "$(systemctl show -p User --value ${unit})" = "${CUSTOM.user}" ] && [ "$(systemctl show -p Group --value ${unit})" = "${CUSTOM.user}" ] && [ "$(systemctl show -p WorkingDirectory --value ${unit})" = "${CUSTOM.dir}/dedalo" ]`,
		),
		await check(
			"custom: the engine PROCESS is the account's",
			`[ "$(stat -c %U /proc/$(systemctl show -p MainPID --value ${unit}))" = "${CUSTOM.user}" ]`,
		),
		await check(
			'custom: the PEER role is the account (select current_user)',
			`[ "$(runuser -u ${CUSTOM.user} -- ${PSQL} -XAt -h /var/run/postgresql -d ${DB} -c 'select current_user')" = "${CUSTOM.user}" ]`,
		),
		await check(
			`custom: the web user ${webUserOf(args)} is in the account's group`,
			`id -nG ${webUserOf(args)} | tr ' ' '\\n' | grep -qx '${CUSTOM.user}'`,
		),
		await check(
			'custom: SELinux — var_lib_t on dedalo/, private/, backups/ (when enforcing; said otherwise)',
			`if [ "$(getenforce 2>/dev/null)" = Enforcing ]; then ls -Zd ${CUSTOM.dir}/dedalo ${CUSTOM.dir}/private ${CUSTOM.dir}/backups && [ "$(ls -Zd ${CUSTOM.dir}/dedalo ${CUSTOM.dir}/private ${CUSTOM.dir}/backups | grep -c ':var_lib_t:')" = 3 ]; else echo "SELinux: $(getenforce 2>/dev/null || echo 'not installed') — labels not measurable here"; fi`,
		),
	];
}

/** The host as a refused install must leave it (accounts, units, install records). */
const HOST_SNAPSHOT =
	'getent passwd; getent group; ls -la /etc/systemd/system; find /var/lib/dedalo-install -maxdepth 1 | sort';

/** One clash: refused by its sentence before anything changes (its own run record aside). */
async function clashLeg(
	sh: ReturnType<typeof inContainer>,
	args: Args,
	log: string[],
	clash: { name: string; instance: string; overrides: Record<string, unknown>; sentence: string },
): Promise<Leg[]> {
	await writeAnswers(sh, args, `${clash.instance}.json`, {
		instance: clash.instance,
		...clash.overrides,
	});
	const strip = (text: string) =>
		text
			.split('\n')
			.filter((line) => !line.includes(`/var/lib/dedalo-install/${clash.instance}`))
			.join('\n');
	const before = strip((await sh(HOST_SNAPSHOT)).out);
	const run = await installer(
		sh,
		`--answers ${DRILL_DIR}/${clash.instance}.json --execute`,
		null,
		log,
	);
	const after = strip((await sh(HOST_SNAPSHOT)).out);
	const said = `${run.out}${run.err}`;
	await installer(sh, `--route production --instance ${clash.instance} --abort`, null, log);
	return [
		{
			name: `custom clash: ${clash.name} — refused by its sentence`,
			ok: run.code !== 0 && said.includes(clash.sentence),
			detail:
				said
					.trim()
					.split('\n')
					.filter(
						(line) =>
							line.includes('refused') || line.includes('overlaps') || line.includes('already'),
					)
					.slice(-2)
					.join(' | ') || `exit ${run.code}`,
		},
		{
			name: `custom clash: ${clash.name} — accounts, units and install records unchanged`,
			ok: before !== '' && before === after,
			detail: before === after ? 'identical' : 'the host changed',
		},
	];
}

/** Two clashes with the live custom instance (one user per instance; one folder per instance). */
async function clashLegs(
	sh: ReturnType<typeof inContainer>,
	args: Args,
	log: string[],
): Promise<Leg[]> {
	const second = {
		server_name: 'drill2.example.org',
		install_dir: '/srv/sites/drill2/dedalo',
		service_user: CUSTOM.user,
	};
	return [
		...(await clashLeg(sh, args, log, {
			name: 'another instance with the same --service-user',
			instance: 'drill2',
			overrides: second,
			sentence: `service user ${CUSTOM.user} is already the service user of instance ${INSTANCE}`,
		})),
		...(await clashLeg(sh, args, log, {
			name: 'another instance with a folder inside this one',
			instance: 'drill3',
			overrides: {
				server_name: 'drill3.example.org',
				install_dir: `${CUSTOM.dir}/sub`,
				service_user: 'ded_drill3',
			},
			sentence: `install folder ${CUSTOM.dir}/sub overlaps instance ${INSTANCE}'s folder ${CUSTOM.dir} (inside it)`,
		})),
	];
}

function printPlan(args: Args): void {
	console.log(
		`${TAG} os ${args.os} (${IMAGES[args.os].base}), ${args.web}, layout ${args.layout}, kills ${args.kills ? 'after every host step' : 'none'}`,
	);
	if (args.layout === 'custom')
		console.log(
			`${TAG}   custom: existing ${CUSTOM.user}, folder ${CUSTOM.dir} (parent root 0555); a failed install killed after host_database, --abort'ed first`,
		);
	else
		console.log(
			`${TAG}   unserved: an install killed after host_units (engine sealed, never started), --abort'ed whole first (C3-11)`,
		);
	for (const step of STEPS) console.log(`${TAG}   kill after ${step}, resume`);
	console.log(
		`${TAG}   outcome checks; --abort of the live instance; container removed${args.keep ? ' (kept: --keep)' : ''}`,
	);
}

async function main(): Promise<number> {
	const args = parseArgs(Bun.argv.slice(2));
	printPlan(args);
	if (args.plan) return 0;
	const scratch = mkdtempSync(join(tmpdir(), 'dedalo_install_host_drill_'));
	cleanup.keep = args.keep;
	armSignalCleanup();
	const log: string[] = [];
	let name: string | null = null;
	try {
		name = await startContainer(args, scratch);
		console.log(`${TAG} container ${name} up`);
		const sh = inContainer(name);
		await copySource(name, scratch);
		const decoy = await prepareHost(sh, args);
		await writeAnswers(sh, args);
		const legs =
			args.layout === 'custom' ? await failedAbortLegs(sh, log) : await unservedAbortLegs(sh, log);
		if (legs.every((leg) => leg.ok)) legs.push(...(await installLegs(sh, args, log)));
		if (legs.every((leg) => leg.ok)) {
			legs.push(...(await outcomeLegs(sh, decoy, args)));
			if (args.layout === 'custom') {
				legs.push(...(await customOutcomeLegs(sh, args)));
				legs.push(...(await clashLegs(sh, args, log)));
			}
			legs.push(...(await abortLegs(sh, decoy, log, args)));
		}
		writeFileSync(join(scratch, 'transcript.log'), log.join('\n'));
		for (const leg of legs)
			console.log(`${TAG} ${leg.ok ? 'PASS' : 'FAIL'}  ${leg.name}  — ${leg.detail}`);
		console.log(`${TAG} transcript: ${join(scratch, 'transcript.log')}`);
		return legs.every((leg) => leg.ok) ? 0 : 1;
	} catch (error) {
		writeFileSync(join(scratch, 'transcript.log'), log.join('\n'));
		console.error(`${TAG} ${error instanceof Error ? error.message : String(error)}`);
		console.error(`${TAG} transcript: ${join(scratch, 'transcript.log')}`);
		return error instanceof CannotRun ? 2 : 1;
	} finally {
		if (name !== null && !args.keep) await spawn(['docker', 'rm', '-f', name]);
		if (name !== null && args.keep) console.log(`${TAG} kept container ${name}`);
		if (!args.keep) rmSync(join(scratch, 'source.tar'), { force: true });
	}
}

if (import.meta.main) process.exit(await main());
