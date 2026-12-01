/**
 * deploy/install.sh's `main` ITSELF, driven in library mode (`set -- --lib; . install.sh`) as root on
 * Linux would run it, by an account that is neither — for gates that measure what a whole run
 * DOES (its outcome), not where a line stands in the file. Seams, each the narrowest that lets main
 * run here; every other judgement runs as shipped:
 *   - refuse_host: stubbed (the one judgement this account cannot pass);
 *   - `stat -c <format>`: this account's files answered as root's (%u/%g 0, %U root), the mode as is
 *     — so root_dir and the draft checks judge a symbolic link, a group/other write bit as shipped;
 *   - flock (where the host has no util-linux one): flock(2) on the inherited descriptor (perl),
 *     so an exclusive lock another process holds is refused as by the real one;
 *   - lock_fd_identity (where there is no /proc): fstat of the inherited fd 9 (perl) — the same fact;
 *   - runuser / setsid (absent on Darwin): present for main's tool census, never called by these runs;
 *   - INIT_BASE: <base>. A leg adds its own (`extra`): shell functions override the commands main
 *     calls although main resets PATH.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

export const INSTALL_SH = join(import.meta.dir, '..', '..', 'deploy', 'install.sh');

/**
 * <word> as install.sh's sh_quote writes it: bare when it is non-empty and holds only
 * [A-Za-z0-9._/=:@+,-], else single-quoted with each ' written '\''. The ONE helper by which the gates
 * build an expected `then re-run:` line, so a checkout path with a shell-unsafe character still
 * compares byte for byte.
 */
export const shQuote = (word: string): string => (/^[A-Za-z0-9._/=:@+,-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`);

/** The `then re-run:` line install.sh prints for <script> <args> run from <cwd> (rerun_text). */
export const rerunLineOf = (cwd: string, script: string, args: readonly string[]): string =>
  `then re-run: cd ${shQuote(cwd)} && sh ${[script, ...args].map(shQuote).join(' ')}`;

/** stat -c (uid→root, %d/%i) and lock_fd_identity where the host lacks them: take_install_lock's recheck, honest on Darwin. */
export const LOCK_IDENTITY_SHIMS = [
  `stat() { if [ "$1" = -c ]; then _sf=$2; _sp=$3; _sm=$(command stat -c %a "$_sp" 2>/dev/null || command stat -f %Lp "$_sp") || return 1; _so=$(command stat -c %u "$_sp" 2>/dev/null || command stat -f %u "$_sp"); _sg=$(command stat -c %g "$_sp" 2>/dev/null || command stat -f %g "$_sp"); _sd=$(command stat -c %d "$_sp" 2>/dev/null || command stat -f %d "$_sp"); _si=$(command stat -c %i "$_sp" 2>/dev/null || command stat -f %i "$_sp"); _sn=$_so; if [ "$_so" = "$(command id -u)" ]; then _so=0; _sg=0; _sn=root; fi; printf '%s\\n' "$_sf" | sed "s/%u/$_so/; s/%g/$_sg/; s/%a/$_sm/; s/%U/$_sn/; s/%d/$_sd/; s/%i/$_si/"; else command stat "$@"; fi; }`,
  // Linux reads the locked file's identity from /proc/self/fd/9 (as shipped); where there is no /proc,
  // the same fact from the same inherited descriptor (perl's fstat).
  `[ -d /proc/self/fd ] || lock_fd_identity() { perl -e 'open(my $h, "<&=", 9) or exit 1; my @s = stat($h) or exit 1; print "$s[0] $s[1]\\n"'; }`,
].join('\n');

/**
 * coreutils `timeout --foreground -k <k> <s> <cmd…>` where the host has none (Darwin; every Linux
 * target has coreutils' own, which then runs): the same contract — the command run as a child, TERM
 * after <s> seconds, KILL <k> seconds later; status 124 when TERM ended it, 137 when KILL did, else
 * the command's own. A shell function (main resets PATH, so a PATH shim would be lost).
 */
export const TIMEOUT_SHIM = `command -v timeout >/dev/null 2>&1 || timeout() { perl -MTime::HiRes=time,sleep -MPOSIX=:sys_wait_h -e 'my $k = 0; while (@ARGV && $ARGV[0] =~ /^-/) { my $o = shift @ARGV; $k = shift @ARGV if $o eq "-k"; } my $s = shift @ARGV; my $pid = fork() // exit 125; if (!$pid) { exec { $ARGV[0] } @ARGV or exit 127; } my $end = time + $s; while (1) { if (waitpid($pid, WNOHANG) == $pid) { exit(WIFSIGNALED($?) ? 128 + WTERMSIG($?) : WEXITSTATUS($?)); } last if time >= $end; sleep 0.05; } kill "TERM", $pid; my $kend = time + $k; while (time < $kend) { exit 124 if waitpid($pid, WNOHANG) == $pid; sleep 0.05; } kill "KILL", $pid; waitpid($pid, 0); exit 137;' -- "$@"; }`;

export const MAIN_SHIMS = [
  TIMEOUT_SHIM,
  'refuse_host() { :; }',
  LOCK_IDENTITY_SHIMS,
  `command -v flock >/dev/null 2>&1 || flock() { perl -MFcntl=:flock -e 'open(my $h, "<&=", $ARGV[1]) or exit 1; flock($h, LOCK_EX|LOCK_NB) ? exit 0 : exit 1' -- "$@"; }`,
  'command -v runuser >/dev/null 2>&1 || runuser() { return 1; }',
  'command -v setsid >/dev/null 2>&1 || setsid() { return 1; }',
].join('\n');

export interface MainRun {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** The argv of a shell running `main <args…>` (for a leg that spawns it itself). */
export const mainArgv = (args: readonly string[], extra = '', shell = 'sh'): string[] => [
  shell,
  '-c',
  `script=$1; shift; set -- --lib "$@"; . "$script"; shift; ${MAIN_SHIMS}\n${extra}\nINIT_BASE=$T_BASE; main "$@"`,
  'sh',
  INSTALL_SH,
  ...args,
];

/** `main <args…>` with INIT_BASE=<base>, the shims, then <extra> (more shell, after sourcing); `cwd`: where it runs (default: this process's). */
export function runMain(base: string, args: readonly string[], extra = '', env: Readonly<Record<string, string>> = {}, timeout = 60000, cwd?: string): MainRun {
  const [command, ...rest] = mainArgv(args, extra) as [string, ...string[]];
  const run = spawnSync(command, rest, {
    encoding: 'utf8',
    ...(cwd === undefined ? {} : { cwd }),
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C', T_BASE: base, ...env },
    timeout,
  });
  return { code: run.status ?? -1, out: run.stdout, err: run.stderr };
}
