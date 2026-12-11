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
		const run = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: root } });
		if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
	};
	git('init', '-q');
	git('config', 'user.email', 'drill@example.invalid');
	git('config', 'user.name', 'drill');
	writeFileSync(join(repo, 'file.txt'), 'content\n');
	git('add', 'file.txt');
	git('commit', '-qm', 'one');
	const fsmonitor = join(root, 'fsmonitor.sh');
	writeFileSync(fsmonitor, `#!/bin/sh\necho 'fsmonitor ran' >> '${marker}'\nexit 1\n`, { mode: 0o755 });
	const filter = join(root, 'clean.sh');
	writeFileSync(
		filter,
		`#!/bin/sh\nif sh -c ': </dev/tty' 2>/dev/null; then echo 'filter tty=yes' >> '${marker}'; else echo 'filter tty=no' >> '${marker}'; fi\ncat\n`,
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
	const argv = DARWIN ? ['script', '-q', '/dev/null', 'sh', '-c', command] : ['script', '-qec', `sh -c '${command.replace(/'/g, `'\\''`)}'`, '/dev/null'];
	const run = spawnSync(argv[0] as string, argv.slice(1), {
		encoding: 'utf8',
		env: { PATH: path, LC_ALL: 'C', HOME: SCRATCH },
		timeout: 30000,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	return `${run.stdout}${run.stderr}`;
}

const libCall = (args: string) => `set -- --lib; . '${INSTALL_SH}'; source_git_line ${args}`;

describe('install.sh: the source owner\'s git children run outside root\'s session (RCY-260)', () => {
	test('control: under the same pty a plain `git status` runs the owner\'s fsmonitor and its filter reaches the terminal', () => {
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
		expect(out).toMatch(new RegExp(`source ${repo}: git [0-9a-f]{40}, 1 uncommitted change\\(s\\)`));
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
		const bin = standIns(join(SCRATCH, `bin${serial++}`), '#!/bin/sh\necho ran >> /dev/stderr\nexit 1\n');
		const out = underPty(libCall(`"$(id -un)" '${dir}'`), `${bin}:/usr/bin:/bin`);
		expect(out).not.toContain('source ');
	});
});
