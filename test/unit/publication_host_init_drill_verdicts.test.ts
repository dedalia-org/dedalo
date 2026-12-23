/**
 * THE INIT DRILL NEVER CALLS AN UNMEASURED PROPERTY GREEN (closure review
 * cross-diffusion:r3, two S3 findings on scripts/publication_host_init_drill.ts).
 *
 * 1. THE EL systemd-analyze LEG. Each directive the rendered units carry is
 *    probed alone; a probe was "accepted" whenever its output lacked the refusal
 *    wording — so a probe that could not RUN (systemd-analyze missing, the
 *    scratch unwritable, a crash) counted as accepted, its exit status was thrown
 *    away by the trailing `rm`, and nothing proved the probe could refuse at all.
 *    Now the status rides a last `rc=N` line, a probe is accepted only at status
 *    0 without a refusal, anything else that is not a refusal is `unrun` (the leg
 *    fails), and the leg proves the probe first: a bogus directive must be
 *    refused, the bare scaffold must verify clean.
 * 2. --skip. Skipping a REQUIRED leg still printed "OK" and exited 0, and a
 *    --skip naming no leg (a typo) was silently ignored. Now a skipped required
 *    leg is INCOMPLETE (exit 3), and an unknown name is refused (exit 2) before
 *    anything runs.
 * 3. T0-6's REAL-HOST LEG (copy-media-web-user): the only gate where the agent's
 *    real unit (UMask=0027) and a web server running as another user meet. It
 *    runs in every world and is required — so the EL record cannot be green
 *    without it — and its mode verdict never calls an unstat-ed path right.
 *
 * 4. THE EL fapolicyd LEG'S STATIC CHECK required literal lines — `allow perm=open dir=<bun>/ :
 *    dir=<state>/publication_api/v2/releases/` — but since a039471f07 the rule file is a CENSUS whose
 *    tree lines name the directories that CONTAIN agent_dir and the releases
 *    (`dir=/home/<domain>/dedalo/`): the EL9 drill at b18b07dbba went red on a correct file and
 *    measured nothing after. It now asks what the file LETS the Bun do, judged by the engine's own
 *    reader (fapolicydRulesCover). The census below is the file the provisioner wrote on that VM.
 * 5. EACH WORLD'S PREREQUISITES (EL VM, Debian VM, Debian container): a MariaDB on this server
 *    (init's prerequisite since d9b050e858) and the web server the legs start from, installed and
 *    running — said first by --plan, refused (exit 2) before any leg with the exact commands; the
 *    container's image provides them.
 *
 * HERMETIC: the probe script runs through `sh` on THIS host — where no
 * systemd-analyze exists (macOS, the CI image), which is exactly the "probe
 * could not run" case; the verdicts are pure; main() is driven only to its
 * argument refusal / --plan, which touch nothing.
 */

import { describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fapolicydRulesCover } from '../../publication/host_agent/src/provision/fapolicyd_rules.ts';
import {
	BOGUS_DIRECTIVE,
	CannotRun,
	COPY_MEDIA_KEY,
	COPY_MEDIA_PATH,
	containerHostCheck,
	debianHostCheck,
	directiveProbeOutput,
	directiveProbeScript,
	directiveProbeUnit,
	directiveProbeVerdict,
	drillDockerfile,
	drillVerdict,
	drillWorldOf,
	elHostCheck,
	engineRulesCover,
	fapolicydStaticProblems,
	legsFor,
	MARIADB_NOT_RUNNING,
	main,
	modeMismatches,
	PREREQUISITES,
	parseDrillArgs,
	prerequisiteRefusal,
	prerequisitesPlanLine,
	type Runner,
	SCAFFOLD_DIRECTIVE,
	unknownSkips,
} from '../../scripts/publication_host_init_drill.ts';
import {
	getDefaultPublicQualities,
	MEDIA_FILENAME_GRAMMAR,
} from '../../src/core/media/protection.ts';
import { removeScratchDir, scratchDir, scratchFile } from '../helpers/scratch_dir.ts';

