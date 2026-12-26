/**
 * install.sh IS THE BOOTSTRAP, AND ONLY THAT (terminal installer phase 4,
 * 2026-10-12): Linux on x86_64/aarch64, the RELEASE verified first, Bun at the
 * release's pin verified against the release's committed hash table (and Bun's
 * own SHASUMS when fetched), the installer's dependencies, then `exec` of the
 * TypeScript installer with the operator's arguments untouched.
 *
 * EXECUTED, never read: the script runs under `sh` (dash on Debian/Ubuntu — no
 * bash-isms) with STUB `uname`, `curl` and `bun` first on PATH and real
 * fixture archives (zip/tar built here), in a scratch HOME — nothing is
 * downloaded, nothing runs as root.
 *
 *  (a) END TO END: a verified `--release` archive is staged, its pin read, the
 *      fake Bun zip fetched and checked against ITS table and the fetched
 *      SHASUMS, the dependencies installed (`--frozen-lockfile --production
 *      --ignore-scripts`), and the installer exec'd with EXACTLY the operator's
 *      argv (spaces, quotes, a literal `$HOME`, a leading `--`), stdin kept;
 *      `--no-env-file --no-install --config=<the release's bunfig>`. A secret in
 *      the environment reaches the installer and NO argv (curl's, bun's).
 *      On macOS (Darwin, Apple silicon) the same run verifies the darwin asset
 *      against the release's `.bun-sha256-darwin` — the docker and trial routes
 *      run from a Mac with Docker Desktop (the production route's own System
 *      check refuses a Mac); a Linux table alone does not vouch for it.
 *  (b) REFUSALS (exit 3, nothing exec'd): neither Linux nor macOS; `--release` without its
 *      sha256 (no "confirm on the terminal" instead); a wrong sha256 (nothing
 *      extracted); an archive naming a member outside itself; a cached Bun zip
 *      that no longer matches the table (re-hashed on EVERY reuse, then
 *      removed); Bun's SHASUMS disagreeing with the table (both refused);
 *      `--wizard` (retired); a missing `unzip` or `curl` (require_tool — the
 *      bootstrap runs before host_packages, so it names the package).
 *  (d) UNDER SUDO (campaign 3 C3-24): `--route production` on a Linux system
 *      the route does not support is refused BEFORE anything is fetched or
 *      installed, with the installer's own sentence — the shell table held
 *      equal to os_support.ts OS_ROWS; root in a checkout that is not root's
 *      installs the dependencies AS ITS OWNER (runuser, a root-owned 0755 copy
 *      of the verified Bun) and never itself; root in its own tree keeps Bun's
 *      package cache under the cache root (never /root/.bun).
 *  (c) THE SAME VERDICTS AS THE PUBLICATION HOST AGENT'S BOOTSTRAP
 *      (publication/host_agent/deploy/install.sh — the model it follows): its
 *      `pick_asset` and `verify_bun` against this one's `pick_asset` and
 *      `verify_bun_zip` + `unpack_bun`, over the same fixtures — accept and
 *      refuse alike.
 *
 * DB-FREE, network-free (the hermetic tier runs it). Needs `zip` and `tar`
 * (the CI image ships them — absent is RED, never a skip).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	OS_ROWS,
	osRowOf,
	parseOsRelease,
	unsupportedOsSentence,
} from '../../src/core/install/host/os_support.ts';
import { __test as preflight } from '../../src/core/install/host/stack/preflight.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const INSTALL_SH = join(REPO_ROOT, 'install.sh');
const AGENT_SH = join(REPO_ROOT, 'publication/host_agent/deploy/install.sh');
const scratch = mkdtempSync(join(tmpdir(), 'dedalo_install_bootstrap_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PIN = '1.4.2';
/**
 * The x86_64 Bun asset install.sh picks ON THIS HOST: the stubbed `uname -m` says
 * x86_64, but pick_asset reads the REAL /proc/cpuinfo (AVX2 → bun-linux-x64, else
 * -baseline). Pinning one name made the gate pass on an AVX2-less arm64 image and
 * fail on GitHub's x64 runner (2026-10-13). Same rule as install.sh, so the fixture
 * is the asset the script really asks for; DECOY_ASSET is the other one.
 */
function hostX64Asset(): string {
	const cpuinfo = existsSync('/proc/cpuinfo') ? readFileSync('/proc/cpuinfo', 'utf8') : '';
	return /\bavx2\b/.test(cpuinfo) ? 'bun-linux-x64' : 'bun-linux-x64-baseline';
}
const ASSET = hostX64Asset();
const DECOY_ASSET = ASSET === 'bun-linux-x64' ? 'bun-linux-x64-baseline' : 'bun-linux-x64';
const SIGNED_BY = 'F'.repeat(40);
const SECRET = 'Zz-Bootstrap-Secret-91q';

let counter = 0;
function dir(name: string): string {
	counter += 1;
	const path = join(scratch, `${counter}_${name}`);
	mkdirSync(path, { recursive: true });
	return path;
}

