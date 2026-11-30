/**
 * C9 #5: `install.sh <instance> … -- --questions` CHANGES NOTHING on the host. It used to create the
 * state dir, the stage (a 168 MB source + Bun copy left under INIT_BASE, Ubuntu 24.04), the install
 * lock, Bun's caches under /root/.bun, and write + have fapolicyd read the guided install's rule file
 * (RHEL 10: fapolicyd restarted) before init — which only withdrew the rule.
 *
 * Measured by OUTCOME: main itself runs (library mode, support/install_sh_main.ts) a whole first run
 * — staged source, offline Bun verified, draft, digest — up to a stand-in init (the staged "Bun"),
 * and a snapshot of the tree under INIT_BASE (every path, type, mode and content), of the fapolicyd
 * rules directory, and of what fapolicyd has READ (the rules it loaded at its last restart: the
 * service's state) is taken before and after. Each is equal: on success, on init's failure, and on a
 * refusal half-way. What the run did in between is checked too (the stand-in init ran, as a child,
 * with a HOME inside the run's own stage) so equality is never vacuous.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scratchDir } from '../../../test/helpers/scratch_dir';
import { sha256Hex } from '../src/provision/init/bun_asset';
import { INSTALL_LOCK_NAME, STAGE_DIR_NAME } from '../src/provision/init/constants';
import { shaTable, zipStore } from './fixtures/bun/zip_store';
import { mainArgv, runMain } from './support/install_sh_main';

const PIN = '9.9.9';
const ASSET = 'bun-linux-x64';
const SCRATCH = scratchDir('dd_install_sh_questions', { realpath: true });
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

let serial = 0;
const fresh = (name: string): string => {
  const dir = join(SCRATCH, `${name}_${serial++}`);
  mkdirSync(dir, { mode: 0o700 });
  return dir;
};

/** Every path under <root> with its type, mode and content (a link: its target) — sorted. */
function snapshot(root: string): string[] {
  if (!existsSync(root)) return ['(absent)'];
  const rows: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const at = rel === '' ? name : `${rel}/${name}`;
      const st = lstatSync(path);
      const mode = (st.mode & 0o7777).toString(8);
      if (st.isSymbolicLink()) rows.push(`L ${at} -> ${readlinkSync(path)}`);
      else if (st.isDirectory()) {
        rows.push(`D ${at} ${mode}`);
        walk(path, at);
      } else rows.push(`F ${at} ${mode} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`);
    }
  };
  walk(root, '');
  return rows;
}

/**
 * One host: INIT_BASE, the fapolicyd rules dir, what fapolicyd has read (LOADED: the rules dir's
 * files at the last restart) and whether fapolicyd runs; a source checkout, an offline Bun archive
 * whose `bun` is the stand-in init, and a draft.
 */