describe('the directive probe: accepted only when it ran clean', () => {
	test('a refusal is refused, whatever the status', () => {
		expect(
			directiveProbeVerdict(
				"/run/systemd/system/dd-floor-probe.service:4: Unknown key name 'DdNoSuchKey' in section 'Service', ignoring.\nrc=0\n",
			),
		).toBe('refused');
	});

	test('status 0 and no refusal is accepted; its output is what systemd printed', () => {
		expect(directiveProbeVerdict('rc=0\n')).toBe('accepted');
		expect(directiveProbeOutput('rc=0\n')).toBe('');
		expect(directiveProbeOutput('a warning\nrc=0\n')).toBe('a warning');
	});

	test('a probe that could not run is UNRUN, never accepted', () => {
		expect(directiveProbeVerdict('sh: systemd-analyze: command not found\nrc=127\n')).toBe('unrun');
		expect(directiveProbeVerdict('')).toBe('unrun'); // no status line at all
		expect(directiveProbeVerdict('Failed to open /run/x: Permission denied\nrc=1\n')).toBe('unrun');
		expect(directiveProbeVerdict('rc=1\n')).toBe('unrun');
	});

	test('measured: the real probe script, on a host without systemd-analyze, is unrun', () => {
		const scratch = scratchFile('probe_verdict', 'probe_verdict.service');
		const done = Bun.spawnSync(['sh', '-c', directiveProbeScript(scratch)], {
			stdout: 'pipe',
			stderr: 'pipe',
		});
		removeScratchDir(dirname(scratch));
		const out = done.stdout.toString();
		expect(out).toMatch(/^rc=\d+$/m); // the status survives the trailing rm
		if (Bun.which('systemd-analyze') === null) expect(directiveProbeVerdict(out)).toBe('unrun');
	});

	test('the controls: the bogus directive is in its own unit, the scaffold is the bare oneshot', () => {
		expect(directiveProbeUnit(BOGUS_DIRECTIVE)).toContain('\nDdNoSuchKey=1\n');
		expect(directiveProbeUnit(SCAFFOLD_DIRECTIVE)).toBe(
			'[Unit]\nDescription=dd floor probe\n[Service]\nExecStart=/bin/true\nType=oneshot\n',
		);
	});
});

describe('--skip never turns into OK', () => {
	const LEGS = [
		{ name: 'kit', required: true },
		{ name: 'network-media', required: false },
	];

	test('a skipped REQUIRED leg is INCOMPLETE (exit 3), a skipped optional one is OK', () => {
		expect(drillVerdict({ failed: [], skipped: ['kit'], legs: LEGS })).toEqual({
			code: 3,
			word: 'INCOMPLETE (required leg(s) skipped: kit)',
		});
		expect(drillVerdict({ failed: [], skipped: ['network-media'], legs: LEGS })).toEqual({
			code: 0,
			word: 'OK',
		});
		expect(drillVerdict({ failed: ['kit'], skipped: [], legs: LEGS }).code).toBe(1);
	});

	test('a --skip naming no leg of the run is found', () => {
		expect(unknownSkips(['kti', 'kit'], LEGS)).toEqual(['kti']);
		// every known name (required and optional) is dropped, every unknown one kept
		expect(unknownSkips(['network-media', 'kti', 'kit', 'nope'], LEGS)).toEqual(['kti', 'nope']);
	});

	test('main refuses an unknown --skip (exit 2) before it touches anything', async () => {
		const error = spyOn(console, 'error').mockImplementation(() => {});
		try {
			expect(await main(['--plan', '--skip', 'no-such-leg'])).toBe(2);
			expect(String(error.mock.calls[0]?.[0])).toContain('no-such-leg');
		} finally {
			error.mockRestore();
		}
	});

	test('control: a --skip naming a real leg passes the refusal (--plan touches nothing)', async () => {
		const log = spyOn(console, 'log').mockImplementation(() => {});
		try {
			const first = String(
				(await import('../../scripts/publication_host_init_drill.ts')).legsFor({
					family: 'debian',
					inPlace: false,
					record: false,
					capture: null,
					mediaNfs: null,
					skip: [],
					keep: false,
					plan: true,
				})[0]?.name,
			);
			expect(await main(['--plan', '--skip', first])).toBe(0);
		} finally {
			log.mockRestore();
		}
	});
});

