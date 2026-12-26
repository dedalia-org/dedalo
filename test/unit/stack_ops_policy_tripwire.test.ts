/**
 * TRIPWIRE — the shipped stacks carry the operational policy the engine assumes
 * (P2-33 / OPS-09, OPS-10, OPS-11, OPS-12).
 *
 * OPS-09. The engine's self-diagnosis assumes an external actor ("the watchdog
 * must recycle this process"). Under Compose a healthcheck has exactly two
 * consumers — start ordering and the `(unhealthy)` string in `docker ps`;
 * Docker Engine never restarts an unhealthy container and `restart:
 * unless-stopped` fires on process EXIT, which a poisoned or wedged process
 * never does. So NOTHING consumed /health's 503 on the deployment the installer
 * builds. Every shipped stack must now probe /health through the escalating
 * watchdog, at a threshold that EQUALS its own `retries`, and the systemd unit
 * must pull its health timer in rather than leaving it to a typed command.
 *
 * OPS-10. `SERVER_SHUTDOWN_GRACE_MS` defaults to 10000 and the config catalog
 * states the relation as a RULE: "Keep it BELOW the stop timeout of whatever
 * supervises the process, or the supervisor will kill the server before the
 * drain has finished — which defeats the purpose." Docker's default
 * stop_grace_period is 10s. EXACTLY EQUAL is not below: a restart that
 * genuinely needs the drain is SIGKILLed at the boundary, before
 * interruptLive() and closeDatabasePool() run, so a curator mid-save is cut off
 * by a routine `compose up -d` — the one thing the drain exists to prevent.
 *
 * OPS-11. The museum installer's stack omitted the three DB ops keys the
 * reference stack sets, landing operators on the unsafe side of a decision the
 * project had already made.
 *
 * OPS-12. Both stacks enable DEDALO_ACCESS_LOG and neither capped the log
 * driver. Docker's json-file default is UNBOUNDED and writes under
 * /var/lib/docker — the same volume as the database — so an access-logged
 * install fills the host disk and takes Postgres down with it.
 *
 * MEDIA-READ (2026-09-24). The Dockerfile narrowed the engine's umask to 0027
 * (P2-15), so every media file it writes is 640 in 750 directories: owner and
 * GROUP read, the world nothing. The proxy container's worker is a different
 * uid, and no stack gave it the engine's group — so every upload after the
 * narrowing was a 403 while older, 0666 media kept serving and hid it. The
 * systemd deployment already reads media through the group (UMask=0007 + the
 * proxy user in `dedalo`); every stack whose proxy mounts the media volume must
 * do the same by writing the membership into the proxy's /etc/group before nginx
 * starts — `group_add` reaches only the root master, never the workers (measured:
 * workers `Groups: 101`, a 640 file 403s) — and the umask must keep group read.
 *
 * P3-20 (2026-12-20). NO SERVICE MOUNTS deploy/ OR THE CERTIFICATE ROOT WHOLESALE. The
 * local CA's signing key lives in deploy/certs; the backup job mounted all of deploy/ to
 * reach three scripts, and nginx mounted all of deploy/certs to reach one key and one
 * certificate. Every compose file a deployment runs is PARSED (Bun.YAML) and every bind
 * source resolved against the project directory (the repo root: an overlay under deploy/
 * is passed after a root stack file), `${VAR:-default}` read as its default: none may be
 * deploy/certs or a directory above it, nor anything inside it but deploy/certs/served
 * (where deploy/dedalo-tls-rotate.sh publishes the served pair). One named exemption,
 * with its reason. The backup services mount EXACTLY the scripts their loop runs, read
 * from the loop. Planted controls prove the judge reds each spelling.
 *
 * THE LIMIT OF THIS GATE, stated rather than implied: it reads the shipped
 * compose files and the catalog, exactly as the audit did. Nothing here was
 * measured against a running stack.
 */

import { describe, expect, test } from 'bun:test';
import {
	chmodSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import { __test as preflight } from '../../src/core/install/host/stack/preflight.ts';
import {
	productImageServices,
	shippedComposeStacks,
	trackedComposeFiles,
	trackedRepoFiles,
} from '../helpers/deploy_artifact_corpus.ts';
import { scratchRunEntries } from '../helpers/scratch_run_entries.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');

const STACKS = shippedComposeStacks();

const WATCHDOG = 'scripts/ops/container_watchdog.sh';

type ComposeServices = Record<string, { logging?: { options?: Record<string, string> } }>;

/** Every service of a compose file, its anchors resolved. */
function composeServices(stack: string): ComposeServices {
	return (Bun.YAML.parse(read(stack)) as { services: ComposeServices }).services;
}

