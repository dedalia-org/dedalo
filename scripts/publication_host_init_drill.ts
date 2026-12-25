#!/usr/bin/env bun
/**
 * THE `provision init` DRILLS — the guided install (engineering/PUBLICATION_HOST_SPEC.md §9,
 * §9.11) end to end on a REAL host: real accounts, real systemd, real polkit, a real
 * PHP-FPM and web-server reload, a real `kill -9` mid-change. Both are local-only
 * (engineering/CI.md, *Local-only drills of the guided install*; the reasons are rows of
 * test/unit/tier_wiring_tripwire.test.ts LOCAL_ONLY_SCRIPTS).
 *
 *   bun run test:pubhost:init       Debian: a disposable PRIVILEGED container with systemd as
 *                                   PID 1, on the CI image's Debian trixie base (its digest is
 *                                   read from ci/Dockerfile), with apache2, nginx, php-fpm and
 *                                   polkitd. Needs a Docker daemon that may start --privileged.
 *   … --in-place (Debian)           Debian: run AS ROOT ON a disposable Debian/Ubuntu VM (systemd at
 *                                   boot, AppArmor enforcing on a real kernel; the container never
 *                                   enforces it). Same marker refusal as EL; the in-place-only legs
 *                                   (no-apparmor-denial) join the plan.
 *   bun run test:pubhost:init:el    EL: `--family el --in-place`, run AS ROOT ON a disposable
 *                                   RHEL/Rocky/Alma 9 or 10 VM with SELinux enforcing. Refuses unless
 *                                   /etc/dedalo_init_drill_host exists and getenforce says
 *                                   Enforcing, so it can never run on a real install.
 *
 * WHAT IT NEVER DOES: import an init module. The guided install is driven ONLY as a child —
 * `sh <source>/publication/host_agent/deploy/install.sh …` and the provisioner CLI — so the
 * drill proves the shipped entry point, and test/unit/tool_lossless_writeback_tripwire's
 * host-agent-package class is untouched. Facts the drill needs from the agent package (the
 * EL ratchet's input list, the S9 rules of a declaration) come from a CHILD `bun -e`.
 *
 * Flags:
 *   --family debian|el     default debian
 *   --in-place             run on THIS host (EL: required; Debian: a disposable Debian/Ubuntu VM
 *                          instead of docker — the only Debian run under a real AppArmor kernel;
 *                          same marker refusal as EL)
 *   --record               EL, after a green run: write the EL drill record (engineering/)
 *   --capture <dir>        in place: keep the raw discovery outputs (the typed fixtures' replacements)
 *   --media-nfs <src>      EL: the NFS export the network-media leg mounts (`host:/export`)
 *   --skip <leg>           skip one leg BY NAME (repeatable); the record lists every skipped leg,
 *                          and a record with a skipped required leg is refused; a name that
 *                          matches no leg of this run is refused (exit 2) — a typo never
 *                          silently runs the leg it meant to skip, nor reads as a skip
 *   --keep                 leave the container (Debian) for inspection
 *   --plan                 print the legs and exit 0, touching nothing
 *
 * Exit: 0 every leg green · 1 a leg red · 2 the drill cannot run here (no docker, not root,
 * no marker, not enforcing, a --skip naming no leg) — RED, never a skip · 3 INCOMPLETE: no leg
 * red, but a REQUIRED leg was skipped — never 'OK' over a property nobody measured.
 *
 * THE PROMPT TABLE (`PROMPTS`) is the one place that knows how init's terminal asks: the
 * source-digest confirmation, `Apply these N changes? [y/N]`, a decision's numbered choice, the
 * hidden secrets asked twice. The secret steps run through a pty (`script -qec`), as the
 * spec requires; the pre-created-API-files variant runs without one (`--yes`).
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { escapeRegExp } from '../test/helpers/regex_escape.ts';

export const REPO_ROOT = resolve(import.meta.dir, '..');
export const AGENT_DIR = join(REPO_ROOT, 'publication/host_agent');
const INSTALL_SH_REL = 'publication/host_agent/deploy/install.sh';
/** Created BY HAND on a drill VM; the EL drill refuses any host without it. */
export const DRILL_HOST_MARKER = '/etc/dedalo_init_drill_host';
/** The EL drill record, written only by `--record` after a green run. */
export const EL_DRILL_RECORD = join(REPO_ROOT, 'engineering/el_drill_record.json');
const TAG = '[init_drill]';

/* ── arguments ─────────────────────────────────────────────────────────────────────── */

export interface DrillArgs {
	readonly family: 'debian' | 'el';
	readonly inPlace: boolean;
	readonly record: boolean;
	readonly capture: string | null;
	readonly mediaNfs: string | null;
	readonly skip: readonly string[];
	readonly keep: boolean;
	readonly plan: boolean;
}

export function parseDrillArgs(argv: readonly string[]): DrillArgs | { readonly error: string } {
	let family: 'debian' | 'el' = 'debian';
	let inPlace = false;
	let record = false;
	let capture: string | null = null;
	let mediaNfs: string | null = null;
	const skip: string[] = [];
	let keep = false;
	let plan = false;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const value = (): string | null => {
			const next = argv[i + 1];
			if (next === undefined || next.startsWith('--')) return null;
			i += 1;
			return next;
		};
		if (arg === '--family') {
			const v = value();
			if (v !== 'debian' && v !== 'el') return { error: '--family is debian or el' };
			family = v;
		} else if (arg === '--in-place') inPlace = true;
		else if (arg === '--record') record = true;
		else if (arg === '--keep') keep = true;
		else if (arg === '--plan') plan = true;
		else if (arg === '--capture') {
			capture = value();
			if (capture === null || !capture.startsWith('/'))
				return { error: '--capture needs an absolute directory' };
		} else if (arg === '--media-nfs') {
			mediaNfs = value();
			if (mediaNfs === null || !/^[A-Za-z0-9.-]+:\/[A-Za-z0-9._/-]*$/.test(mediaNfs))
				return { error: '--media-nfs needs host:/export' };
		} else if (arg === '--skip') {
			const v = value();
			if (v === null) return { error: '--skip needs a leg name' };
			skip.push(v);
		} else return { error: `unknown argument '${arg}'` };
	}
	if (family === 'el' && !inPlace)
		return { error: 'the EL drill runs ON the VM: --family el --in-place' };
	if (capture !== null && !inPlace)
		return { error: "--capture keeps a real host's discovery outputs: --in-place only" };
	if (record && family !== 'el')
		return { error: '--record writes the EL drill record: --family el only' };
	return { family, inPlace, record, capture, mediaNfs, skip, keep, plan };
}

/* ── processes ─────────────────────────────────────────────────────────────────────── */

export interface Done {
	readonly code: number;
	readonly out: string;
	readonly err: string;
}