describe('copy-media-web-user (T0-6 on a real host)', () => {
	const legs = (argv: string[]) => {
		const args = parseDrillArgs(argv);
		if ('error' in args) throw new Error(args.error);
		return legsFor(args);
	};

	test('runs in every world, required, after the root grant (its configtest door is proven first)', () => {
		for (const argv of [
			['--family', 'debian'],
			['--family', 'debian', '--in-place'],
			['--family', 'el', '--in-place'],
		]) {
			const all = legs(argv);
			const leg = all.find((l) => l.name === 'copy-media-web-user');
			expect(leg?.required, argv.join(' ')).toBe(true);
			expect(leg?.family).toBe('both');
			expect(leg?.inPlaceOnly).toBeUndefined();
			expect(all.findIndex((l) => l.name === 'copy-media-web-user')).toBeGreaterThan(
				all.findIndex((l) => l.name === 'agent-root-grant'),
			);
		}
	});

	test('its media path is a public quality on the generic test TLD, and its key is what Rule B stats', () => {
		// The quality segment (type/quality, as the public-quality list names it) is an ENGINE public quality.
		const quality = COPY_MEDIA_PATH.split('/').slice(0, 2).join('/');
		expect(getDefaultPublicQualities()).toContain(quality);
		// The key, through the ENGINE's own filename grammar (the one Rule B's include is built from).
		const match = COPY_MEDIA_PATH.match(new RegExp(MEDIA_FILENAME_GRAMMAR));
		expect(match).not.toBeNull();
		expect(`${match?.[1]}_${match?.[2]}`).toBe(COPY_MEDIA_KEY);
		expect(COPY_MEDIA_KEY.startsWith('test')).toBe(true);
	});

	test('modeMismatches: right modes pass; a 0750 level, a 0640 marker and an unstat-ed path are each named', () => {
		const want = { '/m': '755', '/m/.publication': '755', '/m/.publication/pub/test3_1': '644' };
		expect(
			modeMismatches('755 /m\n755 /m/.publication\n644 /m/.publication/pub/test3_1\n', want),
		).toEqual([]);
		expect(
			modeMismatches('755 /m\n750 /m/.publication\n640 /m/.publication/pub/test3_1\n', want),
		).toEqual([
			'/m/.publication is 750, expected 755',
			'/m/.publication/pub/test3_1 is 640, expected 644',
		]);
		const absent = modeMismatches(
			"755 /m\n755 /m/.publication\nstat: cannot statx '/m/.publication/pub/test3_1': No such file or directory\n",
			want,
		);
		expect(absent).toHaveLength(1);
		expect(absent[0]).toStartWith('/m/.publication/pub/test3_1 not stat-ed');
		// A path whose name only CONTAINS an expected one is not that path.
		expect(modeMismatches('755 /m/x\n', { '/m': '755' })).toHaveLength(1);
	});
});

const BUN = '/home/museum.test/.bun/bin/bun';
const AGENT_DIR = '/home/museum.test/host_agent';
const RELEASES = '/var/lib/dedalo_publication_host/_host/api_v2/museum_test/releases';

/** The census the provisioner rendered on the EL9 drill VM (a039471f07's shape). */
const CENSUS = [
	'# dedalo-fapolicyd-rules: pubhost-drill_museum',
	'# GENERATED by the publication host provisioner (instance drill_museum) - do not edit: it is rewritten. To withdraw it: rm /etc/fapolicyd/rules.d/40-dedalo-pubhost-drill_museum.rules && fagenrules --load',
	'allow perm=execute all : dir=/home/museum.test/.bun/bin/',
	'allow perm=open dir=/home/museum.test/.bun/bin/ : dir=/home/museum.test/host_agent/',
	'allow perm=open dir=/home/museum.test/.bun/bin/ : dir=/home/museum.test/dedalo/',
	'allow perm=open dir=/home/museum.test/.bun/bin/ : dir=/etc/dedalo_publication_host/drill_museum/',
	'allow perm=open dir=/home/museum.test/.bun/bin/ : dir=/var/lib/dedalo_publication_host_init/drill_museum/',
	'allow perm=open dir=/home/museum.test/.bun/bin/ : dir=/var/lib/dedalo_publication_host/_host/',
	'allow perm=open dir=/home/museum.test/.bun/bin/ : path=/etc/dedalo_publication_host/drill_museum.json',
	'allow perm=open all : dir=/home/museum.test/dedalo/publication_api/v1/releases/',
	'allow perm=open all : dir=/home/museum.test/dedalo/publication_api/v1/shared/',
	'allow perm=open all : path=/etc/polkit-1/rules.d/60-dedalo-publication-host-drill_museum.rules',
	'',
].join('\n');

