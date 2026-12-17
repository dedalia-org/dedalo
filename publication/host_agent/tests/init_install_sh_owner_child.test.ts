/**
 * RCY-260 (the RCX-088 class in the publication host's installer): root's deploy/install.sh asks
 * git about a `--source` checkout AS ITS OWNER — and the owner writes that checkout's `.git/config`.
 * Its children must never run in root's session: no controlling terminal (no reading what the
 * operator types, no writing past the screen, no TIOCSTI), no fsmonitor/hook of the owner's, and no
 * byte of what they print reaches root's terminal unsanitized.
 *
 * Measured by OUTCOME under a REAL pseudo-terminal (`script`): a checkout whose config plants
 * `core.fsmonitor` (must never run) and a clean filter (runs as the owner — allowed — and records
 * whether it can open /dev/tty). The control runs the same git plainly under the same pty and the
 * filter DOES reach the terminal, so the leg is never vacuous. `setsid` and `runuser` are the real
 * util-linux ones where they exist except that runuser, unprivileged here, is a stand-in that only
 * drops `-u <owner> --` (it cannot change uid as a non-root account); Darwin has no setsid, so a
 * perl stand-in with the same contract (fork, setsid(2), exec, wait) takes its place.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scratchDir } from '../../../test/helpers/scratch_dir';
import { INSTALL_SH } from './support/install_sh_main';

const SCRATCH = scratchDir('dd_install_sh_owner_child', { realpath: true });
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));
const DARWIN = process.platform === 'darwin';
let serial = 0;

/** The stand-ins on PATH (programs: setsid execs runuser by name). */
function standIns(root: string, runuserBody?: string): string {
	const bin = join(root, 'bin');
	mkdirSync(bin, { recursive: true });
	writeFileSync(
		join(bin, 'runuser'),
		runuserBody ?? '#!/bin/sh\n[ "$1" = -u ] && [ "$3" = -- ] || exit 9\nshift 3\nexec "$@"\n',
		{ mode: 0o755 },
	);
	if (DARWIN || !existsSync('/usr/bin/setsid')) {
		writeFileSync(
			join(bin, 'setsid'),
			'#!/usr/bin/perl\nuse POSIX ();\nshift @ARGV if @ARGV && $ARGV[0] eq "--wait";\nmy $pid = fork() // exit 1;\nif (!$pid) { POSIX::setsid(); exec { $ARGV[0] } @ARGV or exit 127; }\nwaitpid($pid, 0);\nexit($? >> 8);\n',
			{ mode: 0o755 },
		);
	}
	return bin;
}

/** A checkout whose owner planted an fsmonitor and a clean filter in its own git config. */
function plantedCheckout(): { repo: string; marker: string } {
	const root = join(SCRATCH, `case${serial++}`);
	const repo = join(root, 'source');
	const marker = join(root, 'marker');
	mkdirSync(repo, { recursive: true });
	const git = (...args: string[]) => {
		const run = spawnSync('git', ['-C', repo, ...args], {
			encoding: 'utf8',
			env: { PATH: '/usr/bin:/bin', HOME: root },
		});
		if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
	};
	git('init', '-q');
	git('config', 'user.email', 'drill@example.invalid');
	git('config', 'user.name', 'drill');
	writeFileSync(join(repo, 'file.txt'), 'content\n');
	git('add', 'file.txt');
	git('commit', '-qm', 'one');
	const fsmonitor = join(root, 'fsmonitor.sh');
	writeFileSync(fsmonitor, `#!/bin/sh\necho 'fsmonitor ran' >> '${marker}'\nexit 1\n`, {
		mode: 0o755,
	});
	const filter = join(root, 'clean.sh');
	writeFileSync(
		filter,
		// The filter also records the first line of every REGULAR file it holds open above stderr
		// (RCZ-169): 3-9, all a POSIX sh can name. git's own pipes (macOS git hands its filter one)
		// are not files and are never read, so a held caller file is told apart by its content.
		`#!/bin/sh\nif sh -c ': </dev/tty' 2>/dev/null; then echo 'filter tty=yes' >> '${marker}'; else echo 'filter tty=no' >> '${marker}'; fi\nfor n in 3 4 5 6 7 8 9; do if (: <&"$n") 2>/dev/null && [ -f "/dev/fd/$n" ]; then echo "filter fd $n holds: $(head -n 1 "/dev/fd/$n")" >> '${marker}'; fi; done\ncat\n`,
		{ mode: 0o755 },
	);
	git('config', 'core.fsmonitor', fsmonitor);
	git('config', 'filter.evil.clean', filter);
	writeFileSync(join(repo, '.gitattributes'), '* filter=evil\n');
	const later = new Date(Date.now() + 5000);
	utimesSync(join(repo, 'file.txt'), later, later); // stat-dirty: status re-hashes it through the filter
	return { repo, marker };
}