/** One child, async (the mock HTTPS mirror and the pty runs live beside it). */
export async function spawnText(
	argv: readonly string[],
	opts: { cwd?: string; env?: Record<string, string>; stdin?: string; timeoutMs?: number } = {},
): Promise<Done> {
	const child = Bun.spawn([...argv], {
		cwd: opts.cwd ?? REPO_ROOT,
		env: opts.env ?? {
			PATH: process.env.PATH ?? '/usr/bin:/bin',
			HOME: process.env.HOME ?? '/root',
		},
		stdin: opts.stdin === undefined ? 'ignore' : new Blob([opts.stdin]),
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 600_000);
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	clearTimeout(timer);
	return { code, out, err };
}

/** Where the drill's commands run: inside the container (docker exec) or on this host. */
export interface Runner {
	readonly where: string;
	sh(script: string, opts?: { stdin?: string; timeoutMs?: number }): Promise<Done>;
	/** argv to start a long-lived interactive child (the pty runs) with stdin piped. */
	interactive(script: string): string[];
}

export function dockerRunner(container: string): Runner {
	return {
		where: `container ${container}`,
		sh: (script, opts = {}) =>
			spawnText(['docker', 'exec', '-i', container, 'sh', '-c', script], {
				stdin: opts.stdin,
				timeoutMs: opts.timeoutMs,
			}),
		interactive: (script) => ['docker', 'exec', '-i', container, 'sh', '-c', script],
	};
}

export function localRunner(): Runner {
	return {
		where: 'this host',
		sh: (script, opts = {}) =>
			spawnText(['sh', '-c', script], {
				stdin: opts.stdin,
				timeoutMs: opts.timeoutMs,
				env: {
					PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
					HOME: '/root',
					LC_ALL: 'C',
				},
			}),
		interactive: (script) => ['sh', '-c', script],
	};
}

/**
 * The tar the drill packs the source with: on macOS, bsdtar stores extended attributes as `._<name>`
 * AppleDouble entries, which land in the target's checkout as files of their own — the source
 * digest the drill confirms (computed over the checkout) then differs from the one install.sh
 * computes over its staged copy of the manifest, and every non-terminal run is refused. GNU tar
 * ignores the variable.
 */
const TAR_ENV: Record<string, string> = {
	PATH: process.env.PATH ?? '/usr/bin:/bin',
	HOME: process.env.HOME ?? '/tmp',
	COPYFILE_DISABLE: '1',
};

/** Single-quote one shell word (every value the drill passes is its own constant or a path it made). */
export function q(word: string): string {
	return `'${word.replace(/'/g, `'\\''`)}'`;
}

/* ── the pty and the prompt table ──────────────────────────────────────────────────── */

export interface PromptRule {
	readonly name: string;
	readonly pattern: RegExp;
	/** What to type (a newline is appended); null = the prompt is unexpected → red. */
	readonly answer: (match: RegExpMatchArray, secrets: DrillSecrets) => string | null;
}

export interface DrillSecrets {
	readonly dbPassword: string;
	readonly apiWebUserCode: string;
}

/** The drill's answers to the visible prompts that have no default. */
const DRILL_VISIBLE: Readonly<Record<string, string>> = Object.freeze({
	'MariaDB account for the public APIs (read-only)': 'drill_ro',
	'Databases API v2 reads (names, separated by commas)': 'drill_web',
});

/**
 * HOW INIT ASKS (spec §1.2 TTY). The only place the drill knows it; adjust it with init/tty.ts.
 * Order matters: the first matching rule answers.
 */
const PROMPT_RULES: PromptRule[] = [
	{
		name: 'source digest',
		pattern: /will run as root\. Continue\? \[y\/N\]\s*$/,
		answer: () => 'y',
	},
	// `provision uninstall`'s one question (uninstall.ts askAndRun).
	{
		name: 'uninstall',
		pattern: /Remove the publication agent '[a-z0-9_]+' from this server as listed\? \[y\/N\]\s*$/,
		answer: () => 'y',
	},
	{ name: 'apply changes', pattern: /Apply these \d+ changes\? \[y\/N\]\s*$/, answer: () => 'y' },
	// Once a kit install converged (init/run.ts offerKitRemoval): the kit install.sh was given.
	{
		name: 'remove the kit',
		pattern: /Remove the kit \S+ you gave install\.sh \(a re-run needs no kit\)\? \[y\/N\]\s*$/,
		answer: () => 'y',
	},
	{
		name: 'database password',
		pattern: /(database )?password[^\n]*:\s*$/i,
		answer: (_m, s) => s.dbPassword,
	},
	{
		name: 'API_WEB_USER_CODE',
		pattern: /API_WEB_USER_CODE[^\n]*:\s*$/,
		answer: (_m, s) => s.apiWebUserCode,
	},
	// A decision with a recommended option — init/tty.ts prints its numbered options and then
	// `Your choice [1-2, Enter = <n>]: `. The drill TYPES that number (never a bare Enter). An option
	// that edits a file of the operator's then asks `<label>: type yes to confirm, …: `. Decisions
	// whose only answer is by hand, or that have one option, are not asked at all (init/run.ts
	// askDecisions); one that recommends no option has no rule here, so the drill goes red on it.
	{
		name: 'decision (confirm an edit of an operator file)',
		pattern: /: type yes to confirm[^\n]*:\s*$/,
		answer: () => 'yes',
	},
	{
		name: 'decision (recommended)',
		pattern: /^Your choice \[[^\]\n]*Enter = (\d+)\]:\s*$/m,
		answer: (m) => m[1] ?? null,
	},
	// The visible values with NO default (init/api_questions.ts SECRET_PROMPTS): the drill's own (no
	// database is reached). The read-only account, and the database names when the draft carries
	// none. Every other database question has a default (v1 follows v2's account and database).
	{
		name: 'visible value (no default)',
		pattern:
			/(MariaDB account for the public APIs \(read-only\)|Databases API v2 reads \(names, separated by commas\)): $/,
		answer: (m) => DRILL_VISIBLE[m[1] as string] ?? null,
	},
	// A visible value with its default in brackets: type the default. An EMPTY default (`[]`, the v2
	// socket prompt on a host without a local MariaDB socket: TCP) is answered with Enter.
	{
		name: 'visible value (default)',
		pattern: /\[([^\]\n]{0,200})\]:\s*$/,
		answer: (m) => m[1] ?? null,
	},
];
export const PROMPTS: readonly PromptRule[] = Object.freeze(PROMPT_RULES);

/**
 * Drives `script -qec <command>` (a pty: the hidden-input steps need one) through PROMPTS.
 * Returns the exit code and the transcript; a prompt no rule answers within `idleMs` is red.
 */
export async function drivePty(
	runner: Runner,
	command: string,
	secrets: DrillSecrets,
	opts: { idleMs?: number; timeoutMs?: number } = {},
): Promise<{ code: number; transcript: string; answered: string[] }> {
	const child = Bun.spawn(runner.interactive(`script -qec ${q(command)} /dev/null`), {
		stdin: 'pipe',
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const decoder = new TextDecoder();
	let transcript = '';
	let pending = '';
	const answered: string[] = [];
	let lastData = Date.now();
	const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
	const idle = opts.idleMs ?? 30_000;
	const deadline = Date.now() + (opts.timeoutMs ?? 1_200_000);
	const pump = (async () => {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) return;
			const text = decoder.decode(chunk.value);
			transcript += text;
			pending += text;
			lastData = Date.now();
			for (const rule of PROMPTS) {
				const match = pending.match(rule.pattern);
				if (match === null) continue;
				const answer = rule.answer(match, secrets);
				if (answer === null) break;
				answered.push(rule.name);
				pending = '';
				child.stdin.write(`${answer}\n`);
				break;
			}
		}
	})();
	const watchdog = setInterval(() => {
		if (Date.now() > deadline || (Date.now() - lastData > idle && /[:?\]]\s*$/.test(pending)))
			child.kill('SIGKILL');
	}, 1_000);
	const code = await child.exited;
	clearInterval(watchdog);
	await pump.catch(() => undefined);
	// The secrets never stay in the transcript the drill prints (hidden input has no echo; a defect would).
	for (const secret of [secrets.dbPassword, secrets.apiWebUserCode])
		transcript = transcript.split(secret).join('[SECRET LEAKED]');
	return { code, transcript, answered };
}

/* ── init's last screen (final_screen.ts) ──────────────────────────────────────────── */

/** What the drill expects of API v2 on the last screen: its release pushed (First use), or not yet. */
export type V2Expectation = 'installed' | 'not_installed';

/** The terminal text without colour codes or carriage returns (the pty adds both). */
function plainLines(transcript: string): string[] {
	const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');
	return transcript.replace(ansi, '').replace(/\r/g, '').split('\n');
}

/*
 * THE LAST SCREEN, JUDGED (clarity plan P4): init's final lines, from `The public addresses of
 * <domain>` to the pairing line. Before First use (no release pushed) API v2 must say it is not
 * installed yet and list its addresses, unfetched; after it every fetched address must be `[ok]`
 * and the count line must agree. Any `[NOT OK]` line, a missing screen, an API v1 neither fetched
 * nor said to be not installed, are problems. [] = the screen is what it should be.
 */

/** The lines of the last screen of `domain` (after its first line, before the pairing line), or why there are none. */
function lastScreenOf(transcript: string, domain: string): string[] | string {
	const lines = plainLines(transcript);
	const heading = `The public addresses of ${domain}, fetched`;
	// The LAST screen (a transcript of several runs holds several): the last heading, searched backwards.
	const start = lines.map((line) => line.startsWith(heading)).lastIndexOf(true);
	if (start < 0) return `init printed no last screen for ${domain}`;
	const end = lines.findIndex((line, index) => index > start && line.startsWith('Pairing: '));
	if (end < 0) return `the last screen of ${domain} has no pairing line`;
	return lines.slice(start + 1, end);
}

/** What the screen says, read once. */
interface ScreenRead {
	readonly screen: readonly string[];
	readonly okRows: readonly string[];
	readonly notOk: readonly string[];
}

const okRowsOf = (read: ScreenRead, api: string): number =>
	read.okRows.filter((line) => line.includes(`(API ${api}, `)).length;

const saysNotInstalled = (read: ScreenRead, api: string): boolean =>
	read.screen.some((line) =>
		line.trim().startsWith(`API ${api} is not installed on this host yet`),
	);

/** Before First use: v2 said to be not installed, its addresses listed, nothing fetched. */
function beforeFirstUse(read: ScreenRead): string[] {
	const listed = read.screen.some((line) => /^ {6}https?:\/\/\S+\/health {2}\(API v2, /.test(line));
	return [
		...(saysNotInstalled(read, 'v2')
			? []
			: ['before First use, API v2 is not said to be not installed yet']),
		...(read.okRows.length === 0
			? []
			: [`before First use, ${read.okRows.length} addresses were fetched`]),
		...(listed ? [] : ['before First use, the v2 addresses are not listed']),
	];
}

/** After First use: v2 fetched, every fetched address [ok], and the count line says so. */
function afterFirstUse(read: ScreenRead): string[] {
	const problems = [
		...(saysNotInstalled(read, 'v2')
			? ['after First use, API v2 is said to be not installed']
			: []),
		...(okRowsOf(read, 'v2') === 0 ? ['after First use, no API v2 address was fetched [ok]'] : []),
	];
	const fetched = read.okRows.length + read.notOk.length;
	const counted = read.screen.some(
		(line) => line.trim() === `All ${fetched} fetched addresses answer as they should.`,
	);
	if (read.notOk.length === 0 && !counted)
		problems.push(`the count line does not say all ${fetched} fetched addresses answer`);
	return problems;
}

/** v1, when served: fetched [ok], or said to be not installed. */
function v1Problems(read: ScreenRead): string[] {
	const served = read.screen.some((line) => line.includes('/docu/ui/'));
	return served && okRowsOf(read, 'v1') === 0 && !saysNotInstalled(read, 'v1')
		? ['API v1 is neither fetched [ok] nor said to be not installed']
		: [];
}

/**
 * THE LAST SCREEN, JUDGED (see the block above): [] = the screen is what it should be.
 */
export function lastScreenProblems(
	transcript: string,
	domain: string,
	v2: V2Expectation,
): string[] {
	const screen = lastScreenOf(transcript, domain);
	if (typeof screen === 'string') return [screen];
	const trimmed = screen.map((line) => line.trimStart());
	const read: ScreenRead = {
		screen,
		okRows: screen.filter((_line, index) => trimmed[index]?.startsWith('[ok]')),
		notOk: screen.filter((_line, index) => trimmed[index]?.startsWith('[NOT OK]')),
	};
	return [
		...read.notOk.map((line) => `an address does not answer as it should: ${line.trim()}`),
		...(v2 === 'not_installed' ? beforeFirstUse(read) : afterFirstUse(read)),
		...v1Problems(read),
	];
}

/* ── the source, the Bun mirror ────────────────────────────────────────────────────── */

/** The source's closed layout, read from install.sh's own SOURCE_MANIFEST line (held equal to the TS one by its gate). */
export function sourceManifest(): { path: string; kind: 'file' | 'tree' }[] {
	const text = readFileSync(join(REPO_ROOT, INSTALL_SH_REL), 'utf8');
	const line = text.match(/^SOURCE_MANIFEST='([^']+)'$/m)?.[1];
	if (line === undefined) throw new Error(`${INSTALL_SH_REL}: no SOURCE_MANIFEST line`);
	return line.split(' ').map((entry) => {
		const [path = '', kind = ''] = entry.split(':');
		if (kind !== 'file' && kind !== 'tree') throw new Error(`SOURCE_MANIFEST entry '${entry}'`);
		return { path, kind };
	});
}

/** A scratch copy of the source with production node_modules (installed here: the agent's deps are pure JS). */
export async function stageSource(scratch: string): Promise<string> {
	const dir = join(scratch, 'source');
	for (const entry of sourceManifest()) {
		const from = join(REPO_ROOT, entry.path);
		const to = join(dir, entry.path);
		mkdirSync(dirname(to), { recursive: true });
		const args =
			entry.kind === 'tree'
				? [
						'rsync',
						'-a',
						'--delete',
						'--exclude',
						'.test-tmp',
						'--exclude',
						'node_modules',
						`${from}/`,
						`${to}/`,
					]
				: ['cp', '-p', from, to];
		const done = await spawnText(args);
		if (done.code !== 0) throw new Error(`staging ${entry.path}: ${done.err}`);
	}
	const install = await spawnText(
		[process.execPath, 'install', '--frozen-lockfile', '--production'],
		{
			cwd: join(dir, 'publication/host_agent'),
			env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' },
		},
	);
	if (install.code !== 0)
		throw new Error(`bun install --production in the staged source: ${install.err}`);
	return dir;
}

/** `.bun-sha256` → {pin, hashes by asset}. */
export function shaTable(): { pin: string; hashes: Record<string, string> } {
	const lines = readFileSync(join(REPO_ROOT, '.bun-sha256'), 'utf8').split('\n');
	const pin = lines[0]?.match(/^# bun-v(\d+\.\d+\.\d+)$/)?.[1];
	if (pin === undefined) throw new Error('.bun-sha256: no "# bun-v<pin>" first line');
	const hashes: Record<string, string> = {};
	for (const line of lines) {
		const m = line.match(/^([0-9a-f]{64}) {2}(bun-linux-[a-z0-9-]+)\.zip$/);
		if (m) hashes[m[2] as string] = m[1] as string;
	}
	return { pin, hashes };
}

/** The asset install.sh picks for a machine (the same rule as its pick_asset). */
export function assetFor(unameM: string, avx2: boolean): string {
	if (unameM === 'x86_64') return avx2 ? 'bun-linux-x64' : 'bun-linux-x64-baseline';
	if (unameM === 'aarch64' || unameM === 'arm64') return 'bun-linux-aarch64';
	throw new Error(`no Bun asset for ${unameM}`);
}

/** The real Bun archive, downloaded HERE and checked against the committed table before any use. */
export async function fetchVerifiedBun(
	asset: string,
	into: string,
): Promise<{ zip: string; sums: string }> {
	const { pin, hashes } = shaTable();
	const want = hashes[asset];
	if (want === undefined) throw new Error(`.bun-sha256 names no ${asset}.zip`);
	const response = await fetch(
		`https://github.com/oven-sh/bun/releases/download/bun-v${pin}/${asset}.zip`,
		{ redirect: 'follow' },
	);
	if (!response.ok) throw new Error(`Bun ${pin} ${asset}: HTTP ${response.status}`);
	const bytes = new Uint8Array(await response.arrayBuffer());
	const got = createHash('sha256').update(bytes).digest('hex');
	if (got !== want) throw new Error(`Bun ${asset}.zip sha256 ${got} is not .bun-sha256's ${want}`);
	const dir = join(into, `bun-v${pin}`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${asset}.zip`), bytes);
	// The mirror's SHASUMS256.txt carries the table's own lines (= the signed payload's): the cross-check agrees.
	const sums = Object.entries(hashes)
		.map(([name, sha]) => `${sha}  ${name}.zip`)
		.join('\n');
	writeFileSync(join(dir, 'SHASUMS256.txt'), `${sums}\n`);
	return { zip: join(dir, `${asset}.zip`), sums: join(dir, 'SHASUMS256.txt') };
}

/* ── the systemd directive probe (the systemd-analyze leg) ─────────────────────────── */

/** One directive a rendered unit carries: its section, its key, the rendered line itself. */
export interface DirectiveForm {
	readonly section: string;
	readonly key: string;
	readonly line: string;
}

/** What systemd-analyze prints for a directive this systemd does not know or cannot parse. */
export const DIRECTIVE_REFUSED = /Unknown (key|lvalue|section)|Failed to parse/i;

/** The probe's exit-status line (`directiveProbeScript` appends it): systemd-analyze's own status. */
const PROBE_STATUS = /^rc=(\d+)$/m;

/**
 * One probe of a scratch unit: `systemd-analyze verify`, its OWN exit status kept on a last
 * `rc=N` line (never swallowed by the `rm` after it), then the scratch removed.
 */
export function directiveProbeScript(path: string): string {
	return `systemd-analyze verify ${path} 2>&1; echo "rc=$?"; rm -f ${path}`;
}

/**
 * What one probe said: `refused` (systemd named the directive unknown / unparseable),
 * `accepted` (it verified: status 0, no refusal), or `unrun` — no status line, or a non-zero
 * status without a refusal: the probe itself did not run (systemd-analyze missing, the scratch
 * unwritable, a crash). `unrun` is never counted as accepted.
 */
export function directiveProbeVerdict(out: string): 'accepted' | 'refused' | 'unrun' {
	if (DIRECTIVE_REFUSED.test(out)) return 'refused';
	const status = PROBE_STATUS.exec(out);
	return status !== null && status[1] === '0' ? 'accepted' : 'unrun';
}

/** The probe's output with its status line removed (what systemd-analyze itself printed). */
export function directiveProbeOutput(out: string): string {
	return out.replace(PROBE_STATUS, '').trim();
}

/** The positive control: a directive no systemd knows. The probe MUST call it refused. */
export const BOGUS_DIRECTIVE: DirectiveForm = {
	section: 'Service',
	key: 'DdNoSuchKey',
	line: 'DdNoSuchKey=1',
};

/** The bare scaffold (its own `Type=` line): the probe MUST verify it clean — status 0, silent. */
export const SCAFFOLD_DIRECTIVE: DirectiveForm = {
	section: 'Service',
	key: 'Type',
	line: 'Type=oneshot',
};

/**
 * Every `Key=value` directive of the rendered unit bodies, ONCE per (section, key) — the first
 * rendering wins — in first-seen order. Comments and blank lines are not directives.
 */
export function renderedDirectiveForms(bodies: readonly string[]): DirectiveForm[] {
	const forms: DirectiveForm[] = [];
	const seen = new Set<string>();
	for (const body of bodies) {
		let section = '';
		for (const raw of body.split('\n')) {
			const line = raw.trim();
			if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
			const header = /^\[([A-Za-z]+)\]$/.exec(line);
			if (header !== null) {
				section = header[1] as string;
				continue;
			}
			const directive = /^([A-Za-z][A-Za-z0-9]*)=/.exec(line);
			if (directive === null || section === '') continue;
			const key = directive[1] as string;
			if (seen.has(`${section}/${key}`)) continue;
			seen.add(`${section}/${key}`);
			forms.push({ section, key, line });
		}
	}
	return forms;
}

/**
 * A minimal oneshot unit carrying `form`'s rendered line in its section — replacing the
 * scaffold's own line for the same key, so the probe never holds a key twice.
 */
export function directiveProbeUnit(form: DirectiveForm): string {
	const sections = new Map<string, string[]>([
		['Unit', ['Description=dd floor probe']],
		['Service', ['Type=oneshot', 'ExecStart=/bin/true']],
	]);
	const lines = (sections.get(form.section) ?? []).filter(
		(line) => !line.startsWith(`${form.key}=`),
	);
	sections.set(form.section, [...lines, form.line]);
	return `${[...sections].map(([name, body]) => `[${name}]\n${body.join('\n')}\n`).join('')}`;
}

/* ── the EL drill record (the ratchet's input) ─────────────────────────────────────── */

/** What one host's run measured (spec §9.11): the facts are the host's, never another major's. */
export interface ElMeasured {
	readonly booleans: Readonly<
		Record<string, { readonly needed_for: string; readonly denied_without: boolean }>
	>;
	/** Per systemd version: every `[Section] Key=` the rendered units carry, each probed alone and accepted. */
	readonly supported_directives: Readonly<Record<string, readonly string[]>>;
	readonly home_traverse_type: string | null;
	/** The home layout's v2 tree type, measured (stat): one v2 type on every layout (2026-10-09). */
	readonly home_v2_type: string | null;
	readonly system_default_readable: boolean | null;
	readonly v1_php_floor: string | null;
	readonly nginx_floor: string | null;
}

/**
 * One EL VM's recorded run. Each host carries its OWN run — the commit it ran on, when, what it
 * measured, which legs passed — so recording EL 10 never rewrites what EL 9 measured (its PHP,
 * its systemd's directives) nor claims EL 9 ran on EL 10's commit.
 */
export interface ElHost {
	readonly os: 'el9' | 'el10';
	readonly id: string;
	readonly version: string;
	readonly kernel: string;
	readonly selinux: 'enforcing';
	/** BASE HEAD: the git HEAD the run's tree was checked out at — the tree itself may differ (tree_dirty). */
	readonly sha: string;
	readonly at: string;
	readonly measured: ElMeasured;
	readonly legs: readonly string[];
	readonly skipped: readonly string[];
	/**
	 * WHAT THE RUN PROVED, by content: sha256 of every file the run's legs declare (LEG_INPUT_SELF and
	 * each leg's `inputs`), repo-relative — the bytes the drill ran, whatever HEAD said.
	 */
	readonly legs_inputs: Readonly<Record<string, string>>;
	/** legsDigest(legs_inputs): the ratchet recomputes it from the working tree. */
	readonly legs_digest: string;
	/** `git status --porcelain` over the legs_inputs paths was non-empty: the bytes were not HEAD's. */
	readonly tree_dirty: boolean;
}

/** The record: ONE inputs digest every host was measured against, one entry per EL major. */
export interface ElDrillRecord {
	readonly inputs_digest: string;
	readonly hosts: readonly ElHost[];
}

/**
 * THE INPUTS DIGEST — over the EL-relevant sources (`EL_DRILL_INPUTS`, agent-package
 * relative): sha256 of `<path>\0<sha256 of its bytes>\n` lines in byte order of the path.
 * The ratchet recomputes it with THIS function; a changed input makes it differ.
 */
export function elDrillInputsDigest(agentDir: string, inputs: readonly string[]): string {
	const lines = [...inputs].sort().map(
		(path) =>
			`${path}\0${createHash('sha256')
				.update(readFileSync(join(agentDir, path)))
				.digest('hex')}\n`,
	);
	return createHash('sha256').update(lines.join('')).digest('hex');
}

/** The input list, from the agent package in a CHILD (the drill imports no agent module). */
export async function elDrillInputs(): Promise<string[]> {
	const probe = `const m = await import(${JSON.stringify(join(AGENT_DIR, 'src/provision/selinux.ts'))}); console.log(JSON.stringify(m.EL_DRILL_INPUTS ?? null));`;
	const done = await spawnText([process.execPath, '-e', probe], { cwd: AGENT_DIR });
	const list = done.code === 0 ? (JSON.parse(done.out.trim()) as unknown) : null;
	if (
		!Array.isArray(list) ||
		list.length === 0 ||
		!list.every((p) => typeof p === 'string' && !p.startsWith('/') && !p.includes('..'))
	) {
		throw new Error(
			'publication/host_agent/src/provision/selinux.ts exports no EL_DRILL_INPUTS (relative paths): the record has no inputs',
		);
	}
	return list as string[];
}

/**
 * One VM's run into the record. Same inputs digest: the run's host is added, or replaces the
 * entry of its own EL major — every other host's entry is kept byte for byte. Another digest: a
 * fresh record holding only this run — an EL input changed, so every host must be measured again.
 */
export function mergeRecord(existing: ElDrillRecord | null, run: ElDrillRecord): ElDrillRecord {
	if (existing === null || existing.inputs_digest !== run.inputs_digest) return run;
	const ran = new Set(run.hosts.map((h) => h.os));
	return {
		inputs_digest: run.inputs_digest,
		hosts: [...existing.hosts.filter((h) => !ran.has(h.os)), ...run.hosts].sort((a, b) =>
			a.os.localeCompare(b.os),
		),
	};
}

/** The drill itself: every recorded run proves the drill's own bytes, whatever legs it ran. */
export const LEG_INPUT_SELF = 'scripts/publication_host_init_drill.ts';

/**
 * THE LEG INPUTS of a run: the drill script plus every file its legs DECLARE they prove (`inputs`),
 * repo-relative, sorted, unique.
 */
export function legInputPaths(legs: readonly Pick<Leg, 'inputs'>[]): string[] {
	return [...new Set([LEG_INPUT_SELF, ...legs.flatMap((leg) => leg.inputs ?? [])])].sort();
}

/** sha256 of each leg input's bytes; `read` is injectable (the ratchet's non-vacuity proof). */
export function legInputHashes(
	root: string,
	paths: readonly string[],
	read: (path: string) => Uint8Array = (path) => readFileSync(path),
): Record<string, string> {
	return Object.fromEntries(
		[...paths].sort().map((path) => [
			path,
			createHash('sha256')
				.update(read(join(root, path)))
				.digest('hex'),
		]),
	);
}

/** THE LEGS DIGEST: sha256 of `<path>\0<sha256>\n` lines in sorted path order. */
export function legsDigest(hashes: Readonly<Record<string, string>>): string {
	const lines = Object.keys(hashes)
		.sort()
		.map((path) => `${path}\0${hashes[path]}\n`);
	return createHash('sha256').update(lines.join('')).digest('hex');
}

/** The leg inputs whose bytes differ between a recorded run and today (changed, added or removed). */
export function changedLegInputs(
	recorded: Readonly<Record<string, string>>,
	today: Readonly<Record<string, string>>,
): string[] {
	const paths = new Set([...Object.keys(recorded), ...Object.keys(today)]);
	return [...paths].filter((path) => recorded[path] !== today[path]).sort();
}

/* ── legs ──────────────────────────────────────────────────────────────────────────── */

export const INSTANCE = 'drill_museum';
export const DOMAIN = 'museum.test';
export const SECOND_INSTANCE = 'drill_second';
export const SECOND_DOMAIN = 'second.test';
export const NGINX_INSTANCE = 'drill_nginx';
/**
 * Its site user is the domain's first label (makeSite): never `nginx`, the account EL's nginx package
 * creates (an existing user is reused, and its home is not the site's).
 */
export const NGINX_DOMAIN = 'ngxsite.test';
/** The v2-only site (no v1 block in its draft): the recommended shape for a new site, no PHP anywhere. */
export const V2_ONLY_INSTANCE = 'drill_v2only';
export const V2_ONLY_DOMAIN = 'v2only.test';
/** The site installed FROM A KIT (`bun run hostagent:pack` here, `install.sh --kit` there). */
export const KIT_INSTANCE = 'drill_kit';
export const KIT_DOMAIN = 'kit.test';
/** The SYSTEM-layout site (EL): its v2 tree is typed by the provisioner's own SELinux policy module. */
export const SYSTEM_INSTANCE = 'drill_system';
export const SYSTEM_DOMAIN = 'sysl.test';
/**
 * The COPY-MODE site (T0-6): its agent, under its real unit's UMask=0027, writes the media root the
 * host's web server serves AS ANOTHER USER. Its root sits outside every declared tree (layout claims).
 */
export const COPY_INSTANCE = 'drill_copy';
export const COPY_DOMAIN = 'copymedia.test';
export const COPY_MEDIA_ROOT = '/srv/dd_copy_media';
/** The generic `test` TLD media file the leg publishes: image/1.5MB is a public quality, its key test3_1. */
export const COPY_MEDIA_PATH = 'image/1.5MB/0/test99_test3_1.jpg';
export const COPY_MEDIA_KEY = 'test3_1';
/**
 * The uninstall leg's second site: the longest instance name whose default accounts are still system
 * account names (`<instance>_agent`, 32 characters). Its audit timer's name passes 64 characters, the
 * limit of a DECLARED unit's: `provision uninstall` once left that timer behind.
 */
export const LONG_INSTANCE = 'drill_museo_arqueologico_1';
export const LONG_DOMAIN = 'longname.test';
/** The policy module and its one type (publication/host_agent/src/provision/selinux_module.ts). */
const SELINUX_MODULE = 'dedalo_publication_host';
const SELINUX_MODULE_SOURCE = `/var/lib/dedalo_publication_host/_host/${SELINUX_MODULE}.cil`;
/** API v2's own places, outside the site's home (layout.ts apis.v2; owner decision 2026-12-23, item 15). */
export const v2TreeOf = (instance: string): string =>
	`/var/lib/dedalo_publication_host/_host/api_v2/${instance}`;
export const v2EnvOf = (instance: string): string =>
	`/etc/dedalo_publication_host/${instance}/v2.env`;
const V2_TREE_TYPE = 'dedalo_publication_v2_t';
/** system-layout-v2's httpd control file: the one AVC denial the drill causes on purpose (no-avc skips it). */
export const SELINUX_CONTROL_FILE = 'dd_selinux_control.txt';
/** Its own directory and URL: granted by its own Apache file, so only the file's label differs between the two requests. */
export const SELINUX_CONTROL_DIR = '/srv/dd_selinux_control';
export const SELINUX_CONTROL_URL = '/dd_selinux_control';
export const SELINUX_CONTROL_CONF = '/etc/httpd/conf.d/dd_selinux_control.conf';

/**
 * The control's Apache file: an Alias and a `<Directory>` that GRANTS it (EL's httpd.conf denies
 * every directory it does not name — measured: a file under a vhost's DocumentRoot in a home answered
 * 403 AH01630 "client denied by server configuration", which is Apache, not SELinux).
 */
export function selinuxControlConf(): string {
	return [
		'# init drill (system-layout-v2): the SELinux control; removed by the leg',
		`Alias ${SELINUX_CONTROL_URL} ${SELINUX_CONTROL_DIR}`,
		`<Directory ${SELINUX_CONTROL_DIR}>`,
		'    Require all granted',
		'    Options None',
		'    AllowOverride None',
		'</Directory>',
		'',
	].join('\n');
}

/**
 * An AVC line about the control file: `name="<file>"` (an open/read) or `path="<dir>/<file>"` (a
 * getattr — measured, RHEL 9.8: httpd's stat is denied first, and that record names the path).
 */
export function controlNamed(line: string): boolean {
	return (
		line.includes(`name="${SELINUX_CONTROL_FILE}"`) ||
		line.includes(`path="${SELINUX_CONTROL_DIR}/${SELINUX_CONTROL_FILE}"`)
	);
}

/**
 * The control's verdict, or null when it measured SELinux alone: the SAME file, the same grant, answered
 * 200 with its bytes as httpd_sys_content_t (else the control proves nothing), then 403 once it carries
 * the module's type, with an AVC denial of httpd_t on that type naming the file, and Apache's error log
 * naming no authz refusal for it (AH01630/AH01797: the 403 would be Apache's, not SELinux's).
 */
export function selinuxControlVerdict(observed: {
	readonly baseline: { readonly status: number; readonly body: string };
	readonly refused: { readonly status: number };
	readonly avc: string;
	readonly errorLog: string;
	readonly type: string;
}): string | null {
	const { baseline, refused, avc, errorLog, type } = observed;
	if (baseline.status !== 200 || !baseline.body.includes('dd-control')) {
		return `the control file as httpd_sys_content_t answered ${baseline.status}: the control proves nothing`;
	}
	if (refused.status !== 403) return `httpd read a ${type} file: ${refused.status}`;
	if (
		errorLog
			.split('\n')
			.some((line) => /AH01630|AH01797/.test(line) && line.includes(SELINUX_CONTROL_FILE))
	) {
		return `the 403 for the ${type} control is Apache's authorization, not SELinux:\n${errorLog.slice(-1000)}`;
	}
	const denied = avc
		.split('\n')
		.some(
			(line) =>
				/denied/.test(line) &&
				controlNamed(line) &&
				line.includes(':httpd_t:') &&
				line.includes(`:${type}:`),
		);
	return denied
		? null
		: `no AVC denial of httpd_t on ${type} for the control:\n${avc.slice(-2000)}`;
}

/** The AVC denials of one probe's window (`ausearch -m AVC` raw lines). */
export function countProbeDenials(window: string): number {
	return window.split('\n').filter((line) => /denied/.test(line)).length;
}

/** One boolean probe: its HTTP status and the AVC denials its own window logged. */
export interface BooleanProbe {
	readonly status: number;
	readonly avcs: number;
}

/**
 * The booleans booleans-measured turns on and off, each with the public path that shows it. No network
 * boolean: v2 is proxied over a unix socket, which neither httpd_can_network_relay nor _connect governs
 * (test/unit/publication_host_init_drill_layout.test.ts ties this list to the rendered web include).
 */
export const MEASURED_BOOLEANS = [
	{
		name: 'httpd_enable_homedirs',
		neededFor: 'home traversal (the H rule replaces it)',
		// v1-handler-probe's own .php, under the home's v1 release.
		probe: '/dedalo/publication/server_api/v1/probe.php',
	},
] as const;

/**
 * booleans-measured's verdict for one boolean, or null when both halves are what its `what` says: ON, the
 * probe answers 200 and logs no AVC; OFF, it still answers 200. OFF's denials are a measurement, recorded.
 */
export function booleanProbeVerdict(
	name: string,
	probe: string,
	on: BooleanProbe,
	off: BooleanProbe,
): string | null {
	if (on.avcs !== 0) return `${name} on: ${probe} still logged ${on.avcs} AVC denial(s)`;
	if (on.status !== 200) {
		return `${name} on: the v1 probe answered ${on.status} (run v1-handler-probe first)`;
	}
	if (off.status !== 200) {
		return `${name} off: ${probe} answered ${off.status} — the H rule does not replace the boolean`;
	}
	return null;
}

/**
 * no-avc's verdict over the `ausearch -m AVC,USER_AVC -ts <drill start>` window, or null when clean.
 * The window is FLOORED on the one denial the drill causes on purpose (system-layout-v2's control,
 * `controlDenied` = that leg measured it): a window that does not hold even that read nothing — a wrong
 * -ts, the wrong day, a dead auditd — and a clean read of nothing is no measurement. Every other denial
 * is reported, a name_connect too: nothing the drill does asks the web server for a TCP connection.
 */
export function noAvcVerdict(window: string, controlDenied: boolean): string | null {
	if (!controlDenied) {
		return 'system-layout-v2 did not measure its control denial in this drill: the window has no floor, so a clean read would prove nothing (run system-layout-v2)';
	}
	const avcLines = window.split('\n').filter((line) => /avc:/.test(line));
	if (!avcLines.some(controlNamed)) {
		return `the window read nothing: not even system-layout-v2's control denial is in it\n${window.slice(-1000)}`;
	}
	const foreign = avcLines.filter((line) => !controlNamed(line));
	return foreign.length === 0
		? null
		: `AVC denials during the drill:\n${foreign.slice(0, 20).join('\n')}`;
}

/**
 * The audit rotation held, and let go: a runtime drop-in with a condition that is never met. Each start
 * of the agent also starts the rotation; with the instance's fapolicyd rules aside its Bun is denied,
 * which spends the unit's start limit and leaves AVCs the later legs would report. Never
 * `systemctl mask --runtime`: the unit file is in /etc, and wins (measured, RHEL 10.3, 2026-12-25).
 * `release` may run twice: the leg runs it, and its `finally` always does.
 */
export function rotationHold(agent: string): { hold: string; release: string } {
	const unit = `${agent}-audit-rotate.service`;
	const dir = `/run/systemd/system/${unit}.d`;
	return {
		hold: `install -d ${dir} && printf '[Unit]\\nConditionPathExists=/nonexistent/dd-hold\\n' > ${dir}/dd-hold.conf && systemctl daemon-reload`,
		release: `rm -rf ${dir}; systemctl daemon-reload; systemctl reset-failed ${agent} ${unit} 2>/dev/null || true`,
	};
}

/** Waits until v2 answers its health over its unix socket as the release `marker`; else prints what it answers and its journal, and exits 1. */
export function v2AnswersScript(
	v2: { readonly v2Socket: string; readonly v2HealthUrl: string; readonly v2Unit: string },
	marker: string,
	tries = 60,
): string {
	const get = `curl -sS --max-time 5 --unix-socket ${q(v2.v2Socket)} ${q(v2.v2HealthUrl)}`;
	return `for i in $(seq 1 ${tries}); do ${get} 2>/dev/null | grep -q '"release":"${marker}"' && exit 0; sleep 0.5; done; ${get}; journalctl -u ${v2.v2Unit} -n 10 --no-pager 2>/dev/null; exit 1`;
}

/** The unit files that carry the instance's stamp, one per line. Folders skipped: systemd keeps its `.wants` and `.d` ones there, and GNU grep exits 2 on them (measured, EL 9 and 10). */
export function stampedUnitFilesScript(instance: string, dir = '/etc/systemd/system'): string {
	return `grep -d skip -lsE '^# dedalo-provision: ${instance} ' ${dir}/*`;
}

/** What a host shows of one instance's units before and after `provision uninstall`. */
export interface UninstallTraces {
	/** Paths of the unit files that carried the instance's stamp BEFORE. */
	readonly before: readonly string[];
	/** Those of `before` still there. */
	readonly files: readonly string[];
	/** Every dangling link under systemd's unit directories. */
	readonly dangling: readonly string[];
	/** `systemctl list-units --all` and `list-unit-files`, no legend. */
	readonly listed: string;
}

/** The uninstall leg's verdict on one instance, or null when nothing of its units is left. */
export function uninstallVerdict(traces: UninstallTraces): string | null {
	const units = traces.before.map((path) => basename(path));
	if (!units.some((unit) => unit.endsWith('-audit-rotate.timer'))) {
		return `the units before the uninstall name no audit timer: the leg would prove nothing (${units.join(', ')})`;
	}
	// A template has no state of its own: its instances do (`<stem>@<slot>.service`).
	const ours = (name: string): boolean =>
		units.some((unit) => name === unit || name.replace(/@[^.]*\./, '@.') === unit);
	const left = [
		...traces.files,
		...traces.dangling.filter((link) => ours(basename(link))),
		...traces.listed.split('\n').filter((line) => line.split(/\s+/).some(ours)),
	];
	return left.length === 0 ? null : `left behind by provision uninstall:\n${left.join('\n')}`;
}

/**
 * no-apparmor-denial's verdict on the AUDIT half (auditd running: the kernel's denials go to its log,
 * not the journal), or null when that half measured. Its own floor, never borrowed from the journal's:
 * `floor` is `ausearch -m SERVICE_START,SERVICE_STOP -ts <drill start>` and must name a unit of ours
 * (the drill starts and restarts them) — a window that holds not even those read nothing (a wrong -ts,
 * a dead log). `denials` is `ausearch -m AVC,USER_AVC` over the same -ts: exit 0 (records — the caller
 * reads the apparmor="DENIED" lines), or exit 1 saying `<no matches>`; anything else is a failed read,
 * never a clean one.
 */
export function auditHalfVerdict(
	floor: Pick<Done, 'code' | 'out'>,
	denials: Pick<Done, 'code' | 'out'>,
): string | null {
	if (floor.code !== 0 || !/unit=dedalo-publication-host-/.test(floor.out)) {
		return `the audit log since the drill started holds no SERVICE_START/STOP of our units (exit ${floor.code}): its window read nothing, so a clean AVC read would prove nothing\n${floor.out.slice(-600)}`;
	}
	if (denials.code === 0 || (denials.code === 1 && /<no matches>/.test(denials.out))) return null;
	return `ausearch -m AVC,USER_AVC failed (exit ${denials.code}): the audit half was not read\n${denials.out.slice(-600)}`;
}

interface Ctx {
	readonly args: DrillArgs;
	readonly runner: Runner;
	readonly scratch: string;
	/** The source as the target sees it. */
	readonly source: string;
	readonly mirror: string;
	readonly secrets: DrillSecrets;
	readonly facts: Record<string, unknown>;
	/** The drill's start on the TARGET's clock, `YYYY-MM-DD HH:MM:SS` (journalctl --since). */
	readonly startedAt: string;
	/** The same instant in the target's `%x %T` (ausearch -ts: a date in its locale, then a time). */
	readonly auditStartedAt: string;
}

/**
 * The drill's start as the TARGET's clock reads it — never this machine's (another timezone, another
 * day, a skewed clock would move every "since the drill started" window): `date +'%F %T|%x %T'`
 * there, both forms of one instant.
 */
export function parseTargetStart(out: string): { startedAt: string; auditStartedAt: string } {
	const [startedAt = '', auditStartedAt = ''] = out.trim().split('|');
	if (
		!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(startedAt) ||
		!/^\S+ \d{2}:\d{2}:\d{2}$/.test(auditStartedAt)
	) {
		throw new Error(`the target's clock answered '${out.trim()}', not '<%F %T>|<%x %T>'`);
	}
	return { startedAt, auditStartedAt };
}

interface Leg {
	readonly name: string;
	readonly family: 'both' | 'debian' | 'el';
	/** A record that skipped it is refused (spec §9: the measurement the ratchet rests on). */
	readonly required: boolean;
	/** Only a real host can answer it (a container shares its daemon's kernel): run in place only. */
	readonly inPlaceOnly?: true;
	readonly what: string;
	/**
	 * The repo files (repo-relative) whose behaviour this leg PROVES on a real host: the record's
	 * legs_digest covers them, so changing one is red until the drill runs again (the ratchet).
	 */
	readonly inputs?: readonly string[];
	run(ctx: Ctx): Promise<void>;
}

class LegFailure extends Error {}

function check(cond: boolean, message: string): void {
	if (!cond) throw new LegFailure(message);
}

async function must(ctx: Ctx, script: string, what: string, timeoutMs?: number): Promise<string> {
	const done = await ctx.runner.sh(script, timeoutMs === undefined ? {} : { timeoutMs });
	check(done.code === 0, `${what}: exit ${done.code}\n${done.out}${done.err}`);
	return done.out;
}

const installSh = (ctx: Ctx, instance: string, flags: string): string =>
	`sh ${q(join(ctx.source, INSTALL_SH_REL))} ${instance} ${flags}`;
const rerunSh = (instance: string, home: string, flags: string): string =>
	`sh ${q(`${home}/host_agent/deploy/install.sh`)} ${instance} ${flags}`;

/**
 * The drill's draft. The legs judge the v1+v2 shape (the v1 pool, the v1 config typed on the pty),
 * so `apis: 'v1_and_v2'` is said; `{ apis: undefined }` drops it — a draft without the v1 block is
 * a v2-only site.
 */
function draftFor(instance: string, domain: string, extra: Record<string, unknown> = {}): string {
	return `${JSON.stringify({ instance, layout: 'home', apis: 'v1_and_v2', site: { domain }, media: { mode: 'none' }, ...extra }, null, 2)}\n`;
}

async function putRootFile(ctx: Ctx, path: string, body: string, mode = '0600'): Promise<void> {
	const done = await ctx.runner.sh(
		`install -d -m 0755 ${q(dirname(path))} && cat > ${q(path)} && chown root:root ${q(path)} && chmod ${mode} ${q(path)}`,
		{ stdin: body },
	);
	check(done.code === 0, `write ${path}: ${done.err}`);
}

/** The source digest install.sh will show (its own tree_digest, run in its library mode). */
async function sourceDigest(ctx: Ctx): Promise<string> {
	const out = await must(
		ctx,
		`set -- --lib; . ${q(join(ctx.source, INSTALL_SH_REL))}; resolve_sha256; tree_digest ${q(ctx.source)}`,
		'tree_digest',
	);
	const digest = out.trim().split('\n').at(-1) ?? '';
	check(/^[0-9a-f]{64}$/.test(digest), `tree_digest printed '${digest}'`);
	return digest;
}

/** Copies one local file to `remote` on the target (bytes through docker exec's stdin, or cp in place). */
async function copyIn(ctx: Ctx, local: string, remote: string): Promise<void> {
	const where = ctx.runner.where.startsWith('container ')
		? ctx.runner.where.slice('container '.length)
		: null;
	const done =
		where === null
			? await spawnText(['cp', local, remote])
			: await spawnText([
					'sh',
					'-c',
					`docker exec -i ${where} sh -c ${q(`cat > ${q(remote)}`)} < ${q(local)}`,
				]);
	check(done.code === 0, `copy ${local} → ${remote}: ${done.err}`);
}

/** The work host's half of the kit: the REAL packer (a real production `bun install`), here. */
async function packKit(ctx: Ctx, draftBody: string): Promise<{ kit: string; sha256: string }> {
	const draftPath = join(ctx.scratch, 'kit.draft.json');
	writeFileSync(draftPath, draftBody);
	const kit = join(ctx.scratch, 'dedalo_publication_host_kit.tar.gz');
	const done = await spawnText(
		[
			process.execPath,
			'run',
			join(REPO_ROOT, 'scripts/publication_host_pack.ts'),
			'--draft',
			draftPath,
			'--out',
			kit,
		],
		{ timeoutMs: 600_000 },
	);
	check(done.code === 0, `hostagent:pack exited ${done.code}: ${done.err}${done.out}`);
	const sha256 = done.out.match(/^sha256 ([0-9a-f]{64})$/m)?.[1];
	check(sha256 !== undefined, `hostagent:pack printed no sha256:\n${done.out}`);
	const actual = createHash('sha256').update(readFileSync(kit)).digest('hex');
	check(actual === sha256, `the kit's sha256 is ${actual}, the packer printed ${sha256}`);
	return { kit, sha256: sha256 as string };
}

/** Every record of one instance's journal, in order. */
async function journalRecords(
	ctx: Ctx,
	instance: string,
): Promise<{ run: string; item: string; phase: string }[]> {
	const text = await must(
		ctx,
		`cat /var/lib/dedalo_publication_host_init/${instance}/journal.jsonl`,
		'read the journal',
	);
	return text
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { run: string; item: string; phase: string });
}

async function healthOverSocket(ctx: Ctx, instance: string): Promise<void> {
	const out = await must(
		ctx,
		`curl -fsS --unix-socket /run/dedalo_publication_host/${instance}/agent.sock http://localhost/publication/host_agent/health`,
		`${instance}: GET /health over its socket`,
	);
	check(
		/"status":"ok"/.test(out) && /"instance_fingerprint":"[0-9a-f]{64}"/.test(out),
		`${instance}: /health answered ${out}`,
	);
}

/** The vhost sha8 compare names an item by (spec §4.3: sha256(realpath\0port\0serverName)). */
export function vhostSha8(realpath: string, port: number, serverName: string): string {
	return createHash('sha256')
		.update(`${realpath}\0${port}\0${serverName}`)
		.digest('hex')
		.slice(0, 8);
}

/** Every item id a report prints (`--decide` takes them). */
export function itemIds(report: string): string[] {
	return [
		...new Set(
			[
				...report.matchAll(
					/\b((?:host|selinux|account|home|bun|code|declaration|provision|api_config|web|verify|pair|init)\.[a-z0-9_.-]+[a-z0-9])\b/g,
				),
			].map((m) => m[1] as string),
		),
	];
}

/**
 * The site's log directory, as the operator's existing site has it and init's `web.logs` expects it
 * (owner decision 1(c): OUTSIDE the home, the distribution's log directory per site — Ubuntu 26.04's
 * apache2.service runs with ProtectHome=read-only, so a log under /home fails the unit's start).
 */
export function siteLogDir(
	family: 'debian' | 'el',
	server: 'apache' | 'nginx',
	domain: string,
): string {
	if (server === 'nginx') return `/var/log/nginx/${domain}`;
	return family === 'el' ? `/var/log/httpd/${domain}` : `/var/log/apache2/${domain}`;
}

const APACHE_VHOST = (domain: string, home: string, logs: string, eol = '\n') =>
	[
		'<VirtualHost *:443>',
		`    ServerName ${domain}`,
		`    DocumentRoot ${home}/httpdocs`,
		`    ErrorLog ${logs}/error.log`,
		`    CustomLog ${logs}/access.log combined`,
		'    SSLEngine on',
		`    SSLCertificateFile /etc/ssl/drill/${domain}.pem`,
		`    SSLCertificateKeyFile /etc/ssl/drill/${domain}.key`,
		'</VirtualHost>',
		'',
	].join(eol);