function sha256File(path: string): string {
	return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function run(
	argv: string[],
	options: { cwd: string; env?: Record<string, string>; stdin?: string },
) {
	const child = Bun.spawnSync(argv, {
		cwd: options.cwd,
		env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', ...options.env },
		stdin: options.stdin === undefined ? undefined : new TextEncoder().encode(options.stdin),
		stdout: 'pipe',
		stderr: 'pipe',
	});
	return {
		code: child.exitCode ?? -1,
		stdout: child.stdout.toString(),
		stderr: child.stderr.toString(),
	};
}

// ── fixtures ─────────────────────────────────────────────────────────────────

/**
 * A fake Bun zip (`<asset>/bun`): a shell script answering `--version` with
 * `version`, and recording every other call — its argv NUL-separated, whether
 * a secret was in its environment, its stdin — into $BUN_RECORD.
 */
function bunZip(at: string, version = PIN, asset = ASSET): string {
	const stage = dir('bunzip');
	mkdirSync(join(stage, asset));
	writeFileSync(
		join(stage, asset, 'bun'),
		[
			'#!/bin/sh',
			`if [ "$1" = --version ]; then echo ${version}; exit 0; fi`,
			'[ -n "${BUN_RECORD:-}" ] || exit 0',
			'printf "%s\\0" "$@" >> "$BUN_RECORD"',
			'printf "\\n--env:%s\\n" "${DEDALO_INSTALL_ROOT_PASSWORD:+present}" >> "$BUN_RECORD"',
			'case " $* " in *" install "*) exit 0 ;; esac',
			'printf "\\n--stdin:%s\\n" "$(cat)" >> "$BUN_RECORD"',
			'',
		].join('\n'),
	);
	chmodSync(join(stage, asset, 'bun'), 0o755);
	const zip = join(at, `${asset}.zip`);
	const made = run(['zip', '-q', '-r', zip, asset], { cwd: stage });
	expect(made.code, made.stderr).toBe(0);
	return zip;
}

const LINUX_ASSETS = ['bun-linux-aarch64', 'bun-linux-x64-baseline', 'bun-linux-x64'];
const DARWIN_ASSETS = ['bun-darwin-aarch64', 'bun-darwin-x64-baseline', 'bun-darwin-x64'];

/** A committed hash table (`.bun-sha256` / `.bun-sha256-darwin`): pin, signer, one row per asset. */
function table(zipSha: string, pin = PIN, assets = LINUX_ASSETS, asset = ASSET): string {
	return [
		`# bun-v${pin}`,
		`# signed-by: ${SIGNED_BY}`,
		...assets.map((name) => `${name === asset ? zipSha : 'e'.repeat(64)}  ${name}.zip`),
		'',
	].join('\n');
}

/** A release archive (tar.gz, one top-level dedalo_code/) of a tree pinned to `zipSha`. */
function release(zipSha: string, extra: (tree: string) => void = () => {}): string {
	const stage = dir('release');
	const tree = join(stage, 'dedalo_code');
	mkdirSync(join(tree, 'scripts'), { recursive: true });
	writeFileSync(join(tree, 'scripts/install.ts'), 'console.log("the installer");\n');
	writeFileSync(join(tree, '.bun-version'), `${PIN}\n`);
	writeFileSync(join(tree, '.bun-sha256'), table(zipSha));
	writeFileSync(join(tree, 'package.json'), '{}\n');
	writeFileSync(join(tree, 'bun.lock'), '{}\n');
	writeFileSync(join(tree, 'bunfig.toml'), 'console.depth = 1\n');
	extra(tree);
	const archive = join(stage, 'dedalo_code.tar.gz');
	const made = run(['tar', '-czf', archive, 'dedalo_code'], { cwd: stage });
	expect(made.code, made.stderr).toBe(0);
	return archive;
}

/** Stubs first on PATH: uname (Linux x86_64 unless told), curl (serves FIXTURES/<basename>, logs argv). */
function stubs(fixtures: string, kernel = 'Linux', machine = 'x86_64'): string {
	const bin = dir('bin');
	writeFileSync(
		join(bin, 'uname'),
		`#!/bin/sh\ncase "$1" in -s) echo ${kernel} ;; -m) echo ${machine} ;; *) echo ${kernel} ;; esac\n`,
	);
	writeFileSync(
		join(bin, 'curl'),
		[
			'#!/bin/sh',
			'printf "%s\\0" "$@" >> "$CURL_LOG"; printf "\\n" >> "$CURL_LOG"',
			'out=""; url=""',
			'while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift 2 ;; *) url=$1; shift ;; esac; done',
			`cp "${fixtures}/$(basename "$url")" "$out"`,
			'',
		].join('\n'),
	);
	chmodSync(join(bin, 'uname'), 0o755);
	chmodSync(join(bin, 'curl'), 0o755);
	return bin;
}

interface BootRun {
	code: number;
	stderr: string;
	/** The exec'd installer's argv (null: nothing exec'd). */
	installer: string[] | null;
	/** Every bun call's argv (dependencies included). */
	calls: string[][];
	secretSeen: boolean;
	stdin: string | null;
	curl: string;
	cache: string;
}

/**
 * A scratch host root (the installer's own seam, marked) whose os-release the
 * production gate reads — never this machine's (default: a supported system).
 */
function hostRoot(
	osRelease = 'ID=ubuntu\nVERSION_ID="26.04"\nPRETTY_NAME="Ubuntu 26.04 LTS"\n',
): string {
	const root = dir('hostroot');
	mkdirSync(join(root, '.dedalo_install_scratch'));
	mkdirSync(join(root, 'etc'));
	writeFileSync(join(root, 'etc/os-release'), osRelease);
	return root;
}

/** Run the bootstrap end to end. */
function boot(
	args: string[],
	options: {
		fixtures: string;
		kernel?: string;
		machine?: string;
		stdin?: string;
		cache?: string;
		root?: string;
		/** Another curl than the one that serves the fixtures (its whole text). */
		curl?: string;
	},
): BootRun {
	const home = dir('home');
	const bin = stubs(options.fixtures, options.kernel, options.machine);
	if (options.curl !== undefined) writeFileSync(join(bin, 'curl'), options.curl);
	const cache = options.cache ?? dir('cache');
	const record = join(home, 'bun.record');
	const curlLog = join(home, 'curl.log');
	const result = run(['sh', INSTALL_SH, ...args], {
		cwd: home,
		env: {
			PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
			HOME: home,
			XDG_CACHE_HOME: cache,
			BUN_RECORD: record,
			CURL_LOG: curlLog,
			DEDALO_INSTALL_ROOT_PASSWORD: SECRET,
			DEDALO_INSTALL_HOST_ROOT: options.root ?? hostRoot(),
		},
		...(options.stdin === undefined ? {} : { stdin: options.stdin }),
	});
	const text = existsSync(record) ? readFileSync(record, 'utf8') : '';
	const blocks = text
		.split(/\n--env:[^\n]*\n(?:--stdin:[^\n]*\n)?/)
		.filter((block) => block !== '');
	const calls = blocks.map((block) =>
		block.split('\0').filter((word, index, all) => index < all.length - 1 || word !== ''),
	);
	const installer =
		calls.find((argv) => argv.some((word) => word.endsWith('/scripts/install.ts'))) ?? null;
	return {
		code: result.code,
		stderr: result.stderr,
		installer,
		calls,
		secretSeen: /--env:present/.test(text),
		stdin: /--stdin:([^\n]*)/.exec(text)?.[1] ?? null,
		curl: existsSync(curlLog) ? readFileSync(curlLog, 'utf8') : '',
		cache,
	};
}

/** A fixture set: the Bun zip, Bun's SHASUMS (agreeing unless told), a release pinned to the zip. */
function fixtureSet(options: { sumsSha?: string } = {}) {
	const fixtures = dir('fixtures');
	const zip = bunZip(fixtures);
	const sha = sha256File(zip);
	writeFileSync(
		join(fixtures, 'SHASUMS256.txt'),
		`${options.sumsSha ?? sha}  ${ASSET}.zip\n${'0'.repeat(64)}  ${DECOY_ASSET}.zip\n`,
	);
	const archive = release(sha);
	return { fixtures, zip, sha, archive, archiveSha: sha256File(archive) };
}

// ── (a) end to end ───────────────────────────────────────────────────────────

describe('the bootstrap runs end to end under sh (a)', () => {
	test('release verified first, Bun verified, dependencies installed, the installer exec’d with the argv untouched', () => {
		const set = fixtureSet();
		const operatorArgs = [
			'--route',
			'production',
			'--entity-label',
			'Museo \'Nacional\' de "Arte"',
			'--information=$HOME a  b',
			'--',
			'--odd',
		];
		const result = boot(
			['--release', set.archive, '--release-sha256', set.archiveSha, '--', ...operatorArgs],
			{
				fixtures: set.fixtures,
				stdin: 'typed by the operator',
			},
		);
		expect(result.stderr).toContain('Installing the installer');
		expect(result.code, result.stderr).toBe(0);
		// The dependencies: the release's lockfile, production, no lifecycle scripts — and, its
		// stdout a pipe (the installer's plain mode), no progress bar (campaign 3b N25).
		expect(result.calls[0]).toEqual([
			'install',
			'--frozen-lockfile',
			'--production',
			'--ignore-scripts',
			'--no-progress',
		]);
		// The installer: the hand-over flags, the release's bunfig, then EXACTLY the operator's argv.
		const argv = result.installer ?? [];
		expect(argv.slice(0, 2)).toEqual(['--no-env-file', '--no-install']);
		expect(argv[2]).toMatch(
			/^--config=.*\/release\/[0-9a-f]{64}\/tree\/run\.\d+\.\w+\/bunfig\.toml$/,
		);
		expect(argv[3]).toMatch(/\/release\/[0-9a-f]{64}\/tree\/run\.\d+\.\w+\/scripts\/install\.ts$/);
		expect(argv.slice(4)).toEqual(operatorArgs);
		expect(result.stdin).toBe('typed by the operator');
		// The secret reached the installer through its environment — and no argv.
		expect(result.secretSeen).toBe(true);
		expect(result.calls.flat().some((word) => word.includes(SECRET))).toBe(false);
		expect(result.curl).not.toContain(SECRET);
		// What was fetched: the zip and Bun's SHASUMS, https only, from the pin's release.
		const fetched = result.curl
			.split('\n')
			.filter((line) => line !== '')
			.map((line) =>
				line
					.split('\0')
					.filter((word) => word !== '')
					.at(-1),
			);
		expect(fetched).toEqual([
			`https://github.com/oven-sh/bun/releases/download/bun-v${PIN}/${ASSET}.zip`,
			`https://github.com/oven-sh/bun/releases/download/bun-v${PIN}/SHASUMS256.txt`,
		]);
		expect(result.curl).toContain('--proto\0=https\0');
		// The cache: the verified zip kept (a host step reuses it), private.
		expect(existsSync(join(result.cache, 'dedalo-install/bun', PIN, `${ASSET}.zip`))).toBe(true);
		expect(statMode(join(result.cache, 'dedalo-install'))).toBe(0o700);
	});

	test('a second run reuses the cached zip, RE-HASHED (no download); a tampered one is refused and removed', () => {
		const set = fixtureSet();
		const cache = dir('cache');
		const args = ['--release', set.archive, '--release-sha256', set.archiveSha, '--', '--plan'];
		expect(boot(args, { fixtures: set.fixtures, cache }).code).toBe(0);
		const again = boot(args, { fixtures: set.fixtures, cache });
		expect(again.code, again.stderr).toBe(0);
		expect(again.curl).toBe('');
		const cached = join(cache, 'dedalo-install/bun', PIN, `${ASSET}.zip`);
		writeFileSync(cached, 'tampered bytes');
		const tampered = boot(args, { fixtures: set.fixtures, cache });
		expect(tampered.code).toBe(3);
		expect(tampered.stderr).toContain('not the pinned release (removed)');
		expect(tampered.installer).toBeNull();
		expect(existsSync(cached)).toBe(false);
	});

	/** curl for one run: writes half of what it was asked for, then fails with `exit`. */
	function brokenCurl(exit: number): string {
		return `#!/bin/sh\nprintf '%s\\0' "$@" >> "$CURL_LOG"\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && printf half > "$2"; shift; done\nexit ${exit}\n`;
	}

	test('a download is bounded in time, and one that broke off is never kept: the next run downloads again (RDA-1560)', () => {
		const set = fixtureSet();
		const cache = dir('cache');
		const args = ['--release', set.archive, '--release-sha256', set.archiveSha, '--', '--plan'];
		const zips = join(cache, 'dedalo-install/bun', PIN);
		for (const [exit, said] of [
			[18, 'curl exit 18'],
			[28, 'timed out'],
		] as const) {
			const broken = boot(args, { fixtures: set.fixtures, cache, curl: brokenCurl(exit) });
			expect(broken.code).toBe(3);
			expect(broken.stderr).toContain('download failed: ');
			expect(broken.stderr).toContain(said);
			expect(broken.installer).toBeNull();
			// Neither the half file curl wrote nor the cached name stays.
			const half = /\0-o\0([^\0]+)\0/.exec(broken.curl)?.[1] ?? '';
			expect(half.startsWith(`${zips}/`), half).toBe(true);
			expect([half, join(zips, `${ASSET}.zip`)].map((path) => existsSync(path))).toEqual([
				false,
				false,
			]);
			for (const limit of ['--connect-timeout', '--max-time'])
				expect(broken.curl).toMatch(new RegExp(`\\0${limit}\\0[1-9][0-9]*\\0`));
		}
		const again = boot(args, { fixtures: set.fixtures, cache });
		expect(again.code, again.stderr).toBe(0);
		expect(again.curl).toContain(`${ASSET}.zip`);
		expect(existsSync(join(zips, `${ASSET}.zip`))).toBe(true);
	});

	test('a second run of the same release never touches the tree or the Bun a first, still running installer uses; what ended runs left is removed (RDA-1722)', async () => {
		const set = fixtureSet();
		const cache = dir('cache');
		const args = ['--release', set.archive, '--release-sha256', set.archiveSha, '--', '--plan'];
		const home = dir('home_first');
		const record = join(home, 'bun.record');
		// The first installer: the fake Bun reads its standard input, held open — it runs until told.
		const first = Bun.spawn(['sh', INSTALL_SH, ...args], {
			cwd: home,
			env: {
				PATH: `${stubs(set.fixtures)}:/usr/bin:/bin:/usr/sbin:/sbin`,
				HOME: home,
				XDG_CACHE_HOME: cache,
				BUN_RECORD: record,
				CURL_LOG: join(home, 'curl.log'),
				DEDALO_INSTALL_HOST_ROOT: hostRoot(),
			},
			stdin: 'pipe',
			stdout: 'ignore',
			stderr: 'ignore',
		});
		try {
			const started = () =>
				existsSync(record) && readFileSync(record, 'utf8').includes('/install.ts');
			for (let waited = 0; !started() && waited < 200; waited += 1) await Bun.sleep(50);
			expect(started(), 'the first installer runs').toBe(true);
			const trees = join(cache, 'dedalo-install/release', set.archiveSha, 'tree');
			const buns = join(cache, 'dedalo-install/bun', PIN);
			const firstTree = readdirSync(trees).map((name) => join(trees, name));
			const runs = () => readdirSync(buns).filter((name) => name.startsWith('run'));
			const firstBun = runs();
			expect([firstTree.length, firstBun.length]).toEqual([1, 1]);
			// What the first run made in its tree (the dependency install's node_modules).
			mkdirSync(join(firstTree[0] as string, 'node_modules'));

			const second = boot(args, { fixtures: set.fixtures, cache });
			expect(second.code, second.stderr).toBe(0);
			expect(first.exitCode, 'the first still runs').toBeNull();
			for (const path of ['scripts/install.ts', 'node_modules'])
				expect(existsSync(join(firstTree[0] as string, path)), path).toBe(true);
			expect(existsSync(join(buns, firstBun[0] as string, 'bun'))).toBe(true);

			first.stdin.end();
			await first.exited;
			// The second's tree became a Docker install's: its record lives in it.
			const secondTree = readdirSync(trees)
				.map((name) => join(trees, name))
				.find((path) => path !== firstTree[0]) as string;
			mkdirSync(join(secondTree, '.dedalo-install'));
			const third = boot(args, { fixtures: set.fixtures, cache });
			expect(third.code, third.stderr).toBe(0);
			expect(existsSync(firstTree[0] as string), 'an ended run leaves nothing').toBe(false);
			expect(existsSync(secondTree), 'a Docker install keeps its tree').toBe(true);
			expect(readdirSync(trees)).toHaveLength(2);
			expect(runs()).toHaveLength(1);
		} finally {
			first.kill();
		}
	});
});

function statMode(path: string): number {
	return Bun.spawnSync([
		'stat',
		process.platform === 'darwin' ? '-f' : '-c',
		process.platform === 'darwin' ? '%Lp' : '%a',
		path,
	])
		.stdout.toString()
		.trim()
		.split('')
		.reduce((mode, digit) => mode * 8 + Number(digit), 0);
}

// ── (b) refusals ─────────────────────────────────────────────────────────────

describe('macOS: the docker and trial routes start from a Mac (Docker Desktop) (a)', () => {
	const DARWIN = 'bun-darwin-aarch64';

	/** A release vouching for the darwin zip in `.bun-sha256-darwin` (and NOT in the Linux table). */
	function darwinSet(withDarwinTable: boolean) {
		const fixtures = dir('fixtures_darwin');
		const zip = bunZip(fixtures, PIN, DARWIN);
		const sha = sha256File(zip);
		writeFileSync(join(fixtures, 'SHASUMS256.txt'), `${sha}  ${DARWIN}.zip\n`);
		const archive = release('e'.repeat(64), (tree) => {
			if (withDarwinTable)
				writeFileSync(join(tree, '.bun-sha256-darwin'), table(sha, PIN, DARWIN_ASSETS, DARWIN));
		});
		return { fixtures, archive, archiveSha: sha256File(archive) };
	}

	test('Apple silicon: the darwin asset, verified against .bun-sha256-darwin, the installer exec’d', () => {
		const set = darwinSet(true);
		const result = boot(
			['--release', set.archive, '--release-sha256', set.archiveSha, '--', '--route', 'trial'],
			{ fixtures: set.fixtures, kernel: 'Darwin', machine: 'arm64' },
		);
		expect(result.code, result.stderr).toBe(0);
		expect(result.curl).toContain(`/bun-v${PIN}/${DARWIN}.zip`);
		expect((result.installer ?? []).slice(-2)).toEqual(['--route', 'trial']);
	});

	test('a release without the darwin table: refused, nothing exec’d (the Linux table never vouches for it)', () => {
		const set = darwinSet(false);
		const result = boot(
			['--release', set.archive, '--release-sha256', set.archiveSha, '--', '--route', 'trial'],
			{ fixtures: set.fixtures, kernel: 'Darwin', machine: 'arm64' },
		);
		expect(result.code).toBe(3);
		expect(result.stderr).toContain('no .bun-sha256-darwin');
		expect(result.installer).toBeNull();
	});
});

describe('the bootstrap refuses, exit 3, nothing exec’d (b)', () => {
	const set = fixtureSet();

	const cases: { name: string; args: () => string[]; kernel?: string; sentence: string }[] = [
		{
			name: 'neither Linux nor macOS',
			args: () => ['--', '--plan'],
			kernel: 'FreeBSD',
			sentence:
				'this installer runs on Linux, or on macOS for the trial and Docker routes (this is FreeBSD)',
		},
		{
			name: '--release without its sha256',
			args: () => ['--release', set.archive],
			sentence: '--release needs --release-sha256',
		},
		{
			name: '--release-sha256 given a URL, not the digest (TODO-051)',
			args: () => [
				'--release',
				set.archive,
				'--release-sha256',
				'https://example.org/dedalo/install/code/7.0.0/7.0.0-dev.zip.sha256',
			],
			sentence:
				"--release-sha256 takes the 64 hex digits of the release's sha256, not 'https://example.org/dedalo/install/code/7.0.0/7.0.0-dev.zip.sha256'",
		},
		{
			name: '--release with a wrong sha256',
			args: () => ['--release', set.archive, '--release-sha256', 'a'.repeat(64)],
			sentence: 'refused (nothing was extracted)',
		},
		{
			name: '--release-sha256 without --release',
			args: () => ['--release-sha256', 'a'.repeat(64)],
			sentence: '--release-sha256 without --release',
		},
		// RCX-078: a pasted `--release "$URL" --release-sha256 "$SHA"` with the variables unset is
		// two EMPTY values — refused, never the checkout this file sits in (no published release).
		{
			name: 'an empty --release and an empty --release-sha256 (URL and SHA unset)',
			args: () => ['--release', '', '--release-sha256', '', '--', '--plan'],
			sentence: '--release was given empty (is URL set?)',
		},
		{
			name: 'an empty --release with a sha256',
			args: () => ['--release', '', '--release-sha256', 'a'.repeat(64)],
			sentence: '--release was given empty (is URL set?)',
		},
		{
			name: 'a --release with an empty --release-sha256 (SHA unset)',
			args: () => ['--release', set.archive, '--release-sha256', ''],
			sentence: '--release needs --release-sha256',
		},
		{
			name: 'an empty --release-sha256 without --release',
			args: () => ['--release-sha256', ''],
			sentence: '--release-sha256 without --release',
		},
		// P3-12: an empty --offline-bun (its variable unset) is refused — never a quiet download of
		// what the operator asked to bring (the end-to-end leg below proves nothing is fetched).
		{
			name: 'an empty --offline-bun (its variable unset)',
			args: () => [
				'--offline-bun',
				'',
				'--release',
				set.archive,
				'--release-sha256',
				set.archiveSha,
			],
			sentence: '--offline-bun was given empty',
		},
		{ name: '--wizard (retired)', args: () => ['--wizard'], sentence: '--wizard is retired' },
		{
			name: 'a non-https mirror',
			args: () => ['--mirror', 'http://mirror.example.org'],
			sentence: '--mirror must start with https://',
		},
	];
	for (const item of cases) {
		test(item.name, () => {
			const result = boot(item.args(), {
				fixtures: set.fixtures,
				...(item.kernel === undefined ? {} : { kernel: item.kernel }),
			});
			expect(result.code).toBe(3);
			expect(result.stderr).toContain(item.sentence);
			expect(result.installer).toBeNull();
		});
	}

	test('an empty --offline-bun downloads nothing (P3-12: the given-flag pattern)', () => {
		const result = boot(
			['--offline-bun', '', '--release', set.archive, '--release-sha256', set.archiveSha],
			{ fixtures: set.fixtures },
		);
		expect(result.code).toBe(3);
		expect(result.curl).toBe('');
		expect(result.calls).toEqual([]);
	});

	// The bootstrap runs BEFORE host_packages: a minimal host without unzip or curl
	// is refused naming the package, never a bare "unzip: not found" mid-run.
	test('a missing unzip / curl is refused naming the package to install (require_tool)', () => {
		const empty = dir('empty_path');
		for (const tool of ['unzip', 'curl']) {
			const result = run(
				[
					'/bin/sh',
					'-c',
					`set -- --lib; . "${INSTALL_SH}"; PATH="${empty}"; require_tool ${tool} 'for the test'; echo reached`,
				],
				{ cwd: scratch },
			);
			expect(result.code, tool).toBe(3);
			expect(result.stdout).not.toContain('reached');
			expect(result.stderr).toContain(`${tool} is not installed and is needed for the test`);
			expect(result.stderr).toContain(`apt-get install ${tool}`);
		}
		const present = run(
			['/bin/sh', '-c', `set -- --lib; . "${INSTALL_SH}"; require_tool sh 'x'; echo reached`],
			{ cwd: scratch },
		);
		expect(present.code, present.stderr).toBe(0);
		expect(present.stdout).toContain('reached');
	});

	test('the stage is writable by root alone whatever the umask and the archive modes (RCD-04: the --refresh-units verb judges it)', () => {
		// A 0775 directory in the archive, extracted under umask 0002: every directory
		// from <cache>/release down, and every file, must still carry no group/other write.
		const archive = release('c'.repeat(64), (tree) => {
			mkdirSync(join(tree, 'deploy'));
			writeFileSync(join(tree, 'deploy/x.sh'), '#!/bin/sh\n');
			chmodSync(join(tree, 'deploy'), 0o775);
			chmodSync(join(tree, 'deploy/x.sh'), 0o775);
			chmodSync(tree, 0o775);
		});
		const cache = dir('umask_cache');
		const staged = run(
			[
				'sh',
				'-c',
				`umask 0002; set -- --lib; . "${INSTALL_SH}"; resolve_sha256; stage_release "${archive}" "${sha256File(archive)}" "${cache}"`,
			],
			{ cwd: scratch },
		);
		expect(staged.code, staged.stderr).toBe(0);
		const tree = staged.stdout.trim();
		// <sha256>/tree/<one directory>: the shape the verb's stage judge accepts (isStageShape).
		expect(tree).toMatch(/\/release\/[0-9a-f]{64}\/tree\/run\.\d+\.\w+$/);
		const paths = [
			join(cache, 'release'),
			join(cache, 'release', sha256File(archive)),
			join(cache, 'release', sha256File(archive), 'tree'),
			tree,
			join(tree, 'deploy'),
			join(tree, 'deploy/x.sh'),
		];
		expect(paths.filter((path) => (statMode(path) & 0o022) !== 0)).toEqual([]);
	});

	test('a .tar.gz release staged under a closed umask stays readable and runnable by the containers’ account (RDF-1)', () => {
		const archive = release('d'.repeat(64), (tree) => {
			mkdirSync(join(tree, 'deploy'));
			for (const name of preflight.BACKUP_SCRIPTS) {
				writeFileSync(join(tree, 'deploy', name), '#!/bin/sh\n');
				chmodSync(join(tree, 'deploy', name), 0o755);
			}
			writeFileSync(join(tree, 'deploy/plain.conf'), 'x\n');
			chmodSync(join(tree, 'deploy/plain.conf'), 0o644);
		});
		for (const umask of ['077', '027']) {
			const cache = dir(`closed_umask_${umask}`);
			const staged = run(
				[
					'sh',
					'-c',
					`umask ${umask}; set -- --lib; . "${INSTALL_SH}"; resolve_sha256; stage_release "${archive}" "${sha256File(archive)}" "${cache}"`,
				],
				{ cwd: scratch },
			);
			expect(staged.code, staged.stderr).toBe(0);
			const tree = staged.stdout.trim();
			// the installer's own check of the tree it is about to mount
			expect({ umask, problems: preflight.backupScriptProblems(tree) }).toEqual({
				umask,
				problems: [],
			});
			const modes = ['', 'deploy', `deploy/${preflight.BACKUP_SCRIPTS[0]}`, 'deploy/plain.conf'];
			expect(modes.map((path) => (statMode(join(tree, path)) & 0o777).toString(8))).toEqual([
				'755',
				'755',
				'755',
				'644',
			]);
			// opened below the stage only: the cache above it stays the invoker's own
			expect((statMode(join(cache, 'release')) & 0o077).toString(8)).toBe('0');
		}
	});

	test('as root the umask is pinned to 022, whatever the login carries; another user keeps theirs (RDA-079)', () => {
		const umaskAs = (uid: number) =>
			run(['sh', '-c', `umask 077; set -- --lib; . "${INSTALL_SH}"; root_umask ${uid}; umask`], {
				cwd: scratch,
			}).stdout.trim();
		expect(Number.parseInt(umaskAs(0), 8)).toBe(0o022);
		expect(Number.parseInt(umaskAs(501), 8)).toBe(0o077);
	});

	test('an archive naming a member outside itself is refused before extraction (the member check)', () => {
		const stage = dir('evil');
		// The archive's member list, as stage_release lists it, judged before anything is extracted.
		const names = join(stage, 'names');
		for (const [list, ok] of [
			['dedalo_code/\ndedalo_code/x\n', true],
			['dedalo_code/../evil\n', false],
			['/etc/passwd\n', false],
			['./x\n', false],
		] as const) {
			writeFileSync(names, list);
			const verdict = run(
				['sh', '-c', `set -- --lib; . "${INSTALL_SH}"; member_names_ok "${names}"`],
				{ cwd: stage },
			);
			expect(verdict.code === 0, list).toBe(ok);
		}
	});

	test("Bun's SHASUMS disagreeing with the committed table: both refused", () => {
		const bad = fixtureSet({ sumsSha: 'b'.repeat(64) });
		const result = boot(['--release', bad.archive, '--release-sha256', bad.archiveSha], {
			fixtures: bad.fixtures,
		});
		expect(result.code).toBe(3);
		expect(result.stderr).toContain('SHASUMS256.txt disagrees with .bun-sha256');
		expect(result.installer).toBeNull();
	});
});

// ── (c) the host agent's verdicts ────────────────────────────────────────────

describe("the same verdicts as the publication host agent's bootstrap (c)", () => {
	/** Run `body` with a script's library loaded (and $SHA256 resolved). */
	function lib(script: string, body: string, cwd: string) {
		return run(['sh', '-c', `set -- --lib; . "${script}"; resolve_sha256; ${body}`], { cwd });
	}

	test('pick_asset: the same asset (or refusal) for every CPU', () => {
		const work = dir('cpu');
		writeFileSync(join(work, 'avx2'), 'flags : fpu avx avx2\n');
		writeFileSync(join(work, 'noavx2'), 'flags : fpu sse2\n');
		for (const [machine, cpuinfo] of [
			['x86_64', 'avx2'],
			['x86_64', 'noavx2'],
			['x86_64', 'absent'],
			['aarch64', 'avx2'],
			['arm64', 'avx2'],
			['riscv64', 'avx2'],
		] as const) {
			const ours = lib(INSTALL_SH, `pick_asset ${machine} ${cpuinfo}`, work);
			const theirs = lib(AGENT_SH, `pick_asset ${machine} ${cpuinfo}`, work);
			expect({ machine, cpuinfo, code: ours.code, out: ours.stdout }).toEqual({
				machine,
				cpuinfo,
				code: theirs.code,
				out: theirs.stdout,
			});
		}
	});

	test('verify: accept and refuse alike over the same zips, tables and SHASUMS', () => {
		const fixtures = dir('vfix');
		const zip = bunZip(fixtures);
		const sha = sha256File(zip);
		const wrongVersion = bunZip(dir('vwrong'), '9.9.9');
		const cases: { name: string; zip: string; table: string; sums: string | null }[] = [
			{ name: 'good, no SHASUMS', zip, table: table(sha), sums: null },
			{ name: 'good, SHASUMS agree', zip, table: table(sha), sums: `${sha}  ${ASSET}.zip\n` },
			{ name: 'zip not the table’s', zip, table: table('c'.repeat(64)), sums: null },
			{
				name: 'SHASUMS disagree',
				zip,
				table: table(sha),
				sums: `${'d'.repeat(64)}  ${ASSET}.zip\n`,
			},
			{
				name: 'SHASUMS names the asset twice',
				zip,
				table: table(sha),
				sums: `${sha}  ${ASSET}.zip\n${sha}  ${ASSET}.zip\n`,
			},
			{ name: 'table for another pin', zip, table: table(sha, '1.0.0'), sums: null },
			{
				name: 'table without its signer line',
				zip,
				table: table(sha).replace(/^# signed-by.*\n/m, ''),
				sums: null,
			},
			{
				name: 'a binary answering another version',
				zip: wrongVersion,
				table: table(sha256File(wrongVersion)),
				sums: null,
			},
		];
		const verdicts: boolean[] = [];
		for (const item of cases) {
			const work = dir('verify');
			writeFileSync(join(work, 'table'), item.table);
			const sums = item.sums === null ? '-' : join(work, 'sums');
			if (item.sums !== null) writeFileSync(sums, item.sums);
			const copy = (name: string) => {
				const target = join(work, name);
				writeFileSync(target, readFileSync(item.zip));
				return target;
			};
			const ours = lib(
				INSTALL_SH,
				`verify_bun_zip "${copy('ours.zip')}" "${sums}" ${ASSET} ${PIN} "${join(work, 'table')}" && unpack_bun "${join(work, 'ours.zip')}" ${ASSET} "${join(work, 'ours_run')}" ${PIN}`,
				work,
			);
			const theirs = lib(
				AGENT_SH,
				`verify_bun "${copy('theirs.zip')}" "${sums}" ${ASSET} ${PIN} "${join(work, 'table')}" "${join(work, 'theirs_run')}"`,
				work,
			);
			expect({ case: item.name, ok: ours.code === 0 }).toEqual({
				case: item.name,
				ok: theirs.code === 0,
			});
			verdicts.push(ours.code === 0);
		}
		// Not vacuous: the fixtures produce BOTH verdicts.
		expect(verdicts.filter(Boolean).length).toBe(2);
		expect(verdicts.filter((ok) => !ok).length).toBe(cases.length - 2);
	});
});

// ── (d) under sudo: the OS gate first, root never writes in a user's checkout ─

describe('under sudo: the production OS gate, and the dependencies as the checkout owner (d — campaign 3 C3-24)', () => {
	/** Run `body` with the bootstrap's library loaded. */
	function lib(body: string, env: Record<string, string> = {}, cwd = scratch) {
		return run(['sh', '-c', `set -- --lib; . "${INSTALL_SH}"; ${body}`], {
			cwd,
			env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', ...env },
		});
	}

	/** An os-release file. */
	function osRelease(id: string, version: string, pretty: string): string {
		const path = join(dir('osr'), 'os-release');
		writeFileSync(path, `ID="${id}"\nVERSION_ID="${version}"\nPRETTY_NAME="${pretty}"\n`);
		return path;
	}

	test("the shell table IS os_support.ts's: every supported row passes, its words are supportedOsList()", () => {
		for (const row of OS_ROWS) {
			for (const id of row.ids) {
				const version = row.versionMajor.includes('.') ? row.versionMajor : `${row.versionMajor}.1`;
				const file = osRelease(id, version, `${id} ${version}`);
				const gate = lib(`production_os_gate "${file}" Linux --route production; echo passed`);
				expect(gate.stdout, `${id} ${version}`).toBe('passed\n');
				expect(osRowOf(parseOsRelease(readFileSync(file, 'utf8')))?.id).toBe(row.id);
			}
		}
		for (const [id, version, pretty] of [
			['ubuntu', '24.04', 'Ubuntu 24.04.3 LTS'],
			['rhel', '9.6', 'Red Hat Enterprise Linux 9.6 (Plow)'],
			['debian', '12', 'Debian GNU/Linux 12 (bookworm)'],
			['fedora', '42', 'Fedora Linux 42'],
			['ubuntu', '26.10', 'Ubuntu 26.10'],
		] as const) {
			const file = osRelease(id, version, pretty);
			expect(osRowOf(parseOsRelease(readFileSync(file, 'utf8')))).toBeNull();
			const gate = lib(`production_os_gate "${file}" Linux --route=production; echo passed`);
			expect(gate.code, pretty).toBe(3);
			expect(gate.stderr).toBe(`install.sh: ${unsupportedOsSentence(pretty)}\n`);
		}
	});

	test('only --route production is gated (docker, trial, an interactive start: the installer decides)', () => {
		const file = osRelease('ubuntu', '24.04', 'Ubuntu 24.04.3 LTS');
		for (const args of ['--route docker', '--route trial', '', '--plan --instance x']) {
			expect(lib(`production_os_gate "${file}" Linux ${args}; echo passed`).stdout, args).toBe(
				'passed\n',
			);
		}
		expect(lib(`production_os_gate "${file}" Darwin --route production; echo passed`).stdout).toBe(
			'passed\n',
		);
	});

	test('end to end: --route production on an unsupported system — refused before any download or bun install', () => {
		const set = fixtureSet();
		const result = boot(
			['--release', set.archive, '--release-sha256', set.archiveSha, '--', '--route', 'production'],
			{
				fixtures: set.fixtures,
				root: hostRoot('ID=ubuntu\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04.3 LTS"\n'),
			},
		);
		expect(result.code).toBe(3);
		expect(result.stderr).toContain(unsupportedOsSentence('Ubuntu 24.04.3 LTS'));
		expect(result.curl).toBe('');
		expect(result.calls).toEqual([]);
	});

	test("root in a checkout that is NOT root's: the dependencies are installed BY ITS OWNER (runuser), never by root", () => {
		const work = dir('sudo');
		const tree = join(work, 'checkout');
		mkdirSync(tree);
		const cache = join(work, 'cache');
		mkdirSync(cache);
		const bin = join(work, 'bin');
		mkdirSync(bin);
		const log = join(work, 'log');
		// The verified Bun (root's, in the 0700 cache): records how it was called.
		// … and the environment it saw (P2-5): HOME, a secret of root's, a proxy (allowed), a
		// BUN_* steering variable (not allowed).
		const bun = join(cache, 'bun-verified');
		writeFileSync(
			bun,
			`#!/bin/sh\nprintf 'bun %s|%s|%s|%s|%s|%s\\n' "$*" "\${BUN_INSTALL_CACHE_DIR:-}" "\${HOME-unset}" "\${DEDALO_SECRET_PROBE-unset}" "\${https_proxy-unset}" "\${BUN_CONFIG_REGISTRY-unset}" >> "${log}"\n`,
		);
		chmodSync(bun, 0o755);
		writeFileSync(
			join(bin, 'getent'),
			'#!/bin/sh\necho "operator:x:$2:$2::/home/operator:/bin/sh"\n',
		);
		writeFileSync(
			join(bin, 'runuser'),
			`#!/bin/sh\nprintf 'runuser %s\\n' "$*" >> "${log}"\n[ "$1" = -u ] && shift 2\n[ "$1" = -- ] && shift\nexec "$@"\n`,
		);
		// setsid (RCX-088; absent on macOS): records its argv, then runs the command.
		writeFileSync(
			join(bin, 'setsid'),
			`#!/bin/sh\nprintf 'setsid %s\\n' "$*" >> "${log}"\n[ "$1" = -w ] && shift\nexec "$@"\n`,
		);
		chmodSync(join(bin, 'getent'), 0o755);
		chmodSync(join(bin, 'runuser'), 0o755);
		chmodSync(join(bin, 'setsid'), 0o755);
		// The proxy's URL carries a password: it reaches the install, and no command line (RDA-1076 —
		// setsid and runuser wait with their arguments readable by every account).
		const PROXY = 'http://user:pr0xy%20pass word@proxy.test:3128';
		// Root's environment: a secret, a proxy, a BUN_* variable — and a DEPS_QUIET carrying an
		// argument (P2-6: only the plain mode sets it; the environment's never reaches an argv).
		const env = {
			PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
			DEDALO_SECRET_PROBE: 's3cret',
			https_proxy: PROXY,
			HTTP_PROXY: `${PROXY}\nBUN_CONFIG_REGISTRY=http://second.line/`,
			BUN_CONFIG_REGISTRY: 'http://registry.invalid/',
			DEPS_QUIET: '--registry=http://registry.invalid/',
		};
		const done = lib(`install_deps "${bun}" "${tree}" 0 "${cache}" Linux ${PIN}`, env, work);
		expect(done.code, done.stderr).toBe(0);
		const shared = join(cache, 'bun-shared', PIN, 'bun');
		const lines = readFileSync(log, 'utf8').trim().split('\n');
		// A NEW session, waited for (setsid -w): no controlling terminal of root's (RCX-088); under
		// `env -i` with the allowlist (P2-5): a fixed PATH, the OWNER's home, the proxy — nothing else
		// (a value of two lines is left out: its second line names no variable of the install).
		expect(lines).toHaveLength(3);
		const ownerEnv =
			'env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/home/operator /bin/sh -c ';
		const ownerInstall = ` sh ${shared} install --frozen-lockfile --production --ignore-scripts`;
		expect(lines[0]?.startsWith(`setsid -w runuser -u operator -- ${ownerEnv}`), lines[0]).toBe(
			true,
		);
		expect(lines[1]?.startsWith(`runuser -u operator -- ${ownerEnv}`), lines[1]).toBe(true);
		for (const argv of lines.slice(0, 2)) {
			expect(argv.endsWith(ownerInstall), argv).toBe(true);
			expect(argv).not.toContain('proxy.test');
			expect(argv).not.toContain('pr0xy');
		}
		expect(lines[2]).toBe(
			`bun install --frozen-lockfile --production --ignore-scripts||/home/operator|unset|${PROXY}|unset`,
		);
		// The copy it runs is root's to replace, not the operator's: 0755 (others read and run it).
		expect(statMode(shared)).toBe(0o755);
		expect(statMode(join(cache, 'bun-shared', PIN))).toBe(0o755);
		expect(done.stderr).toContain(`as operator (the owner of ${tree}`);
		// Root's own tree (a staged --release): root installs, its package cache under the cache root.
		writeFileSync(log, '');
		const own = lib(`install_deps "${bun}" "${tree}" 0 "${cache}" Darwin ${PIN}`, env, work);
		expect(own.code, own.stderr).toBe(0);
		expect(readFileSync(log, 'utf8')).toBe(
			`bun install --frozen-lockfile --production --ignore-scripts|${cache}/bun-install-cache|unset|s3cret|${PROXY}|http://registry.invalid/\n`,
		);
		// Not root: as before (its own HOME's cache), no runuser.
		writeFileSync(log, '');
		expect(
			lib(`install_deps "${bun}" "${tree}" 1000 "${cache}" Linux ${PIN}`, env, work).code,
		).toBe(0);
		expect(readFileSync(log, 'utf8')).toBe(
			`bun install --frozen-lockfile --production --ignore-scripts||unset|s3cret|${PROXY}|http://registry.invalid/\n`,
		);
	});

	test('an existing node_modules is never trusted for existing: the frozen install runs every time (P3-12)', () => {
		const work = dir('partial');
		const tree = join(work, 'checkout');
		// A node_modules that LOOKS whole — a package.json and every dependency's own: the
		// shortcut P3-12 removed trusted less than this. It proves nothing; the install runs.
		mkdirSync(join(tree, 'node_modules', 'alpha'), { recursive: true });
		writeFileSync(join(tree, 'package.json'), '{"dependencies":{"alpha":"1.0.0"}}\n');
		writeFileSync(join(tree, 'node_modules', 'alpha', 'package.json'), '{"name":"alpha"}\n');
		const cache = join(work, 'cache');
		mkdirSync(cache);
		const log = join(work, 'log');
		const bun = join(cache, 'bun-verified');
		writeFileSync(bun, `#!/bin/sh\nprintf 'bun %s\\n' "$*" >> "${log}"\n`);
		chmodSync(bun, 0o755);
		const done = lib(`install_deps "${bun}" "${tree}" 1000 "${cache}" Darwin ${PIN}`, {}, work);
		expect(done.code, done.stderr).toBe(0);
		expect(readFileSync(log, 'utf8')).toBe(
			'bun install --frozen-lockfile --production --ignore-scripts\n',
		);
	});

	test('what the always-run install DOES, measured with the real Bun (P3-12): a half-filled tree completed, transitives included; a whole one byte-identical; dev dependencies kept', () => {
		// No registry: `file:` packages and their lockfile. a (production) → b (a's own
		// dependency), d (development). The REAL Bun this suite runs on (.bun-version), through
		// install_deps itself — the argv the installer actually runs, not a copy of it.
		const work = dir('realbun');
		const tree = join(work, 'checkout');
		const pkg = (name: string, body: Record<string, unknown>) => {
			mkdirSync(join(tree, 'pkgs', name), { recursive: true });
			writeFileSync(
				join(tree, 'pkgs', name, 'package.json'),
				JSON.stringify({ name, version: '1.0.0', ...body }),
			);
		};
		pkg('a', { dependencies: { b: 'file:../b' } });
		pkg('b', {});
		pkg('d', {});
		writeFileSync(
			join(tree, 'package.json'),
			JSON.stringify({
				name: 't',
				version: '1.0.0',
				dependencies: { a: 'file:./pkgs/a' },
				devDependencies: { d: 'file:./pkgs/d' },
			}),
		);
		const cache = join(work, 'cache');
		mkdirSync(cache);
		const env = { HOME: work };
		// A developer's checkout: everything installed, dev dependencies included, lockfile written.
		const first = Bun.spawnSync([process.execPath, 'install'], {
			cwd: tree,
			env: {
				...env,
				PATH: '/usr/bin:/bin',
				BUN_INSTALL_CACHE_DIR: join(cache, 'bun-install-cache'),
			},
			stdout: 'pipe',
			stderr: 'pipe',
		});
		expect(first.exitCode, first.stderr.toString()).toBe(0);
		const installed = (rel: string) => existsSync(join(tree, 'node_modules', rel, 'package.json'));
		expect(['a', 'a/node_modules/b', 'd'].map(installed)).toEqual([true, true, true]);
		// An install killed mid-way: a direct package's manifest and a transitive package gone.
		rmSync(join(tree, 'node_modules', 'a', 'package.json'));
		rmSync(join(tree, 'node_modules', 'a', 'node_modules', 'b'), { recursive: true });
		const deps = `install_deps "${process.execPath}" "${tree}" 0 "${cache}" Darwin ${PIN}`;
		const half = lib(deps, env, work);
		expect(half.code, half.stderr).toBe(0);
		expect(['a', 'a/node_modules/b', 'd'].map(installed), 'completed; dev kept').toEqual([
			true,
			true,
			true,
		]);
		// Whole now: the run every later install makes changes nothing.
		const snapshot = () =>
			readdirSync(join(tree, 'node_modules'), { recursive: true, withFileTypes: true })
				.filter((entry) => entry.isFile())
				.map((entry) => {
					const path = join(entry.parentPath, entry.name);
					return `${path.slice(tree.length)} ${sha256File(path)}`;
				})
				.sort();
		const before = snapshot();
		const whole = lib(deps, env, work);
		expect(whole.code, whole.stderr).toBe(0);
		expect(snapshot()).toEqual(before);
	});

	test("the checkout owner's install FAILING is a failure (deps_failed), with its output shown", () => {
		const work = dir('ownerfail');
		const tree = join(work, 'checkout');
		mkdirSync(tree);
		const cache = join(work, 'cache');
		mkdirSync(cache);
		const bin = join(work, 'bin');
		mkdirSync(bin);
		const bun = join(cache, 'bun-verified');
		writeFileSync(bun, '#!/bin/sh\necho "error: registry unreachable"\nexit 1\n');
		chmodSync(bun, 0o755);
		writeFileSync(
			join(bin, 'getent'),
			'#!/bin/sh\necho "operator:x:$2:$2::/home/operator:/bin/sh"\n',
		);
		writeFileSync(join(bin, 'runuser'), '#!/bin/sh\nshift 3\nexec "$@"\n');
		writeFileSync(join(bin, 'setsid'), '#!/bin/sh\nshift\nexec "$@"\n');
		// fapolicyd not running: the failure is named as the registry
		writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\nexit 3\n');
		for (const tool of ['getent', 'runuser', 'setsid', 'systemctl'])
			chmodSync(join(bin, tool), 0o755);
		const failed = lib(
			`install_deps "${bun}" "${tree}" 0 "${cache}" Linux ${PIN}; echo "reached $?"`,
			{ PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` },
			work,
		);
		expect(failed.code).toBe(3);
		expect(failed.stdout).not.toContain('reached');
		expect(failed.stderr).toContain('error: registry unreachable');
		expect(failed.stderr).toContain('bun install failed');
	});

	test('an owner the account database gives no home is refused before anything runs as it', () => {
		const work = dir('nohome');
		const tree = join(work, 'checkout');
		mkdirSync(tree);
		const cache = join(work, 'cache');
		mkdirSync(cache);
		const bin = join(work, 'bin');
		mkdirSync(bin);
		const log = join(work, 'log');
		writeFileSync(log, '');
		const bun = join(cache, 'bun-verified');
		writeFileSync(bun, `#!/bin/sh\nprintf 'bun %s\\n' "$*" >> "${log}"\n`);
		chmodSync(bun, 0o755);
		writeFileSync(join(bin, 'getent'), '#!/bin/sh\necho "operator:x:$2:$2:::/bin/sh"\n');
		for (const tool of ['runuser', 'setsid'])
			writeFileSync(
				join(bin, tool),
				`#!/bin/sh\nprintf '${tool} %s\\n' "$*" >> "${log}"\nexit 0\n`,
			);
		for (const tool of ['getent', 'runuser', 'setsid']) chmodSync(join(bin, tool), 0o755);
		const refused = lib(
			`install_deps "${bun}" "${tree}" 0 "${cache}" Linux ${PIN}`,
			{ PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` },
			work,
		);
		expect(refused.code).toBe(3);
		expect(refused.stderr).toContain('operator has no home directory');
		expect(readFileSync(log, 'utf8')).toBe('');
	});

	test("root's installer Bun keeps no cache in /root/.bun (campaign C4 S4: the transpiler cache)", () => {
		const cache = dir('rootcache');
		const probe =
			'echo "${BUN_RUNTIME_TRANSPILER_CACHE_PATH-unset}|${BUN_INSTALL_CACHE_DIR-unset}"';
		expect(lib(`root_bun_env 0 "${cache}"; ${probe}`).stdout).toBe(
			`0|${cache}/bun-install-cache\n`,
		);
		// Not root: its own HOME's Bun caches are its business — nothing set.
		expect(lib(`root_bun_env 1000 "${cache}"; ${probe}`).stdout).toBe('unset|unset\n');
	});

	test('plain mode: the dependency install runs uncoloured (NO_COLOR, FORCE_COLOR=0 — campaign 3 C3-58)', () => {
		const work = dir('plain');
		const tree = join(work, 'checkout');
		mkdirSync(tree);
		const cache = join(work, 'cache');
		mkdirSync(cache);
		const log = join(work, 'log');
		// The verified Bun records the colour switches it was run with, and its last argument
		// (`--no-progress` in plain mode: a progress bar moves the cursor — campaign 3b N25).
		const bun = join(cache, 'bun-verified');
		writeFileSync(
			bun,
			`#!/bin/sh\nfor last; do :; done\nprintf '%s|%s|%s\\n' "\${NO_COLOR:-unset}" "\${FORCE_COLOR:-unset}" "$last" >> "${log}"\n`,
		);
		chmodSync(bun, 0o755);
		const deps = `install_deps "${bun}" "${tree}" 1000 "${cache}" Darwin ${PIN}`;
		const colours = (args: string, term: string): string => {
			writeFileSync(log, '');
			const done = lib(`plain_colours ${args}; ${deps}`, { TERM: term }, work);
			expect(done.code, done.stderr).toBe(0);
			return readFileSync(log, 'utf8');
		};
		expect(colours('--plain', 'xterm-256color')).toBe('1|0|--no-progress\n');
		expect(colours('', 'dumb')).toBe('1|0|--no-progress\n');
		// stdout is a pipe here: the installer's plain mode, so uncoloured too.
		expect(colours('--route trial', 'xterm-256color')).toBe('1|0|--no-progress\n');
		// CONTROL: without plain_colours (the full screen), the bar is the bun default.
		writeFileSync(log, '');
		expect(lib(deps, { TERM: 'xterm-256color' }, work).code).toBe(0);
		expect(readFileSync(log, 'utf8')).toBe('unset|unset|--ignore-scripts\n');
		// A full terminal and no --plain: the full-screen run keeps its colours. Measured under a pty
		// where `script` provides one (BSD and util-linux spell it differently).
		const body = `set -- --lib; . "${INSTALL_SH}"; plain_output --route trial && echo plain || echo full`;
		const pty =
			process.platform === 'darwin'
				? ['script', '-q', '/dev/null', 'sh', '-c', body]
				: ['script', '-qec', `sh -c '${body}'`, '/dev/null'];
		if (Bun.which('script') !== null) {
			const full = run(pty, { cwd: work, env: { TERM: 'xterm-256color' } });
			expect(full.stdout).toContain('full');
			expect(full.stdout).not.toContain('plain');
		}
	});

	test('deps_user: a root-owned tree is installed by root itself (nothing to drop to)', () => {
		expect(lib('deps_user / 0 Linux; echo "[$(deps_user / 0 Linux)]"').stdout).toContain('[]');
	});
});