describe('the fapolicyd leg judges what the rule file lets the Bun do, not its spelling', () => {
	test("a039471f07's census (a tree CONTAINING the releases): nothing missing", () => {
		// the spelling the old check required is not in a correct file: that is why it went red
		expect(CENSUS.split('\n')).not.toContain(
			`allow perm=open dir=/home/museum.test/.bun/bin/ : dir=${RELEASES}/`,
		);
		expect(
			fapolicydStaticProblems(CENSUS, BUN, [AGENT_DIR, RELEASES], fapolicydRulesCover),
		).toEqual([]);
	});

	test('a file without the tree that holds the releases: the releases named as not covered', () => {
		const without = CENSUS.split('\n')
			.filter((line) => !line.endsWith(' : dir=/var/lib/dedalo_publication_host/_host/'))
			.join('\n');
		expect(
			fapolicydStaticProblems(without, BUN, [AGENT_DIR, RELEASES], fapolicydRulesCover),
		).toEqual([`no rule lets ${BUN} run and open ${RELEASES}/`]);
	});

	test('a file whose Bun directory may not execute: nothing is covered', () => {
		const noExecute = CENSUS.split('\n')
			.filter((line) => !line.startsWith('allow perm=execute'))
			.join('\n');
		expect(
			fapolicydStaticProblems(noExecute, BUN, [AGENT_DIR, RELEASES], fapolicydRulesCover),
		).toHaveLength(2);
	});

	test('a Bun outside the runtime directory the file names: nothing is covered', () => {
		expect(
			fapolicydStaticProblems(
				CENSUS,
				'/usr/local/libexec/dd_untrusted_bun',
				[AGENT_DIR],
				fapolicydRulesCover,
			),
		).toHaveLength(1);
	});
});

// The prerequisite probes RUN (review 7083628bc8 #1/#4/#5): each world's host check is driven with a
// runner whose prerequisite probe goes through the real `sh`, with PATH holding only stub rpm / dpkg /
// systemctl — a systemctl that says active only for the units named, an rpm/dpkg that knows only the
// packages named — and every other command the check sends answered as a ready host would.
const ACTIVE_ALL = ['mariadb', 'httpd', 'apache2'];
async function probed(
	world: 'el' | 'debian-vm' | 'debian-container',
	host: { readonly active: readonly string[]; readonly packages: readonly string[] },
): Promise<string | null> {
	const dir = scratchDir('drill_prereq');
	try {
		writeFileSync(
			join(dir, 'systemctl'),
			`#!/bin/sh\n[ "$1 $2" = 'is-active --quiet' ] || exit 2\ncase " ${host.active.join(' ')} " in *" $3 "*) exit 0 ;; esac\nexit 3\n`,
		);
		for (const tool of ['rpm', 'dpkg'])
			writeFileSync(
				join(dir, tool),
				`#!/bin/sh\ncase " ${host.packages.join(' ')} " in *" $2 "*) exit 0 ;; esac\nexit 1\n`,
			);
		for (const tool of ['systemctl', 'rpm', 'dpkg']) chmodSync(join(dir, tool), 0o755);
		const runner: Runner = {
			where: 'stub host',
			sh: async (script) => {
				if (script === PREREQUISITES[world].probe) {
					const done = Bun.spawnSync(['/bin/sh', '-c', script], { env: { PATH: dir } });
					return { code: done.exitCode, out: done.stdout.toString(), err: done.stderr.toString() };
				}
				if (script === 'getenforce') return { code: 0, out: 'Enforcing\n', err: '' };
				return { code: 0, out: '', err: '' }; // the Debian VM's binaries: all there
			},
			interactive: () => [],
		};
		const release =
			world === 'el' ? 'ID="rhel"\nVERSION_ID="9.6"\n' : 'ID=debian\nVERSION_ID="13"\n';
		try {
			if (world === 'el') await elHostCheck(runner, release);
			else if (world === 'debian-vm') await debianHostCheck(runner, release);
			else await containerHostCheck(runner);
			return null;
		} catch (error) {
			if (!(error instanceof CannotRun)) throw error;
			return error.message;
		}
	} finally {
		removeScratchDir(dir);
	}
}