async function makeSite(ctx: Ctx, domain: string, server: 'apache' | 'nginx'): Promise<void> {
	const home = `/home/${domain}`;
	const user = domain.split('.')[0] ?? 'site';
	const el = ctx.args.family === 'el';
	const logs = siteLogDir(ctx.args.family, server, domain);
	const confDir =
		server === 'apache'
			? el
				? '/etc/httpd/conf.d'
				: '/etc/apache2/sites-available'
			: el
				? '/etc/nginx/conf.d'
				: '/etc/nginx/sites-available';
	await must(
		ctx,
		[
			`id ${user} >/dev/null 2>&1 || useradd --create-home --home-dir ${home} --shell /bin/sh ${user}`,
			// A reused account must be the site's (a package account of that name is not).
			`test "$(getent passwd ${user} | cut -d: -f6)" = ${home}`,
			// The widening home.root must report: 0700 is what useradd gives on Debian 13 and EL (and
			// adduser on Debian 12, whose useradd gives 0755; Ubuntu's gives 0750) — measured.
			`chmod 0700 ${home}`,
			`install -d -o ${user} -m 0755 ${home}/httpdocs`,
			`install -d -m 0755 ${logs}`,
			`echo ok > ${home}/httpdocs/index.html`,
			'install -d -m 0755 /etc/ssl/drill',
			`openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=${domain} -keyout /etc/ssl/drill/${domain}.key -out /etc/ssl/drill/${domain}.pem 2>/dev/null`,
		].join(' && '),
		`site ${domain}`,
	);
	const file = server === 'apache' ? `${confDir}/${domain}-ssl.conf` : `${confDir}/${domain}.conf`;
	const body =
		server === 'apache'
			? APACHE_VHOST(domain, home, logs)
			: [
					'server {',
					'    listen 443 ssl;',
					`    server_name ${domain};`,
					`    root ${home}/httpdocs;`,
					`    access_log ${logs}/access.log;`,
					`    error_log ${logs}/error.log;`,
					`    ssl_certificate /etc/ssl/drill/${domain}.pem;`,
					`    ssl_certificate_key /etc/ssl/drill/${domain}.key;`,
					'}',
					'',
				].join('\n');
	await putRootFile(ctx, file, body, '0644');
	if (!el) {
		await must(
			ctx,
			server === 'apache'
				? `a2enmod -q ssl && a2ensite -q ${domain}-ssl && apache2ctl -t && systemctl reload apache2`
				: `ln -sf ${file} /etc/nginx/sites-enabled/${domain}.conf && nginx -t && systemctl reload nginx`,
			`enable ${domain}`,
		);
	}
}

async function webCheck(
	ctx: Ctx,
	domain: string,
	path: string,
): Promise<{ status: number; body: string }> {
	const done = await ctx.runner.sh(
		`curl -sk --resolve ${domain}:443:127.0.0.1 -o /tmp/dd_body -w '%{http_code}' https://${domain}${path}; echo; cat /tmp/dd_body`,
	);
	const [status = '0', ...rest] = done.out.split('\n');
	return { status: Number(status), body: rest.join('\n') };
}

/** A fresh guided install of one instance through the pty, every prompt answered by PROMPTS. */
async function guidedInstall(
	ctx: Ctx,
	instance: string,
	domain: string,
	extraFlags = '',
	draft: string = draftFor(instance, domain),
): Promise<string> {
	await putRootFile(ctx, `/root/${instance}.draft.json`, draft);
	const digest = await sourceDigest(ctx);
	const run = await drivePty(
		ctx.runner,
		installSh(
			ctx,
			instance,
			`--source ${q(ctx.source)} --draft /root/${instance}.draft.json --mirror ${ctx.mirror} --source-digest ${digest} -- --no-pair ${extraFlags}`,
		),
		ctx.secrets,
	);
	check(
		!run.transcript.includes('[SECRET LEAKED]'),
		`${instance}: a typed secret appeared on the terminal`,
	);
	check(
		run.code === 0,
		`${instance}: guided install exited ${run.code}; answered ${run.answered.join(', ')}\n${run.transcript.slice(-4000)}`,
	);
	check(
		run.answered.includes('apply changes'),
		`${instance}: init never asked to apply its changes; answered ${run.answered.join(', ')}\n${run.transcript.slice(-4000)}`,
	);
	// A first install: no release was pushed yet, so the last screen says so (and fetches nothing).
	const screen = lastScreenProblems(run.transcript, domain, 'not_installed');
	check(
		screen.length === 0,
		`${instance}: the last screen is wrong: ${screen.join('; ')}\n${run.transcript.slice(-4000)}`,
	);
	return run.transcript;
}