/** <command> as a shell runs it under a real pseudo-terminal; its output. */
function underPty(command: string, path: string): string {
	const argv = DARWIN
		? ['script', '-q', '/dev/null', 'sh', '-c', command]
		: ['script', '-qec', `sh -c '${command.replace(/'/g, `'\\''`)}'`, '/dev/null'];
	const run = spawnSync(argv[0] as string, argv.slice(1), {
		encoding: 'utf8',
		env: { PATH: path, LC_ALL: 'C', HOME: SCRATCH },
		timeout: 30000,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	return `${run.stdout}${run.stderr}`;
}

const libCall = (args: string) => `set -- --lib; . '${INSTALL_SH}'; source_git_line ${args}`;

describe("install.sh: the source owner's git children run outside root's session (RCY-260)", () => {
	test("control: under the same pty a plain `git status` runs the owner's fsmonitor and its filter reaches the terminal", () => {
		const { repo, marker } = plantedCheckout();
		underPty(`git -C '${repo}' status --porcelain >/dev/null 2>&1`, '/usr/bin:/bin');
		const seen = readFileSync(marker, 'utf8');
		expect(seen).toContain('fsmonitor ran');
		expect(seen).toContain('filter tty=yes');
	});

	test('through the door: no fsmonitor, the filter finds no terminal, the line is printed', () => {
		const { repo, marker } = plantedCheckout();
		const bin = standIns(join(SCRATCH, `bin${serial++}`));
		const out = underPty(libCall(`"$(id -un)" '${repo}'`), `${bin}:/usr/bin:/bin`);
		const seen = existsSync(marker) ? readFileSync(marker, 'utf8') : '';
		expect(seen).not.toContain('fsmonitor ran');
		expect(seen).toContain('filter tty=no'); // the owner's code ran — outside root's session
		expect(seen).not.toContain('filter tty=yes');
		expect(out).toMatch(
			new RegExp(`source ${repo}: git [0-9a-f]{40}, 1 uncommitted change\\(s\\)`),
		);
	});

	// RCZ-169: root holds the instance lock on fd 9 (take_install_lock's `exec 9<`) while main asks
	// for the line; the account's code must not get it (flock(LOCK_UN) on the shared open file
	// description releases root's lock), nor any other descriptor of root's above stderr (fd 5 here).
	// The control holds the same descriptors around a plain git: the filter DOES inherit them, so
	// the leg is not vacuous.
	const heldFiles = (): { lock: string; other: string; open: string } => {
		const lock = join(SCRATCH, `lock${serial++}`);
		const other = join(SCRATCH, `other${serial++}`);
		writeFileSync(lock, 'ROOT-INSTALL-LOCK\n');
		writeFileSync(other, 'ROOT-OTHER-FD\n');
		return { lock, other, open: `exec 9<'${lock}' 5<'${other}';` };
	};

	test("control: a plain git child's filter inherits the caller's fd 9 (the lock) and fd 5", () => {
		const { repo, marker } = plantedCheckout();
		const { open } = heldFiles();
		underPty(`${open} git -C '${repo}' status --porcelain >/dev/null 2>&1`, '/usr/bin:/bin');
		const seen = readFileSync(marker, 'utf8');
		expect(seen).toContain('filter fd 9 holds: ROOT-INSTALL-LOCK');
		expect(seen).toContain('filter fd 5 holds: ROOT-OTHER-FD');
	});

	test("through the door: the owner's code holds no descriptor of root's — the lock's fd 9 above all", () => {
		const { repo, marker } = plantedCheckout();
		const { open } = heldFiles();
		const bin = standIns(join(SCRATCH, `bin${serial++}`));
		const out = underPty(`${open} ${libCall(`"$(id -un)" '${repo}'`)}`, `${bin}:/usr/bin:/bin`);
		const seen = readFileSync(marker, 'utf8');
		expect(seen).toContain('filter tty=no'); // the filter ran: the leg is not vacuous
		expect(seen).not.toContain('ROOT-INSTALL-LOCK');
		expect(seen).not.toContain('ROOT-OTHER-FD');
		expect(out).toMatch(
			new RegExp(`source ${repo}: git [0-9a-f]{40}, 1 uncommitted change\\(s\\)`),
		);
	});

	test('whatever the owner\'s side prints, root\'s terminal gets a HEAD of hex digits or "unknown", a count of digits or "?"', () => {
		const { repo } = plantedCheckout();
		const bin = standIns(
			join(SCRATCH, `bin${serial++}`),
			"#!/bin/sh\nprintf '\\033]52;c;ZXZpbA==\\007\\033[2J fake\\n'\n",
		);
		const out = underPty(libCall(`"$(id -un)" '${repo}'`), `${bin}:/usr/bin:/bin`);
		expect(out).toContain(`source ${repo}: git unknown, 1 uncommitted change(s)`);
		expect(out).not.toContain('\u001b');
		expect(out).not.toContain('\u0007');
	});

	test('no .git: no git child, no line', () => {
		const dir = join(SCRATCH, `plain${serial++}`);
		mkdirSync(dir, { recursive: true });
		const bin = standIns(
			join(SCRATCH, `bin${serial++}`),
			'#!/bin/sh\necho ran >> /dev/stderr\nexit 1\n',
		);
		const out = underPty(libCall(`"$(id -un)" '${dir}'`), `${bin}:/usr/bin:/bin`);
		expect(out).not.toContain('source ');
	});
});

/**
 * THE ONE-DOOR CENSUS (review of 3b21825d40, S2 #4 / S3 #6): the legs above exercise the door; this
 * holds that nothing goes AROUND it. Over install.sh's code (full-line comments and quoted strings
 * removed — a `die '… sudo …'` hint runs nothing): every account switch (runuser, su, setpriv,
 * setuidgid, sudo, doas, pkexec, chroot --userspec) sits inside as_source_owner's body, and every
 * `git` inside source_git_line's — a root-run git on the owner's checkout runs the owner's
 * fsmonitor AS ROOT. And main asks for the line through source_git_line.
 */
const SWITCH = /(^|[^\w$-])(runuser|su|setpriv|setuidgid|sudo|doas|pkexec)(?![\w-])|--userspec/;
const GIT = /(^|[^\w$./-])git(?![\w./-])/;

function codeLines(script: string): { line: number; code: string }[] {
	return script.split('\n').flatMap((raw, index) => {
		if (/^\s*#/.test(raw)) return [];
		const code = raw.replace(/'[^']*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""');
		return [{ line: index + 1, code }];
	});
}

function bodyOf(script: string, name: string): { from: number; to: number } {
	const lines = script.split('\n');
	const from = lines.findIndex((l) => l.startsWith(`${name}() {`));
	if (from < 0) throw new Error(`install.sh: no function ${name}`);
	const to = lines.findIndex((l, i) => i > from && l === '}');
	return { from: from + 1, to: to + 1 };
}

function censusViolations(script: string): string[] {
	const door = bodyOf(script, 'as_source_owner');
	const gitLine = bodyOf(script, 'source_git_line');
	const inside = (n: number, f: { from: number; to: number }): boolean => n > f.from && n < f.to;
	const out: string[] = [];
	for (const { line, code } of codeLines(script)) {
		if (SWITCH.test(code) && !inside(line, door))
			out.push(`${line}: account switch outside as_source_owner: ${code.trim()}`);
		if (GIT.test(code) && !inside(line, gitLine))
			out.push(`${line}: git outside source_git_line: ${code.trim()}`);
	}
	return out;
}

describe('install.sh: every child as another account goes through the one door (census)', () => {
	const script = readFileSync(INSTALL_SH, 'utf8');

	test('install.sh: no account switch and no git outside their doors; main uses source_git_line; the door is reached', () => {
		expect(censusViolations(script)).toEqual([]);
		const door = bodyOf(script, 'as_source_owner');
		const switches = codeLines(script).filter(
			({ line, code }) => line > door.from && line < door.to && SWITCH.test(code),
		);
		expect(switches.length).toBe(1); // floor: the walk sees the door's own runuser
		const main = bodyOf(script, 'main');
		const calls = codeLines(script).filter(
			({ line, code }) => line > main.from && line < main.to && /\bsource_git_line\b/.test(code),
		);
		expect(calls.length).toBeGreaterThan(0);
	});

	test('planted violations are named (positive controls)', () => {
		const plant = (line: string): string => script.replace(/^main\(\) \{$/m, `main() {\n${line}`);
		expect(
			censusViolations(plant('  runuser -u "$_owner" -- git -C "$SOURCE" rev-parse HEAD')),
		).toHaveLength(2); // the switch AND the git
		expect(censusViolations(plant('  su -s /bin/sh "$_owner" -c true'))).toHaveLength(1);
		expect(censusViolations(plant('  _head=$(git -C "$SOURCE" rev-parse HEAD)'))).toHaveLength(1);
		expect(censusViolations(plant("  die 'run as root (sudo sh install.sh)'"))).toEqual([]);
		expect(censusViolations(plant('  [ -d "$SOURCE/.git" ] || true'))).toEqual([]);
	});
});