describe("each drill world's prerequisites: said first by --plan, refused before any leg", () => {
	const worlds = [
		{
			world: 'el',
			argv: ['--family', 'el', '--in-place'],
			where: 'the EL drill VM',
			command: 'dnf install -y mariadb-server httpd && systemctl enable --now mariadb httpd',
			web: 'httpd',
		},
		{
			world: 'debian-vm',
			argv: ['--family', 'debian', '--in-place'],
			where: 'the Debian drill VM',
			command:
				'apt-get install -y mariadb-server apache2 && systemctl enable --now mariadb apache2',
			web: 'apache2',
		},
		{
			world: 'debian-container',
			argv: ['--family', 'debian'],
			where: 'the Debian drill container (its image, drillDockerfile, provides them)',
			command:
				'apt-get install -y mariadb-server apache2 && systemctl enable --now mariadb apache2',
			web: 'apache2',
		},
	] as const;

	for (const w of worlds) {
		test(`${w.world}: the run's world and its commands; the pure refusal is null on nothing missing`, () => {
			const args = parseDrillArgs(w.argv);
			if ('error' in args) throw new Error(args.error);
			expect(drillWorldOf(args)).toBe(w.world);
			expect(PREREQUISITES[w.world].command).toBe(w.command);
			expect(prerequisiteRefusal(w.world, '')).toBeNull();
			expect(prerequisiteRefusal(w.world, '\n')).toBeNull();
		});

		test(`${w.world}: a fresh host (no MariaDB, no ${w.web}) — the host check refuses, naming each, with the exact commands`, async () => {
			expect(await probed(w.world, { active: [], packages: [] })).toBe(
				`${w.where} is not ready: ${MARIADB_NOT_RUNNING}, ${w.web} is not installed, ${w.web} is not running (init stops at "needs your action" without them). As root, first: ${w.command}`,
			);
		});

		test(`${w.world}: ${w.web} installed but stopped — refused for that alone`, async () => {
			expect(await probed(w.world, { active: ['mariadb'], packages: [w.web] })).toBe(
				`${w.where} is not ready: ${w.web} is not running (init stops at "needs your action" without them). As root, first: ${w.command}`,
			);
		});

		test(`${w.world}: everything running — the host check passes`, async () => {
			expect(await probed(w.world, { active: ACTIVE_ALL, packages: [w.web] })).toBeNull();
		});

		// review #5: MariaDB is judged as init judges it — a server running here — not by a package
		// name (MariaDB.org's MariaDB-server runs mysqld/mysql units under another package)
		for (const unit of ['mysqld', 'mysql'])
			test(`${w.world}: MariaDB from another package, running as ${unit} — not refused`, async () => {
				expect(
					await probed(w.world, { active: [unit, w.web], packages: ['MariaDB-server', w.web] }),
				).toBeNull();
			});

		test(`${w.world}: --plan says the prerequisites first, touching nothing`, async () => {
			const lines: string[] = [];
			const log = console.log;
			console.log = (line: string) => lines.push(line);
			try {
				expect(await main([...w.argv, '--plan'])).toBe(0);
			} finally {
				console.log = log;
			}
			expect(lines[0]).toBe(prerequisitesPlanLine(w.world));
			expect(lines[0]).toBe(`before the drill, in ${w.where} (refused otherwise): ${w.command}`);
		});
	}

	test("the container's image provides them: mariadb-server and apache2 installed, nginx (not the legs' start) disabled", () => {
		const image = drillDockerfile();
		const installs = image.slice(
			image.indexOf('apt-get install'),
			image.indexOf('systemctl disable nginx'),
		);
		expect(installs).toMatch(/\bmariadb-server\b/);
		expect(installs).toMatch(/\bapache2\b/);
		expect(image).toContain('systemctl disable nginx');
	});
});

// review 7083628bc8 #2/#3: the judge the fapolicyd leg USES — engineRulesCover, the engine's
// fapolicydRulesCover in a CHILD `bun -e` — run for real, and agreeing with the in-process reader.
describe("the fapolicyd leg's real judge (the child) agrees with the engine's reader", () => {
	const WITHOUT = CENSUS.split('\n')
		.filter((line) => !line.endsWith(' : dir=/var/lib/dedalo_publication_host/_host/'))
		.join('\n');
	for (const [name, rules, expected] of [
		['the census', CENSUS, []],
		[
			'the census without the tree holding the releases',
			WITHOUT,
			[`no rule lets ${BUN} run and open ${RELEASES}/`],
		],
	] as const)
		test(`${name}: the child's verdict is the in-process one`, async () => {
			const judge = await engineRulesCover(rules, BUN, [AGENT_DIR, RELEASES]);
			const viaChild = fapolicydStaticProblems(rules, BUN, [AGENT_DIR, RELEASES], judge);
			expect(viaChild).toEqual(
				fapolicydStaticProblems(rules, BUN, [AGENT_DIR, RELEASES], fapolicydRulesCover),
			);
			expect(viaChild).toEqual([...expected]);
			// the judge answers only for what it was asked
			expect(judge([rules], '/elsewhere/bun', AGENT_DIR)).toBe(false);
		}, 30000);
});