/** The `dedalo` service block of a compose file. */
function dedaloService(stack: string): string {
	const source = read(stack);
	const start = source.indexOf('\n  dedalo:');
	expect(start, `${stack}: no dedalo service`).toBeGreaterThan(-1);
	const next = source.indexOf('\n  ', source.indexOf('\n', start + 3));
	let end = start + 1;
	for (const match of source.slice(start + 3).matchAll(/\n {2}[a-z_]+:/g)) {
		end = start + 3 + (match.index as number);
		break;
	}
	void next;
	return source.slice(start, end);
}

/**
 * The engine's gid inside the image: `bun` from the oven/bun base (measured
 * 2026-09-24, `id` in the container: gid=1000(bun)). Pinned, not derived — the
 * base image is not readable from the repo.
 */
const ENGINE_GID = '1000';

/** A top-level service block of a compose file, or null. */
function serviceBlock(stack: string, name: string): string | null {
	const source = read(stack);
	const start = source.indexOf(`\n  ${name}:`);
	if (start === -1) return null;
	const rest = source.slice(start + 3);
	const next = rest.match(/\n {2}[a-z_]+:/);
	return source.slice(start, next ? start + 3 + (next.index as number) : source.length);
}

/** Seconds in a compose duration like `30s` / `1m30s`. */
function seconds(value: string): number {
	let total = 0;
	for (const part of value.matchAll(/(\d+)([hms])/g)) {
		const n = Number(part[1]);
		total += part[2] === 'h' ? n * 3600 : part[2] === 'm' ? n * 60 : n;
	}
	return total;
}