export const LEGS: readonly Leg[] = Object.freeze([
	{
		name: 'fresh-converge',
		family: 'both',
		required: true,
		what: 'install.sh with --source through the local https mirror: accounts, the root-owned home, Bun verified, the code, the declaration, apply (v1 pool, web include), the vhost reference, the API files typed on a pty, a real FPM and web reload, B4',
		async run(ctx) {
			await makeSite(ctx, DOMAIN, 'apache');
			const transcript = await guidedInstall(ctx, INSTANCE, DOMAIN);
			check(/widen|0700/.test(transcript), 'home.root did not state the widening of a 0700 home');
			const home = `/home/${DOMAIN}`;
			check(
				(await must(ctx, `stat -c '%U:%G %a' ${home}`, 'stat home')).trim() === 'root:root 755',
				'the home is not root:root 0755',
			);
			// The site logs: outside the home, root's, rotated by our stamped file (logrotate parses it).
			const logs = siteLogDir(ctx.args.family, 'apache', DOMAIN);
			check(
				(await must(ctx, `stat -c '%U:%G %a' ${logs}`, 'stat the site log dir')).trim() ===
					'root:root 755',
				`${logs} is not root:root 0755`,
			);
			await must(
				ctx,
				`head -n1 /etc/logrotate.d/dedalo_${INSTANCE}_web | grep -q '^# dedalo-provision: ${INSTANCE} logrotate ' && logrotate -d /etc/logrotate.d/dedalo_${INSTANCE}_web 2>&1`,
				'the stamped logrotate file parses (logrotate -d)',
			);
			for (const account of [`${INSTANCE}_agent`, `${INSTANCE}_v1`, `${INSTANCE}_v2`])
				await must(ctx, `getent passwd ${account}`, `account ${account}`);
			await must(ctx, 'getent group dedalo_pubhost', 'the dedalo_pubhost group');
			await must(
				ctx,
				`systemctl is-active dedalo-publication-host-${INSTANCE}`,
				'the agent is active',
			);
			await healthOverSocket(ctx, INSTANCE);
			const dump = await must(
				ctx,
				ctx.args.family === 'el'
					? 'httpd -t -D DUMP_INCLUDES 2>&1'
					: 'apache2ctl -t -D DUMP_INCLUDES 2>&1',
				'DUMP_INCLUDES',
			);
			check(
				dump.includes(`/etc/dedalo_publication_host/${INSTANCE}/web.apache.conf`),
				'the web server does not load the web include',
			);
			await must(
				ctx,
				`ls /etc/php*/*/fpm/pool.d/dedalo_${INSTANCE}_v1.conf /etc/php-fpm.d/dedalo_${INSTANCE}_v1.conf /etc/opt/remi/php*/php-fpm.d/dedalo_${INSTANCE}_v1.conf 2>/dev/null | head -n1 | grep -q .`,
				'the v1 pool file',
			);
			const meta = await must(
				ctx,
				`stat -c '%U:%G %a' ${v2EnvOf(INSTANCE)} ${home}/dedalo/publication_api/v1/shared/server_config_api.php`,
				'API files',
			);
			check(meta.split('\n')[0] === 'root:root 600', `v2.env metadata ${meta}`);
			check(
				meta.split('\n')[1]?.startsWith(`${INSTANCE}_v1:`) === true &&
					meta.split('\n')[1]?.endsWith(' 400') === true,
				`v1 config metadata ${meta}`,
			);
			const journal = await must(
				ctx,
				`cat /var/lib/dedalo_publication_host_init/${INSTANCE}/journal.jsonl`,
				'journal',
			);
			check(
				!journal.includes(ctx.secrets.dbPassword) && !journal.includes(ctx.secrets.apiWebUserCode),
				'a secret reached the journal',
			);
		},
	},
	{
		name: 'rerun-all-right',
		family: 'both',
		required: true,
		what: 're-run mode (no --source): every item already right, zero mutations',
		async run(ctx) {
			// A run with nothing to change journals nothing: judge only the records THIS run appended.
			const before = (await journalRecords(ctx, INSTANCE)).length;
			const done = await ctx.runner.sh(
				`${rerunSh(INSTANCE, `/home/${DOMAIN}`, '-- --yes --no-pair')} </dev/null`,
			);
			check(done.code === 0, `the all-right re-run exited ${done.code}\n${done.out}${done.err}`);
			const changed = (await journalRecords(ctx, INSTANCE))
				.slice(before)
				.filter((p) => p.phase === 'done');
			check(changed.length === 0, `the re-run changed ${changed.map((p) => p.item).join(', ')}`);
		},
	},
	{
		name: 'last-screen-after-first-use',
		family: 'both',
		required: true,
		// RCY-363: what this leg proves on a real host — a change re-keys legs_digest (re-drill).
		inputs: [
			'publication/host_agent/src/provision/init/final_screen.ts',
			'publication/host_agent/src/provision/init/public_probe.ts',
			'publication/host_agent/src/provision/public_urls.ts',
		],
		what: "after a v2 release is pushed through the agent (what the panel's First use does), a re-run of init fetches every public API v2 address through the web server and every one answers [ok]; v1, never pushed, is said to be not installed yet",
		async run(ctx) {
			const socket = `/run/dedalo_publication_host/${INSTANCE}/agent.sock`;
			const built = await miniV2Release(ctx, 'fu1');
			// The bundle is written here; on Debian the host is a container: the agent call runs there.
			const release = { ...built, file: `/root/mini_v2_fu1.tar.gz` };
			await copyIn(ctx, built.file, release.file);
			const posted = await agentPost(
				ctx,
				socket,
				INSTANCE,
				'/publication/host_agent/v1/releases/v2',
				release,
			);
			check(
				posted.status === 200,
				`release.install ${release.id} answered ${posted.status}: ${posted.body}`,
			);
			try {
				await must(
					ctx,
					`for i in $(seq 1 60); do curl -sk --max-time 5 --resolve ${DOMAIN}:443:127.0.0.1 https://${DOMAIN}/dedalo/publication/server_api/v2/health 2>/dev/null | grep -q '"release":"fu1"' && exit 0; sleep 0.5; done; exit 1`,
					'v2 answers its /health through the web server',
				);
				const done = await ctx.runner.sh(
					`${rerunSh(INSTANCE, `/home/${DOMAIN}`, '-- --yes --no-pair')} </dev/null`,
				);
				check(done.code === 0, `the re-run exited ${done.code}\n${done.out}${done.err}`);
				const problems = lastScreenProblems(done.out, DOMAIN, 'installed');
				check(
					problems.length === 0,
					`the last screen after First use: ${problems.join('; ')}\n${done.out.slice(-4000)}`,
				);
			} finally {
				// The next legs expect no v2 of this instance answering.
				const unit = await instanceUnits(ctx, INSTANCE);
				await ctx.runner.sh(`systemctl stop ${unit.v2Unit}`, { timeoutMs: 60_000 });
			}
		},
	},
	{
		name: 'api-v2-tree-move',
		family: 'both',
		required: true,
		inputs: [
			'publication/host_agent/src/provision/v2_move.ts',
			'publication/host_agent/src/provision/v2_move_io.ts',
		],
		what: "a host whose API v2 is where v7.0.0-beta.10 kept it (code and v2.env under the state root, in the site's home), v2 running: a re-run of init moves v2.env byte for byte and the release, `current` with it, removes the old tree, v2 restarts from the new place and answers; nothing the v2 unit reads is in the home; a second re-run changes nothing",
		async run(ctx) {
			const unit = await instanceUnits(ctx, INSTANCE);
			const v2 = v2TreeOf(INSTANCE);
			const env = v2EnvOf(INSTANCE);
			const old = `${unit.stateRoot}/publication_api/v2`;
			const home = `/home/${DOMAIN}`;
			const answers = () =>
				must(
					ctx,
					`for i in $(seq 1 60); do curl -sk --max-time 5 --resolve ${DOMAIN}:443:127.0.0.1 https://${DOMAIN}/dedalo/publication/server_api/v2/health 2>/dev/null | grep -q '"release":"fu1"' && exit 0; sleep 0.5; done; journalctl -u ${unit.v2Unit} -n 20 --no-pager; exit 1`,
					'v2 answers its /health through the web server',
				);
			try {
				await must(ctx, `systemctl start ${unit.v2Unit}`, 'start v2', 60_000);
				await answers();
				const sum = (await must(ctx, `sha256sum < ${q(env)}`, 'v2.env')).trim();
				// The old places, with the process still running: `current` was in the API's root then.
				await must(
					ctx,
					[
						`agent=$(stat -c %U ${q(`${v2}/releases`)})`,
						`test ! -e ${q(old)}`,
						`install -d -o "$agent" -g "$agent" -m 0755 ${q(old)}`,
						`mv ${q(`${v2}/releases`)} ${q(`${v2}/staging`)} ${q(old)}/`,
						`ln -s "releases/$(basename "$(readlink ${q(`${v2}/links/current`)})")" ${q(`${old}/current`)}`,
						`rm -rf ${q(v2)}`,
						`install -d -o root -g root -m 0750 ${q(`${old}/shared`)}`,
						`mv ${q(env)} ${q(`${old}/shared/v2.env`)}`,
					].join(' && '),
					'put API v2 back where beta.10 kept it',
				);
				const rerun = async () => {
					const done = await ctx.runner.sh(
						`${rerunSh(INSTANCE, home, '-- --yes --no-pair')} </dev/null`,
						{ timeoutMs: 600_000 },
					);
					check(done.code === 0, `the re-run exited ${done.code}\n${done.out}${done.err}`);
				};
				await rerun();
				check(
					(await must(ctx, `sha256sum < ${q(env)}`, 'the moved v2.env')).trim() === sum,
					'v2.env is not the same bytes after the move',
				);
				check(
					(await must(ctx, `stat -c '%U:%G %a' ${q(env)}`, 'v2.env metadata')).trim() ===
						'root:root 600',
					'the moved v2.env is not root:root 600',
				);
				await must(ctx, `test ! -e ${q(old)}`, 'the old tree is gone');
				const shown = await must(ctx, `systemctl cat ${unit.v2Unit}`, 'the v2 unit');
				check(
					!/^[A-Z]\w*=.*\/home\//m.test(shown),
					`the v2 unit still names a path in the home:\n${shown}`,
				);
				await must(ctx, `systemctl restart ${unit.v2Unit}`, 'restart v2', 60_000);
				await answers();
				const before = (await journalRecords(ctx, INSTANCE)).length;
				await rerun();
				const changed = (await journalRecords(ctx, INSTANCE))
					.slice(before)
					.filter((record) => record.phase === 'done');
				check(
					changed.length === 0,
					`the second re-run changed ${changed.map((record) => record.item).join(', ')}`,
				);
			} finally {
				// The next legs expect no v2 of this instance answering.
				await ctx.runner.sh(`systemctl stop ${unit.v2Unit}`, { timeoutMs: 60_000 });
			}
		},
	},
	{
		name: 'configtest-rollback',
		family: 'both',
		required: true,
		// RCY-363: what this leg proves on a real host — a change re-keys legs_digest (re-drill).
		inputs: [
			'publication/host_agent/src/provision/apply.ts',
			'publication/host_agent/src/provision/render/web_include.ts',
		],
		what: 'a vhost edit whose configtest fails is restored byte for byte, the web server stays up, FAILED (4); repaired, the next run converges',
		async run(ctx) {
			const el = ctx.args.family === 'el';
			const vhost = el
				? `/etc/httpd/conf.d/${DOMAIN}-ssl.conf`
				: `/etc/apache2/sites-available/${DOMAIN}-ssl.conf`;
			// Detach: the next run must edit the vhost again.
			await putRootFile(
				ctx,
				vhost,
				APACHE_VHOST(DOMAIN, `/home/${DOMAIN}`, siteLogDir(ctx.args.family, 'apache', DOMAIN)),
				'0644',
			);
			const before = (await must(ctx, `sha256sum ${vhost}`, 'sha')).split(' ')[0];
			// Broken only once the vhost references the instance's include: the media-rules file that
			// include loads (absent until the first push). A file the web server loads anyway would break
			// init's own discovery (`-S`) as well, and no web.vhost item would exist to act on.
			const broken = `/home/${DOMAIN}/dedalo/rules/dedalo_media_publication.apache.conf`;
			await putRootFile(ctx, broken, 'ThisIsNotADirective on\n', '0644');
			let vhostId = '';
			try {
				const report = (
					await ctx.runner.sh(
						`${rerunSh(INSTANCE, `/home/${DOMAIN}`, '-- --dry-run --no-pair')} </dev/null`,
					)
				).out;
				const ids = itemIds(report).filter((id) => id.startsWith('web.vhost.'));
				check(ids.length === 1, `expected one web.vhost item, saw ${ids.join(', ')}`);
				vhostId = ids[0] as string;
				const done = await ctx.runner.sh(
					`${rerunSh(INSTANCE, `/home/${DOMAIN}`, `-- --yes --no-pair --decide ${vhostId}=act`)} </dev/null`,
				);
				check(done.code === 4, `a failing configtest must end FAILED (4), got ${done.code}`);
				check(
					(await must(ctx, `sha256sum ${vhost}`, 'sha')).split(' ')[0] === before,
					'the vhost was not restored',
				);
				await must(
					ctx,
					`systemctl is-active ${el ? 'httpd' : 'apache2'}`,
					'the web server stayed up',
				);
			} finally {
				// Never leave the web server broken for the legs after this one.
				await ctx.runner.sh(`rm -f ${broken}`);
			}
			const again = await ctx.runner.sh(
				`${rerunSh(INSTANCE, `/home/${DOMAIN}`, `-- --yes --no-pair --decide ${vhostId}=act`)} </dev/null`,
			);
			check(again.code === 0, `the repaired run exited ${again.code}`);
		},
	},
	{
		name: 'kill-resume',
		family: 'both',
		required: true,
		what: 'kill -9 of init right after a begin: without --resume REFUSED naming the item; with it, converged',
		async run(ctx) {
			const el = ctx.args.family === 'el';
			const vhost = el
				? `/etc/httpd/conf.d/${DOMAIN}-ssl.conf`
				: `/etc/apache2/sites-available/${DOMAIN}-ssl.conf`;
			await putRootFile(
				ctx,
				vhost,
				APACHE_VHOST(DOMAIN, `/home/${DOMAIN}`, siteLogDir(ctx.args.family, 'apache', DOMAIN)),
				'0644',
			);
			const report = (
				await ctx.runner.sh(
					`${rerunSh(INSTANCE, `/home/${DOMAIN}`, '-- --dry-run --no-pair')} </dev/null`,
				)
			).out;
			const id = itemIds(report).find((i) => i.startsWith('web.vhost.'));
			check(id !== undefined, 'no web.vhost item to interrupt');
			const journal = `/var/lib/dedalo_publication_host_init/${INSTANCE}/journal.jsonl`;
			// Start init, wait for the item's begin record, kill -9 the whole process group.
			await must(
				ctx,
				`( setsid ${rerunSh(INSTANCE, `/home/${DOMAIN}`, `-- --yes --no-pair --decide ${id}=act`)} </dev/null >/tmp/dd_kill.log 2>&1 & echo $! > /tmp/dd_kill.pid ); ` +
					`for i in $(seq 1 600); do tail -n1 ${journal} | grep -q '"item":"${id}","phase":"begin"' && break; sleep 0.05; done; ` +
					'kill -9 -- -$(cat /tmp/dd_kill.pid) 2>/dev/null || kill -9 $(cat /tmp/dd_kill.pid)',
				'interrupt init mid-item',
			);
			const refused = await ctx.runner.sh(
				`${rerunSh(INSTANCE, `/home/${DOMAIN}`, '-- --yes --no-pair')} </dev/null`,
			);
			check(
				refused.code === 3,
				`an unfinished run without --resume must be REFUSED (3), got ${refused.code}`,
			);
			check(
				`${refused.out}${refused.err}`.includes(id as string),
				'the refusal does not name the unfinished item',
			);
			const resumed = await ctx.runner.sh(
				`${rerunSh(INSTANCE, `/home/${DOMAIN}`, `-- --yes --no-pair --resume --decide ${id}=act`)} </dev/null`,
			);
			check(resumed.code === 0, `--resume exited ${resumed.code}\n${resumed.out}${resumed.err}`);
			const apache = await must(
				ctx,
				el ? 'apachectl -t 2>&1' : 'apache2ctl -t 2>&1',
				'configtest after resume',
			);
			check(apache.includes('Syntax OK'), 'the web server configuration is broken after resume');
		},
	},
	{
		name: 'precreated-api-files',
		family: 'both',
		required: true,
		what: 'a second instance whose two API files exist with the right metadata: no terminal, --yes converges (the right-metadata path), and siblings share the host group',
		async run(ctx) {
			await makeSite(ctx, SECOND_DOMAIN, 'apache');
			// The files' metadata only exists after apply: run once to create the tree (no TTY → REFUSED on the secrets).
			await putRootFile(
				ctx,
				`/root/${SECOND_INSTANCE}.draft.json`,
				draftFor(SECOND_INSTANCE, SECOND_DOMAIN),
			);
			const digest = await sourceDigest(ctx);
			const vhostId = `web.vhost.${vhostSha8(ctx.args.family === 'el' ? `/etc/httpd/conf.d/${SECOND_DOMAIN}-ssl.conf` : `/etc/apache2/sites-available/${SECOND_DOMAIN}-ssl.conf`, 443, SECOND_DOMAIN)}`;
			const first = await ctx.runner.sh(
				`${installSh(ctx, SECOND_INSTANCE, `--source ${q(ctx.source)} --draft /root/${SECOND_INSTANCE}.draft.json --mirror ${ctx.mirror} --source-digest ${digest} -- --yes --no-pair --decide ${vhostId}=act --decide home.root=act`)} </dev/null`,
			);
			check(
				first.code === 3,
				`without a terminal the secret items must stay open (REFUSED 3), got ${first.code}`,
			);
			const home = `/home/${SECOND_DOMAIN}/dedalo/publication_api`;
			check(
				(await ctx.runner.sh(`test -d ${home}/v1/shared`)).code === 0,
				`the no-terminal run applied nothing (no ${home}/v1/shared):\n${first.out.slice(-3000)}${first.err.slice(-2000)}`,
			);
			await must(
				ctx,
				[
					`install -o root -g root -m 0600 ${q(join(ctx.source, 'publication/server_api/v2/.env.example'))} ${v2EnvOf(SECOND_INSTANCE)}`,
					`install -o ${SECOND_INSTANCE}_v1 -m 0400 ${q(join(ctx.source, 'publication/server_api/v1/config_api/sample.server_config_api.php'))} ${home}/v1/shared/server_config_api.php`,
				].join(' && '),
				'pre-create the API files',
			);
			// Source mode again: rerun.env (re-run mode's input) is written only by a run that ENDED
			// right (init.keep_ref is always last), and the first run ended REFUSED on the secrets.
			const second = await ctx.runner.sh(
				`${installSh(ctx, SECOND_INSTANCE, `--source ${q(ctx.source)} --draft /root/${SECOND_INSTANCE}.draft.json --mirror ${ctx.mirror} --source-digest ${digest} -- --yes --no-pair --decide ${vhostId}=act --decide home.root=act`)} </dev/null`,
			);
			check(
				second.code === 0,
				`the right-metadata run exited ${second.code}\n${second.out}${second.err}`,
			);
			await healthOverSocket(ctx, SECOND_INSTANCE);
			await healthOverSocket(ctx, INSTANCE);
		},
	},
	{
		name: 'v2-only-site',
		family: 'both',
		required: true,
		what: 'a draft without the v1 block: no PHP discovered, asked or provisioned (no v1 account, pool, tree, handler, PHP_BIN); the agent serves v2 only (status served_apis) and refuses a v1 release api_not_served',
		async run(ctx) {
			await makeSite(ctx, V2_ONLY_DOMAIN, 'apache');
			const transcript = await guidedInstall(
				ctx,
				V2_ONLY_INSTANCE,
				V2_ONLY_DOMAIN,
				'',
				draftFor(V2_ONLY_INSTANCE, V2_ONLY_DOMAIN, { apis: undefined }),
			);
			for (const item of [
				'host.fpm_install',
				'host.fpm_cli',
				'declaration.v1_user',
				'account.v1_user',
				'api_config.v1_config',
				'api_config.v1_db_transport',
			])
				check(!transcript.includes(`[${item}]`), `a v2-only run printed the PHP item ${item}`);
			check(
				transcript.includes('v2 only: no PHP anywhere'),
				'declaration.apis did not say v2 only',
			);
			const home = `/home/${V2_ONLY_DOMAIN}`;
			const conf = `/etc/dedalo_publication_host/${V2_ONLY_INSTANCE}`;
			check(
				(await ctx.runner.sh(`getent passwd ${V2_ONLY_INSTANCE}_v1`)).code !== 0,
				'a v1 account was created for a v2-only site',
			);
			await must(ctx, `getent passwd ${V2_ONLY_INSTANCE}_v2`, 'the v2 account');
			check(
				(await ctx.runner.sh(`test -e ${home}/dedalo/publication_api/v1`)).code !== 0,
				'a v1 tree exists on a v2-only site',
			);
			check(
				(
					await ctx.runner.sh(
						`ls /etc/php*/*/fpm/pool.d/dedalo_${V2_ONLY_INSTANCE}_v1.conf /etc/php-fpm.d/dedalo_${V2_ONLY_INSTANCE}_v1.conf /etc/opt/remi/php*/php-fpm.d/dedalo_${V2_ONLY_INSTANCE}_v1.conf /etc/logrotate.d/dedalo_${V2_ONLY_INSTANCE}_v1 /var/lib/dedalo_publication_host/${V2_ONLY_INSTANCE} 2>/dev/null | grep -q .`,
					)
				).code !== 0,
				'a v1 pool, v1 log rotation or v1 pool directory exists on a v2-only site',
			);
			const declared = await must(
				ctx,
				`cat /etc/dedalo_publication_host/${V2_ONLY_INSTANCE}.json`,
				'the declaration',
			);
			check(
				!/"v1"|php_bin|"fpm"/.test(declared) && declared.includes('"os_family"'),
				`the declaration is not v2-only:\n${declared}`,
			);
			check(
				!(await must(ctx, `cat ${conf}/agent.env`, 'agent.env')).includes('PHP_BIN'),
				'agent.env carries PHP_BIN',
			);
			const include = await must(ctx, `cat ${conf}/web.apache.conf`, 'the web include');
			check(
				!/^Alias |SetHandler|fcgi/m.test(include) && include.includes('ProxyPass'),
				`the web include is not v2-only:\n${include}`,
			);
			await must(ctx, `stat -c '%U:%G %a' ${v2EnvOf(V2_ONLY_INSTANCE)}`, 'v2.env');
			await healthOverSocket(ctx, V2_ONLY_INSTANCE);
			const curl = (path: string, extra = '') =>
				`curl -s -o /tmp/dd_v2only -w '%{http_code}' --unix-socket /run/dedalo_publication_host/${V2_ONLY_INSTANCE}/agent.sock ` +
				`-H "Authorization: Bearer $(cat ${conf}/credentials/SERVICE_TOKEN)" ${extra} http://localhost/publication/host_agent${path}; echo; cat /tmp/dd_v2only`;
			const status = (await must(ctx, curl('/v1/status'), 'GET /v1/status')).split('\n');
			check(
				status[0] === '200' && /"served_apis":\["v2"\]/.test(status.slice(1).join('\n')),
				`status: ${status.join(' ')}`,
			);
			const refused = (
				await must(
					ctx,
					curl(
						'/v1/releases/v1',
						`-X POST -H 'Content-Type: application/gzip' -H 'X-Dedalo-Actor: init_drill' -H 'X-Release-Id: 7.0.0_aaaaaaa' -H 'X-Bundle-Sha256: ${'a'.repeat(64)}' --data-binary x`,
					),
					'POST /v1/releases/v1',
				)
			).split('\n');
			check(
				refused[0] === '422' && refused.slice(1).join('\n').includes('"reason":"api_not_served"'),
				`a v1 install answered ${refused.join(' ')}`,
			);
		},
	},
	{
		name: 'kit-install',
		family: 'both',
		required: true,
		// RCY-363: what this leg proves on a real host — a change re-keys legs_digest (re-drill).
		inputs: ['publication/host_agent/deploy/install.sh', 'scripts/publication_host_pack.ts'],
		what: 'the guided path on two machines: `hostagent:pack` builds ONE kit here (real production install, v2-only draft), the target gets only that file; a kit whose sha256 differs from --kit-sha256 is refused before tar runs; `tar -xzf kit install.sh` + `sh install.sh --kit --kit-sha256` verifies the MANIFEST and converges; the installed agent has no tests and no dev dependencies',
		async run(ctx) {
			await makeSite(ctx, KIT_DOMAIN, 'apache');
			const { kit, sha256 } = await packKit(
				ctx,
				draftFor(KIT_INSTANCE, KIT_DOMAIN, { apis: undefined }),
			);
			const dir = '/root/kit';
			await must(ctx, `rm -rf ${dir} && install -d -m 0700 ${dir}`, 'the kit directory');
			await copyIn(ctx, kit, `${dir}/kit.tar.gz`);
			const seen = await must(ctx, `sha256sum ${dir}/kit.tar.gz`, 'sha256sum the kit');
			check(seen.startsWith(sha256), `the copied kit's sha256 is ${seen.trim()}, not ${sha256}`);
			await must(
				ctx,
				`cd ${dir} && tar -xzf kit.tar.gz install.sh`,
				'extract install.sh from the kit',
			);
			// A kit that is not the one the work host printed: refused before tar reads it, nothing staged.
			await must(
				ctx,
				`cp ${dir}/kit.tar.gz ${dir}/bad.tar.gz && printf x >> ${dir}/bad.tar.gz`,
				'make an altered kit',
			);
			const bad = await ctx.runner.sh(
				`sh ${dir}/install.sh ${KIT_INSTANCE} --kit ${dir}/bad.tar.gz --kit-sha256 ${sha256} --mirror ${ctx.mirror} -- --no-pair </dev/null`,
			);
			check(
				bad.code === 3 && bad.err.includes(`not the --kit-sha256 ${sha256}`),
				`an altered kit was not refused by its sha256: exit ${bad.code}\n${bad.out}${bad.err}`,
			);
			check(
				(
					await ctx.runner.sh(
						`test -e /var/lib/dedalo_publication_host_init/${KIT_INSTANCE}/stage/kit`,
					)
				).code !== 0,
				'the altered kit was extracted',
			);
			// --kit with --draft is refused: the kit carries its draft.
			const both = await ctx.runner.sh(
				`sh ${dir}/install.sh ${KIT_INSTANCE} --kit ${dir}/kit.tar.gz --draft /etc/hostname </dev/null`,
			);
			check(
				both.code === 3 && both.err.includes('--kit carries its draft'),
				`--kit --draft: exit ${both.code} ${both.err}`,
			);
			const run = await drivePty(
				ctx.runner,
				`sh ${dir}/install.sh ${KIT_INSTANCE} --kit ${dir}/kit.tar.gz --kit-sha256 ${sha256} --mirror ${ctx.mirror} -- --no-pair`,
				ctx.secrets,
			);
			check(!run.transcript.includes('[SECRET LEAKED]'), 'a typed secret appeared on the terminal');
			check(
				run.code === 0,
				`install from the kit exited ${run.code}; answered ${run.answered.join(', ')}\n${run.transcript.slice(-4000)}`,
			);
			check(
				run.transcript.includes(`sha256 ${sha256}, MANIFEST verified`),
				'install.sh did not report the verified MANIFEST',
			);
			check(
				!run.answered.includes('source digest'),
				'a kit install asked the source-digest question (the kit sha256 is the consent)',
			);
			// Converged: the kit it was given is offered for removal and removed — only that file
			// (the altered copy beside it is not the one install.sh verified).
			check(
				run.answered.includes('remove the kit'),
				'a converged kit install did not offer to remove its kit',
			);
			check(
				(await ctx.runner.sh(`test -e ${dir}/kit.tar.gz`)).code !== 0,
				'the kit is still there after the operator confirmed its removal',
			);
			await must(
				ctx,
				`test -f ${dir}/bad.tar.gz && test -f ${dir}/install.sh`,
				'the files the kit removal must not touch',
			);
			const home = `/home/${KIT_DOMAIN}`;
			await must(
				ctx,
				`test -f ${home}/host_agent/node_modules/zod/package.json`,
				'the production dependency',
			);
			for (const absent of [
				'tests',
				'node_modules/typescript',
				'node_modules/@types',
				'.env.test',
				'deploy/examples',
			])
				check(
					(await ctx.runner.sh(`test -e ${home}/host_agent/${absent}`)).code !== 0,
					`the kit-installed agent carries ${absent}`,
				);
			check(
				(
					await ctx.runner.sh(
						`test -e /var/lib/dedalo_publication_host_init/${KIT_INSTANCE}/kept/sample.server_config_api.php`,
					)
				).code !== 0,
				'a v2-only kit kept a v1 sample',
			);
			await healthOverSocket(ctx, KIT_INSTANCE);
			// The re-run needs no kit: rerun.env names the installed Bun and agent.
			const rerun = await ctx.runner.sh(
				`${rerunSh(KIT_INSTANCE, home, '-- --yes --no-pair')} </dev/null`,
			);
			check(
				rerun.code === 0,
				`re-run without the kit exited ${rerun.code}\n${rerun.out.slice(-2000)}${rerun.err}`,
			);
		},
	},
	{
		name: 'nginx-host-map',
		family: 'both',
		required: true,
		what: 'nginx with conf.d in http{}: the provisioned map include, the map pushed as rules.map through a mock engine, rendered by the root renderer (one contribution: byte-identical to buildNginxMap()), loaded by nginx',
		async run(ctx) {
			const el = ctx.args.family === 'el';
			await must(
				ctx,
				`systemctl stop ${el ? 'httpd' : 'apache2'} && systemctl disable ${el ? 'httpd' : 'apache2'} && systemctl enable --now nginx`,
				'switch to nginx',
			);
			await makeSite(ctx, NGINX_DOMAIN, 'nginx');
			await guidedInstall(ctx, NGINX_INSTANCE, NGINX_DOMAIN);
			await must(
				ctx,
				"grep -q '^# dedalo-provision: _host nginx_map_include ' /etc/nginx/conf.d/dedalo_media_map.conf",
				'the _host-stamped map include',
			);
			const map = await engineMap();
			const pushed = await pushMap(ctx, NGINX_INSTANCE, map);
			check(pushed.status === 200, `rules.map answered ${pushed.status}: ${pushed.body}`);
			const answer = JSON.parse(pushed.body) as {
				hash?: string;
				host_hash?: string;
				contributions?: number;
				reloaded?: boolean;
			};
			check(
				answer.hash === map.hash && answer.host_hash === map.hash && answer.contributions === 1,
				`rules.map answer ${pushed.body}`,
			);
			const live = await must(
				ctx,
				'cat /var/lib/dedalo_publication_host/_host/nginx_map/dedalo_media_map.nginx.conf',
				'the live map',
			);
			check(
				live.trimEnd() === map.text.trimEnd(),
				'one contribution: the live map is not byte-identical to buildNginxMap()',
			);
			const dumped = await must(ctx, 'nginx -T 2>/dev/null', 'nginx -T');
			check(dumped.includes('$dedalo_auth_key'), 'nginx does not load the map');
			const result = JSON.parse(
				await must(
					ctx,
					'cat /var/lib/dedalo_publication_host/_host/nginx_map/result.json',
					'result.json',
				),
			) as { outcome?: string };
			check(result.outcome !== undefined, 'the root renderer wrote no result.json');
			await declaredFoldersProblems(ctx, map, live);
		},
	},
	{
		name: 'hand-map-migration',
		family: 'both',
		required: true,
		what: "a guide-style hand-placed map with loaded media includes → init's web.nginx_manual_map act converges in ONE configtest + reload, the hand map removed, the live map seeded",
		async run(ctx) {
			const map = await engineMap();
			// Undo the provisioned map to model a guide-installed host: the hand map in conf.d.
			await must(
				ctx,
				'rm -f /etc/nginx/conf.d/dedalo_media_map.conf && rm -rf /var/lib/dedalo_publication_host/_host/nginx_map/dedalo_media_map.nginx.conf',
				'remove the provisioned map',
			);
			await putRootFile(
				ctx,
				'/etc/nginx/conf.d/dedalo_hand_map.conf',
				`${map.text.trimEnd()}\n`,
				'0644',
			);
			await must(ctx, 'nginx -t 2>&1 && systemctl reload nginx', 'the hand map loads');
			const report = (
				await ctx.runner.sh(
					`${rerunSh(NGINX_INSTANCE, `/home/${NGINX_DOMAIN}`, '-- --dry-run --no-pair')} </dev/null`,
				)
			).out;
			const id = itemIds(report).find((i) => i.startsWith('web.nginx_manual_map.'));
			check(id !== undefined, `no web.nginx_manual_map item for the hand map\n${report}`);
			const done = await ctx.runner.sh(
				`${rerunSh(NGINX_INSTANCE, `/home/${NGINX_DOMAIN}`, `-- --yes --no-pair --decide ${id}=act`)} </dev/null`,
			);
			check(done.code === 0, `the migration exited ${done.code}\n${done.out}${done.err}`);
			check(
				(await ctx.runner.sh('test -e /etc/nginx/conf.d/dedalo_hand_map.conf')).code !== 0,
				'the hand map is still there',
			);
			await must(
				ctx,
				'test -f /var/lib/dedalo_publication_host/_host/nginx_map/contrib/_seed.json',
				'the seed contribution',
			);
			await must(ctx, 'nginx -t 2>&1', 'one valid configuration after the migration');
			const pushed = await pushMap(ctx, NGINX_INSTANCE, map);
			check(pushed.status === 200, `the first real push after the seed answered ${pushed.status}`);
			check(
				(
					await ctx.runner.sh(
						'test -e /var/lib/dedalo_publication_host/_host/nginx_map/contrib/_seed.json',
					)
				).code !== 0,
				'the seed was not swept by the first real push',
			);
		},
	},
	{
		name: 'mixed-version-map',
		family: 'both',
		required: true,
		what: "an older instance's apply never downgrades the root renderer; a newer-grammar contribution under an older renderer is refused loudly (map_contribution_newer), the live map left as it is",
		async run(ctx) {
			const dir = '/var/lib/dedalo_publication_host/_host';
			const version = JSON.parse(
				await must(ctx, `cat ${dir}/map_renderer/current/VERSION`, 'renderer VERSION'),
			) as { grammar: number; digest: string };
			// Pretend a newer instance installed a newer renderer: apply of THIS (older) one must keep it.
			// (The renderer copy is switched whole: VERSION is the serving version's, through `current`.)
			await putRootFile(
				ctx,
				`${dir}/map_renderer/current/VERSION`,
				`${JSON.stringify({ ...version, grammar: version.grammar + 1 })}\n`,
				'0644',
			);
			await must(
				ctx,
				`cd /home/${NGINX_DOMAIN}/host_agent && /home/${NGINX_DOMAIN}/.bun/bin/bun --no-env-file --no-install run src/provision/cli.ts apply ${NGINX_INSTANCE}`,
				'apply of the older instance',
			);
			const kept = JSON.parse(
				await must(ctx, `cat ${dir}/map_renderer/current/VERSION`, 'renderer VERSION'),
			) as { grammar: number };
			check(kept.grammar === version.grammar + 1, 'an older apply downgraded the root renderer');
			await putRootFile(
				ctx,
				`${dir}/map_renderer/current/VERSION`,
				`${JSON.stringify(version)}\n`,
				'0644',
			);
			// A contribution of a grammar this renderer does not know, as an agent identities.json NAMES:
			// only nginx `conf_d` instances are there, so the nginx instance's own file is replaced (and
			// put back after). The second instance is apache: its file would be refused `undeclared`
			// before its grammar is ever read.
			const own = `${dir}/nginx_map/contrib/${NGINX_INSTANCE}.json`;
			const before = await must(
				ctx,
				`sha256sum ${dir}/nginx_map/dedalo_media_map.nginx.conf`,
				'sha',
			);
			const contrib = JSON.stringify({
				v: 1,
				grammar: version.grammar + 1,
				instance: NGINX_INSTANCE,
				hash: 'f'.repeat(64),
				envelope: 'x',
				pinsId: 'future',
			});
			await must(
				ctx,
				// Written beside it and renamed over it, as the agent writes its own (rules/map.ts): root may not
				// open the agent's existing file O_CREAT in the sticky, group-writable contrib/ where
				// fs.protected_regular is on (Ubuntu's default 2, measured on 24.04 — EACCES even for root).
				`cp -p ${own} /root/dd_contrib.bak && printf '%s' ${q(contrib)} > ${own}.dd && chown ${NGINX_INSTANCE}_agent:dedalo_pubhost ${own}.dd && chmod 0640 ${own}.dd && mv -f ${own}.dd ${own}`,
				'plant a newer contribution',
			);
			await ctx.runner.sh('systemctl start dedalo-pubhost-map.service');
			const result = await must(ctx, `cat ${dir}/nginx_map/result.json`, 'result.json');
			check(
				result.includes('map_contribution_newer'),
				`the newer contribution was not refused loudly: ${result}`,
			);
			check(
				(await must(ctx, `sha256sum ${dir}/nginx_map/dedalo_media_map.nginx.conf`, 'sha')) ===
					before,
				'the live map changed under a refused render',
			);
			await must(
				ctx,
				`cp -p /root/dd_contrib.bak ${own}.dd && mv -f ${own}.dd ${own}`,
				'put the real contribution back',
			);
		},
	},
	{
		name: 'agent-root-grant',
		family: 'both',
		required: true,
		// RCY-363: what this leg proves on a real host — a change re-keys legs_digest (re-drill).
		inputs: [
			'publication/host_agent/src/exec.ts',
			'publication/host_agent/src/provision/layout.ts',
			'publication/host_agent/src/provision/render/polkit.ts',
			'publication/host_agent/src/provision/render/rules_apply_unit.ts',
			'publication/host_agent/src/provision/render/sudoers.ts',
			'publication/host_agent/src/provision/render/unit_agent.ts',
			'publication/host_agent/src/rules/rules_apply_main.ts',
		],
		what: "the agent's ONE root door on a real host (SEC7-042/044): no sudoers file of the provisioner's exists, each agent unit runs NoNewPrivileges=yes and no agent user may sudo the configtest; polkit lets an agent START its own rules oneshot and refuses it a reload of the web unit and a sibling's oneshot; a rules.apply over the running nginx instance's socket is applied and reloaded BY root's dedalo-pubhost-rules-<instance>.service, and result.json says so",
		async run(ctx) {
			const webUnits: Record<string, string> = {
				[INSTANCE]: ctx.args.family === 'el' ? 'httpd' : 'apache2',
				[NGINX_INSTANCE]: 'nginx',
			};
			for (const instance of [INSTANCE, NGINX_INSTANCE]) {
				const user = `${instance}_agent`;
				check(
					(await ctx.runner.sh(`test -e /etc/sudoers.d/dedalo_publication_host_${instance}`))
						.code !== 0,
					`${instance}: a sudoers grant is still installed`,
				);
				const env = await must(
					ctx,
					`cat /etc/dedalo_publication_host/${instance}/agent.env`,
					`${instance}: agent.env`,
				);
				const bin = env.match(/^WEB_CONFIGTEST_BIN="?([^"\n]+)"?$/m)?.[1];
				check(bin !== undefined, `${instance}: agent.env names no WEB_CONFIGTEST_BIN`);
				check(
					(await ctx.runner.sh(`runuser -u ${user} -- /usr/bin/sudo -n ${q(bin as string)} -t`))
						.code !== 0,
					`${instance}: ${user} was ALLOWED to sudo ${bin} -t`,
				);
				const unit = await instanceUnits(ctx, instance);
				const nnp = await must(ctx, `systemctl show -p NoNewPrivileges ${unit.agent}`, 'NNP');
				check(nnp.trim() === 'NoNewPrivileges=yes', `${unit.agent}: ${nnp.trim()}`);
				// Polkit, asked as the agent user: its own oneshot's start and nothing beside it.
				const asAgent = (verb: string, name: string) =>
					ctx.runner.sh(`runuser -u ${user} -- systemctl --no-ask-password ${verb} ${name}`);
				const sibling = instance === INSTANCE ? NGINX_INSTANCE : INSTANCE;
				for (const [verb, name] of [
					['reload', webUnits[instance] as string],
					['start', `dedalo-pubhost-rules-${sibling}.service`],
				] as const) {
					check(
						(await asAgent(verb, name)).code !== 0,
						`${instance}: polkit ALLOWED ${user} to ${verb} ${name}`,
					);
				}
			}
			// THE AGENT'S OWN PATH: it stages the include and starts root's oneshot. A stamped comment-only include passes the directive allowlist
			// with no media root; the drill's own push, never an engine's.
			const since = (await must(ctx, "date '+%Y-%m-%d %H:%M:%S'", 'date')).trim();
			const hash = createHash('sha256').update('init_drill agent-root-grant').digest('hex');
			const body = JSON.stringify({ server: 'nginx', hash, text: `# config-hash: ${hash}\n` });
			const done = await ctx.runner.sh(
				`curl -s -o /tmp/dd_rules -w '%{http_code}' --unix-socket /run/dedalo_publication_host/${NGINX_INSTANCE}/agent.sock ` +
					`-H "Authorization: Bearer $(cat /etc/dedalo_publication_host/${NGINX_INSTANCE}/credentials/SERVICE_TOKEN)" ` +
					`-H 'Content-Type: application/json' -H 'X-Dedalo-Actor: init_drill' --data-binary @- http://localhost/publication/host_agent/v1/rules/apply; echo; cat /tmp/dd_rules; rm -f /tmp/dd_rules`,
				{ stdin: body },
			);
			const [status = '0', ...rest] = done.out.split('\n');
			check(status.trim() === '200', `rules.apply answered ${status}: ${rest.join('\n')}`);
			const answer = JSON.parse(rest.join('\n')) as { hash?: string; reloaded?: boolean };
			check(
				answer.hash === hash && answer.reloaded === true,
				`rules.apply answer ${rest.join('\n')}`,
			);
			// Root's own record of the run, and the unit it ran in: nobody else writes rules/ (root:root).
			const rulesUnit = `dedalo-pubhost-rules-${NGINX_INSTANCE}.service`;
			const { stateRoot } = await instanceUnits(ctx, NGINX_INSTANCE);
			const record = await must(ctx, `cat ${stateRoot}/rules/result.json`, "root's result.json");
			const result = JSON.parse(record) as { outcome?: string; hash?: string; loaded?: string };
			check(
				result.outcome === 'applied' && result.hash === hash && result.loaded === hash,
				`result.json: ${record}`,
			);
			const journal = await must(
				ctx,
				`journalctl --no-pager -u ${rulesUnit} --since ${q(since)} 2>&1; true`,
				`${rulesUnit}'s journal since the push`,
			);
			check(
				journal.includes('Finished '),
				`${rulesUnit} did not run since ${since}: rules.apply went another way\n${journal}`,
			);
			console.log(`${TAG}      no sudo grant; ${rulesUnit} applied and reloaded for the agent`);
		},
	},
	{
		name: 'copy-media-web-user',
		family: 'both',
		required: true,
		inputs: [
			'publication/host_agent/src/audit_actions.ts',
			'publication/host_agent/src/media/copy.ts',
			'publication/host_agent/src/media/fs_modes.ts',
			'publication/host_agent/src/media/probe.ts',
			'publication/host_agent/src/media/repair.ts',
			'publication/host_agent/src/media/sha_index.ts',
			// The engine rule builder the leg applies (expectedRulesForHost → the profile → protection's blocks + map).
			'src/core/media/protection.ts',
			'src/core/media/publication_host_rules.ts',
			'src/core/publication_host/rules.ts',
		],
		what: `T0-6 on a real host: a v2-only media.mode=copy site (${COPY_MEDIA_ROOT}) whose agent runs as its own user under its REAL unit (UMask=0027) while the host's web server serves as ANOTHER user (Debian nginx/www-data, EL httpd/apache): the ENGINE-rendered include applied through rules.apply (nginx: the engine's map through rules.map first); media.mark + media.put as the engine sends them → an anonymous GET through the web server is 200 with the exact bytes, every level the agent minted 0755, marker and file 0644, .publication/copy 0700, the marker stat-able AS the web user; unmarked → 404; the pre-fix footprint (media levels, .publication, pub 0750, a marker 0640) is not served (nginx 404, Apache 403) and probe web_traversable=false until the agent's restart repairs it: 0755/0644 back, ONE media.repair audit row (5 dirs, 1 marker), 200 again, web_traversable=true; a second restart adds no row`,
		async run(ctx) {
			const el = ctx.args.family === 'el';
			const server = el ? 'apache' : 'nginx';
			const webUser = el ? 'apache' : 'www-data';
			await must(
				ctx,
				el
					? 'systemctl disable --now nginx; systemctl enable --now httpd'
					: 'systemctl disable --now apache2; systemctl enable --now nginx',
				`the host's ${el ? 'httpd' : 'nginx'} serves`,
			);
			await makeSite(ctx, COPY_DOMAIN, server);
			await guidedInstall(
				ctx,
				COPY_INSTANCE,
				COPY_DOMAIN,
				'',
				// v2-only (no v1 block): the media path needs no PHP anywhere.
				draftFor(COPY_INSTANCE, COPY_DOMAIN, {
					apis: undefined,
					media: { mode: 'copy', root: COPY_MEDIA_ROOT },
				}),
			);
			const unit = await instanceUnits(ctx, COPY_INSTANCE);
			const agentUser = `${COPY_INSTANCE}_agent`;
			// THE SITUATION, measured: the agent under UMask=0027 as its own user; the web workers as a
			// user that is neither the agent nor in its group — the only shape the bug lives in.
			const shown = await must(
				ctx,
				`systemctl show -p UMask -p User ${unit.agent}`,
				"the agent unit's UMask and User",
			);
			check(
				/^UMask=0027$/m.test(shown) && new RegExp(`^User=${agentUser}$`, 'm').test(shown),
				`${unit.agent} does not run as ${agentUser} under UMask=0027:\n${shown}`,
			);
			const workers = await must(
				ctx,
				`ps -o user= -C ${el ? 'httpd' : 'nginx'} | sort -u`,
				'the web workers',
			);
			check(
				workers.split('\n').includes(webUser),
				`no ${el ? 'httpd' : 'nginx'} worker runs as ${webUser}: ${workers.trim()}`,
			);
			const webGroups = (await must(ctx, `id -nG ${webUser}`, `${webUser}'s groups`)).trim();
			const agentGroup = (await must(ctx, `id -gn ${agentUser}`, `${agentUser}'s group`)).trim();
			check(
				!webGroups.split(' ').includes(agentGroup),
				`${webUser} is in the agent's group ${agentGroup}: 0750 would be traversable, the leg proves nothing`,
			);
			// THE ENGINE'S CALLS, in its order: status → (nginx) the map → the include, rendered from that status.
			const status = await agentCall(ctx, COPY_INSTANCE, 'GET', '/v1/status');
			check(status.status === 200, `GET /v1/status answered ${status.status}: ${status.body}`);
			const reported = JSON.parse(status.body) as {
				rules?: { server?: string };
				media?: { mode?: string; root?: string };
			};
			check(
				reported.rules?.server === server &&
					reported.media?.mode === 'copy' &&
					reported.media.root === COPY_MEDIA_ROOT,
				`the agent reports ${JSON.stringify({ rules: reported.rules?.server, media: reported.media })}`,
			);
			if (!el) {
				const pushed = await pushMap(ctx, COPY_INSTANCE, await engineMap());
				check(pushed.status === 200, `rules.map answered ${pushed.status}: ${pushed.body}`);
			}
			const rules = await engineRulesFor(status.body);
			const applied = await agentCall(ctx, COPY_INSTANCE, 'POST', '/v1/rules/apply', {
				json: { server: rules.server, text: rules.text, hash: rules.hash },
			});
			check(applied.status === 200, `rules.apply answered ${applied.status}: ${applied.body}`);
			const answer = JSON.parse(applied.body) as { hash?: string; reloaded?: boolean };
			check(
				answer.hash === rules.hash && answer.reloaded === true,
				`rules.apply answer ${applied.body}`,
			);
			const url = `${rules.mediaUrl}/${COPY_MEDIA_PATH}`;
			const bytes = `dd copy media ${randomBytes(12).toString('hex')}\n`;
			const sha256 = createHash('sha256').update(bytes).digest('hex');
			const mark = async (published: boolean): Promise<void> => {
				const done = await agentCall(ctx, COPY_INSTANCE, 'POST', '/v1/media/mark', {
					json: { key: COPY_MEDIA_KEY, published },
				});
				check(
					done.status === 200 && JSON.parse(done.body).published === published,
					`media.mark ${COPY_MEDIA_KEY} published:${published} answered ${done.status}: ${done.body}`,
				);
			};
			// `dark`: not served, as 404 or 403 — under a 0750 level Apache's own directory walk answers
			// 403 (EACCES) before the gate's rewrite runs (measured, RHEL 9.8 / 10.2); nginx's `-f` 404s.
			const servedProblem = async (want: 200 | 404 | 'dark'): Promise<string | null> => {
				const got = await anonymousGet(ctx, COPY_DOMAIN, url);
				const ok =
					want === 'dark'
						? got.status === 404 || got.status === 403
						: got.status === want && (want === 404 || got.sha256 === sha256);
				return ok
					? null
					: `GET ${url} through ${el ? 'httpd' : 'nginx'} answered ${got.status} (sha256 ${got.sha256}), expected ${want === 'dark' ? '404 or 403' : want}${want === 200 ? ` with sha256 ${sha256}` : ''}`;
			};
			const served = async (want: 404 | 'dark', when: string): Promise<void> => {
				const problem = await servedProblem(want);
				check(problem === null, `${when}: ${problem}`);
			};
			const root = COPY_MEDIA_ROOT;
			const marker = `${root}/.publication/pub/${COPY_MEDIA_KEY}`;
			const levels = ['image', 'image/1.5MB', 'image/1.5MB/0'].map((level) => `${root}/${level}`);
			const gate = [`${root}/.publication`, `${root}/.publication/pub`];
			const healthy: Record<string, string> = {
				[root]: '755',
				...Object.fromEntries([...levels, ...gate].map((path) => [path, '755'])),
				[marker]: '644',
				[`${root}/${COPY_MEDIA_PATH}`]: '644',
				[`${root}/.publication/copy`]: '700',
			};
			// Served AND the modes, judged together: a red names the dark level next to the 404 it causes.
			const servedWithModes = async (when: string): Promise<void> => {
				const problem = await servedProblem(200);
				const out = (
					await ctx.runner.sh(`stat -c '%a %n' ${Object.keys(healthy).map(q).join(' ')} 2>&1`)
				).out;
				const wrong = [...(problem === null ? [] : [problem]), ...modeMismatches(out, healthy)];
				check(wrong.length === 0, `${when}: ${wrong.join('; ')}`);
			};
			const webUserSees = async (): Promise<boolean> =>
				(await ctx.runner.sh(`runuser -u ${webUser} -- test -f ${q(marker)}`)).code === 0;
			const traversable = async (): Promise<unknown> => {
				const probe = await agentCall(ctx, COPY_INSTANCE, 'GET', '/v1/media/probe');
				check(probe.status === 200, `media.probe answered ${probe.status}: ${probe.body}`);
				return (JSON.parse(probe.body) as { web_traversable?: unknown }).web_traversable;
			};
			const auditFile = `${unit.stateRoot}/audit/audit.jsonl`;
			const repairRows = async (): Promise<string[]> =>
				(await ctx.runner.sh(`grep -F '"action":"media.repair"' ${q(auditFile)}`)).out
					.split('\n')
					.filter(Boolean);
			// The pass's SUCCESS line only (`[media.repair] {report}`): its failure line is
			// `[media.repair] the pass stopped — …` and must never count as a finished pass.
			const repairLines = async (): Promise<string[]> =>
				(
					await ctx.runner.sh(
						`journalctl --no-pager -o cat -u ${unit.agent} | grep '^\\[media\\.repair\\] {'`,
					)
				).out
					.split('\n')
					.filter(Boolean);
			const restartAndRepair = async (): Promise<{
				dirs_fixed?: number;
				markers_fixed?: number;
			}> => {
				const before = (await repairLines()).length;
				await must(ctx, `systemctl restart ${unit.agent}`, `restart ${unit.agent}`);
				await must(
					ctx,
					`for i in $(seq 1 150); do curl -fsS --max-time 5 -o /dev/null --unix-socket /run/dedalo_publication_host/${COPY_INSTANCE}/agent.sock http://localhost/publication/host_agent/health && exit 0; sleep 0.2; done; exit 1`,
					`${COPY_INSTANCE}: /health after the restart`,
				);
				let lines = await repairLines();
				for (let i = 0; i < 150 && lines.length === before; i += 1) {
					await Bun.sleep(200);
					lines = await repairLines();
				}
				check(
					lines.length === before + 1,
					`${unit.agent}: ${lines.length - before} [media.repair] {…} success lines after the restart, expected 1`,
				);
				return JSON.parse((lines.at(-1) as string).slice('[media.repair] '.length)) as {
					dirs_fixed?: number;
					markers_fixed?: number;
				};
			};

			// 1. Published as the engine publishes: the marker first, then the file.
			await mark(true);
			await putRootFile(ctx, '/root/dd_copy_put', bytes);
			const put = await agentCall(
				ctx,
				COPY_INSTANCE,
				'PUT',
				`/v1/media/file?path=${encodeURIComponent(COPY_MEDIA_PATH)}`,
				{
					file: '/root/dd_copy_put',
					headers: [
						'Content-Type: application/octet-stream',
						`X-Sha256: ${sha256}`,
						`X-Size: ${Buffer.byteLength(bytes)}`,
					],
				},
			);
			check(put.status === 200, `media.put answered ${put.status}: ${put.body}`);
			const landed = JSON.parse(put.body) as { path?: string; sha256?: string };
			check(
				landed.path === COPY_MEDIA_PATH && landed.sha256 === sha256,
				`media.put answer ${put.body}`,
			);
			await servedWithModes('published');
			check(await webUserSees(), `as ${webUser}, test -f ${marker} is false`);
			// 2. Unpublished: the gate 404s before the file is deleted.
			await mark(false);
			await served(404, 'unpublished');
			check((await ctx.runner.sh(`test -e ${q(marker)}`)).code !== 0, `${marker} is still there`);
			// 3. The PRE-FIX FOOTPRINT, then the boot repair. Dark first (non-vacuity): 404 + the probe sees it.
			await mark(true);
			await must(
				ctx,
				`chmod 0750 ${[...levels, ...gate].map(q).join(' ')} && chmod 0640 ${q(marker)}`,
				'the pre-fix 0750/0640 footprint',
			);
			await served('dark', 'the pre-fix footprint');
			check(!(await webUserSees()), `as ${webUser}, the marker is stat-able under 0750`);
			const dark = await traversable();
			check(
				dark === false,
				`media.probe web_traversable is ${String(dark)} under 0750, expected false`,
			);
			const rowsBefore = (await repairRows()).length;
			await restartAndRepair();
			await servedWithModes('after the boot repair');
			const rows = await repairRows();
			check(
				rows.length === rowsBefore + 1,
				`${rows.length - rowsBefore} new media.repair audit rows, expected 1`,
			);
			const row = JSON.parse(rows.at(-1) as string) as {
				outcome?: string;
				detail?: { dirs_fixed?: number; markers_fixed?: number };
			};
			check(
				row.outcome === 'ok' && row.detail?.dirs_fixed === 5 && row.detail?.markers_fixed === 1,
				`the media.repair row ${rows.at(-1)}: expected outcome ok, 5 dirs, 1 marker`,
			);
			check(await webUserSees(), `as ${webUser}, the marker is not stat-able after the repair`);
			const lit = await traversable();
			check(lit === true, `media.probe web_traversable is ${String(lit)} after the repair`);
			const statusAfter = await agentCall(ctx, COPY_INSTANCE, 'GET', '/v1/status');
			check(
				(JSON.parse(statusAfter.body) as { media?: { web_traversable?: unknown } }).media
					?.web_traversable === true,
				`GET /v1/status media.web_traversable after the repair: ${statusAfter.body}`,
			);
			// 4. A healthy tree: the boot pass fixes nothing and writes nothing.
			const healthyPass = await restartAndRepair();
			check(
				healthyPass.dirs_fixed === 0 && healthyPass.markers_fixed === 0,
				`the boot pass over a healthy tree reported ${JSON.stringify(healthyPass)}`,
			);
			check(
				(await repairRows()).length === rows.length,
				'a restart over a healthy tree wrote a media.repair row',
			);
			// The engine's own unpublish leaves no published test file behind.
			await mark(false);
			const deleted = await agentCall(ctx, COPY_INSTANCE, 'POST', '/v1/media/delete', {
				json: { paths: [COPY_MEDIA_PATH] },
			});
			check(deleted.status === 200, `media.delete answered ${deleted.status}: ${deleted.body}`);
			await ctx.runner.sh('rm -f /root/dd_copy_put');
		},
	},
	// ── EL only ──
	{
		name: 'selinux-labels',
		family: 'el',
		required: true,
		what: `every S9 rule registered (semanage fcontext -l -C), the v2 port typed http_port_t, restorecon -n -v empty on every target; the HOME layout's v2 tree is ${V2_TREE_TYPE}, the policy module ${SELINUX_MODULE} installed (one v2 type on every layout)`,
		async run(ctx) {
			const local = await must(ctx, 'semanage fcontext -l -C', 'semanage fcontext -l -C');
			const rules = await s9Rules(INSTANCE);
			// One v2 type on every layout (owner decision 2026-10-09): the home layout's v2 tree too.
			const v2Rule = rules.find((rule) => rule.path === v2TreeOf(INSTANCE));
			check(
				v2Rule?.type === V2_TREE_TYPE && v2Rule.recursive,
				`the home layout's v2 rule is ${JSON.stringify(v2Rule)}, not ${V2_TREE_TYPE}`,
			);
			const listed = await must(
				ctx,
				`semodule --list-modules=full | awk '$2 == "${SELINUX_MODULE}"'`,
				'semodule --list-modules=full',
			);
			check(
				/^400 dedalo_publication_host\s+cil\s*$/.test(listed.trim()),
				`the home-layout install did not install the module: '${listed.trim()}'`,
			);
			const v2Home = v2TreeOf(INSTANCE);
			const v2Labels = await must(
				ctx,
				`stat -c '%C %n' ${q(v2Home)} ${q(`${v2Home}/releases`)} ${q(`${v2Home}/links`)}`,
				'the home v2 tree labels',
			);
			for (const line of v2Labels.trim().split('\n'))
				check(line.split(':')[2] === V2_TREE_TYPE, `not ${V2_TREE_TYPE}: ${line}`);
			ctx.facts.home_v2_type = v2Labels.trim().split('\n')[0]?.split(':')[2] ?? null;
			for (const rule of rules)
				check(
					local.includes(rule.spec) && local.includes(rule.type),
					`the S9 rule ${rule.spec} ${rule.type} is not registered`,
				);
			const pending = await must(
				ctx,
				`restorecon -n -v -R ${rules
					.filter((r) => r.recursive)
					.map((r) => q(r.path))
					.join(' ')} 2>&1; restorecon -n -v ${rules
					.filter((r) => !r.recursive)
					.map((r) => q(r.path))
					.join(' ')} 2>&1`,
				'restorecon -n',
			);
			check(pending.trim() === '', `restorecon would still relabel:\n${pending}`);
			ctx.facts.home_traverse_type =
				(await must(ctx, `stat -c '%C' /home/${DOMAIN}`, 'home label')).trim().split(':')[2] ??
				null;
		},
	},
	{
		name: 'v1-handler-probe',
		family: 'el',
		required: true,
		what: "a probe .php and a probe .phtml under the v1 release answer v1.user and fpm-fcgi through httpd: the include's <If> handler beats conf.d/php.conf's (this VM's EL major) — and under mod_php when it is loaded",
		async run(ctx) {
			const root = `/home/${DOMAIN}/dedalo/publication_api/v1`;
			const unit = await instanceUnits(ctx, INSTANCE);
			check(
				unit.v1Current === `${root}/links/current` && unit.v1Releases === `${root}/releases`,
				`${INSTANCE}'s v1 is not where the probe release goes: ${unit.v1Current}, ${unit.v1Releases}`,
			);
			// The PROCESS's user: get_current_user()/getmyuid() name the script file's OWNER (root here),
			// posix_geteuid() needs php-process (not installed by default on EL) and open_basedir hides
			// /proc — so the probe creates a file in the pool's own sys_temp_dir and reports its owner.
			const probe =
				"<?php $f = tempnam(sys_get_temp_dir(), 'dd'); $u = fileowner($f); unlink($f); echo $u . '|' . php_sapi_name();";
			const v1Uid = (await must(ctx, `id -u ${INSTANCE}_v1`, 'the v1 uid')).trim();
			await must(
				ctx,
				`systemctl disable --now nginx; systemctl enable --now httpd`,
				'back to httpd',
			);
			await must(
				ctx,
				`install -d ${root}/releases/0.0.0_drill00 && printf '%s' ${q(probe)} > ${root}/releases/0.0.0_drill00/probe.php && cp ${root}/releases/0.0.0_drill00/probe.php ${root}/releases/0.0.0_drill00/probe.phtml && ln -sfn ../releases/0.0.0_drill00 ${q(unit.v1Current as string)} && restorecon -R ${root}`,
				'a probe release',
			);
			for (const file of ['probe.php', 'probe.phtml']) {
				const got = await webCheck(ctx, DOMAIN, `/dedalo/publication/server_api/v1/${file}`);
				check(
					got.status === 200 && got.body.trim() === `${v1Uid}|fpm-fcgi`,
					`${file} answered ${got.status} '${got.body.trim()}'`,
				);
			}
			ctx.facts.php_conf_if = (
				await ctx.runner.sh("grep -c '<If' /etc/httpd/conf.d/php.conf")
			).out.trim();
			const modules = await must(ctx, 'httpd -M 2>&1', 'httpd -M');
			ctx.facts.mod_php = /php\d?_module/.test(modules);
			const phpVersion = (
				await must(ctx, `php -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;'`, 'php version')
			).trim();
			const lint = await ctx.runner.sh(
				`find ${q(join(ctx.source, 'publication/server_api/v1'))} -name '*.php' -exec php -l {} + >/dev/null 2>&1`,
			);
			if (lint.code === 0) ctx.facts.v1_php_floor = phpVersion;
		},
	},
	{
		name: 'home-login-and-logs',
		family: 'el',
		required: true,
		what: 'the site user still logs in over sshd into its relabelled, root-owned home; httpd writes the site log outside it (/var/log/httpd/<domain>)',
		async run(ctx) {
			const user = DOMAIN.split('.')[0] ?? 'museum';
			await must(
				ctx,
				`install -d -m 0700 /root/.dd_ssh && rm -f /root/.dd_ssh/k* && ssh-keygen -q -t ed25519 -N '' -f /root/.dd_ssh/k && install -d -o ${user} -m 0700 /home/${DOMAIN}/.ssh && install -o ${user} -m 0600 /root/.dd_ssh/k.pub /home/${DOMAIN}/.ssh/authorized_keys && restorecon -R /home/${DOMAIN}/.ssh`,
				'a key for the site user',
			);
			await must(
				ctx,
				`ssh -i /root/.dd_ssh/k -o BatchMode=yes -o StrictHostKeyChecking=no ${user}@127.0.0.1 true`,
				'sshd login of the site user',
			);
			const pending = await must(
				ctx,
				`restorecon -n -v /home/${DOMAIN} 2>&1`,
				'restorecon -n on the home',
			);
			check(pending.trim() === '', `the home would be relabelled: ${pending}`);
			const before = Number(
				(
					await must(
						ctx,
						`stat -c %s ${siteLogDir('el', 'apache', DOMAIN)}/access.log 2>/dev/null || echo 0`,
						'log size',
					)
				).trim(),
			);
			await webCheck(ctx, DOMAIN, '/');
			const after = Number(
				(
					await must(ctx, `stat -c %s ${siteLogDir('el', 'apache', DOMAIN)}/access.log`, 'log size')
				).trim(),
			);
			check(after > before, `httpd did not write ${siteLogDir('el', 'apache', DOMAIN)}/access.log`);
		},
	},
	{
		name: 'network-media',
		family: 'el',
		required: true,
		what: 'an NFS media mount with the printed context= option is served by httpd (no httpd_use_nfs)',
		async run(ctx) {
			check(
				ctx.args.mediaNfs !== null,
				'give --media-nfs host:/export (or --skip network-media; the record then names it skipped)',
			);
			await must(
				ctx,
				`install -d /mnt/dd_media && mount -t nfs4 -o ro,context="system_u:object_r:httpd_sys_content_t:s0" ${q(ctx.args.mediaNfs as string)} /mnt/dd_media`,
				'mount the media with context=',
			);
			const bool = (await must(ctx, 'getsebool httpd_use_nfs', 'getsebool')).trim();
			check(bool.endsWith('off'), 'httpd_use_nfs is on: the leg would not prove the mount option');
			const label = (await must(ctx, "stat -c '%C' /mnt/dd_media", 'label')).trim();
			check(label.includes('httpd_sys_content_t'), `the mount is labelled ${label}`);
		},
	},
	{
		name: 'fapolicyd',
		family: 'el',
		required: true,
		what: "fapolicyd started (allow_filesystem_mark = 1) on the converged host (`dnf install fapolicyd` beforehand; the leg starts it, and stops it after): the provisioner already wrote the instance's ONE rule file while fapolicyd was installed but stopped (40-dedalo-pubhost-<instance>.rules, our marker, the Bun directory may run and open agent_dir and the v2 releases — by directory); nothing of the retired design is there (no trust.d file, no trust oneshot, no polkit start grant) and nothing of the instance is in fapolicyd's trust database; a copy of that Bun at another path is DENIED to the agent (the control) while bun_bin runs for the agent and v2 accounts; with the rule file moved aside and the rules reloaded the restarted agent stays down and install.sh's pre-hand-over gate refuses the Bun; init's re-run reports host.fapolicyd right and converges; then two minimal v2 releases (their entry a %languages type, text/x-java) are PUSHED through the agent with NO root step and NO change to the rule file, v2 answers its /health on each, a rollback answers too; a copy of the entry outside the releases directory is denied to the v2 account",
		async run(ctx) {
			check(
				(await ctx.runner.sh('rpm -q fapolicyd')).code === 0,
				'fapolicyd is not installed on this VM (dnf install fapolicyd; the leg starts and stops it itself)',
			);
			const unit = await instanceUnits(ctx, INSTANCE);
			const home = `/home/${DOMAIN}`;
			const rulesFile = `/etc/fapolicyd/rules.d/40-dedalo-pubhost-${INSTANCE}.rules`;
			const retiredTrust = `/etc/fapolicyd/trust.d/dedalo_${INSTANCE}`;
			const retiredUnit = `dedalo-pubhost-trust-${INSTANCE}.service`;
			const socket = `/run/dedalo_publication_host/${INSTANCE}/agent.sock`;
			const conf = '/etc/fapolicyd/fapolicyd.conf';
			const releases = `${v2TreeOf(INSTANCE)}/releases`;
			const runsAs = async (user: string, bin: string): Promise<boolean> =>
				(await ctx.runner.sh(`runuser -u ${user} -- ${q(bin)} --version`)).code === 0;
			const untilRuns = (user: string, bin: string, ok: boolean, what: string) =>
				must(
					ctx,
					`for i in $(seq 1 120); do runuser -u ${user} -- ${q(bin)} --version >/dev/null 2>&1; r=$?; [ ${ok ? '$r -eq 0' : '$r -ne 0'} ] && exit 0; sleep 0.5; done; exit 1`,
					what,
					90_000,
				);
			// 1. Converged while fapolicyd was installed but stopped: the rule file is already provisioned —
			//    and nothing of the retired design (a trust entry per file) is.
			const rules = await must(ctx, `cat ${rulesFile}`, `the provisioned rule file ${rulesFile}`);
			check(
				rules.startsWith(`# dedalo-fapolicyd-rules: pubhost-${INSTANCE}\n`),
				`${rulesFile} does not start with our marker:\n${rules.slice(0, 300)}`,
			);
			// What the file must LET bun_bin do — run, and open agent_dir and the v2 releases — read by
			// the engine's own reader, never a spelling: since a039471f07 the file is a census whose
			// tree lines name the directories that CONTAIN these (e.g. dir=<home>/dedalo/). The
			// enforcement steps below stay the outcome proof.
			const uncovered = fapolicydStaticProblems(
				rules,
				unit.bunBin,
				[unit.agentDir, releases],
				await engineRulesCover(rules, unit.bunBin, [unit.agentDir, releases]),
			);
			check(uncovered.length === 0, `${rulesFile}: ${uncovered.join('; ')}:\n${rules}`);
			check(
				(
					await ctx.runner.sh(
						`test -e ${retiredTrust} || systemctl cat ${retiredUnit} >/dev/null 2>&1`,
					)
				).code !== 0,
				`the retired trust file ${retiredTrust} or its oneshot ${retiredUnit} is on this host`,
			);
			check(
				(
					await ctx.runner.sh(
						`grep -q 'dedalo-pubhost-trust' /etc/polkit-1/rules.d/60-dedalo-publication-host-${INSTANCE}.rules`,
					)
				).code !== 0,
				'the polkit rule still grants the start of the retired trust oneshot',
			);
			const rulesDigest = (await must(ctx, `sha256sum ${rulesFile}`, 'hash the rule file')).split(
				' ',
			)[0];
			const original = await must(ctx, `cat ${conf}`, 'read fapolicyd.conf');
			// Written BEFORE fapolicyd starts: the drill's own Bun is under no rule, so a child of it could not read its TypeScript after.
			const r1 = await miniV2Release(ctx, 'r1');
			const r2 = await miniV2Release(ctx, 'r2');
			const probe = '/usr/local/libexec/dd_fapolicyd_probe';
			const copy = '/usr/local/libexec/dd_untrusted_bun';
			const aside = '/root/dd_rules.aside';
			const rotation = rotationHold(unit.agent);
			try {
				// 2. allow_filesystem_mark = 1 (without the mark fapolicyd never sees what a sandboxed unit
				//    opens — measured — and the leg would prove nothing), then start fapolicyd and wait until
				//    it enforces (`active` comes before the daemon has loaded its rules).
				await must(
					ctx,
					`sed -i -E 's/^[[:space:]]*allow_filesystem_mark[[:space:]]*=.*/allow_filesystem_mark = 1/' ${conf} && grep -q '^allow_filesystem_mark = 1' ${conf}`,
					'set allow_filesystem_mark = 1',
				);
				await must(
					ctx,
					`install -D -m 0755 /usr/bin/true ${probe} && systemctl enable --now fapolicyd && for i in $(seq 1 240); do runuser -u nobody -- ${probe} 2>/dev/null || exit 0; sleep 0.5; done; echo 'fapolicyd never denied the untrusted probe'; exit 1`,
					'start fapolicyd (enforcing)',
					180_000,
				);
				// 3. The control: the same Bun at a path no rule names is denied to the agent; bun_bin is not.
				await must(
					ctx,
					`install -m 0755 ${q(unit.bunBin)} ${copy}`,
					'a copy of the Bun outside the rule',
				);
				check(
					!(await runsAs(`${INSTANCE}_agent`, copy)),
					`a copy of ${unit.bunBin} outside the rule runs as ${INSTANCE}_agent: fapolicyd does not enforce, the leg proves nothing`,
				);
				await untilRuns(
					`${INSTANCE}_agent`,
					unit.bunBin,
					true,
					`the rule file makes ${unit.bunBin} runnable by ${INSTANCE}_agent`,
				);
				check(
					await runsAs(`${INSTANCE}_v2`, unit.bunBin),
					`the rule file does not make ${unit.bunBin} runnable by ${INSTANCE}_v2`,
				);
				// Nothing of the instance is in the trust database: the rule file alone lets it run.
				const trusted = await must(
					ctx,
					`fapolicyd-cli --dump-db | grep -c -F -e ${q(`${unit.agentDir}/`)} -e ${q(`${unit.stateRoot}/`)} -e ${q(unit.bunBin)} || true`,
					"count the instance's paths in the trust database",
					120_000,
				);
				check(
					trusted.trim() === '0',
					`${trusted.trim()} path(s) of the instance are in fapolicyd's trust database`,
				);
				// 4. Without its rule file the instance's units do not run: the agent restarted then stays down
				//    (the rule file, not luck, is what lets the sandboxed agent run) — and install.sh's
				//    pre-hand-over gate (before any unit exists root must read the code) refuses the installed Bun.
				await must(
					ctx,
					`mv ${rulesFile} ${aside} && fagenrules --load`,
					'move the rule file aside',
				);
				await untilRuns(
					`${INSTANCE}_agent`,
					unit.bunBin,
					false,
					`${unit.bunBin} is denied without the rule file`,
				);
				await must(ctx, rotation.hold, 'hold the audit rotation while the rule file is aside');
				await ctx.runner.sh(`systemctl restart ${unit.agent}`, { timeoutMs: 60_000 });
				const down = await ctx.runner.sh(
					`for i in $(seq 1 10); do curl -fsS --max-time 2 --unix-socket ${socket} http://localhost/publication/host_agent/health >/dev/null 2>&1 && exit 1; sleep 0.5; done; exit 0`,
					{ timeoutMs: 60_000 },
				);
				check(
					down.code === 0,
					`the agent answers /health without its rule file: fapolicyd does not check the sandboxed unit (allow_filesystem_mark?)`,
				);
				check(
					(await ctx.runner.sh(`systemctl is-failed ${unit.agent}-audit-rotate.service`)).code !==
						0,
					'the audit rotation ran, and failed, while the rule file was aside: the hold did not hold it',
				);
				const gated = await ctx.runner.sh(
					`${rerunSh(INSTANCE, home, '-- --dry-run --no-pair')} </dev/null`,
				);
				check(
					gated.code === 3 &&
						gated.err.includes(`fapolicyd denies ${unit.bunBin} the code it runs`),
					`install.sh did not refuse the Bun no rule lets run: exit ${gated.code}\n${gated.out.slice(-1500)}${gated.err.slice(-1500)}`,
				);
				await must(ctx, `mv ${aside} ${rulesFile} && fagenrules --load`, 'restore the rule file');
				await untilRuns(
					`${INSTANCE}_agent`,
					unit.bunBin,
					true,
					`${unit.bunBin} runs again with its rule file`,
				);
				// 5. The agent under fapolicyd, and init's re-run: host.fapolicyd right, nothing to run by hand.
				await must(
					ctx,
					`${rotation.release}; systemctl restart ${unit.agent}`,
					'restart the agent under fapolicyd',
					120_000,
				);
				await must(
					ctx,
					`for i in $(seq 1 60); do curl -fsS --max-time 5 --unix-socket ${socket} http://localhost/publication/host_agent/health >/dev/null 2>&1 && exit 0; sleep 0.5; done; exit 1`,
					'the agent answers under fapolicyd',
				);
				await healthOverSocket(ctx, INSTANCE);
				const rerun = await ctx.runner.sh(
					`${rerunSh(INSTANCE, home, '-- --yes --no-pair')} </dev/null`,
					{ timeoutMs: 600_000 },
				);
				check(
					rerun.code === 0,
					`the re-run under fapolicyd exited ${rerun.code}\n${rerun.out.slice(-3000)}${rerun.err}`,
				);
				const report = rerun.out;
				check(
					report.includes(`nothing to run by hand: provision apply writes ${rulesFile}`),
					`init's host.fapolicyd does not say the rule file is automatic:\n${report.slice(-3000)}`,
				);
				// 6. Two v2 releases PUSHED through the agent, then a rollback: no root step, the rule file untouched.
				const v2Answers = (marker: string): Promise<string> =>
					must(ctx, v2AnswersScript(unit, marker), `v2 answers its /health as ${marker}`, 180_000);
				const posted1 = await agentPost(
					ctx,
					socket,
					INSTANCE,
					'/publication/host_agent/v1/releases/v2',
					r1,
				);
				check(
					posted1.status === 200,
					`release.install ${r1.id} answered ${posted1.status}: ${posted1.body}`,
				);
				await v2Answers('r1');
				const posted2 = await agentPost(
					ctx,
					socket,
					INSTANCE,
					'/publication/host_agent/v1/releases/v2',
					r2,
				);
				check(
					posted2.status === 200,
					`release.install ${r2.id} answered ${posted2.status}: ${posted2.body}`,
				);
				await v2Answers('r2');
				const rolled = await agentPost(
					ctx,
					socket,
					INSTANCE,
					'/publication/host_agent/v1/releases/v2/rollback',
					null,
				);
				check(
					rolled.status === 200 && rolled.body.includes(`"to":"${r1.id}"`),
					`release.rollback answered ${rolled.status}: ${rolled.body}`,
				);
				await v2Answers('r1');
				check(
					(await must(ctx, `sha256sum ${rulesFile}`, 'hash the rule file again')).split(' ')[0] ===
						rulesDigest,
					`${rulesFile} changed across two installs and a rollback: a push must not touch it`,
				);
				check(
					(await ctx.runner.sh(`test -e ${retiredTrust}`)).code !== 0,
					`a push wrote ${retiredTrust}: trust entries are retired`,
				);
				// 7. What fapolicyd gates: the release entry is a %languages type, and the same bytes OUTSIDE the
				//    releases directory are DENIED to the v2 account — so v2 ran above only because the rule names that directory.
				const entry = `${releases}/${r1.id}/src/index.ts`;
				const ftype = (
					await must(ctx, `fapolicyd-cli --ftype ${q(entry)}`, "the release entry's file type")
				).trim();
				check(
					/^(text\/x-java|application\/javascript|text\/javascript)$/.test(ftype),
					`the release entry is typed '${ftype}', not one of fapolicyd's %languages: the leg would prove nothing`,
				);
				const control = '/var/tmp/dd_fapolicyd_control';
				const ran = await ctx.runner.sh(
					`rm -rf ${control} && install -d -m 0755 ${control} && install -m 0644 ${q(entry)} ${control}/index.ts && cd /var/tmp && timeout 5 runuser -u ${INSTANCE}_v2 -- env UNIX_SOCKET=${control}.sock ${q(unit.bunBin)} ${control}/index.ts; r=$?; rm -rf ${control} ${control}.sock /tmp/bun-node-*; exit $r`,
					{ timeoutMs: 30_000 },
				);
				check(
					ran.code !== 0 && ran.code !== 124,
					`a copy of the release entry outside the releases directory ran as ${INSTANCE}_v2 (exit ${ran.code}): fapolicyd does not gate the v2 account`,
				);
				ctx.facts.fapolicyd = true;
			} finally {
				// The legs after this one judge SELinux, not fapolicyd: leave the host as it was found —
				// v2 stopped too, and the audit rotation let go whatever happened above.
				await ctx.runner.sh(`systemctl stop ${unit.v2Unit}`, { timeoutMs: 60_000 });
				await ctx.runner.sh(
					`[ -e ${aside} ] && mv ${aside} ${rulesFile}; rm -f ${probe} ${copy}; cat > ${conf} <<'DD_CONF_EOF'\n${original.replace(/\n$/, '')}\nDD_CONF_EOF\nsystemctl disable --now fapolicyd; ${rotation.release}; systemctl reset-failed ${unit.v2Unit}; systemctl restart ${unit.agent}`,
					{ timeoutMs: 120_000 },
				);
			}
		},
	},
	{
		name: 'home-v2-migration',
		family: 'el',
		required: true,
		what: `a home-layout install an earlier provisioner typed data_home_t (its v2 rule and selinux.state record data_home_t, the tree relabelled so — the footprint the code before 2026-10-09 left) is RE-TYPED by init's re-run: the rule is ${V2_TREE_TYPE}, the whole tree (the current link, the pushed release) relabelled, restorecon -n empty, selinux.state records the new type, a second re-run changes nothing, v2 restarts and answers its /health; no AVC since the leg started`,
		async run(ctx) {
			const unit = await instanceUnits(ctx, INSTANCE);
			const home = `/home/${DOMAIN}`;
			const v2 = v2TreeOf(INSTANCE);
			const spec = `${escapeRegExp(v2)}(/.*)?`;
			const stateFile = `/etc/dedalo_publication_host/${INSTANCE}/selinux.state`;
			const paths = [v2, `${v2}/releases`, `${v2}/links`, `${v2}/links/current`];
			const typesOf = async (): Promise<string[]> =>
				(await must(ctx, `stat -c '%C' ${paths.map(q).join(' ')}`, 'the v2 tree labels'))
					.trim()
					.split('\n')
					.map((line) => line.split(':')[2] ?? '');
			check(
				(await ctx.runner.sh(`test -L ${q(`${v2}/links/current`)}`)).code === 0,
				`${v2}/links/current is not a link: the leg runs after fapolicyd, which leaves r1 current`,
			);
			const since = (await must(ctx, 'sleep 1.1; date +%T', 'the leg start')).trim();
			try {
				// 1. The legacy footprint: rule, history and labels as the code before 2026-10-09 left them.
				await must(ctx, `systemctl stop ${unit.v2Unit}`, 'stop v2');
				await must(
					ctx,
					`semanage fcontext -m -t data_home_t ${q(spec)} && grep -q '"${V2_TREE_TYPE}"' ${stateFile} && sed -i 's/"${V2_TREE_TYPE}"/"data_home_t"/' ${stateFile} && restorecon -R ${q(v2)}`,
					'the legacy data_home_t footprint',
				);
				const legacy = await typesOf();
				check(
					legacy.every((type) => type === 'data_home_t'),
					`the legacy footprint is not data_home_t: ${legacy.join(', ')}`,
				);
				// 2. init's re-run re-types it (one import: -d data_home_t, -a the module's type) and relabels.
				const rerun = await ctx.runner.sh(
					`${rerunSh(INSTANCE, home, '-- --yes --no-pair')} </dev/null`,
					{ timeoutMs: 600_000 },
				);
				check(
					rerun.code === 0,
					`the migration re-run exited ${rerun.code}\n${rerun.out.slice(-3000)}${rerun.err}`,
				);
				const rule = (
					await must(ctx, `semanage fcontext -l -C | grep -F -- ${q(`${spec} `)}`, 'the v2 rule')
				).trim();
				check(
					rule.includes(`:${V2_TREE_TYPE}:`) && !rule.includes('data_home_t'),
					`the v2 rule after the re-run: '${rule}'`,
				);
				const after = await typesOf();
				check(
					after.every((type) => type === V2_TREE_TYPE),
					`the v2 tree after the re-run: ${after.join(', ')}`,
				);
				const entry = (
					await must(
						ctx,
						`stat -c '%C' ${q(`${v2}/links/current/src/index.ts`)}`,
						'the release entry label',
					)
				).trim();
				check(entry.split(':')[2] === V2_TREE_TYPE, `the current release is ${entry}`);
				const pending = await must(
					ctx,
					`restorecon -n -v -R ${q(v2)} 2>&1`,
					'restorecon -n on the v2 tree',
				);
				check(pending.trim() === '', `restorecon would still relabel the v2 tree:\n${pending}`);
				const history = await must(ctx, `cat ${stateFile}`, 'selinux.state');
				check(
					!history.includes('data_home_t') && history.includes(`"${V2_TREE_TYPE}"`),
					`selinux.state after the re-run:\n${history}`,
				);
				// 3. Idempotent: a second re-run changes nothing.
				const before = (await journalRecords(ctx, INSTANCE)).length;
				const again = await ctx.runner.sh(
					`${rerunSh(INSTANCE, home, '-- --yes --no-pair')} </dev/null`,
					{ timeoutMs: 600_000 },
				);
				check(
					again.code === 0,
					`the second re-run exited ${again.code}\n${again.out.slice(-3000)}${again.err}`,
				);
				const changed = (await journalRecords(ctx, INSTANCE))
					.slice(before)
					.filter((p) => p.phase === 'done');
				check(
					changed.length === 0,
					`the second re-run changed ${changed.map((p) => p.item).join(', ')}`,
				);
				// 4. v2 restarts on the re-typed tree (systemd reads the links) and answers.
				await must(
					ctx,
					`systemctl reset-failed ${unit.v2Unit}; systemctl restart ${unit.v2Unit}`,
					'restart v2',
					60_000,
				);
				await must(ctx, v2AnswersScript(unit, 'r1'), 'v2 answers its /health on the re-typed tree');
				const avc = await ctx.runner.sh(`sleep 1; ausearch -m AVC,USER_AVC -ts ${since} 2>&1`);
				const denied = avc.out.split('\n').filter((line) => /avc:/.test(line));
				check(
					denied.length === 0,
					`AVC denials during the migration:\n${denied.slice(0, 20).join('\n')}`,
				);
				ctx.facts.home_v2_migration = { from: 'data_home_t', to: V2_TREE_TYPE };
			} finally {
				// As fapolicyd leaves it: v2 stopped.
				await ctx.runner.sh(`systemctl stop ${unit.v2Unit}`, { timeoutMs: 60_000 });
			}
		},
	},
	{
		name: 'system-layout-v2',
		family: 'el',
		required: true,
		what: `a v2-only site in the SYSTEM layout (/srv + /opt): init lists selinux.v2_policy and the policy module ${SELINUX_MODULE} (host-wide: the first home-layout install already installed it) is ours, CIL at priority 400, extracted byte for byte equal to its stamped source; the v2 tree (v2.env included) is ${V2_TREE_TYPE}; sesearch: init_t may read it, httpd_t may not; a minimal v2 release PUSHED through the agent starts and answers /health; no AVC since the leg started; the control: one world-readable file in the web root answers 200 as httpd_sys_content_t and is DENIED to httpd (an AVC naming ${V2_TREE_TYPE}) once it carries ${V2_TREE_TYPE}; a re-run reports selinux.v2_policy right`,
		async run(ctx) {
			check(
				(await ctx.runner.sh('command -v sesearch')).code === 0,
				'sesearch is not installed on this VM (dnf install setools-console): the leg reads the loaded policy with it',
			);
			const since = (await must(ctx, 'sleep 1.1; date +%T', 'the leg start')).trim();
			await makeSite(ctx, SYSTEM_DOMAIN, 'apache');
			const draft = draftFor(SYSTEM_INSTANCE, SYSTEM_DOMAIN, { apis: undefined, layout: 'system' });
			const transcript = await guidedInstall(ctx, SYSTEM_INSTANCE, SYSTEM_DOMAIN, '', draft);
			check(
				transcript.includes('selinux.v2_policy'),
				`init did not list selinux.v2_policy for a system-layout site:\n${transcript.slice(-3000)}`,
			);
			const unit = await instanceUnits(ctx, SYSTEM_INSTANCE);
			check(
				unit.stateRoot.startsWith('/srv/') && unit.agentDir.startsWith('/opt/'),
				`${SYSTEM_INSTANCE} is not in the system layout: state ${unit.stateRoot}, agent ${unit.agentDir}`,
			);
			// 1. The module: ours, CIL at 400, the store holds exactly the stamped source.
			const listed = await must(
				ctx,
				`semodule --list-modules=full | awk '$2 == "${SELINUX_MODULE}"'`,
				'semodule --list-modules=full',
			);
			check(
				/^400 dedalo_publication_host\s+cil\s*$/.test(listed.trim()),
				`the module rows: '${listed.trim()}'`,
			);
			const source = await must(
				ctx,
				`stat -c '%U:%G %a' ${SELINUX_MODULE_SOURCE} && head -n1 ${SELINUX_MODULE_SOURCE}`,
				'the module source',
			);
			check(
				/^root:root 644\n; dedalo-provision: _host selinux_module [0-9a-f]{64}\n$/.test(source),
				`the module source is not root:root 0644 with our stamp:\n${source}`,
			);
			await must(
				ctx,
				`d=$(mktemp -d) && cd "$d" && semodule -X 400 -E ${SELINUX_MODULE} 2>/dev/null && cmp ${SELINUX_MODULE}.cil ${SELINUX_MODULE_SOURCE}; r=$?; cd / && rm -rf "$d"; exit $r`,
				'the installed module is the stamped source, byte for byte',
			);
			// 2. The v2 tree carries the module's type (the links systemd reads included).
			const v2 = v2TreeOf(SYSTEM_INSTANCE);
			const labels = await must(
				ctx,
				`stat -c '%C %n' ${q(v2)} ${q(`${v2}/releases`)} ${q(`${v2}/links`)}`,
				'the v2 tree labels',
			);
			for (const line of labels.trim().split('\n'))
				check(line.split(':')[2] === V2_TREE_TYPE, `not ${V2_TREE_TYPE}: ${line}`);
			const pending = await must(
				ctx,
				`restorecon -n -v -R ${q(v2)} 2>&1`,
				'restorecon -n on the v2 tree',
			);
			check(pending.trim() === '', `restorecon would still relabel the v2 tree:\n${pending}`);
			// 3. The policy: systemd may read it, httpd may not (sesearch -A answers no rule for httpd_t).
			// The default type the module replaces there (a fact of this policy, recorded, never judged).
			const defaultType =
				(
					await must(
						ctx,
						`matchpathcon -n ${q(`${v2}.dd_default_probe`)}`,
						'the default type beside the v2 tree',
					)
				)
					.trim()
					.split(':')[2] ?? '';
			check(
				defaultType !== '' && defaultType !== V2_TREE_TYPE,
				`the default type beside the v2 tree is '${defaultType}'`,
			);
			const defaultRead = await must(
				ctx,
				`sesearch -A -s init_t -t ${defaultType} -c file -p read`,
				`sesearch init_t ${defaultType}`,
			);
			ctx.facts.system_default_readable = defaultRead.trim() !== '';
			const initRead = await must(
				ctx,
				`sesearch -A -s init_t -t ${V2_TREE_TYPE} -c file -p read`,
				'sesearch init_t',
			);
			check(
				initRead.includes(`allow init_t ${V2_TREE_TYPE}:file`),
				`init_t may not read ${V2_TREE_TYPE}:\n${initRead}`,
			);
			for (const cls of ['file', 'lnk_file'])
				check(
					(
						await must(
							ctx,
							`sesearch -A -s httpd_t -t ${V2_TREE_TYPE} -c ${cls} -p read`,
							`sesearch httpd_t ${cls}`,
						)
					).trim() === '',
					`a rule lets httpd_t read ${V2_TREE_TYPE} ${cls}`,
				);
			// 4. A v2 release pushed through the agent starts (systemd reads the links) and answers.
			const socket = `/run/dedalo_publication_host/${SYSTEM_INSTANCE}/agent.sock`;
			await healthOverSocket(ctx, SYSTEM_INSTANCE);
			const release = await miniV2Release(ctx, 'sys1');
			try {
				const posted = await agentPost(
					ctx,
					socket,
					SYSTEM_INSTANCE,
					'/publication/host_agent/v1/releases/v2',
					release,
				);
				check(
					posted.status === 200,
					`release.install ${release.id} answered ${posted.status}: ${posted.body}`,
				);
				await must(
					ctx,
					v2AnswersScript(unit, 'sys1'),
					'v2 answers its /health in the system layout',
				);
				const current = (
					await must(
						ctx,
						`stat -c '%C' ${q(`${v2}/releases/${release.id}/src/index.ts`)}`,
						'the release label',
					)
				).trim();
				check(
					current.split(':')[2] === V2_TREE_TYPE,
					`the pushed release is ${current}, not ${V2_TREE_TYPE} (it must inherit the tree's type)`,
				);
				// 5. No denial since the leg started (the control below is the one on purpose).
				const avc = await ctx.runner.sh(`sleep 1; ausearch -m AVC,USER_AVC -ts ${since} 2>&1`);
				const denied = avc.out.split('\n').filter((line) => /avc:/.test(line));
				check(
					denied.length === 0,
					`AVC denials during the system-layout install and push:\n${denied.slice(0, 20).join('\n')}`,
				);
			} finally {
				// Leave the host as the next legs expect it: no v2 of this instance answering.
				await ctx.runner.sh(`systemctl stop ${unit.v2Unit}`, { timeoutMs: 60_000 });
			}
			// 6. The control: the SAME world-readable file under its own granted Alias, served as
			//    httpd_sys_content_t, then denied once it carries the module's type — only the label changes.
			const control = `${SELINUX_CONTROL_DIR}/${SELINUX_CONTROL_FILE}`;
			const errorLog = '/var/log/httpd/error_log';
			try {
				await putRootFile(ctx, SELINUX_CONTROL_CONF, selinuxControlConf(), '0644');
				await must(
					ctx,
					`install -d -m 0755 ${SELINUX_CONTROL_DIR} && echo dd-control > ${control} && chmod 0644 ${control} && chcon -t httpd_sys_content_t ${SELINUX_CONTROL_DIR} ${control} && restorecon ${SELINUX_CONTROL_CONF} && apachectl -t 2>&1 && systemctl reload httpd`,
					'the control file and its Alias',
				);
				const fetch = async (): Promise<{ status: number; body: string }> => {
					const done = await ctx.runner.sh(
						`curl -s -o /tmp/dd_ctl -w '%{http_code}' http://127.0.0.1${SELINUX_CONTROL_URL}/${SELINUX_CONTROL_FILE}; echo; cat /tmp/dd_ctl; rm -f /tmp/dd_ctl`,
					);
					const [status = '0', ...rest] = done.out.split('\n');
					return { status: Number(status), body: rest.join('\n') };
				};
				const baseline = await fetch();
				const from = (await must(ctx, 'sleep 1.1; date +%T', 'the control start')).trim();
				const logFrom =
					Number(
						(await must(ctx, `wc -l < ${errorLog} 2>/dev/null || echo 0`, 'error_log size')).trim(),
					) || 0;
				await must(ctx, `chcon -t ${V2_TREE_TYPE} ${control}`, `label the control ${V2_TREE_TYPE}`);
				const refused = await fetch();
				const avc = await must(
					ctx,
					`sleep 1; ausearch -m AVC -ts ${from} 2>/dev/null || true`,
					'the control AVC',
				);
				const log = await must(
					ctx,
					`tail -n +${logFrom + 1} ${errorLog} 2>/dev/null || true`,
					'the httpd error log',
				);
				const verdict = selinuxControlVerdict({
					baseline,
					refused,
					avc,
					errorLog: log,
					type: V2_TREE_TYPE,
				});
				check(
					verdict === null,
					`${verdict}\n(httpd error log since the control:\n${log.slice(-1500)})`,
				);
				// no-avc's floor: the one denial the drill caused on purpose, measured.
				ctx.facts.selinux_control_denied = true;
			} finally {
				await ctx.runner.sh(
					`rm -rf ${SELINUX_CONTROL_DIR} ${SELINUX_CONTROL_CONF} && apachectl -t >/dev/null 2>&1 && systemctl reload httpd`,
				);
			}
			// 7. A re-run with nothing to change: the policy item is right.
			const rerun = await ctx.runner.sh(
				`sh ${q(`${unit.agentDir}/deploy/install.sh`)} ${SYSTEM_INSTANCE} -- --yes --no-pair </dev/null`,
				{ timeoutMs: 600_000 },
			);
			check(
				rerun.code === 0,
				`the system-layout re-run exited ${rerun.code}\n${rerun.out.slice(-3000)}${rerun.err}`,
			);
			check(
				rerun.out.includes(`the policy module ${SELINUX_MODULE} is installed and current`),
				`the re-run does not report selinux.v2_policy right:\n${rerun.out.slice(-3000)}`,
			);
			ctx.facts.system_layout_v2 = { module: `${SELINUX_MODULE} 400 cil`, v2_type: V2_TREE_TYPE };
		},
	},
	{
		name: 'systemd-analyze',
		family: 'el',
		required: true,
		what: 'systemd-analyze verify prints NO warning naming a rendered unit; every directive the rendered units carry is probed alone against this systemd, and the ones it accepts are recorded per systemd version',
		async run(ctx) {
			const units = (await must(ctx, `ls /etc/systemd/system/dedalo-*.service`, 'rendered units'))
				.trim()
				.split('\n');
			const verify = await ctx.runner.sh(`systemd-analyze verify ${units.map(q).join(' ')} 2>&1`);
			check(
				verify.code === 0,
				`systemd-analyze verify of the rendered units exited ${verify.code}:\n${verify.out}${verify.err}`,
			);
			const named = verify.out
				.split('\n')
				.filter((line) => units.some((u) => line.includes(u.split('/').at(-1) as string)));
			check(
				named.length === 0,
				`systemd-analyze verify warns about a rendered unit:\n${named.join('\n')}`,
			);
			const version = (
				await must(ctx, 'systemctl --version | head -n1', 'systemctl --version')
			).trim();
			const bodies: string[] = [];
			for (const unit of units) bodies.push(await must(ctx, `cat ${q(unit)}`, `the unit ${unit}`));
			const forms = renderedDirectiveForms(bodies);
			check(forms.length > 0, `nothing to measure: the rendered units carry no directive`);
			const scratch = `/run/systemd/system/dd-floor-probe.service`;
			const probe = async (form: DirectiveForm): Promise<string> => {
				await putRootFile(ctx, scratch, directiveProbeUnit(form), '0644');
				return (await ctx.runner.sh(directiveProbeScript(scratch))).out;
			};
			// The probe is proven BEFORE it measures: it must call a bogus directive refused and
			// the bare scaffold clean — else "accepted" would only mean "the probe did not run".
			const bogus = await probe(BOGUS_DIRECTIVE);
			check(
				directiveProbeVerdict(bogus) === 'refused',
				`the directive probe did not refuse a directive no systemd knows (${BOGUS_DIRECTIVE.line}):\n${bogus}`,
			);
			const bare = await probe(SCAFFOLD_DIRECTIVE);
			check(
				directiveProbeVerdict(bare) === 'accepted' && directiveProbeOutput(bare) === '',
				`the directive probe's bare scaffold does not verify clean (status 0, no output):\n${bare}`,
			);
			const supported: string[] = [];
			const unrun: string[] = [];
			for (const form of forms) {
				const out = await probe(form);
				const verdict = directiveProbeVerdict(out);
				if (verdict === 'accepted') supported.push(`[${form.section}] ${form.key}=`);
				else if (verdict === 'unrun') unrun.push(`[${form.section}] ${form.key}=: ${out.trim()}`);
			}
			check(unrun.length === 0, `the directive probe did not run for:\n${unrun.join('\n')}`);
			// The rendered units verified clean, so every directive they carry must probe as accepted:
			// a refused one means the probe, not the unit, is wrong — never a silent short list.
			check(
				supported.length === forms.length,
				`the probe refused directives the rendered units verified with: ${forms
					.map((f) => `[${f.section}] ${f.key}=`)
					.filter((f) => !supported.includes(f))
					.join(', ')}`,
			);
			ctx.facts.supported_directives = { [version]: supported };
		},
	},
	{
		name: 'booleans-measured',
		family: 'el',
		required: true,
		what: "the boolean the default install could rest on, measured ON then OFF, each probe's AVCs counted from its own start: httpd_enable_homedirs (the v1 probe under the home through the H rule: on → 200 without an AVC, off → still 200); restored after. No network boolean: the v2 proxy goes to a unix socket",
		async run(ctx) {
			const measured: Record<string, { needed_for: string; denied_without: boolean }> = {};
			/** One probe: its status and the AVC denials logged from its own start (whole seconds: a pause first). */
			const probeOnce = async (path: string): Promise<BooleanProbe> => {
				const since = (await must(ctx, 'sleep 1.1; date +%T', 'the probe start')).trim();
				const got = await webCheck(ctx, DOMAIN, path);
				// The window's own floor: a unit of ours started inside it, which ausearch must find.
				await must(
					ctx,
					'systemd-run --quiet --wait --collect --unit dedalo-publication-host-dd-window true',
					'a unit start inside the window',
				);
				const starts = await ctx.runner.sh(`sleep 1; ausearch -m SERVICE_START -ts ${since} 2>&1`);
				const avc = await ctx.runner.sh(`ausearch -m AVC -ts ${since} 2>&1`);
				const unread = auditHalfVerdict(starts, avc);
				check(unread === null, unread ?? '');
				return { status: got.status, avcs: countProbeDenials(avc.out) };
			};
			for (const { name, neededFor, probe } of MEASURED_BOOLEANS) {
				const before = (await must(ctx, `getsebool ${name}`, 'getsebool')).trim().endsWith('on');
				try {
					await must(ctx, `setsebool ${name} on`, `${name} on`);
					const on = await probeOnce(probe);
					await must(ctx, `setsebool ${name} off`, `${name} off`);
					const off = await probeOnce(probe);
					const verdict = booleanProbeVerdict(name, probe, on, off);
					check(verdict === null, verdict ?? '');
					measured[name] = {
						needed_for: neededFor,
						denied_without: off.avcs > 0 || off.status !== on.status,
					};
				} finally {
					await ctx.runner.sh(`setsebool ${name} ${before ? 'on' : 'off'}`);
				}
			}
			ctx.facts.booleans = measured;
		},
	},
	{
		name: 'audit-rotate',
		family: 'el',
		required: true,
		what: "root's audit rotation on this kernel and filesystem: the trail filled past 64 MiB, the rotate service STARTED by systemd (its sandbox, the pinned Bun under fapolicyd and SELinux) succeeds; the sealed segment is root 0400 with a REAL chattr +i (lsattr; root's own append refused), the new live trail is the agent's 0600 with +a (a truncation refused), its first line the START, chain.head names the segment, and the root entry's verify says intact",
		inputs: [
			'publication/host_agent/src/audit_append.ts',
			'publication/host_agent/src/audit_chain.ts',
			'publication/host_agent/src/audit_rotate_main.ts',
			'publication/host_agent/src/exec.ts',
			'publication/host_agent/src/provision/render/audit_rotate.ts',
		],
		async run(ctx) {
			const unit = await instanceUnits(ctx, INSTANCE);
			const service = `${unit.agent}-audit-rotate.service`;
			const live = unit.auditFile;
			const attrs = async (path: string): Promise<string> =>
				(await must(ctx, `lsattr ${q(path)}`, `lsattr ${path}`)).trim().split(/\s+/)[0] ?? '';
			check((await attrs(live)).includes('a'), `${live} is not append-only before the rotation`);
			const before = (
				await must(ctx, `stat -c '%u:%g %a %i' ${q(live)}`, 'the trail before')
			).trim();
			// past 64 MiB (audit_chain.ts ROTATE_BYTES): root appends automatic-kind entries, O_APPEND
			const line = JSON.stringify({
				ts: new Date().toISOString(),
				actor: 'el-drill',
				action: 'media.repair',
				outcome: 'ok',
			});
			const lines = Math.ceil((64 * 1024 * 1024) / (line.length + 1)) + 1;
			await must(
				ctx,
				`yes ${q(line)} | head -n ${lines} >> ${q(live)}`,
				'filling the trail past 64 MiB',
				120_000,
			);
			await must(ctx, `systemctl start ${service}`, `systemctl start ${service}`, 600_000);
			const result = (
				await must(ctx, `systemctl show -p Result --value ${service}`, 'its result')
			).trim();
			check(result === 'success', `${service} ended '${result}'`);
			const head = JSON.parse(
				await must(ctx, `cat ${q(`${unit.audit}/chain.head`)}`, 'chain.head'),
			) as { seq: number; name: string };
			check(head.seq >= 1, `chain.head names no segment: ${JSON.stringify(head)}`);
			const segment = `${unit.audit}/segments/${head.name}`;
			check((await attrs(segment)).includes('i'), `${segment} is not immutable (lsattr)`);
			const sealed = (await must(ctx, `stat -c '%U:%G %a' ${q(segment)}`, 'the segment')).trim();
			check(sealed === 'root:root 400', `${segment} is ${sealed}, not root:root 400`);
			const append = await ctx.runner.sh(`echo x >> ${q(segment)}`);
			check(append.code !== 0, `root appended to the sealed ${segment}: +i is not enforced here`);
			const after = (await must(ctx, `stat -c '%u:%g %a %i' ${q(live)}`, 'the trail after'))
				.trim()
				.split(' ');
			const [owner, , inode] = before.split(' ');
			check(
				after[0] === owner && after[1] === '600',
				`the new trail is ${after.join(' ')}, the agent's was ${before}`,
			);
			check(after[2] !== inode, `${live} is still the sealed inode ${inode}`);
			check((await attrs(live)).includes('a'), `the new ${live} is not append-only`);
			const truncate = await ctx.runner.sh(`: > ${q(live)}`);
			check(truncate.code !== 0, `root truncated ${live}: +a is not enforced here`);
			const first = (await must(ctx, `head -n1 ${q(live)}`, 'the START line')).trim();
			check(
				first.startsWith('{"audit_chain":"start"'),
				`the new trail does not start with its START line: ${first}`,
			);
			const verify = await must(
				ctx,
				`${q(unit.bunBin)} --no-env-file --no-install ${q(`${unit.agentDir}/src/audit_rotate_main.ts`)} verify --audit-dir ${q(unit.audit)}`,
				'the chain verify',
			);
			check(verify.includes('— intact'), `the chain verify: ${verify}`);
		},
	},
	{
		name: 'no-avc',
		family: 'el',
		required: true,
		what: "ausearch -m AVC,USER_AVC since the drill started (the target's clock) finds nothing but system-layout-v2's control file — and finds that control's denial: a window that holds not even it read nothing",
		async run(ctx) {
			const out = await ctx.runner.sh(`ausearch -m AVC,USER_AVC -ts ${ctx.auditStartedAt} 2>&1`);
			const verdict = noAvcVerdict(out.out, ctx.facts.selinux_control_denied === true);
			check(verdict === null, verdict ?? '');
		},
	},
	{
		// LAST: it takes the first instance away (after no-avc, so it reads the audit log itself).
		name: 'uninstall',
		family: 'el',
		required: true,
		inputs: [
			'publication/host_agent/src/exec.ts',
			'publication/host_agent/src/provision/uninstall.ts',
			'publication/host_agent/src/provision/uninstall_plan.ts',
		],
		what: `\`provision uninstall\` through root's kept install.sh, its question answered at a terminal, of an instance with an ordinary name (${INSTANCE}, v1 and v2) and of one whose audit timer's name passes 64 characters (${LONG_INSTANCE}): exit 0; none of the unit files that carried its stamp is left, no dangling link to one, nothing of them in systemctl; the web server's configuration is valid, names the instance no more, and it runs; no AVC since the leg started`,
		async run(ctx) {
			const since = (await must(ctx, 'sleep 1.1; date +%T', 'the leg start')).trim();
			await makeSite(ctx, LONG_DOMAIN, 'apache');
			const draft = draftFor(LONG_INSTANCE, LONG_DOMAIN, { apis: undefined });
			await guidedInstall(ctx, LONG_INSTANCE, LONG_DOMAIN, '', draft);
			await healthOverSocket(ctx, LONG_INSTANCE);
			for (const instance of [INSTANCE, LONG_INSTANCE]) await uninstallInstance(ctx, instance);
			const starts = await ctx.runner.sh(
				`sleep 1; ausearch -m SERVICE_START,SERVICE_STOP -ts ${since} 2>&1`,
			);
			const avc = await ctx.runner.sh(`ausearch -m AVC,USER_AVC -ts ${since} 2>&1`);
			const unread = auditHalfVerdict(starts, avc);
			check(unread === null, unread ?? '');
			const denied = avc.out.split('\n').filter((line) => /avc:/.test(line));
			check(
				denied.length === 0,
				`AVC denials during the uninstall:\n${denied.slice(0, 20).join('\n')}`,
			);
		},
	},
	// ── Debian, in place only ──
	{
		name: 'no-apparmor-denial',
		family: 'debian',
		required: true,
		inPlaceOnly: true,
		what: 'AppArmor enabled on the VM\'s kernel; the journal since the drill started (floored on our units) — and, with auditd running, the audit log (floored on its own SERVICE_START/STOP of our units, a failed read is red) — holds no apparmor="DENIED" line; which of the processes the layout runs (web servers, FPM, polkitd, the agents, v2) are confined is measured',
		async run(ctx) {
			check(
				(await ctx.runner.sh('cat /sys/module/apparmor/parameters/enabled')).out.trim() === 'Y',
				'AppArmor is not enabled on this kernel: the leg would prove nothing',
			);
			// The kernel's (mediation of files, sockets, capabilities) and dbus's (USER_AVC) denials both
			// reach the journal; with auditd RUNNING the kernel's go to its log instead — so each half is
			// read on its own and floored on its own (a silenced audit read once rode the journal's floor).
			const journal = await must(
				ctx,
				`journalctl --no-pager -o short-iso --since ${q(ctx.startedAt)} 2>&1`,
				'the journal since the start',
			);
			// Not vacuous: the drill's own reloads and restarts are in that window.
			check(
				/dedalo-publication-host-/.test(journal),
				`the journal since ${ctx.startedAt} names no unit of ours: the window read nothing`,
			);
			let log = journal;
			const auditd =
				(await ctx.runner.sh('systemctl is-active auditd 2>/dev/null')).out.trim() === 'active';
			if (auditd) {
				const floor = await ctx.runner.sh(
					`ausearch -m SERVICE_START,SERVICE_STOP -ts ${ctx.auditStartedAt} 2>&1`,
				);
				const denials = await ctx.runner.sh(
					`ausearch -m AVC,USER_AVC -ts ${ctx.auditStartedAt} 2>&1`,
				);
				const verdict = auditHalfVerdict(floor, denials);
				check(verdict === null, verdict ?? '');
				log += `\n${denials.out}`;
			}
			ctx.facts.apparmor_denials_read = auditd ? 'journal+auditd' : 'journal';
			const denied = log.split('\n').filter((line) => /apparmor="DENIED"/.test(line));
			check(
				denied.length === 0,
				`AppArmor denials during the drill:\n${denied.slice(0, 20).join('\n')}`,
			);
			const confined = await must(
				ctx,
				"ps -eo label=,comm= | awk '$1 != \"unconfined\" {print}' | grep -E 'apache2|nginx|php-fpm|polkitd|bun|sudo' || true",
				'the confined processes',
			);
			ctx.facts.apparmor_confined = confined.trim().split('\n').filter(Boolean);
			console.log(
				`${TAG}      apparmor: ${(ctx.facts.apparmor_confined as string[]).length === 0 ? "none of the layout's processes is confined" : (ctx.facts.apparmor_confined as string[]).join('; ')}`,
			);
		},
	},
]);

