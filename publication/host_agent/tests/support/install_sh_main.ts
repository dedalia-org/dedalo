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
 *   - runuser / setsid (absent on Darwin): present for main's tool census, never called by these runs;
 *   - INIT_BASE: <base>. A leg adds its own (`extra`): shell functions override the commands main
 *     calls although main resets PATH.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

export const INSTALL_SH = join(import.meta.dir, '..', '..', 'deploy', 'install.sh');

export const MAIN_SHIMS = [
  'refuse_host() { :; }',
  `stat() { if [ "$1" = -c ]; then _sf=$2; _sp=$3; _sm=$(command stat -c %a "$_sp" 2>/dev/null || command stat -f %Lp "$_sp") || return 1; _so=$(command stat -c %u "$_sp" 2>/dev/null || command stat -f %u "$_sp"); _sg=$(command stat -c %g "$_sp" 2>/dev/null || command stat -f %g "$_sp"); _sn=$_so; if [ "$_so" = "$(command id -u)" ]; then _so=0; _sg=0; _sn=root; fi; printf '%s\\n' "$_sf" | sed "s/%u/$_so/; s/%g/$_sg/; s/%a/$_sm/; s/%U/$_sn/"; else command stat "$@"; fi; }`,
  `command -v flock >/dev/null 2>&1 || flock() { perl -MFcntl=:flock -e 'open(my $h, ">>&=", $ARGV[1]) or exit 1; flock($h, LOCK_EX|LOCK_NB) ? exit 0 : exit 1' -- "$@"; }`,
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

/** `main <args…>` with INIT_BASE=<base>, the shims, then <extra> (more shell, after sourcing). */
export function runMain(base: string, args: readonly string[], extra = '', env: Readonly<Record<string, string>> = {}): MainRun {
  const [command, ...rest] = mainArgv(args, extra) as [string, ...string[]];
  const run = spawnSync(command, rest, {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C', T_BASE: base, ...env },
    timeout: 60000,
  });
  return { code: run.status ?? -1, out: run.stdout, err: run.stderr };
}