describe('the shipped stacks keep the rules the engine states', () => {
	test('the supervisor OUTLASTS the drain, in every stack', () => {
		// The catalog's default, read from the catalog rather than assumed.
		const catalog = read('src/config/catalog/server.ts');
		const block = catalog.slice(catalog.indexOf('SERVER_SHUTDOWN_GRACE_MS:'));
		const drainMs = Number(/default:\s*(\d+)/.exec(block.slice(0, 400))?.[1]);
		expect(drainMs, 'SERVER_SHUTDOWN_GRACE_MS has no numeric default any more').toBeGreaterThan(0);

		for (const stack of STACKS) {
			const service = dedaloService(stack);
			const grace = /stop_grace_period:\s*(\S+)/.exec(service)?.[1];
			expect(
				grace,
				`${stack}: dedalo sets no stop_grace_period — Docker's 10s default EQUALS` +
					' the drain, so the drain is SIGKILLed at the boundary',
			).toBeDefined();
			expect(
				seconds(grace as string) * 1000,
				`${stack}: stop_grace_period must EXCEED SERVER_SHUTDOWN_GRACE_MS (${drainMs}ms), ` +
					'not equal it',
			).toBeGreaterThan(drainMs);
		}
	});

	test('the museum stack is not configured worse than the reference one', () => {
		// OPS-11 is a DIVERGENCE, so the assertion is a comparison: whatever DB ops
		// keys the reference sets, the simple stack sets too.
		const keysOf = (stack: string): string[] =>
			[...read(stack).matchAll(/^ {6}(DB_[A-Z_]+):/gm)].map((m) => m[1] as string).sort();
		const reference = keysOf('docker-compose.yml');
		const simple = new Set(keysOf('docker-compose.simple.yml'));
		expect(reference.length).toBeGreaterThan(3);
		const missing = reference.filter((key) => !simple.has(key));
		expect(
			missing,
			"the museum installer's stack omits DB ops keys the reference stack sets — operators " +
				`land on the unsafe side of a decision already made:\n  ${missing.join('\n  ')}`,
		).toEqual([]);
	});

	test('every service of a stack caps its container log (RDA-724 749)', () => {
		for (const stack of STACKS) {
			const services = composeServices(stack);
			expect(Object.keys(services)).toEqual(expect.arrayContaining(['dedalo', 'nginx']));
			const uncapped = Object.entries(services)
				.filter(([, { logging }]) => {
					const options = logging?.options;
					return options?.['max-size'] === undefined || options['max-file'] === undefined;
				})
				.map(([name]) => name);
			expect(
				uncapped,
				`${stack}: no log cap. Docker's json-file default is UNBOUNDED and writes under ` +
					'/var/lib/docker — the same volume as the database.',
			).toEqual([]);
		}
	});

	test('the container site logs only to the names the nginx image links to stdout/stderr (RDA-724)', () => {
		// Any other path is a file in the container's writable layer: no rotation, no cap.
		const linked = ['/var/log/nginx/access.log', '/var/log/nginx/error.log'];
		for (const site of ['deploy/nginx.docker.conf', 'deploy/nginx.simple.conf']) {
			const logs = [...read(site).matchAll(/^\s*(?:access|error)_log\s+([^;\s]+)/gm)].map(
				(m) => m[1],
			);
			expect(
				logs.filter((path) => path !== 'off' && !linked.includes(path as string)),
				site,
			).toEqual([]);
		}
		expect(read('deploy/nginx.docker.conf')).toContain('access_log /var/log/nginx/access.log;');
	});

	test("every shipped stack's engine probes /health, and the probe ACTS", () => {
		// Three properties, because two of them alone are what the audit found:
		// a probe with no action, and an action with no probe.
		for (const stack of STACKS) {
			const service = dedaloService(stack);
			const probe = /healthcheck:[\s\S]*?test:\s*(\[.*\]|.+)/.exec(service)?.[1] ?? '';
			// WHAT THE PROBE ULTIMATELY CURLS. Either the compose line names
			// /health itself, or it delegates to the watchdog — whose own default
			// probe must then be the one that names it.
			const probed = probe.includes(WATCHDOG) ? `${probe}\n${read(WATCHDOG)}` : probe;
			expect(probed, `${stack}: dedalo's health probe never reaches /health`).toContain(
				'http://localhost/health',
			);
			expect(
				probe,
				`${stack}: the health probe does not run ${WATCHDOG}, so nothing CONSUMES the 503 — ` +
					'Docker Engine never restarts an unhealthy container and `restart: unless-stopped` ' +
					'fires on EXIT, which a poisoned or wedged process never does',
			).toContain(WATCHDOG);
			expect(
				service,
				`${stack}: the escalation lands on the restart policy, so the policy must be there`,
			).toMatch(/restart:\s*unless-stopped/);
			expect(
				/healthcheck:[\s\S]*?retries:\s*(\d+)/.exec(service)?.[1],
				`${stack}: the health probe declares no failure threshold`,
			).toBeDefined();
		}
	});

	test('the escalation threshold is the same number in the script and in every stack', () => {
		const script = read(WATCHDOG);
		const threshold = Number(/^WATCHDOG_THRESHOLD=(\d+)$/m.exec(script)?.[1]);
		expect(threshold, `${WATCHDOG}: no literal WATCHDOG_THRESHOLD any more`).toBeGreaterThan(0);
		for (const stack of STACKS) {
			const retries = Number(
				/healthcheck:[\s\S]*?retries:\s*(\d+)/.exec(dedaloService(stack))?.[1],
			);
			expect(
				retries,
				`${stack}: compose recycles after ${retries} reds and the script escalates after ` +
					`${threshold} — the two halves of one cadence must not drift`,
			).toBe(threshold);
		}
	});

	test('the watchdog script is runnable and inside the image', () => {
		const mode = statSync(join(REPO_ROOT, WATCHDOG)).mode;
		expect(
			mode & 0o111,
			`${WATCHDOG} is not executable — COPY preserves the mode, so the healthcheck would fail ` +
				'open on every container and the stack would look permanently unhealthy',
		).toBeGreaterThan(0);
		// The Dockerfile copies an ALLOWLIST of top-level entries; a healthcheck
		// pointing at a path the image does not carry is a probe that can never run.
		const top = WATCHDOG.split('/')[0] as string;
		expect(
			read('Dockerfile'),
			`Dockerfile: the build-context allowlist does not COPY ${top}/, so ${WATCHDOG} is not in the image`,
		).toMatch(new RegExp(`^COPY ${top} `, 'm'));
	});

	test('the systemd unit pulls its health consumer in with itself', () => {
		const unit = read('deploy/dedalo-ts.service');
		// systemd's WatchdogSec needs sd_notify, which Bun does not speak; the curl
		// timer IS the watchdog here — but a timer nobody enabled consumes nothing.
		expect(
			unit,
			'deploy/dedalo-ts.service: no Wants= on the health timer — the server would run with no ' +
				'consumer for its own 503 unless an operator typed a second enable command',
		).toMatch(/^Wants=dedalo-ts-watchdog\.timer$/m);
		expect(
			unit,
			'deploy/dedalo-ts.service: [Install] does not Also= the health timer, so `systemctl enable ' +
				'dedalo-ts` leaves the watchdog disabled',
		).toMatch(/^Also=dedalo-ts-watchdog\.timer$/m);
		for (const file of ['deploy/dedalo-ts-watchdog.timer', 'deploy/dedalo-ts-watchdog.service']) {
			expect(read(file).length, `${file}: empty`).toBeGreaterThan(100);
		}
	});

	test('the proxy reads media through the engine group, in every stack', () => {
		const entry = read('Dockerfile').match(/^ENTRYPOINT .*umask (\d{4})/m);
		expect(entry, 'Dockerfile: no umask on the ENTRYPOINT line').not.toBeNull();
		// the regex guarantees 4 digits in group 1 once the match is non-null
		const umask = (entry as RegExpMatchArray)[1] ?? '';
		const groupDigit = Number(umask.charAt(2));
		expect(
			groupDigit & 0o4,
			`Dockerfile umask ${umask} strips GROUP read — the proxy reads media ` +
				'through the engine group, so every media file would be a 403',
		).toBe(0);
		let proxies = 0;
		for (const stack of STACKS) {
			const nginx = serviceBlock(stack, 'nginx');
			if (!nginx || !/^\s*- media:\/srv\/dedalo\/media/m.test(nginx)) continue;
			proxies++;
			// group_add is NOT enough and is not accepted as proof: it reaches only
			// the root master; each worker's initgroups("nginx") rebuilds its
			// groups from /etc/group (measured 2026-09-24, workers `Groups: 101`).
			// The stack must write the membership into /etc/group before nginx starts.
			const command = nginx.match(/^\s*command:[^\n]*\n?((?:\s{6,}[^\n]*\n?)*)/m);
			const text = command ? command[0] : '';
			const group = text.match(/addgroup -g (\d+) (\w+)/);
			expect(
				group?.[1],
				`${stack}: nginx mounts the media volume but its command creates no gid-${ENGINE_GID} group — ` +
					'under umask 0027 every newly written media file is a 403 (group_add alone does not reach the workers)',
			).toBe(ENGINE_GID);
			expect(
				text,
				`${stack}: nginx's command does not put the worker user into the engine group`,
			).toContain(`addgroup nginx ${(group as RegExpMatchArray)[2]}`);
			expect(
				text.indexOf('addgroup'),
				`${stack}: the group must be set up BEFORE nginx starts`,
			).toBeLessThan(text.indexOf("nginx -g 'daemon off;'"));
		}
		expect(proxies, 'anti-vacuity: no stack proxy mounting media was found').toBeGreaterThan(1);
	});

	test('every writable named volume of an image-built service is created bun-owned in the image', () => {
		// BACKUPS (2026-10-08). The `backups` volume was added to both stacks on
		// 2026-08-30 but never to the Dockerfile's mkdir/chown line, so it came up
		// root-owned under a `bun` process: the CLI install died at `→ directories`
		// and the backup service wrote nothing — for five weeks, green. A named
		// volume inherits the image path's ownership ONLY if the image has that path.
		const writable = read('Dockerfile').match(
			/^RUN mkdir -p ([^\n\\]+)\\\n\s*&& chown -R bun:bun ([^\n]+)$/m,
		);
		expect(
			writable,
			'Dockerfile: no `mkdir -p … && chown -R bun:bun …` writable-trees line',
		).not.toBeNull();
		const made = new Set(((writable as RegExpMatchArray)[1] ?? '').trim().split(/\s+/));
		const owned = new Set(((writable as RegExpMatchArray)[2] ?? '').trim().split(/\s+/));
		let checked = 0;
		// WHICH services run the image is an OUTCOME, not a spelling (installer
		// unification D2): the stacks stopped building (`build: .`) and name a pinned
		// `${DEDALO_IMAGE:-localhost/dedalo}:…` instead, which a spelling match would
		// have silently stopped seeing. The helper interpolates the file as compose does.
		let services = 0;
		for (const stack of STACKS) {
			for (const name of productImageServices(stack)) {
				const block = serviceBlock(stack, name);
				if (!block) continue;
				services++;
				for (const mount of block.matchAll(/^\s+- ([a-z_]+):(\/[^:\s]*)(:ro)?\s*(#.*)?$/gm)) {
					if (mount[3]) continue; // read-only: ownership is irrelevant
					const path = mount[2] as string;
					checked++;
					expect(
						made.has(path) && owned.has(path),
						`${stack}: service '${name}' mounts the named volume '${mount[1]}' writable at ${path}, ` +
							'but the Dockerfile does not create it bun-owned — the volume comes up root-owned and every write is EACCES',
					).toBe(true);
				}
			}
		}
		// Floor: dedalo + backup in each of the two root stacks.
		expect(
			services,
			'anti-vacuity: the product-image services were not found',
		).toBeGreaterThanOrEqual(4);
		expect(
			checked,
			'anti-vacuity: no writable named-volume mount of an image-built service was found',
		).toBeGreaterThan(5);
	});

	test('RCX-072: the engine reads its database dumps where the backup service writes them', () => {
		// The trial stack once took real nightly dumps into the `backups` volume while
		// its engine looked in <privateDir>/backups/db: the panel said "never", every
		// destructive door refused as "no recent backup", and the restore door could
		// not reach an image update's dump. In EVERY stack with a backup service: the
		// engine's DEDALO_BACKUP_DIR is the service's --dir, on a volume both mount.
		let pairs = 0;
		for (const stack of STACKS) {
			const backup = serviceBlock(stack, 'backup');
			const engine = serviceBlock(stack, 'dedalo');
			if (backup === null || engine === null) continue;
			const dir = /dedalo-db-backup\.sh"?[^\n]*--dir (\S+)/.exec(backup)?.[1];
			if (dir === undefined) continue;
			pairs++;
			const engineDir = /^\s+DEDALO_BACKUP_DIR:\s*"?([^"\s]+)"?/m.exec(engine)?.[1];
			expect(
				engineDir,
				`${stack}: the engine does not set DEDALO_BACKUP_DIR (the backup service writes ${dir})`,
			).toBe(dir);
			const mountOf = (block: string): Map<string, string> =>
				new Map(
					[...block.matchAll(/^\s+- ([a-z_]+):(\/[^:\s]*)(:ro)?\s*(#.*)?$/gm)].map((m) => [
						m[1] as string,
						m[2] as string,
					]),
				);
			const covering = (mounts: Map<string, string>) =>
				[...mounts].find(([, path]) => dir === path || dir.startsWith(`${path}/`))?.[0];
			const written = covering(mountOf(backup));
			expect(written, `${stack}: the backup service mounts no volume over ${dir}`).toBeDefined();
			expect(
				covering(mountOf(engine)),
				`${stack}: the engine does not mount the volume '${written}' the dumps are written to`,
			).toBe(written);
		}
		expect(
			pairs,
			'anti-vacuity: both root stacks have an engine + backup pair',
		).toBeGreaterThanOrEqual(2);
	});

	test('a backup service cannot report healthy over an unwritable /backups, and promises its stores', () => {
		// The failure marker lives IN /backups, so a marker-only probe is blind to
		// the one failure that stops the marker being written (measured 2026-10-08).
		let services = 0;
		for (const stack of STACKS) {
			const backup = serviceBlock(stack, 'backup');
			if (!backup?.includes('/backups/BACKUP_FAILED')) continue;
			services++;
			const probe = backup.match(/^\s+test: \[[^\n]*\]$/m)?.[0] ?? '';
			expect(
				probe,
				`${stack}: the backup healthcheck does not require /backups to be writable`,
			).toContain('test -w /backups');
			expect(
				probe,
				`${stack}: the backup healthcheck no longer reads the failure marker`,
			).toContain('test ! -e /backups/BACKUP_FAILED');
			expect(
				backup,
				`${stack}: the backup loop does not declare DEDALO_BACKUP_EXPECTED_STORES — a store that never ran is invisible`,
			).toMatch(/export DEDALO_BACKUP_EXPECTED_STORES="[^"]+"/);
		}
		expect(services, 'anti-vacuity: no stack backup service was found').toBeGreaterThan(1);
	});

	/**
	 * RDA-1487. The loop and the probe of a stack's own backup service, RUN over a
	 * scratch /backups and deploy/: what `docker compose ps` would say after one day.
	 * The stub clock ends the loop at its second sleep, as a stop does.
	 */
	function backupServiceAfterOneRun(stack: string, step: 'real' | 'unreadable' | 'missing') {
		const root = mkdtempSync(join(tmpdir(), 'dedalo_stack_backup_'));
		try {
			const backups = join(root, 'backups');
			const [deploy, bin] = ['deploy', 'bin'].map((name) => join(root, name));
			for (const dir of [deploy, backups, bin]) mkdirSync(dir as string);
			const script = (path: string, body: string) =>
				writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
			if (step !== 'missing')
				cpSync(
					join(REPO_ROOT, 'deploy/dedalo-backup-step.sh'),
					join(deploy as string, 'dedalo-backup-step.sh'),
				);
			if (step === 'unreadable') chmodSync(join(deploy as string, 'dedalo-backup-step.sh'), 0);
			for (const name of ['dedalo-db-backup.sh', 'dedalo-tree-backup.sh'])
				script(join(deploy as string, name), 'exit 0');
			script(
				join(bin as string, 'sleep'),
				`[ -e '${root}/slept' ] && kill -TERM "$PPID"; : > '${root}/slept'`,
			);
			const service = (
				Bun.YAML.parse(read(stack)) as {
					services: { backup: { entrypoint: string[]; healthcheck: { test: string[] } } };
				}
			).services.backup;
			const here = (text: string | undefined) =>
				(text ?? '')
					.replaceAll('$$', '$')
					.replaceAll('/opt/dedalo/master_dedalo/deploy', deploy as string)
					.replaceAll('/tmp/dedalo-backup-status', join(root, 'status'))
					.replaceAll('/backups', backups);
			const env = {
				PATH: `${bin}:/usr/bin:/bin`,
				DEDALO_BACKUP_KEEP: '3',
				DEDALO_BACKUP_STATE_DIR: backups,
			};
			const loop = Bun.spawnSync(['/bin/sh', '-c', here(service.entrypoint.at(-1))], {
				env,
				timeout: 20_000,
			});
			const probe = Bun.spawnSync(['/bin/sh', '-c', here(service.healthcheck.test.at(-1))], {
				env,
			});
			return {
				ended: loop.exitCode,
				healthy: probe.exitCode === 0,
				files: scratchRunEntries(backups),
				said: loop.stderr.toString(),
			};
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}

	test('a backup service whose scripts cannot start is UNHEALTHY and says why; one that ran is healthy (RDA-1487)', () => {
		for (const stack of STACKS) {
			const ran = backupServiceAfterOneRun(stack, 'real');
			expect({ stack, ended: ran.ended, healthy: ran.healthy, files: ran.files }).toEqual({
				stack,
				ended: 0,
				healthy: true,
				files: ['LAST_OK'],
			});
			for (const step of ['unreadable', 'missing'] as const) {
				const blind = backupServiceAfterOneRun(stack, step);
				expect({ stack, step, healthy: blind.healthy, files: blind.files }).toEqual({
					stack,
					step,
					healthy: false,
					files: ['BACKUP_FAILED'],
				});
				expect(blind.said).toContain('cannot run deploy/dedalo-backup-step.sh');
			}
		}
	});

	test('the installer refuses a checkout whose backup scripts the container could not run (RDA-1487)', () => {
		const { BACKUP_SCRIPTS, backupScriptProblems } = preflight;
		// the census: the scripts each stack mounts into its backup service
		for (const stack of STACKS) {
			const mounted = [
				...(serviceBlock(stack, 'backup') ?? '').matchAll(/- \.\/deploy\/([^:]+):/g),
			];
			expect({ stack, scripts: mounted.map((m) => m[1]).sort() }).toEqual({
				stack,
				scripts: [...BACKUP_SCRIPTS].sort(),
			});
		}
		const checkout = mkdtempSync(join(tmpdir(), 'dedalo_stack_checkout_'));
		try {
			mkdirSync(join(checkout, 'deploy'));
			const paths = BACKUP_SCRIPTS.map((name) => join(checkout, 'deploy', name));
			for (const path of paths) writeFileSync(path, '');
			const at = (mode: number) => {
				for (const path of paths) chmodSync(path, mode);
				return backupScriptProblems(checkout).join('\n');
			};
			expect(at(0o755)).toBe('');
			for (const mode of [0o600, 0o644]) expect(at(mode)).toContain(`chmod a+rx ${paths[0]}`);
			// 0700: open only when the checkout is the image account's own
			expect(at(0o700) === '').toBe(process.getuid?.() === 1000);
		} finally {
			rmSync(checkout, { recursive: true, force: true });
		}
	});

	test('the optional databases: the engine’s own database name, and a manual that names each password (RDA-1419)', () => {
		const services = composeServices('docker-compose.yml') as unknown;
		const { pgvector, postgres } = services as Record<
			string,
			{ environment: Record<string, string> }
		>;
		expect(pgvector?.environment.POSTGRES_DB).toBe(
			`\${DEDALO_RAG_DB_NAME:-${CONFIG_CATALOG.RAG_DB_NAME?.default}}`,
		);
		expect(pgvector?.environment.POSTGRES_INITDB_ARGS).toBe(
			postgres?.environment.POSTGRES_INITDB_ARGS,
		);
		// a variable that defaults to EMPTY has no working default: the operator must be told
		const manual = read('docs/install/docker.md');
		const compose = ['mariadb', 'pgvector'].map((name) => serviceBlock('docker-compose.yml', name));
		const empty = [...compose.join('\n').matchAll(/\$\{(\w+):-\}/g)].map((m) => m[1] as string);
		expect(empty.length).toBeGreaterThanOrEqual(2);
		for (const key of empty) expect(manual, key).toMatch(new RegExp(`^${key}=`, 'm'));
		// …and the service itself refuses a first start without it, naming the key (never
		// `:?`: compose interpolates the services of inactive profiles too).
		for (const name of ['mariadb', 'pgvector']) {
			const service = services as Record<string, { entrypoint: string[] }>;
			// a first start: no data directory (the CI image has a MariaDB of its own there)
			const script = (service[name]?.entrypoint.at(-1) ?? '')
				.replaceAll('$$', '$')
				.replaceAll('/var/lib/mysql/', '/nonexistent/');
			const start = Bun.spawnSync(['/bin/sh', '-c', script], {
				env: { PATH: '/usr/bin:/bin', PGDATA: '/nonexistent' },
			});
			const said = start.stderr.toString();
			expect({
				name,
				exit: start.exitCode,
				named: empty.some((key) => said.includes(key)),
			}).toEqual({
				name,
				exit: 1,
				named: true,
			});
			expect(said).toContain('.dedalo.env');
		}
	});

	test('census floor: the walk really found the shipped stacks', () => {
		// The floor lives HERE, in a live test, and not only inside the helper:
		// a floor a helper carries is only asserted where the helper is called.
		expect(
			STACKS.length,
			'census floor: the repo ships at least two compose stacks',
		).toBeGreaterThan(1);
	});

	test('anti-vacuity: the service slices are real', () => {
		for (const stack of STACKS) {
			const service = dedaloService(stack);
			expect(service.length, `${stack}: empty dedalo slice`).toBeGreaterThan(200);
			expect(service).toContain('restart: unless-stopped');
		}
	});
});

// ── P3-20: no service mounts deploy/ or the certificate root wholesale ─────────────────

/** The compose files a DEPLOYMENT runs: the stacks, their deploy/ overlays, the build overlay. */
const DEPLOYMENT_COMPOSE = [...trackedComposeFiles(), 'deploy/compose.build.yml'].sort();
/**
 * Not a deployment: ci/compose.yml runs the CI job container over a CI checkout, which
 * holds no install's certificates. Named, so a new compose file is judged unless it is
 * named here with its reason.
 */
const NOT_DEPLOYMENT: Record<string, string> = {
	'ci/compose.yml': 'the CI job container over a CI checkout — no install certificate exists there',
};

/** The certificate root, and the ONE directory under it a service may mount. */
const CERT_ROOT = resolve(REPO_ROOT, 'deploy/certs');
const SERVED = resolve(REPO_ROOT, 'deploy/certs/served');

/**
 * Mounts that are wider on purpose, each with its reason — `file` + the source as
 * spelled. A stale entry (no such mount any more) is red.
 */
const WIDE_MOUNT_EXEMPTIONS: { file: string; source: string; reason: string }[] = [
	{
		file: 'deploy/docker-compose.qnap-dev.yml',
		source: './',
		reason:
			'the developer NAS overlay: the checkout IS the code the engine runs (git pull is its deploy step), over the simple stack — plain HTTP, no local CA is issued on that box',
	},
];

/** `${VAR:-default}` / `${VAR-default}` read as their default; anything else unevaluable throws. */
function expandDefaults(spelled: string, where: string): string {
	const expanded = spelled.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:?-([^}]*)\}/g, '$1');
	if (expanded.includes('${'))
		throw new Error(
			`${where}: '${spelled}' has a variable with no default — the judge cannot read it`,
		);
	return expanded;
}