/** `provision uninstall` of one instance as root runs it, judged by what is left on the host. */
async function uninstallInstance(ctx: Ctx, instance: string): Promise<void> {
	const lines = (out: string): string[] => out.split('\n').filter((line) => line.trim() !== '');
	const before = lines(
		await must(ctx, stampedUnitFilesScript(instance), `${instance}: its unit files`),
	);
	const run = await drivePty(
		ctx.runner,
		`sh /var/lib/dedalo_publication_host_init/${instance}/kept/install.sh ${instance} uninstall`,
		ctx.secrets,
	);
	check(
		run.code === 0 && run.answered.includes('uninstall'),
		`${instance}: provision uninstall exited ${run.code}; answered ${run.answered.join(', ')}\n${run.transcript.slice(-4000)}`,
	);
	const read = (script: string, what: string) => must(ctx, script, `${instance}: ${what}`);
	const verdict = uninstallVerdict({
		before,
		files: lines(
			await read(
				`for f in ${before.map(q).join(' ')}; do if [ -e "$f" ] || [ -L "$f" ]; then echo "$f"; fi; done`,
				'its unit files after',
			),
		),
		dangling: lines(
			await read(
				'find /etc/systemd/system /run/systemd/system -type l ! -exec test -e {} \\; -print',
				'the dangling unit links',
			),
		),
		listed: await read(
			'systemctl list-units --all --full --plain --no-legend --no-pager && systemctl list-unit-files --full --no-legend --no-pager',
			"systemd's units",
		),
	});
	check(verdict === null, `${instance}: ${verdict}`);
	const dump = await read(
		'systemctl is-active httpd && httpd -t 2>&1 && httpd -t -D DUMP_INCLUDES 2>&1',
		'the web server after',
	);
	check(
		!dump.includes(`/etc/dedalo_publication_host/${instance}/`),
		`${instance}: the web server still loads its include`,
	);
}