function host(opts: { readonly fapolicyd: boolean; readonly initExit?: number; readonly hang?: boolean }) {
  const root = fresh('host');
  const base = join(root, 'init_base');
  const rules = join(root, 'rules.d');
  const loaded = join(root, 'loaded');
  const log = join(root, 'log');
  mkdirSync(rules);
  writeFileSync(join(rules, '10-languages.rules'), 'deny perm=any all : ftype=text/x-java\n');
  writeFileSync(log, '');
  // The stand-in init: `--version` as Bun answers it; else what a Bun running init leaves (a cache
  // under HOME, a file in its working directory), its HOME, cwd and argv logged — and init's status.
  const bun = `#!/bin/sh
[ "$1" = --version ] && { printf '%s\\n' '${PIN}'; exit 0; }
printf 'init HOME=%s cwd=%s argv=%s\\n' "$HOME" "$(pwd -P)" "$*" >> '${log}'
case "$HOME" in '${root}'/*) mkdir -p "$HOME/.bun/install/cache" && printf 'cache' > "$HOME/.bun/install/cache/x.ts" ;; esac
printf 'census' > ./census.tmp
${opts.hang === true ? "n=0; while [ $n -lt 600 ]; do sleep 0.05; n=$((n+1)); done" : ''}
exit ${opts.initExit ?? 0}
`;
  const zip = zipStore([{ name: `${ASSET}/bun`, data: bun }]);
  const zipPath = join(root, `${ASSET}.zip`);
  writeFileSync(zipPath, zip);
  const source = join(root, 'source');
  mkdirSync(join(source, 'publication', 'host_agent', 'src', 'provision'), { recursive: true });
  mkdirSync(join(source, 'publication', 'server_api', 'v2'), { recursive: true });
  writeFileSync(join(source, '.bun-version'), `${PIN}\n`);
  writeFileSync(join(source, '.bun-sha256'), shaTable(PIN, { [ASSET]: sha256Hex(zip) }));
  writeFileSync(join(source, 'publication', 'host_agent', 'src', 'provision', 'cli.ts'), '// init\n');
  writeFileSync(join(source, 'publication', 'server_api', 'v2', '.env.example'), 'X=1\n');
  const draft = join(root, 'draft.json');
  writeFileSync(draft, '{}\n', { mode: 0o600 });
  chmodSync(draft, 0o600);
  // fapolicyd: running or not; a restart READS the rules dir (LOADED); the staged Bun may read its code
  // once a rule naming its directory was read.
  const extra = [
    'family_of() { echo debian; }',
    'refuse_kernel() { :; }',
    `pick_asset() { echo ${ASSET}; }`,
    'chown() { :; }',
    'closed_dir() { :; }',
    'root_only_dir() { :; }',
    `id() { if [ "$1" = -Z ]; then echo u:r:unconfined_t:s0; else command id "$@"; fi; }`,
    `systemctl() { case "$1" in is-active) ${opts.fapolicyd ? 'return 0' : 'return 3'} ;; try-restart) echo restarted >> '${log}'; for _r in '${rules}'/*; do [ -e "$_r" ] || continue; printf '%s\\n' "\${_r##*/}"; cat "$_r"; done > '${loaded}' ;; esac; }`,
    `fapolicyd_reads() { grep -Fq "allow perm=open dir=$(dirname "$1")/ : all" '${loaded}'; }`,
    `FAPOLICYD_RULES_DIR='${rules}'`,
  ].join('\n');
  const state = (instance: string) => join(base, instance);
  const argsOf = (instance: string, flags: readonly string[]) => [instance, '--source', source, '--offline', zipPath, '--draft', draft, ...flags];
  const run = (instance: string, ...flags: string[]) => runMain(base, argsOf(instance, flags), extra);
  /**
   * The run, detached in a process group of its own (a terminal's foreground group) — under dash
   * where there is one (Debian's /bin/sh): dash, unlike bash, runs no EXIT trap for a signal it
   * does not trap, so it is the shell that shows whether INT is.
   */
  const spawn = (instance: string, ...flags: string[]) =>
    Bun.spawn(mainArgv(argsOf(instance, flags), extra, existsSync('/bin/dash') ? '/bin/dash' : 'sh'), { env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C', T_BASE: base }, stdout: 'pipe', stderr: 'pipe', detached: true });
  /** The host as a snapshot: the tree under INIT_BASE, the rules dir, what fapolicyd read. */
  const seen = () => ({ base: snapshot(base), rules: snapshot(rules), loaded: readFileSync(loaded, 'utf8') });
  const said = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
  /** fapolicyd reads the rules dir as it is now (a restart before the run). */
  const loadNow = () => writeFileSync(loaded, readdirSync(rules).sort().map(name => `${name}\n${readFileSync(join(rules, name), 'utf8')}`).join(''));
  loadNow();
  /**
   * The run on a TERMINAL (Bun's pty), so main asks its confirmation: confirm_terminal stands in to
   * print the question and decline. The screen.
   */
  const onTerminal = async (instance: string, ...flags: string[]): Promise<string> => {
    let screen = '';
    const proc = Bun.spawn(mainArgv(argsOf(instance, flags), `${extra}\nconfirm_terminal() { printf 'QUESTION<%s>\\n' "$1"; return 1; }`), {
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C', T_BASE: base },
      terminal: { cols: 400, rows: 50, data(_terminal, bytes) { screen += new TextDecoder().decode(bytes); } },
    });
    const timer = setTimeout(() => proc.kill('SIGKILL'), 20000);
    expect(await proc.exited).toBe(3); // declined: nothing was run
    clearTimeout(timer);
    proc.terminal?.close();
    return screen.replace(/\r/g, '');
  };
  return { root, base, rules, state, run, spawn, onTerminal, seen, said, loadNow, source };
}

/** The digest main asks for (no terminal): taken from its own refusal — a refusal that, too, must leave nothing. */
function digestOf(h: ReturnType<typeof host>, instance: string): string {
  const before = h.seen();
  const refused = h.run(instance, '--', '--questions');
  expect(refused.code, refused.err).toBe(3);
  const match = /--source-digest ([0-9a-f]{64})/.exec(refused.err);
  expect(match, refused.err).not.toBeNull();
  expect(h.seen()).toEqual(before); // a refusal half-way leaves nothing either
  return (match as RegExpExecArray)[1] as string;
}

describe('install.sh --questions changes nothing on the host (C9 #5)', () => {
  test('a first run on a host where fapolicyd runs: init asked as a child; then INIT_BASE, the rules and what fapolicyd read are as before', () => {
    const h = host({ fapolicyd: true });
    const before = h.seen();
    expect(before.base).toEqual(['(absent)']);
    const digest = digestOf(h, 'museo');
    const run = h.run('museo', '--source-digest', digest, '--', '--questions');
    expect(run.code, run.err).toBe(0);
    // it DID run: the stand-in init with --questions, from the run's own stage, HOME inside it
    const ran = h.said().filter(line => line.startsWith('init '));
    expect(ran).toHaveLength(1);
    const [, home, cwd] = /^init HOME=(\S+) cwd=(\S+) /.exec(ran[0] as string) ?? [];
    expect(cwd).toMatch(new RegExp(`^${h.state('museo')}/questions\\.\\d+$`));
    expect(home).toBe(`${cwd}/home`);
    expect(ran[0]).toContain(' init museo ');
    expect(ran[0]).toContain('--questions');
    // fapolicyd read the rule for the staged Bun, then the rules as they were
    expect(h.said().filter(line => line === 'restarted')).toHaveLength(2);
    expect(run.out).toContain('--questions puts the rules back as they were');
    expect(run.err).toContain('fapolicyd has read its rules again');
    expect(h.seen()).toEqual(before);
  });

  test("an instance with a state already (an earlier run's stage, lock, kept answers): every file as it was, the earlier stage untouched", () => {
    const h = host({ fapolicyd: false });
    const state = h.state('museo');
    mkdirSync(join(state, STAGE_DIR_NAME, 'source'), { recursive: true, mode: 0o700 });
    chmodSync(h.base, 0o700);
    chmodSync(state, 0o700);
    writeFileSync(join(state, STAGE_DIR_NAME, 'source', 'kept.ts'), 'an earlier run staged this\n');
    writeFileSync(join(state, INSTALL_LOCK_NAME), '');
    writeFileSync(join(state, 'answers_pending.json'), '{"v":1}\n', { mode: 0o600 });
    const before = h.seen();
    const digest = digestOf(h, 'museo');
    const run = h.run('museo', '--source-digest', digest, '--', '--questions');
    expect(run.code, run.err).toBe(0);
    expect(h.said().filter(line => line.startsWith('init '))).toHaveLength(1);
    expect(h.said()).not.toContain('restarted'); // fapolicyd not running: never restarted
    expect(h.seen()).toEqual(before);
  });

  test("a rule file a dead run left: put back byte for byte, and fapolicyd reads the rules as they were", () => {
    const h = host({ fapolicyd: true });
    const left = join(h.rules, '40-dedalo-pubhost-init-museo.rules');
    writeFileSync(left, '# dedalo-fapolicyd-rules: pubhost-init-museo\nallow perm=execute all : dir=/elsewhere/\n');
    h.loadNow(); // the dead run had fapolicyd read it
    const before = h.seen();
    const digest = digestOf(h, 'museo');
    const run = h.run('museo', '--source-digest', digest, '--', '--questions');
    expect(run.code, run.err).toBe(0);
    expect(h.said().filter(line => line.startsWith('init '))).toHaveLength(1);
    expect(h.seen()).toEqual(before);
  });

  test("init fails: its status kept, everything undone all the same", () => {
    const h = host({ fapolicyd: true, initExit: 4 });
    const before = h.seen();
    const digest = digestOf(h, 'museo');
    const run = h.run('museo', '--source-digest', digest, '--', '--questions');
    expect(run.code).toBe(4);
    expect(h.said().filter(line => line.startsWith('init '))).toHaveLength(1);
    expect(h.seen()).toEqual(before);
  });

  test('Ctrl-C while init lists the questions: the run ends 130, everything undone', async () => {
    const h = host({ fapolicyd: true, hang: true });
    const before = h.seen();
    const digest = digestOf(h, 'museo');
    const child = h.spawn('museo', '--source-digest', digest, '--', '--questions');
    const kill = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // ESRCH: the group is gone
      }
    };
    try {
      const until = Date.now() + 15000;
      while (!h.said().some(line => line.startsWith('init ')) && Date.now() < until) await Bun.sleep(20);
      expect(h.said().filter(line => line.startsWith('init '))).toHaveLength(1);
      process.kill(-child.pid, 'SIGINT'); // the terminal's Ctrl-C: the foreground process group
      const timer = setTimeout(kill, 10000);
      expect(await child.exited).toBe(130);
      clearTimeout(timer);
      expect(h.seen()).toEqual(before);
    } finally {
      kill();
    }
  }, 30000);

  // C9 #7: --questions still asks before it runs the code as root (the real risk), and says what it does.
  test('on a terminal the source is confirmed all the same; under --questions the question says it only lists, changing nothing', async () => {
    const h = host({ fapolicyd: false });
    const before = h.seen();
    const asked = (screen: string) => /QUESTION<([^>]*)>/.exec(screen)?.[1];
    const listing = await h.onTerminal('museo', '--', '--questions');
    expect(asked(listing)).toMatch(new RegExp(`^Code from ${h.source} \\(digest [0-9a-f]{64}\\) will run as root to list the questions; it changes nothing on this host \\(what it stages is removed when it ends\\)\\. Continue\\? \\[y/N\\] $`));
    expect(listing).toContain('declined: nothing was run');
    expect(h.seen()).toEqual(before);
    const installing = await h.onTerminal('museo', '--', '--dry-run');
    expect(asked(installing)).toMatch(new RegExp(`^Code from ${h.source} \\(digest [0-9a-f]{64}\\) will run as root\\. Continue\\? \\[y/N\\] $`));
  }, 60000);

  test('without --questions the run still installs: the stage stays for init, init is handed the shell (exec)', () => {
    const h = host({ fapolicyd: false });
    const digest = digestOf(h, 'museo');
    const run = h.run('museo', '--source-digest', digest, '--', '--dry-run');
    expect(run.code, run.err).toBe(0);
    const [line] = h.said().filter(each => each.startsWith('init '));
    expect(line).toContain(`HOME=/root cwd=${h.state('museo')}/${STAGE_DIR_NAME} `);
    expect(existsSync(join(h.state('museo'), STAGE_DIR_NAME, 'census.tmp'))).toBe(true);
  });
});