/** The host side of one volume entry when it is a BIND (short or long syntax), else null. */
function bindSource(entry: unknown, where: string): string | null {
	if (typeof entry === 'string') {
		const source = expandDefaults(entry, where).split(':')[0] as string;
		// A named volume is a bare name; a bind is a path.
		return /^[.~/]/.test(source) || source.includes('/') ? source : null;
	}
	if (entry !== null && typeof entry === 'object') {
		const { type, source } = entry as { type?: unknown; source?: unknown };
		if (type === 'bind' && typeof source === 'string') return expandDefaults(source, where);
		return null;
	}
	throw new Error(`${where}: a volume entry the judge does not model: ${JSON.stringify(entry)}`);
}

/** Is `path` the certificate root, a directory above it, or inside it outside served/? */
function exposesCertRoot(path: string): boolean {
	const fromRoot = relative(path, CERT_ROOT);
	const above = fromRoot === '' || (!fromRoot.startsWith('..') && !fromRoot.startsWith(sep));
	const inside = path.startsWith(`${CERT_ROOT}${sep}`);
	const served = path === SERVED || path.startsWith(`${SERVED}${sep}`);
	return above || (inside && !served);
}

/** Every bind mount of a compose text: [service, source as spelled, resolved]. */
function bindMounts(file: string, text: string): [string, string, string][] {
	const doc = Bun.YAML.parse(text) as { services?: Record<string, { volumes?: unknown[] }> } | null;
	const out: [string, string, string][] = [];
	for (const [service, body] of Object.entries(doc?.services ?? {})) {
		for (const entry of body?.volumes ?? []) {
			const source = bindSource(entry, `${file} ${service}`);
			if (source !== null) out.push([service, source, resolve(REPO_ROOT, source)]);
		}
	}
	return out;
}