/**
 * The fapolicyd leg's static verdict on an instance's rule file: every `opens` directory must be one
 * the file lets `bun` run and open, as `covers` judges it (the engine's fapolicydRulesCover, through
 * engineRulesCover; a test passes it directly). The problems, one per directory it does not cover.
 */
export function fapolicydStaticProblems(
	rules: string,
	bun: string,
	opens: readonly string[],
	covers: (texts: readonly string[], bun: string, path: string) => boolean,
): string[] {
	return opens
		.filter((path) => !covers([rules], bun, path))
		.map((path) => `no rule lets ${bun} run and open ${path}/`);
}

/** The engine's fapolicydRulesCover, from the agent package in a CHILD: its answers for `paths`, as a judge. */
export async function engineRulesCover(
	rules: string,
	bun: string,
	paths: readonly string[],
): Promise<(texts: readonly string[], bun: string, path: string) => boolean> {
	const probe = [
		`const { fapolicydRulesCover } = await import(${JSON.stringify(join(AGENT_DIR, 'src/provision/fapolicyd_rules.ts'))});`,
		'const text = await Bun.stdin.text();',
		`console.log(JSON.stringify(${JSON.stringify(paths)}.filter((path) => fapolicydRulesCover([text], ${JSON.stringify(bun)}, path))));`,
	].join('\n');
	const done = await spawnText([process.execPath, '-e', probe], { cwd: AGENT_DIR, stdin: rules });
	if (done.code !== 0)
		throw new LegFailure(`judging the rule file through fapolicydRulesCover: ${done.err}`);
	const covered = new Set(JSON.parse(done.out) as string[]);
	return (texts, judged, path) =>
		texts.length === 1 && texts[0] === rules && judged === bun && covered.has(path);
}