/** The faults of one compose text: every bind that exposes the certificate root. */
function wideMounts(file: string, text: string): string[] {
	return bindMounts(file, text)
		.filter(([, , path]) => exposesCertRoot(path))
		.map(([service, source]) => `${service}: ${source}`);
}

describe('P3-20: no service mounts deploy/ or the certificate root wholesale', () => {
	test('every deployment compose file is judged, or named as not one', () => {
		const tracked = trackedRepoFiles()
			.filter((path) => /(^|\/)(docker-)?compose[^/]*\.ya?ml$/.test(path))
			.sort();
		expect(tracked.length).toBeGreaterThanOrEqual(4);
		expect(
			tracked.filter((path) => !DEPLOYMENT_COMPOSE.includes(path) && !(path in NOT_DEPLOYMENT)),
		).toEqual([]);
		expect(DEPLOYMENT_COMPOSE.length).toBeGreaterThanOrEqual(4);
	});

	test('no bind mount exposes deploy/certs (or deploy/, or the checkout) — but the named exemption', () => {
		const faults: string[] = [];
		const used = new Set<string>();
		for (const file of DEPLOYMENT_COMPOSE) {
			for (const fault of wideMounts(file, read(file))) {
				const exemption = WIDE_MOUNT_EXEMPTIONS.find(
					(each) => each.file === file && fault.endsWith(`: ${each.source}`),
				);
				if (exemption === undefined) faults.push(`${file} ${fault}`);
				else used.add(`${exemption.file} ${exemption.source}`);
			}
		}
		expect(faults).toEqual([]);
		expect(
			WIDE_MOUNT_EXEMPTIONS.map((each) => `${each.file} ${each.source}`).filter(
				(key) => !used.has(key),
			),
			'a stale exemption: that mount is gone — remove the entry',
		).toEqual([]);
	});

	test('nginx mounts the served pair (deploy/certs/served) and nothing else of deploy/certs', () => {
		for (const stack of STACKS) {
			const nginx = bindMounts(stack, read(stack)).filter(([service]) => service === 'nginx');
			const certs = nginx.filter(
				([, , path]) => path === CERT_ROOT || path.startsWith(`${CERT_ROOT}${sep}`),
			);
			expect({ stack, certs: certs.map(([, , path]) => relative(REPO_ROOT, path)) }).toEqual({
				stack,
				certs: ['deploy/certs/served'],
			});
		}
	});

	test('each backup service mounts EXACTLY the deploy/ scripts its loop runs', () => {
		let services = 0;
		for (const stack of STACKS) {
			const doc = Bun.YAML.parse(read(stack)) as {
				services: Record<string, { volumes?: unknown[]; entrypoint?: unknown }>;
			};
			const backup = doc.services.backup;
			if (backup === undefined) continue;
			services += 1;
			const loop = JSON.stringify(backup.entrypoint ?? '');
			const runs = [
				...new Set([...loop.matchAll(/\$\$D\/([a-z0-9._-]+\.sh)/g)].map((m) => m[1] as string)),
			].sort();
			const mounted = bindMounts(stack, read(stack))
				.filter(([service]) => service === 'backup')
				.map(([, , path]) => relative(REPO_ROOT, path))
				.filter((path) => path.startsWith('deploy/'))
				.map((path) => path.slice('deploy/'.length))
				.sort();
			expect(runs.length, `${stack}: the backup loop names no script`).toBeGreaterThanOrEqual(3);
			expect({ stack, mounted }).toEqual({ stack, mounted: runs });
		}
		expect(services, 'anti-vacuity: no stack backup service was found').toBeGreaterThan(1);
	});

	test('controls: the judge reds every spelling of a wide mount, and only those', () => {
		const planted = (volumes: string) =>
			wideMounts('planted.yml', `services:\n  x:\n    image: a\n    volumes:\n${volumes}`);
		for (const wide of [
			'      - ./deploy:/x',
			'      - ./deploy/:/x:ro',
			'      - ./deploy/certs:/x:ro',
			'      - .:/x',
			'      - ./:/x',
			'      - ./deploy/certs/dedalo-issuing-ca.key:/k:ro',
			'      - ${C:-./deploy/certs}:/x',
			'      - type: bind\n        source: ./deploy\n        target: /x',
		]) {
			expect({ wide, faults: planted(wide).length }).toEqual({ wide, faults: 1 });
		}
		for (const fine of [
			'      - ./deploy/certs/served:/etc/dedalo/certs:ro',
			'      - ./deploy/dedalo-backup-step.sh:/x/dedalo-backup-step.sh:ro',
			'      - ./deploy/${CONF:-nginx.docker.conf}:/etc/nginx/conf.d/default.conf:ro',
			'      - media:/srv/dedalo/media:ro',
			'      - type: volume\n        source: deploy\n        target: /x',
		]) {
			expect({ fine, faults: planted(fine) }).toEqual({ fine, faults: [] });
		}
		expect(() => planted('      - ${UNSET}:/x')).toThrow(/no default/);
	});
});