/** The S9 rules of an instance's final declaration, from the agent package in a CHILD. */
async function s9Rules(
	instance: string,
): Promise<{ spec: string; type: string; path: string; recursive: boolean }[]> {
	const probe = [
		`const { parseDeclaration } = await import(${JSON.stringify(join(AGENT_DIR, 'src/provision/schema.ts'))});`,
		`const { selinuxRules } = await import(${JSON.stringify(join(AGENT_DIR, 'src/provision/selinux.ts'))});`,
		`const path = '/etc/dedalo_publication_host/${instance}.json';`,
		// parseDeclaration returns { declaration, layout } (the layout derived from it).
		'const { layout } = parseDeclaration(JSON.parse(await Bun.file(path).text()), path);',
		'console.log(JSON.stringify(selinuxRules(layout)));',
	].join('\n');
	const done = await spawnText([process.execPath, '-e', probe], { cwd: AGENT_DIR });
	if (done.code !== 0) throw new LegFailure(`computing the S9 rules: ${done.err}`);
	return JSON.parse(done.out) as { spec: string; type: string; path: string; recursive: boolean }[];
}

/** Where one instance's units, trees and sockets are, by the package's own layout. */
export interface InstanceFacts {
	readonly agent: string;
	readonly bunBin: string;
	readonly agentDir: string;
	readonly v2Unit: string;
	readonly stateRoot: string;
	readonly audit: string;
	readonly auditFile: string;
	/** v2's unix socket, and the URL asked over it. */
	readonly v2Socket: string;
	readonly v2HealthUrl: string;
	/** Null on a v2-only instance. */
	readonly v1Releases: string | null;
	readonly v1Current: string | null;
}

/**
 * An instance's facts from its declaration's text, parsed through the agent package in a CHILD here:
 * the drill asks the layout for each place and never spells one of its own.
 */
export async function declarationFacts(declaration: string, path: string): Promise<InstanceFacts> {
	const probe = [
		`const { parseDeclaration } = await import(${JSON.stringify(join(AGENT_DIR, 'src/provision/schema.ts'))});`,
		`const { layout } = parseDeclaration(JSON.parse(await Bun.stdin.text()), ${JSON.stringify(path)});`,
		'console.log(JSON.stringify({ agent: layout.agentUnitName, bunBin: layout.bunBin, agentDir: layout.agentDir, v2Unit: layout.v2.unit, stateRoot: layout.state.root, audit: layout.state.audit, auditFile: layout.state.auditFile, v2Socket: layout.v2.sockets.live, v2HealthUrl: layout.v2.healthUrl, v1Releases: layout.v1?.dirs.releases ?? null, v1Current: layout.v1?.dirs.current ?? null }));',
	].join('\n');
	const done = await spawnText([process.execPath, '-e', probe], {
		cwd: AGENT_DIR,
		stdin: declaration,
	});
	if (done.code !== 0) throw new LegFailure(`reading the declaration ${path}: ${done.err}`);
	return JSON.parse(done.out) as InstanceFacts;
}

/** The facts of an instance's declaration, read ON THE TARGET (the container or this host). */
async function instanceUnits(ctx: Ctx, instance: string): Promise<InstanceFacts> {
	const path = `/etc/dedalo_publication_host/${instance}.json`;
	return declarationFacts(await must(ctx, `cat ${path}`, `${instance}'s declaration`), path);
}

/** One minimal Publication API v2 release the agent accepts (a bundle written in a file on the target). */
interface MiniRelease {
	readonly id: string;
	readonly sha256: string;
	readonly file: string;
}

/** The minimal release's `src/index.ts`: told a socket path and nothing else, as the rendered unit starts it. */
export function miniV2Server(marker: string): string {
	// An `import` and an exported class: libmagic types it text/x-java, one of fapolicyd's %languages
	// (measured: a one-line script is text/plain, which fapolicyd never gates — the leg would prove
	// nothing). `pad` is the byte the tamper step changes and restores in place.
	return [
		"import { chmodSync } from 'node:fs';",
		"import { serve } from 'bun';",
		'',
		'export class Release {',
		`\tstatic readonly marker = '${marker}';`,
		"\tstatic readonly pad = 'aaaaaaaa';",
		'}',
		'',
		'serve({',
		'\tunix: process.env.UNIX_SOCKET,',
		// Every address init's last screen fetches answers with the type it is judged by (the
		// documentation pages, their files, the OpenAPI description), so a re-run of init after the
		// push can prove its screen [ok] through the web server.
		'\tfetch: (req) => {',
		'\t\tconst path = new URL(req.url).pathname;',
		"\t\tif (path.endsWith('/health')) return Response.json({ status: 'ok', release: Release.marker, pad: Release.pad });",
		"\t\tconst typed = (type) => new Response(Release.marker, { headers: { 'content-type': type } });",
		"\t\tif (path.endsWith('.css')) return typed('text/css; charset=utf-8');",
		"\t\tif (path.endsWith('.js')) return typed('application/javascript; charset=utf-8');",
		"\t\tif (path.endsWith('/openapi.yaml')) return typed('application/yaml');",
		"\t\tif (/\\/docs(\\/swagger|\\/scalar)?$/.test(path)) return typed('text/html; charset=utf-8');",
		"\t\treturn new Response('not found', { status: 404 });",
		'\t},',
		'});',
		// As the real server does: the socket's group connects (the web server, the agent).
		'chmodSync(process.env.UNIX_SOCKET, 0o660);',
		'',
	].join('\n');
}

/**
 * A v2 release the agent ACCEPTS, minimal: `node_modules/` (the agent's D6 check), a package.json
 * and `src/index.ts` — a Bun server on v2's own UNIX_SOCKET whose `/health` answers 200 with the
 * `marker` (also in a DRILL_RELEASE file, so two releases differ in more than their entry); the
 * entry is a %languages type for fapolicyd (text/x-java). Written by THE engine bundle writer in a CHILD (the drill imports
 * no engine module), into the scratch directory the target sees; its id is `<version>_<digest7>` (D9).
 */
async function miniV2Release(ctx: Ctx, marker: string): Promise<MiniRelease> {
	const file = join(ctx.scratch, `mini_v2_${marker}.tar.gz`);
	const server = miniV2Server(marker);
	const entries = [
		{ path: 'DRILL_RELEASE', type: 'file', mode: 0o644, text: `${marker}\n` },
		{ path: 'node_modules', type: 'dir', mode: 0o755 },
		{
			path: 'package.json',
			type: 'file',
			mode: 0o644,
			text: '{"name":"dedalo-publication-api-v2","version":"2.1.0","type":"module"}\n',
		},
		{ path: 'src', type: 'dir', mode: 0o755 },
		{ path: 'src/index.ts', type: 'file', mode: 0o644, text: server },
	];
	const probe = [
		`const { compareBundlePaths, writeBundle } = await import(${JSON.stringify(join(REPO_ROOT, 'src/core/publication_host/bundle_writer.ts'))});`,
		`const raw = ${JSON.stringify(entries)};`,
		'const entries = raw.map((e) => (e.type === "file" ? { path: e.path, type: e.type, mode: e.mode, data: new TextEncoder().encode(e.text) } : { path: e.path, type: e.type, mode: e.mode })).sort((a, b) => compareBundlePaths(a.path, b.path));',
		'const out = await writeBundle((async function* () { yield* entries; })());',
		'const bytes = new Uint8Array(await new Response(out.stream).arrayBuffer());',
		`await Bun.write(${JSON.stringify(file)}, bytes);`,
		"console.log(new Bun.CryptoHasher('sha256').update(bytes).digest('hex'));",
	].join('\n');
	const done = await spawnText([process.execPath, '-e', probe], { cwd: REPO_ROOT });
	if (done.code !== 0) throw new LegFailure(`writing the minimal v2 release: ${done.err}`);
	const sha256 = done.out.trim();
	check(/^[0-9a-f]{64}$/.test(sha256), `the bundle writer printed '${sha256}'`);
	return { id: `2.1.0_${sha256.slice(0, 7)}`, sha256, file };
}

/** POST to the agent over its unix socket as the engine would (bearer from the root-only credential). */
async function agentPost(
	ctx: Ctx,
	socket: string,
	instance: string,
	path: string,
	release: MiniRelease | null,
): Promise<{ status: number; body: string }> {
	const token = `/etc/dedalo_publication_host/${instance}/credentials/SERVICE_TOKEN`;
	const headers = [
		`-H "Authorization: Bearer $(cat ${token})"`,
		"-H 'X-Dedalo-Actor: init_drill'",
		...(release === null
			? []
			: [
					"-H 'Content-Type: application/gzip'",
					`-H 'X-Release-Id: ${release.id}'`,
					`-H 'X-Bundle-Sha256: ${release.sha256}'`,
					`--data-binary @${q(release.file)}`,
				]),
	].join(' ');
	const done = await ctx.runner.sh(
		`curl -sS --max-time 240 -o /root/dd_agent_answer -w '%{http_code}' --unix-socket ${q(socket)} -X POST ${headers} http://localhost${path}; echo; cat /root/dd_agent_answer; rm -f /root/dd_agent_answer`,
		{ timeoutMs: 300_000 },
	);
	const [status = '0', ...rest] = done.out.split('\n');
	return { status: Number(status.trim()), body: rest.join('\n').trim() };
}

/**
 * One call to an instance's agent over its unix socket, as the engine sends it: the bearer read as
 * root from the credential, the actor header, a JSON body (stdin) or a file's bytes. `path` is under
 * /publication/host_agent.
 */
async function agentCall(
	ctx: Ctx,
	instance: string,
	method: 'GET' | 'POST' | 'PUT',
	path: string,
	opts: { json?: unknown; file?: string; headers?: readonly string[] } = {},
): Promise<{ status: number; body: string }> {
	const headers = [
		`-H "Authorization: Bearer $(cat /etc/dedalo_publication_host/${instance}/credentials/SERVICE_TOKEN)"`,
		"-H 'X-Dedalo-Actor: init_drill'",
		...(opts.json === undefined ? [] : ["-H 'Content-Type: application/json' --data-binary @-"]),
		...(opts.file === undefined ? [] : [`--data-binary @${q(opts.file)}`]),
		...(opts.headers ?? []).map((header) => `-H ${q(header)}`),
	].join(' ');
	const done = await ctx.runner.sh(
		`curl -sS --max-time 120 -o /root/dd_agent_call -w '%{http_code}' --unix-socket /run/dedalo_publication_host/${instance}/agent.sock -X ${method} ${headers} ${q(`http://localhost/publication/host_agent${path}`)}; echo; cat /root/dd_agent_call 2>/dev/null; rm -f /root/dd_agent_call`,
		opts.json === undefined ? {} : { stdin: JSON.stringify(opts.json) },
	);
	const [status = '0', ...rest] = done.out.split('\n');
	return { status: Number(status.trim()), body: rest.join('\n').trim() };
}

/**
 * The include the ENGINE would apply on this host — expectedRulesForHost over the agent's own
 * `GET /v1/status` body (its server and media root; the engine's public qualities), and the media
 * URL — from the ENGINE in a child (the drill imports no engine module).
 */
async function engineRulesFor(
	statusBody: string,
): Promise<{ server: string; text: string; hash: string; mediaUrl: string }> {
	const probe = [
		`const { expectedRulesForHost } = await import(${JSON.stringify(join(REPO_ROOT, 'src/core/publication_host/rules.ts'))});`,
		`const { publicationHostMediaUrl } = await import(${JSON.stringify(join(REPO_ROOT, 'src/core/media/publication_host_rules.ts'))});`,
		'const status = JSON.parse(await Bun.stdin.text());',
		"const rules = expectedRulesForHost({ name: 'init_drill', qualities: null }, status);",
		'console.log(JSON.stringify({ server: rules.server, text: rules.text, hash: rules.hash, mediaUrl: publicationHostMediaUrl() }));',
	].join('\n');
	const done = await spawnText([process.execPath, '-e', probe], {
		env: { ...(process.env as Record<string, string>) },
		stdin: statusBody,
	});
	if (done.code !== 0) throw new LegFailure(`the engine's expectedRulesForHost(): ${done.err}`);
	return JSON.parse(done.out.trim().split('\n').at(-1) ?? '{}') as {
		server: string;
		text: string;
		hash: string;
		mediaUrl: string;
	};
}

/** An ANONYMOUS GET through the site's web server: the status and the sha256 of the body it served. */
async function anonymousGet(
	ctx: Ctx,
	domain: string,
	path: string,
): Promise<{ status: number; sha256: string }> {
	const done = await ctx.runner.sh(
		`rm -f /tmp/dd_copy_body; curl -sk --max-time 30 --resolve ${domain}:443:127.0.0.1 -o /tmp/dd_copy_body -w '%{http_code}' ${q(`https://${domain}${path}`)}; echo; sha256sum /tmp/dd_copy_body | cut -d' ' -f1`,
	);
	const [status = '0', sha256 = ''] = done.out.split('\n');
	return { status: Number(status.trim()), sha256: sha256.trim() };
}

/**
 * The paths whose mode is not the one expected, from `stat -c '%a %n'` output (one line per path,
 * the octal mode first). A path stat did not print (absent, or a stat error) is a mismatch too.
 */
export function modeMismatches(
	statOut: string,
	expected: Readonly<Record<string, string>>,
): string[] {
	const seen = new Map<string, string>();
	for (const line of statOut.split('\n')) {
		const match = line.match(/^([0-7]{3,4}) (\/.*)$/);
		if (match) seen.set(match[2] as string, match[1] as string);
	}
	return Object.entries(expected).flatMap(([path, want]) => {
		const got = seen.get(path);
		if (got === undefined) return [`${path} not stat-ed (${statOut.trim().slice(-300)})`];
		return got === want ? [] : [`${path} is ${got}, expected ${want}`];
	});
}

/** buildNginxMap() and its hash, from the ENGINE in a child (the drill imports no engine module). */
async function engineMap(): Promise<{ text: string; hash: string }> {
	const probe = `const m = await import(${JSON.stringify(join(REPO_ROOT, 'src/core/media/protection.ts'))}); console.log(JSON.stringify({ text: m.buildNginxMap(), hash: m.nginxMapConfigHash() }));`;
	const done = await spawnText([process.execPath, '-e', probe], {
		env: { ...(process.env as Record<string, string>) },
	});
	if (done.code !== 0) throw new LegFailure(`the engine's buildNginxMap(): ${done.err}`);
	return JSON.parse(done.out.trim().split('\n').at(-1) ?? '{}') as { text: string; hash: string };
}

/**
 * SEC7-202 on a real host: a map naming a folder the declaration does not is refused and the live map
 * stays; a declaration that contradicts the recorded binding stops `provision apply` before any write,
 * naming the key. Both are put back.
 */
async function declaredFoldersProblems(
	ctx: Ctx,
	map: { text: string; hash: string },
	live: string,
): Promise<void> {
	const livePath = '/var/lib/dedalo_publication_host/_host/nginx_map/dedalo_media_map.nginx.conf';
	const other = map.text.replaceAll('^/dedalo/media/image/', '^/dedalo/drill_other/image/');
	check(other !== map.text, 'the engine map names no default media folder to replace');
	const refused = await pushMap(ctx, NGINX_INSTANCE, { ...map, text: other });
	check(
		refused.status === 409 && refused.body.includes('map_envelope_undeclared'),
		`a map of an undeclared folder answered ${refused.status}: ${refused.body}`,
	);
	check((await must(ctx, `cat ${livePath}`, 'the live map')) === live, 'a refused map was loaded');
	const declaration = `/etc/dedalo_publication_host/${NGINX_INSTANCE}.json`;
	const declared = await must(ctx, `cat ${declaration}`, 'the declaration');
	const parsed = JSON.parse(declared) as { media: Record<string, unknown> };
	const moved = { ...parsed, media: { ...parsed.media, url_dir: 'drill_other' } };
	await putRootFile(ctx, declaration, `${JSON.stringify(moved, null, 2)}\n`, '0644');
	const stopped = await ctx.runner.sh(
		`cd /home/${NGINX_DOMAIN}/host_agent && /home/${NGINX_DOMAIN}/.bun/bin/bun --no-env-file --no-install run src/provision/cli.ts apply ${NGINX_INSTANCE}`,
	);
	await putRootFile(ctx, declaration, declared, '0644');
	check(
		stopped.code !== 0 && `${stopped.out}${stopped.err}`.includes('media.url_dir'),
		`apply over a contradicted binding exited ${stopped.code}\n${stopped.out}${stopped.err}`,
	);
	const again = await pushMap(ctx, NGINX_INSTANCE, map);
	check(again.status === 200, `the declared map after the refusals answered ${again.status}`);
}

/** The mock engine's push: POST /v1/rules/map over the agent's socket with its bearer (read as root). */
async function pushMap(
	ctx: Ctx,
	instance: string,
	map: { text: string; hash: string },
): Promise<{ status: number; body: string }> {
	const body = JSON.stringify({ text: map.text, hash: map.hash, actor: 'init_drill' });
	const done = await ctx.runner.sh(
		`curl -s -o /tmp/dd_map -w '%{http_code}' --unix-socket /run/dedalo_publication_host/${instance}/agent.sock ` +
			`-H "Authorization: Bearer $(cat /etc/dedalo_publication_host/${instance}/credentials/SERVICE_TOKEN)" ` +
			`-H 'Content-Type: application/json' -H 'X-Dedalo-Actor: init_drill' --data-binary @- http://localhost/publication/host_agent/v1/rules/map; echo; cat /tmp/dd_map`,
		{ stdin: body },
	);
	const [status = '0', ...rest] = done.out.split('\n');
	return { status: Number(status), body: rest.join('\n') };
}

/* ── --capture: the raw discovery outputs (the typed EL fixtures' replacements) ──────── */

/** The constants discovery runs its commands with, from the agent package in a CHILD (exec_contract.ts). */
async function discoveryConstants(): Promise<{
	units: string[];
	props: string[];
	booleans: string[];
}> {
	const probe = `const m = await import(${JSON.stringify(join(AGENT_DIR, 'src/provision/exec_contract.ts'))}); console.log(JSON.stringify({ units: m.CANDIDATE_UNIT_PATTERNS, props: m.UNIT_SHOW_PROPERTIES, booleans: m.SELINUX_BOOLEANS }));`;
	const done = await spawnText([process.execPath, '-e', probe], { cwd: AGENT_DIR });
	if (done.code !== 0) throw new Error(`exec_contract.ts constants: ${done.err}`);
	return JSON.parse(done.out) as { units: string[]; props: string[]; booleans: string[] };
}

/** The host a capture reads: an EL major (its unit-list file is named after it), or a Debian family host and its PHP. */
export type CaptureHost =
	| { readonly family: 'el'; readonly major: string }
	| { readonly family: 'debian'; readonly php: string | null };

/**
 * One captured file per discovery read, named after the typed fixture it replaces (typed/<topic>/…)
 * or the captured case's file name (captured/<case>/…): the argv init's exec door runs
 * (publication/host_agent/src/exec.ts initExec/provisionExec), the files it reads. A non-zero exit and any stderr are kept
 * beside the command's stdout (`<file>.exit`, `<file>.stderr`).
 */
export function captureCommands(
	c: {
		readonly units: readonly string[];
		readonly props: readonly string[];
		readonly booleans: readonly string[];
	},
	host: CaptureHost,
): readonly (readonly [string, string])[] {
	const show = (unit: string) =>
		`systemctl show ${unit}.service ${c.props.map((p) => `-p ${p}`).join(' ')}`;
	const home = `/home/${DOMAIN}`;
	const common: (readonly [string, string])[] = [
		['os-release', 'cat /etc/os-release'],
		['kernel_osrelease', 'cat /proc/sys/kernel/osrelease'],
		['cpuinfo.txt', 'cat /proc/cpuinfo'],
		['mountinfo.txt', 'cat /proc/self/mountinfo'],
		['proc_net_tcp.txt', 'cat /proc/net/tcp'],
		['proc_net_tcp6.txt', 'cat /proc/net/tcp6'],
		['attr_current', 'cat /proc/self/attr/current'],
		['systemctl_version.txt', 'systemctl --version'],
		[
			`list_units_${host.family === 'el' ? `el${host.major}` : 'debian'}.txt`,
			`systemctl list-units --all --plain --no-legend --no-pager ${c.units.join(' ')}`,
		],
		['show_dedalo_ts.txt', show('dedalo-ts')],
		['show_nginx.txt', show('nginx')],
		['pkaction_version.txt', 'pkaction --version'],
		['nginx_T.txt', 'nginx -T'],
		['nginx_v.txt', 'nginx -v'],
		['php_version.txt', "php -n -r 'echo PHP_VERSION;'"],
		['getent_passwd.txt', 'getent passwd'],
		['getent_group.txt', 'getent group'],
		['nsswitch.conf', 'cat /etc/nsswitch.conf'],
		['shells', 'cat /etc/shells'],
		['sudoers', 'cat /etc/sudoers'],
		[
			'polkit_rules_d.txt',
			"stat -c '%U:%G %a %n' /etc/polkit-1 /etc/polkit-1/rules.d /usr/share/polkit-1/rules.d",
		],
	];
	if (host.family === 'debian') {
		const php = host.php ?? 'none';
		return [
			...common,
			['show_web_default.txt', show('apache2')],
			['show_fpm.txt', show(`php${php}-fpm`)],
			['show_polkit.txt', show('polkit')],
			['apache_S.txt', 'apache2ctl -S'],
			['apache_M.txt', 'apache2ctl -M'],
			['apache_includes.txt', 'apache2ctl -t -D DUMP_INCLUDES'],
			['apache_v.txt', 'apache2ctl -v'],
			['apache_php_fpm.conf', `cat /etc/apache2/conf-available/php${php}-fpm.conf`],
			['fpm_tt.txt', `/usr/sbin/php-fpm${php} -tt`],
			['ls_etc_php.txt', 'ls -1 /etc/php'],
			['ls_pool_d.txt', `ls -1 /etc/php/${php}/fpm/pool.d`],
			// AppArmor (no typed fixture yet: what this host confines, its userns restriction).
			['apparmor_enabled', 'cat /sys/module/apparmor/parameters/enabled'],
			['aa_status.txt', 'aa-status'],
			['apparmor_restrict_userns', 'cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns'],
			['ps_labels.txt', 'ps -eo label=,user=,comm='],
		];
	}
	return [
		...common,
		['getenforce.txt', 'getenforce'],
		['selinux_config', 'cat /etc/selinux/config'],
		['getsebool.txt', c.booleans.map((b) => `getsebool ${b}`).join('; ')],
		['semanage_fcontext_l_C.txt', 'semanage fcontext -l -C -n'],
		['semanage_port_l_C.txt', 'semanage port -l -C -n'],
		['semanage_port_l.txt', 'semanage port -l -n'],
		[
			'stat_labels.txt',
			`stat -c '%C %n' -- /home ${home} ${home}/dedalo ${home}/dedalo/publication_api ${home}/dedalo/publication_api/v1 ${home}/host_agent ${home}/.bun/bin/bun /var/log/httpd/${DOMAIN} /run/php-fpm /mnt/dd_media`,
		],
		['restorecon_n.txt', `restorecon -R -n -v -- ${home}/dedalo; restorecon -n -v -- ${home}`],
		['show_web_default.txt', show('httpd')],
		['show_fpm.txt', show('php-fpm')],
		['show_polkit.txt', show('polkit')],
		['show_fapolicyd.txt', show('fapolicyd')],
		['apache_S.txt', '/usr/sbin/httpd -S'],
		['apache_M.txt', '/usr/sbin/httpd -M'],
		['apache_includes.txt', '/usr/sbin/httpd -t -D DUMP_INCLUDES'],
		['apache_v.txt', '/usr/sbin/httpd -v'],
		['php.conf', 'cat /etc/httpd/conf.d/php.conf'],
		['fpm_tt.txt', '/usr/sbin/php-fpm -tt'],
		['ls_php_fpm_d.txt', 'ls -1 /etc/php-fpm.d'],
		[
			'selinux_tools.txt',
			'ls -l /usr/sbin/semanage /usr/sbin/restorecon /usr/sbin/getsebool /usr/sbin/setfiles',
		],
	];
}

async function captureDiscovery(ctx: Ctx, dir: string): Promise<number> {
	const release = (await ctx.runner.sh('. /etc/os-release; echo "$ID $VERSION_ID"')).out.trim();
	const host: CaptureHost =
		ctx.args.family === 'el'
			? { family: 'el', major: release.split(' ')[1]?.split('.')[0] ?? '' }
			: {
					family: 'debian',
					php: (await ctx.runner.sh('ls -1 /etc/php | sort -V | tail -n1')).out.trim() || null,
				};
	const commands = captureCommands(await discoveryConstants(), host);
	for (const [file, command] of commands) {
		const done = await ctx.runner.sh(command, { timeoutMs: 120_000 });
		writeFileSync(join(dir, file), done.out);
		if (done.code !== 0) writeFileSync(join(dir, `${file}.exit`), `${done.code}\n`);
		if (done.err.trim() !== '') writeFileSync(join(dir, `${file}.stderr`), done.err);
	}
	const caseJson =
		ctx.args.family === 'el'
			? {
					typed: false,
					captured: `the EL init drill on ${release} (SELinux enforcing), ${new Date().toISOString()}, after the legs: a real VM (systemd PID 1, an SELinux kernel) with the drill's instances installed`,
					limits:
						"one VM and the drill's own sites; the NFS media mount is the network-media leg's",
				}
			: {
					typed: false,
					captured: `the in-place Debian init drill on ${release} (AppArmor enabled), ${new Date().toISOString()}, after the legs: a real VM (systemd PID 1, an AppArmor kernel) with the drill's instances installed`,
					limits:
						"one VM and the drill's own sites; captured after the nginx legs: nginx serving, apache2 stopped and disabled (still listed loaded)",
				};
	writeFileSync(join(dir, 'case.json'), `${JSON.stringify(caseJson, null, 2)}\n`);
	return commands.length;
}

/* ── the two worlds ────────────────────────────────────────────────────────────────── */

/** The CI image's base (ci/Dockerfile FROM), so the drill's Debian is the CI image's Debian. */
export function ciBaseImage(): string {
	const from = readFileSync(join(REPO_ROOT, 'ci/Dockerfile'), 'utf8').match(
		/^FROM (debian:trixie-slim@sha256:[0-9a-f]{64})$/m,
	)?.[1];
	if (from === undefined)
		throw new Error('ci/Dockerfile: no digest-pinned debian:trixie-slim FROM line');
	return from;
}

export function drillDockerfile(): string {
	return [
		`FROM ${ciBaseImage()}`,
		'ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8',
		'RUN set -eux; apt-get update; apt-get install -y --no-install-recommends \\',
		'      systemd systemd-sysv dbus polkitd sudo apache2 nginx php-fpm php-cli mariadb-server \\',
		'      curl unzip e2fsprogs logrotate ca-certificates openssl procps util-linux passwd coreutils findutils; \\',
		'    systemctl disable nginx; systemctl mask getty@tty1.service; \\',
		'    rm -rf /var/lib/apt/lists/*',
		'STOPSIGNAL SIGRTMIN+3',
		'CMD ["/sbin/init"]',
		'',
	].join('\n');
}

async function debianWorld(
	args: DrillArgs,
	scratch: string,
): Promise<{ runner: Runner; source: string; mirror: string; stop: () => Promise<void> }> {
	const docker = await spawnText(['docker', 'version', '--format', '{{.Server.Version}}']);
	if (docker.code !== 0)
		throw new CannotRun(
			`no Docker daemon (${docker.err.trim()}): the Debian drill needs one that may start --privileged containers`,
		);
	const dockerfileDir = join(scratch, 'image');
	mkdirSync(dockerfileDir, { recursive: true });
	writeFileSync(join(dockerfileDir, 'Dockerfile'), drillDockerfile());
	const tag = `dedalo-init-drill:${createHash('sha256').update(drillDockerfile()).digest('hex').slice(0, 12)}`;
	const built = await spawnText(['docker', 'build', '-q', '-t', tag, dockerfileDir], {
		timeoutMs: 1_800_000,
	});
	if (built.code !== 0) throw new Error(`docker build: ${built.err}`);
	const name = `dd-init-drill-${randomBytes(4).toString('hex')}`;
	const started = await spawnText([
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
		'--name',
		name,
		'--hostname',
		'pubhost',
		tag,
	]);
	if (started.code !== 0)
		throw new CannotRun(`docker run --privileged refused: ${started.err.trim()}`);
	const runner = dockerRunner(name);
	const stop = async () => {
		if (!args.keep) await spawnText(['docker', 'rm', '-f', name]);
		else console.log(`${TAG} kept container ${name}`);
	};
	await runner.sh(
		'for i in $(seq 1 120); do s=$(systemctl is-system-running 2>/dev/null); [ "$s" = running ] || [ "$s" = degraded ] && exit 0; sleep 0.5; done; exit 1',
	);
	// On a real host systemd (PID 1) makes / a SHARED mount at boot; Docker hands the container a
	// private one. systemd 257 (Debian 13) builds a unit's LoadCredential= directory in a helper's
	// own mount namespace and MOVES it into /run/credentials/<unit>: under a private / the move never
	// reaches the service, so the agent finds no SERVICE_TOKEN (measured: an empty
	// /run/credentials/<unit>; systemd 259, Ubuntu 26.04, mounts it differently and is unaffected).
	// The host the drill models has / shared.
	try {
		await containerHostCheck(runner);
	} catch (refused) {
		await stop(); // a refused container is not left behind (unless --keep)
		throw refused;
	}
	const shared = await runner.sh('mount --make-rshared /');
	if (shared.code !== 0) throw new Error(`mount --make-rshared /: ${shared.err}`);
	// The source, as a non-root work user owns it (the warning's case: init must still run it as root only after consent).
	const local = await stageSource(scratch);
	await runner.sh(
		'useradd --create-home --shell /bin/sh dedalo || true; install -d -o dedalo -m 0755 /opt/dedalo',
	);
	const tar = await spawnText(['tar', '-C', local, '-cf', join(scratch, 'source.tar'), '.'], {
		env: TAR_ENV,
	});
	if (tar.code !== 0) throw new Error(`tar the source: ${tar.err}`);
	const copied = await spawnText([
		'sh',
		'-c',
		`docker exec -i ${name} sh -c 'install -d -o dedalo /opt/dedalo/master_dedalo && tar -C /opt/dedalo/master_dedalo -xf - && chown -R dedalo /opt/dedalo/master_dedalo' < ${q(join(scratch, 'source.tar'))}`,
	]);
	if (copied.code !== 0) throw new Error(`copy the source in: ${copied.err}`);
	await startWorkUnit(runner);
	const mirror = await startMirror(runner, scratch);
	return { runner, source: '/opt/dedalo/master_dedalo', mirror, stop };
}

/**
 * THE WORK ENGINE OF THE ONE-MACHINE HOST. A unix listener pairs with a Dédalo work engine on the
 * same machine, and init takes `engine_group` from its unit (the socket is 0660 with that group):
 * the unit's own group when its account is alone in it — the drill's case — else the account's
 * dedicated `<account>_pubagent`, which init creates. A host without a `dedalo-ts` unit and a draft without `engine_group` is
 * therefore BLOCKED by design (`declaration.fields` + `declaration.work_unit`) — the drill models
 * the one-machine host, so it runs a stand-in engine unit as the work user `dedalo` that owns the
 * source checkout: init discovers it exactly as it discovers a real one (systemctl list-units/show).
 * The legs pass `--no-pair`, so nothing is ever sent to it.
 */
export const WORK_UNIT_FILE = [
	'[Unit]',
	'Description=Dédalo work engine (init drill stand-in: discovery only, never paired)',
	'',
	'[Service]',
	'User=dedalo',
	'Group=dedalo',
	'WorkingDirectory=/opt/dedalo/master_dedalo',
	'ExecStart=/bin/sleep infinity',
	'',
	'[Install]',
	'WantedBy=multi-user.target',
	'',
].join('\n');

async function startWorkUnit(runner: Runner): Promise<void> {
	const done = await runner.sh(
		'cat > /etc/systemd/system/dedalo-ts.service && systemctl daemon-reload && systemctl enable --now dedalo-ts.service',
		{ stdin: WORK_UNIT_FILE },
	);
	if (done.code !== 0) throw new Error(`the stand-in work engine unit: ${done.err}${done.out}`);
}

/** The mirror's command line as a `pkill -f` pattern ([o]: never the `sh -c` that runs the pkill). */
const MIRROR_PROCESS = '[o]penssl s_server -quiet -accept 8443';

/** A local https mirror (openssl s_server -WWW) serving the verified Bun archive; its CA trusted by the target. */
async function startMirror(runner: Runner, scratch: string): Promise<string> {
	const arch = (await runner.sh('uname -m')).out.trim();
	const avx2 = (await runner.sh('grep -qw avx2 /proc/cpuinfo')).code === 0;
	const files = join(scratch, 'mirror');
	await fetchVerifiedBun(assetFor(arch, avx2), files);
	const tar = await spawnText(['tar', '-C', files, '-cf', join(scratch, 'mirror.tar'), '.'], {
		env: TAR_ENV,
	});
	if (tar.code !== 0) throw new Error(`tar the mirror: ${tar.err}`);
	const where = runner.where.startsWith('container ')
		? runner.where.slice('container '.length)
		: null;
	const load =
		where === null
			? await spawnText([
					'sh',
					'-c',
					`install -d /var/tmp/dd_mirror && tar -C /var/tmp/dd_mirror -xf ${q(join(scratch, 'mirror.tar'))}`,
				])
			: await spawnText([
					'sh',
					'-c',
					`docker exec -i ${where} sh -c 'install -d /var/tmp/dd_mirror && tar -C /var/tmp/dd_mirror -xf -' < ${q(join(scratch, 'mirror.tar'))}`,
				]);
	if (load.code !== 0) throw new Error(`load the mirror: ${load.err}`);
	const trust =
		(await runner.sh('test -d /etc/pki/ca-trust/source/anchors')).code === 0
			? 'cp /var/tmp/dd_mirror_ca.pem /etc/pki/ca-trust/source/anchors/dd_mirror.pem && update-ca-trust'
			: 'cp /var/tmp/dd_mirror_ca.pem /usr/local/share/ca-certificates/dd_mirror.crt && update-ca-certificates >/dev/null';
	// A mirror an earlier in-place run left would answer with the OLD certificate: stop it first — in a
	// shell of its own (the script below names the s_server command line, pkill -f would match it).
	await runner.sh(`pkill -f ${q(MIRROR_PROCESS)} || true`);
	const started = await runner.sh(
		[
			'cd /var/tmp',
			"grep -q 'mirror.drill' /etc/hosts || echo '127.0.0.1 mirror.drill' >> /etc/hosts",
			'openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=dd-mirror-ca -keyout dd_mirror_ca.key -out dd_mirror_ca.pem 2>/dev/null',
			'openssl req -newkey rsa:2048 -nodes -subj /CN=mirror.drill -keyout dd_mirror.key -out dd_mirror.csr 2>/dev/null',
			"printf 'subjectAltName=DNS:mirror.drill\\n' > dd_mirror.ext",
			'openssl x509 -req -in dd_mirror.csr -CA dd_mirror_ca.pem -CAkey dd_mirror_ca.key -CAcreateserial -days 2 -extfile dd_mirror.ext -out dd_mirror.pem 2>/dev/null',
			trust,
			'cd /var/tmp/dd_mirror && (setsid openssl s_server -quiet -accept 8443 -cert ../dd_mirror.pem -key ../dd_mirror.key -WWW </dev/null >/dev/null 2>&1 &)',
			'for i in $(seq 1 50); do curl -fsS -o /dev/null https://mirror.drill:8443/bun-v$(ls /var/tmp/dd_mirror | sed -n "s/^bun-v//p" | head -n1)/SHASUMS256.txt && exit 0; sleep 0.2; done; exit 1',
		].join(' && '),
	);
	if (started.code !== 0)
		throw new Error(`the https mirror did not answer: ${started.err}${started.out}`);
	return 'https://mirror.drill:8443';
}

/** The drill cannot run here (exit 2): RED, never a skip. */
export class CannotRun extends Error {}

/**
 * THE IN-PLACE WORLD — the drill runs AS ROOT ON a disposable VM (EL: always; Debian: `--in-place`,
 * a real Debian/Ubuntu VM instead of the container — the only Debian run with a real kernel's
 * AppArmor, systemd PID 1 at boot and a real `/`). Refuses unless DRILL_HOST_MARKER exists (created
 * by hand on the VM, so the drill can never run on a real install) and `hostCheck` accepts the host.
 */
async function inPlaceWorld(
	args: DrillArgs,
	scratch: string,
	hostCheck: (runner: Runner, release: string) => Promise<void>,
): Promise<{ runner: Runner; source: string; mirror: string; stop: () => Promise<void> }> {
	const family = args.family === 'el' ? 'EL' : 'Debian';
	if (process.platform !== 'linux')
		throw new CannotRun(`the in-place ${family} drill runs ON the VM`);
	if (process.getuid?.() !== 0)
		throw new CannotRun(`run the in-place ${family} drill as root on the drill VM`);
	if (!existsSync(DRILL_HOST_MARKER))
		throw new CannotRun(
			`${DRILL_HOST_MARKER} does not exist: this is not a drill VM (create it by hand on a disposable VM only)`,
		);
	const runner = localRunner();
	await hostCheck(runner, readFileSync('/etc/os-release', 'utf8'));
	const local = await stageSource(scratch);
	await runner.sh(
		'useradd --create-home --shell /bin/sh dedalo 2>/dev/null; install -d -o dedalo -m 0755 /opt/dedalo',
	);
	const copied = await runner.sh(
		`rm -rf /opt/dedalo/master_dedalo && cp -a ${q(local)} /opt/dedalo/master_dedalo && chown -R dedalo /opt/dedalo/master_dedalo`,
	);
	if (copied.code !== 0) throw new Error(`stage the source: ${copied.err}`);
	if (args.capture !== null) mkdirSync(args.capture, { recursive: true });
	await startWorkUnit(runner);
	const mirror = await startMirror(runner, scratch);
	// In place, nothing else ends the mirror: a re-run on the same VM starts its own.
	const stop = async (): Promise<void> => {
		await runner.sh(`pkill -f ${q(MIRROR_PROCESS)} || true`);
	};
	return { runner, source: '/opt/dedalo/master_dedalo', mirror, stop };
}

/**
 * What each drill world must run BEFORE the drill, said first by --plan and refused otherwise (exit
 * 2): a MariaDB on this server is init's prerequisite since d9b050e858 (init stops at "needs your
 * action" without it — it installs no server), and the web server the world's legs start from must
 * be running (a fresh RHEL has httpd installed and stopped; the drill starts none). A VM's are the
 * operator's (like the Debian VM's package list); the container's are its IMAGE's (drillDockerfile),
 * and a container without them is refused the same way. Never provisioned silently by the drill.
 */
export type DrillWorld = 'el' | 'debian-vm' | 'debian-container';

export interface Prerequisites {
	/** Where they belong, as the refusal and --plan say it. */
	readonly where: string;
	/** The exact commands that provide them. */
	readonly command: string;
	/** A shell probe printing one line per missing prerequisite (prerequisiteRefusal reads them). */
	readonly probe: string;
}

/** The probe: per package `<package> is not installed`, per service `<service> is not running`. */
function prerequisiteProbe(installed: string, web: string): string {
	return [
		// MariaDB is judged as init judges it — a server RUNNING here — never by a package name: the
		// distribution's mariadb-server and MariaDB.org's MariaDB-server both run one of these units
		`systemctl is-active --quiet mariadb || systemctl is-active --quiet mysqld || systemctl is-active --quiet mysql || echo '${MARIADB_NOT_RUNNING}'`,
		// the web server's package name is fixed on its family
		`${installed} ${web} >/dev/null 2>&1 || echo '${web} is not installed'`,
		`systemctl is-active --quiet ${web} || echo '${web} is not running'`,
	].join('; ');
}

/** The probe's line for a MariaDB that does not run here. */
export const MARIADB_NOT_RUNNING =
	'no MariaDB server is running here (unit mariadb, mysqld or mysql)';

const DEBIAN_PREREQUISITES_COMMAND =
	'apt-get install -y mariadb-server apache2 && systemctl enable --now mariadb apache2';
const DEBIAN_PREREQUISITES_PROBE = prerequisiteProbe('dpkg -s', 'apache2');

export const PREREQUISITES: Readonly<Record<DrillWorld, Prerequisites>> = Object.freeze({
	el: {
		where: 'the EL drill VM',
		command: 'dnf install -y mariadb-server httpd && systemctl enable --now mariadb httpd',
		probe: prerequisiteProbe('rpm -q', 'httpd'),
	},
	// apache2 is the web server the Debian legs start from (the image disables nginx; a leg switches)
	'debian-vm': {
		where: 'the Debian drill VM',
		command: DEBIAN_PREREQUISITES_COMMAND,
		probe: DEBIAN_PREREQUISITES_PROBE,
	},
	'debian-container': {
		where: 'the Debian drill container (its image, drillDockerfile, provides them)',
		command: DEBIAN_PREREQUISITES_COMMAND,
		probe: DEBIAN_PREREQUISITES_PROBE,
	},
});

/** The world a run drives. */
export function drillWorldOf(args: Pick<DrillArgs, 'family' | 'inPlace'>): DrillWorld {
	if (args.family === 'el') return 'el';
	return args.inPlace ? 'debian-vm' : 'debian-container';
}

/** --plan's first line: what the world must run before the drill. */
export function prerequisitesPlanLine(world: DrillWorld): string {
	return `before the drill, in ${PREREQUISITES[world].where} (refused otherwise): ${PREREQUISITES[world].command}`;
}

/** The refusal from the world's probe output, or null when nothing is missing. */
export function prerequisiteRefusal(world: DrillWorld, probeOut: string): string | null {
	const missing = probeOut
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean);
	if (missing.length === 0) return null;
	return `${PREREQUISITES[world].where} is not ready: ${missing.join(', ')} (init stops at "needs your action" without them). As root, first: ${PREREQUISITES[world].command}`;
}

/** Probe the world's prerequisites through its runner; refuse (CannotRun, exit 2) when one is missing. */
export async function refuseWithoutPrerequisites(runner: Runner, world: DrillWorld): Promise<void> {
	const refusal = prerequisiteRefusal(world, (await runner.sh(PREREQUISITES[world].probe)).out);
	if (refusal !== null) throw new CannotRun(refusal);
}

/** The Debian container's host check, once its systemd runs: the prerequisites its image provides. */
export async function containerHostCheck(runner: Runner): Promise<void> {
	await refuseWithoutPrerequisites(runner, 'debian-container');
}

/** The EL VM's host check (inPlaceWorld's hostCheck): enforcing, a supported release, its prerequisites. */
export async function elHostCheck(runner: Runner, release: string): Promise<void> {
	const mode = (await runner.sh('getenforce')).out.trim();
	if (mode !== 'Enforcing')
		throw new CannotRun(`getenforce says '${mode}': the EL drill needs SELinux enforcing`);
	if (
		!/^ID="?(rhel|rocky|almalinux)"?$/m.test(release) ||
		!/^VERSION_ID="?(9|10)(\.\d+)?"?$/m.test(release)
	) {
		throw new CannotRun('the EL drill needs RHEL, Rocky or Alma 9 or 10');
	}
	await refuseWithoutPrerequisites(runner, 'el');
}

function elWorld(
	args: DrillArgs,
	scratch: string,
): Promise<{ runner: Runner; source: string; mirror: string; stop: () => Promise<void> }> {
	return inPlaceWorld(args, scratch, elHostCheck);
}

/** A Debian-family VM: Debian or Ubuntu by its os-release, the packages the container image carries. */
export function debianInPlaceRefusal(release: string): string | null {
	if (!/^ID="?(debian|ubuntu)"?$/m.test(release))
		return 'the in-place Debian drill needs a Debian or Ubuntu VM (os-release ID debian|ubuntu)';
	return null;
}

/** The Debian VM's host check (inPlaceWorld's hostCheck): Debian/Ubuntu, its packages, its prerequisites. */
export async function debianHostCheck(runner: Runner, release: string): Promise<void> {
	const refusal = debianInPlaceRefusal(release);
	if (refusal !== null) throw new CannotRun(refusal);
	const missing = await runner.sh(
		'for b in apache2ctl nginx pkaction sudo script logrotate rsync curl unzip openssl chattr; do command -v $b >/dev/null || echo $b; done; ' +
			'ls /usr/sbin/php-fpm* >/dev/null 2>&1 || echo php-fpm',
	);
	const absent = missing.out.trim();
	if (absent !== '')
		throw new CannotRun(
			`the drill VM lacks ${absent.split('\n').join(', ')} (apt-get install apache2 nginx php-fpm php-cli polkitd sudo logrotate e2fsprogs rsync curl unzip openssl)`,
		);
	await refuseWithoutPrerequisites(runner, 'debian-vm');
}

function debianInPlaceWorld(
	args: DrillArgs,
	scratch: string,
): Promise<{ runner: Runner; source: string; mirror: string; stop: () => Promise<void> }> {
	return inPlaceWorld(args, scratch, debianHostCheck);
}

/* ── main ──────────────────────────────────────────────────────────────────────────── */

export function legsFor(args: DrillArgs): Leg[] {
	return LEGS.filter(
		(leg) =>
			(leg.family === 'both' || leg.family === args.family) && (args.inPlace || !leg.inPlaceOnly),
	);
}

async function writeRecord(ctx: Ctx, passed: string[], skipped: string[]): Promise<void> {
	const required = legsFor(ctx.args)
		.filter((l) => l.required)
		.map((l) => l.name);
	const missing = required.filter((name) => !passed.includes(name) && !skipped.includes(name));
	if (missing.length > 0)
		throw new Error(`--record after a run that did not pass ${missing.join(', ')}`);
	const release = (await ctx.runner.sh('. /etc/os-release; echo "$ID $VERSION_ID"')).out
		.trim()
		.split(' ');
	const os = release[1]?.split('.')[0] === '10' ? 'el10' : 'el9';
	const inputs = await elDrillInputs();
	const sha = (await spawnText(['git', 'rev-parse', 'HEAD'])).out.trim();
	const kernel = (await ctx.runner.sh('uname -r')).out.trim();
	const legInputs = legInputPaths(legsFor(ctx.args));
	const legsInputs = legInputHashes(REPO_ROOT, legInputs);
	const porcelain = await spawnText(['git', 'status', '--porcelain', '--', ...legInputs]);
	if (porcelain.code !== 0) throw new Error(`git status over the leg inputs: ${porcelain.err}`);
	const run: ElDrillRecord = {
		inputs_digest: elDrillInputsDigest(AGENT_DIR, inputs),
		hosts: [
			{
				os,
				id: release[0] ?? '',
				version: release[1] ?? '',
				kernel,
				selinux: 'enforcing',
				sha,
				at: new Date().toISOString(),
				measured: {
					booleans: (ctx.facts.booleans as ElMeasured['booleans']) ?? {},
					supported_directives:
						(ctx.facts.supported_directives as ElMeasured['supported_directives']) ?? {},
					home_traverse_type: (ctx.facts.home_traverse_type as string | null) ?? null,
					home_v2_type: (ctx.facts.home_v2_type as string | null) ?? null,
					system_default_readable: (ctx.facts.system_default_readable as boolean | null) ?? null,
					v1_php_floor: (ctx.facts.v1_php_floor as string | null) ?? null,
					nginx_floor: null,
				},
				legs: passed.sort(),
				skipped: skipped.sort(),
				legs_inputs: legsInputs,
				legs_digest: legsDigest(legsInputs),
				tree_dirty: porcelain.out.trim() !== '',
			},
		],
	};
	if (skipped.some((name) => required.includes(name))) {
		throw new Error(
			`--record refuses a run that skipped a required leg (${skipped.join(', ')}): the ratchet would rest on an unmeasured property`,
		);
	}
	const existing = existsSync(EL_DRILL_RECORD)
		? (JSON.parse(readFileSync(EL_DRILL_RECORD, 'utf8')) as ElDrillRecord)
		: null;
	writeFileSync(EL_DRILL_RECORD, `${JSON.stringify(mergeRecord(existing, run), null, '\t')}\n`);
	console.log(
		`${TAG} recorded ${relative(REPO_ROOT, EL_DRILL_RECORD)} (${os}, inputs ${run.inputs_digest.slice(0, 12)})`,
	);
}

export async function main(argv: readonly string[]): Promise<number> {
	const args = parseDrillArgs(argv);
	if ('error' in args) {
		console.error(`${TAG} ${args.error}`);
		return 2;
	}
	const legs = legsFor(args);
	const unknown = unknownSkips(args.skip, legs);
	if (unknown.length > 0) {
		console.error(
			`${TAG} --skip names no leg of this run: ${unknown.join(', ')} (the legs: bun run scripts/publication_host_init_drill.ts --plan …)`,
		);
		return 2;
	}
	if (args.plan) {
		console.log(prerequisitesPlanLine(drillWorldOf(args)));
		for (const leg of legs)
			console.log(`${leg.name}${leg.required ? '' : ' (optional)'} [${leg.family}] — ${leg.what}`);
		return 0;
	}
	const scratch = mkdtempSync(
		join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'dd-init-drill-'),
	);
	let world: Awaited<ReturnType<typeof debianWorld>> | null = null;
	const passed: string[] = [];
	const failed: string[] = [];
	const skipped = legs.filter((l) => args.skip.includes(l.name)).map((l) => l.name);
	try {
		try {
			world =
				args.family === 'el'
					? await elWorld(args, scratch)
					: args.inPlace
						? await debianInPlaceWorld(args, scratch)
						: await debianWorld(args, scratch);
		} catch (error) {
			if (error instanceof CannotRun) {
				console.error(`${TAG} RED — cannot run here: ${error.message}`);
				return 2;
			}
			throw error;
		}
		const ctx: Ctx = {
			args,
			runner: world.runner,
			scratch,
			source: world.source,
			mirror: world.mirror,
			secrets: {
				dbPassword: `Db-${randomBytes(9).toString('base64url')}`,
				apiWebUserCode: `Code-${randomBytes(9).toString('base64url')}`,
			},
			facts: {},
			...parseTargetStart((await world.runner.sh("date +'%F %T|%x %T'")).out),
		};
		for (const leg of legs) {
			if (skipped.includes(leg.name)) {
				console.log(`${TAG} SKIP ${leg.name} (--skip)`);
				continue;
			}
			const t0 = Date.now();
			try {
				await leg.run(ctx);
				passed.push(leg.name);
				console.log(`${TAG} ok   ${leg.name} (${Math.round((Date.now() - t0) / 1000)} s)`);
			} catch (error) {
				failed.push(leg.name);
				console.log(`${TAG} RED  ${leg.name}: ${(error as Error).message}`);
			}
		}
		if (args.capture !== null) {
			const files = await captureDiscovery(ctx, args.capture);
			console.log(`${TAG} captured ${files} discovery outputs into ${args.capture}`);
		}
		if (failed.length === 0 && args.record) await writeRecord(ctx, passed, skipped);
	} finally {
		await world?.stop();
		rmSync(scratch, { recursive: true, force: true });
	}
	const verdict = drillVerdict({ failed, skipped, legs });
	console.log(
		`${TAG} ${verdict.word} on ${args.family}: ${passed.length} green, ${failed.length} red, ${skipped.length} skipped`,
	);
	return verdict.code;
}

/** The --skip names that match no leg of this run: refused, so a typo is never a silent no-op. */
export function unknownSkips(
	skip: readonly string[],
	legs: readonly Pick<Leg, 'name'>[],
): string[] {
	return skip.filter((name) => !legs.some((leg) => leg.name === name));
}

/**
 * The run's verdict: RED (1) when a leg failed; INCOMPLETE (3) when none failed but a REQUIRED
 * leg was skipped — a property nobody measured is never reported 'OK'; else OK (0).
 */
export function drillVerdict(input: {
	failed: readonly string[];
	skipped: readonly string[];
	legs: readonly Pick<Leg, 'name' | 'required'>[];
}): { code: 0 | 1 | 3; word: string } {
	if (input.failed.length > 0) return { code: 1, word: `RED (${input.failed.join(', ')})` };
	const skippedRequired = input.legs
		.filter((leg) => leg.required && input.skipped.includes(leg.name))
		.map((leg) => leg.name);
	if (skippedRequired.length > 0) {
		return { code: 3, word: `INCOMPLETE (required leg(s) skipped: ${skippedRequired.join(', ')})` };
	}
	return { code: 0, word: 'OK' };
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
