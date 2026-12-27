/**
 * THE TRAMPOLINE, deploy/install.sh (spec §1.1, §1.3, §9 "Trampoline").
 *
 * - `sh -n`, and shellcheck: RED on Linux when shellcheck is missing (CI must have it),
 *   skipped with its reason on Darwin only.
 * - its constants are parsed and held EQUAL to the TS ones (BUN_ASSETS, INIT_BASE,
 *   SOURCE_MANIFEST, the hand-over flags, the table header grammar, the instance grammar);
 * - the library (`set -- --lib; . install.sh`, POSIX/BSD tools only) is driven for real:
 *   verify_bun over in-test fake Bun archives (a mutated byte, a table/sums disagreement, a
 *   header pin mismatch, a missing signed-by line, exit 126, a wrong --version — each exit 3
 *   with the stage removed); check_tree (an escaping link, an absolute link, a dangling link,
 *   a FIFO — each exit 3); tree_digest equal to the §1.3 algorithm computed here in TS;
 *   family_of on Debian/Ubuntu/EL os-release fixtures, never sourcing the file; refuse_host;
 *   pick_asset;
 * - main itself, as this non-root user, exits 3.
 *
 * The shipped file has no test bypass: library mode only defines functions.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { scratchDir } from '../../../test/helpers/scratch_dir';
import { INIT_HANDOVER_NAME, INIT_RULE_KEPT_NAME } from '../src/provision/cli';
import { BUN_ASSETS, FAPOLICYD_PROBE_TIMEOUT_MS } from '../src/provision/exec_contract';
import { installerFapolicydRules } from '../src/provision/fapolicyd_instance';
import { FAPOLICYD_RULES_DIR, FAPOLICYD_RULES_PREFIX, judgeClosedRuntimeDir, renderFapolicydRules } from '../src/provision/fapolicyd_rules';
import { RERUN_PATH_PATTERN } from '../src/provision/init/act';
import type { PendingAnswers } from '../src/provision/init/answers_pending';
import { PENDING_ANSWERS_NAME, parsePending, pendingRunTimes, VALUE_LABELS, writePending } from '../src/provision/init/answers_pending';
import { INIT_FLAGS } from '../src/provision/init/args';
import { BUN_RELEASE_BASE, SHA_TABLE_PIN_LINE, SHA_TABLE_SIGNED_BY_LINE, sha256Hex } from '../src/provision/init/bun_asset';
import {
  BUN_HANDOVER_FLAGS,
  EMPTY_BUNFIG_NAME,
  INIT_FLAGS_HANDOVER,
  INSTALL_LOCK_NAME,
  INSTALL_SH_TRAILER,
  INVOCATION_NAME,
  installScriptWhole,
  KEPT_DIR_NAME,
  KEPT_INSTALL_NAME,
  QUESTIONS_STAGE_PREFIX,
  RERUN_ARGS_NAME,
  SOURCE_MANIFEST,
  STAGE_DIR_NAME,
} from '../src/provision/init/constants';
import { OS_SUPPORT } from '../src/provision/init/parse/os';
import { parseRerunLine, withoutDecide } from '../src/provision/init/rerun_args';
import { invocationLine } from '../src/provision/init/run';
import { BUN_KERNEL_FLOOR, DEFAULT_PATHS, fapolicydRulesName, INSTANCE_PATTERN, initFapolicydRulesName } from '../src/provision/layout';
import { INIT_BASE } from '../src/provision/lock';
import { fakeBunZip, shaTable } from './fixtures/bun/zip_store';
import { LOCK_IDENTITY_SHIMS, mainArgv, runMain, shQuote, TIMEOUT_SHIM } from './support/install_sh_main';
import { abortForgotLine, abortNothingLine, INSTALL_SH_SPEAKER } from './support/kept_answers_words';

const INSTALL_SH = join(import.meta.dir, '..', 'deploy', 'install.sh');
const OS_RELEASE = join(import.meta.dir, 'fixtures', 'bun', 'os-release');
/**
 * OUTSIDE the checkout on purpose: this gate plants FIFOs and dangling links, which a
 * repo-walking gate running in parallel must never meet (a FIFO blocks a reader).
 */
const SCRATCH = scratchDir('dd_p5_install_sh', { realpath: true });
const TEXT = readFileSync(INSTALL_SH, 'utf8');
const LINUX = process.platform === 'linux';

/** Runs `<fn> <args…>` with the file sourced in library mode. */
function lib(fn: string, ...args: string[]): { code: number; out: string; err: string } {
  const run = spawnSync('sh', ['-c', 'script=$0; set -- --lib "$@"; . "$script"; shift; "$@"', INSTALL_SH, fn, ...args], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' },
  });
  return { code: run.status ?? -1, out: run.stdout, err: run.stderr };
}

/** A top-level `NAME=value` / `NAME='value'` assignment of the sh file. */
function shConst(name: string): string {
  const match = new RegExp(`^${name}=(?:'([^']*)'|(\\S+))$`, 'm').exec(TEXT);
  if (match === null) throw new Error(`install.sh has no ${name}=`);
  return match[1] ?? match[2] ?? '';
}

/*
 * Review finding 6: sh runs a script as it reads it, so a copy cut short — root's kept install.sh
 * after a crash mid-write, a truncated transfer — would half-run, or end at exit 0 having done nothing.
 * The file's first lines refuse it (exit 3) unless its last line is INSTALL_SH_TRAILER; init judges
 * the kept copy by the same line (installScriptWhole). Measured on REAL copies run as files.
 */
describe('install.sh refuses a copy of itself cut short (finding 6)', () => {
  test('the trailer is the last line and the only line of its kind; init reads it the same way', () => {
    const lines = TEXT.split('\n');
    expect(lines.at(-1)).toBe('');
    expect(lines.at(-2)).toBe(INSTALL_SH_TRAILER);
    expect(lines.filter(line => line === INSTALL_SH_TRAILER)).toHaveLength(1);
    expect(installScriptWhole(TEXT)).toBe(true);
    expect(installScriptWhole(TEXT.slice(0, -1))).toBe(true);
    expect(installScriptWhole(TEXT.slice(0, -2))).toBe(false);
    expect(installScriptWhole('')).toBe(false);
    expect(installScriptWhole(TEXT.slice(0, TEXT.length >> 1))).toBe(false);
  });

  const cutRun = (text: string, verb: string) => {
    const dir = join(SCRATCH, `cut_${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    const copy = join(dir, 'install.sh');
    writeFileSync(copy, text);
    const run = spawnSync('sh', [copy, 'museo', verb], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
    rmSync(dir, { recursive: true, force: true });
    return { code: run.status ?? -1, err: run.stderr, out: run.stdout, copy };
  };

  // Cut between two functions: before the guard, sh read the definitions and ended at exit 0, silent.
  const lines = TEXT.split('\n');
  const betweenFunctions = lines.slice(0, lines.indexOf('keep_verb() {') - 1).join('\n') + '\n';
  for (const [name, text] of [
    ['cut between two functions', betweenFunctions],
    ['only the trailer lost (main would have run)', TEXT.slice(0, TEXT.lastIndexOf(INSTALL_SH_TRAILER))],
    ['the trailer itself cut', TEXT.slice(0, -5)],
  ] as const) {
    for (const verb of ['apply', 'check', '--keep']) {
      test(`${name}: \`${verb}\` refused before anything ran (exit 3)`, () => {
        const run = cutRun(text, verb);
        expect(run.out).toBe('');
        expect(run.err).toBe(
          `install.sh: ${run.copy} does not end with its last line (${INSTALL_SH_TRAILER}): a copy cut short, refused before anything ran — replace it (sh <agent_dir>/deploy/install.sh <instance> --keep, or a run with --source/--kit)\n`,
        );
        expect(run.code).toBe(3);
      });
    }
  }

  test('control: the whole file passes the guard (main runs and refuses this host instead)', () => {
    const run = cutRun(TEXT, 'apply');
    expect(run.err).not.toContain('a copy cut short');
    expect(run.code).toBe(3);
  });
});

describe('install.sh syntax', () => {
  test('sh -n', () => {
    expect(spawnSync('sh', ['-n', INSTALL_SH]).status).toBe(0);
  });

  const shellcheck = Bun.which('shellcheck');
  if (shellcheck === null && !LINUX) {
    test.skip('shellcheck — not installed on this Darwin machine (required, and RED, on Linux CI)', () => {});
  } else {
    // An explicit bound, not bun's 5 s default: shellcheck parses the whole
    // ~1.8k-line script (1.0 s single-core in the CI image) and its cost grows
    // with the file; on a loaded hosted runner it took 5.06 s and the DEFAULT
    // timed out (GitHub ci hermetic, 7b60a0eb31). 60 s still catches a hang.
    test('shellcheck -s sh is clean', () => {
      expect(shellcheck, 'shellcheck is required on Linux (apt install shellcheck)').not.toBeNull();
      const run = spawnSync(shellcheck as string, ['-s', 'sh', INSTALL_SH], { encoding: 'utf8' });
      expect(run.stdout + run.stderr).toBe('');
      expect(run.status).toBe(0);
    }, 60_000);
  }
});

describe('install.sh constants equal the TS ones', () => {
  test('INIT_BASE, BUN_ASSETS, the release base', () => {
    expect(shConst('INIT_BASE')).toBe(INIT_BASE);
    expect(shConst('BUN_ASSETS').split(' ')).toEqual([...BUN_ASSETS]);
    expect(shConst('BUN_RELEASE_BASE')).toBe(BUN_RELEASE_BASE);
  });

  test('SOURCE_MANIFEST (order, kinds) and its excludes', () => {
    expect(shConst('SOURCE_MANIFEST').split(' ')).toEqual(SOURCE_MANIFEST.map(e => `${e.path}:${e.kind}`));
    const excludes = SOURCE_MANIFEST.flatMap(e => e.exclude);
    expect(shConst('SOURCE_EXCLUDES').split(' ')).toEqual(excludes);
    // the sh copy skips an exclude only as a DIRECT child of its tree
    for (const entry of SOURCE_MANIFEST) for (const ex of entry.exclude) expect(ex.slice(entry.path.length + 1)).not.toContain('/');
  });

  test('the hand-over: flags, Bun flags, stage names', () => {
    expect(shConst('QUESTIONS_STAGE_PREFIX')).toBe(QUESTIONS_STAGE_PREFIX);
    expect(shConst('HANDOVER_FLAGS').split(' ')).toEqual([...INIT_FLAGS_HANDOVER]);
    for (const flag of INIT_FLAGS_HANDOVER) expect(INIT_FLAGS.map(f => f.flag)).toContain(flag);
    expect(shConst('BUN_HANDOVER_FLAGS').split(' ')).toEqual([...BUN_HANDOVER_FLAGS]);
    expect(shConst('EMPTY_BUNFIG_NAME')).toBe(EMPTY_BUNFIG_NAME);
    expect(shConst('INIT_HANDOVER_NAME')).toBe(INIT_HANDOVER_NAME);
    expect(shConst('INIT_RULE_KEPT_NAME')).toBe(INIT_RULE_KEPT_NAME);
    expect(shConst('STAGE_DIR_NAME')).toBe(STAGE_DIR_NAME);
    expect(shConst('KEPT_DIR_NAME')).toBe(KEPT_DIR_NAME);
    expect(shConst('KEPT_INSTALL_NAME')).toBe(KEPT_INSTALL_NAME);
    expect(shConst('CONFIG_BASE')).toBe(DEFAULT_PATHS.configBase);
    expect(shConst('INSTALL_SH_TRAILER')).toBe(INSTALL_SH_TRAILER);
    expect(shConst('PENDING_ANSWERS_NAME')).toBe(PENDING_ANSWERS_NAME);
    expect(shConst('INVOCATION_NAME')).toBe(INVOCATION_NAME);
    expect(shConst('RERUN_ARGS_NAME')).toBe(RERUN_ARGS_NAME);
    expect(shConst('INSTALL_LOCK_NAME')).toBe(INSTALL_LOCK_NAME);
    expect(shConst('ENTRY_REL')).toBe('publication/host_agent/src/provision/cli.ts');
  });

  test('the EL release floor and the kernel floor are the TS ones (parse/os.ts rows, layout.ts)', () => {
    expect(shConst('BUN_KERNEL_FLOOR')).toBe(BUN_KERNEL_FLOOR);
    expect(BUN_KERNEL_FLOOR).toMatch(/^\d+\.\d+$/); // refuse_kernel compares <major>.<minor> only
    const elMajors = OS_SUPPORT.filter(row => row.family === 'el').map(row => Number(row.version));
    expect(Number(shConst('EL_MAJOR_FLOOR'))).toBe(Math.min(...elMajors));
  });

  test('main: the release/kernel refusals come before any Bun is fetched', () => {
    const at = (needle: string): number => {
      const index = TEXT.indexOf(needle);
      expect(index, needle).toBeGreaterThan(-1);
      return index;
    };
    const fetch = at('fetch_https "$BASE'); // main's first download (the door: init_install_sh_fetch.test.ts)
    expect(at('FAMILY=$(family_of /etc/os-release) || exit 3')).toBeLessThan(fetch);
    expect(at('refuse_kernel "$(uname -r)"')).toBeLessThan(fetch);
    // the lock before the stage is cleared: by outcome (review8 #12), init_install_sh_questions.test.ts
    // 'a run that installs, refused at the install lock'.
    // no `set -e`: a function that dies inside $(…) exits only the subshell — main must stop too
    const captured = [...TEXT.matchAll(/^\s*[A-Z_]+=\$\((family_of|pick_asset|tree_digest|refuse_kernel)\b[^\n]*$/gm)];
    expect(captured.length).toBe(3);
    for (const line of captured) expect(line[0].trimEnd(), line[0]).toMatch(/\) \|\| exit 3$/);
  });

  test('the exec line: env -i, fixed PATH/HOME/LC_ALL, the Bun flags, the empty bunfig (--config=, never -c), init', () => {
    // bun 1.4.2, measured: `-c <file>` runs <file> as the entry; `-c=<file>` still loads $cwd/bunfig.toml.
    expect(TEXT).not.toMatch(/"\$BUNX"[^\n]* -c[ =]/);
    const exec = /exec env -i PATH=\$HANDOVER_PATH HOME=\/root LC_ALL=C \\\n\s+"\$BUNX" \$BUN_HANDOVER_FLAGS --config="\$STAGE\/\$EMPTY_BUNFIG_NAME" "\$ENTRY" init "\$INSTANCE" "\$@"/;
    expect(TEXT).toMatch(exec);
    expect(shConst('HANDOVER_PATH')).toBe('/usr/sbin:/usr/bin:/sbin:/bin');
  });

  test('the hand-over flags are prepended in INIT_FLAGS_HANDOVER order', () => {
    // The `set --` lines PREPEND, so the last one executed comes first on the command line.
    const sets = [...TEXT.matchAll(/set -- (--[a-z-]+ "[^"]+"(?: --[a-z-]+ "[^"]+")*) "\$@"/g)].map(m =>
      [...(m[1] ?? '').matchAll(/(--[a-z-]+) /g)].map(f => f[1]),
    );
    expect(sets.reverse().flat()).toEqual([...INIT_FLAGS_HANDOVER]);
  });

  test('the table header and instance grammars equal the TS patterns', () => {
    const strip = (re: RegExp): string => re.source.replace(/[()]/g, '');
    expect(shConst('TABLE_PIN_RE')).toBe(strip(SHA_TABLE_PIN_LINE));
    expect(shConst('TABLE_SIGNED_BY_RE')).toBe(strip(SHA_TABLE_SIGNED_BY_LINE));
    expect(shConst('INSTANCE_RE')).toBe(INSTANCE_PATTERN.source);
  });
});

describe('install.sh library', () => {
  const PIN = '9.9.9';
  const ASSET = 'bun-linux-x64';
  let zip = '';
  let table = '';
  let sums = '';
  const stage = (): string => join(SCRATCH, 'stage_bun');

  beforeAll(() => {
    // SCRATCH is the fresh mkdtemp dir (atomic, 0700): written into, never re-created.
    const bytes = fakeBunZip(ASSET, PIN);
    zip = join(SCRATCH, `${ASSET}.zip`);
    writeFileSync(zip, bytes);
    table = join(SCRATCH, 'table');
    writeFileSync(table, shaTable(PIN, { [ASSET]: sha256Hex(bytes) }));
    sums = join(SCRATCH, 'SHASUMS256.txt');
    writeFileSync(sums, `${'1'.repeat(64)}  bun-linux-aarch64.zip\n${sha256Hex(bytes)}  ${ASSET}.zip\n${'2'.repeat(64)}  bun-linux-x64-baseline.zip\n`);
  });
  afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

  test('verify_bun accepts the pinned archive, with and without sums, and leaves bun', () => {
    for (const s of [sums, '-']) {
      rmSync(stage(), { recursive: true, force: true });
      const run = lib('verify_bun', zip, s, ASSET, PIN, table, stage());
      expect(run.err).toBe('');
      expect(run.code).toBe(0);
      expect(readdirSync(stage())).toEqual(['bun']);
    }
  });

  const refused = (what: string, args: () => string[], message: RegExp) =>
    test(`verify_bun refuses ${what} (exit 3, stage removed)`, () => {
      rmSync(stage(), { recursive: true, force: true });
      mkdirSync(stage());
      const run = lib('verify_bun', ...args());
      expect(run.code).toBe(3);
      expect(run.err).toMatch(message);
      expect(existsSync(stage())).toBe(false);
    });

  refused(
    'a mutated byte',
    () => {
      const bad = new Uint8Array(readFileSync(zip));
      bad[60] = (bad[60] ?? 0) ^ 1;
      writeFileSync(join(SCRATCH, 'bad.zip'), bad);
      return [join(SCRATCH, 'bad.zip'), sums, ASSET, PIN, table, stage()];
    },
    /not the pinned release/,
  );
  refused(
    'a table/sums disagreement',
    () => {
      writeFileSync(join(SCRATCH, 'sums_other'), `${'3'.repeat(64)}  ${ASSET}.zip\n`);
      return [zip, join(SCRATCH, 'sums_other'), ASSET, PIN, table, stage()];
    },
    /disagrees/,
  );
  refused(
    'sums naming the asset twice',
    () => {
      writeFileSync(join(SCRATCH, 'sums_twice'), `${readFileSync(sums, 'utf8')}${readFileSync(sums, 'utf8')}`);
      return [zip, join(SCRATCH, 'sums_twice'), ASSET, PIN, table, stage()];
    },
    /2 times/,
  );
  refused('a header pin mismatch', () => [zip, sums, ASSET, '9.9.8', table, stage()], /line 1/);
  refused(
    'a missing signed-by line',
    () => {
      writeFileSync(join(SCRATCH, 'table_unsigned'), readFileSync(table, 'utf8').replace(/# signed-by: .*\n/, ''));
      return [zip, sums, ASSET, PIN, join(SCRATCH, 'table_unsigned'), stage()];
    },
    /line 2/,
  );
  refused('a foreign asset', () => [zip, sums, 'bun-darwin-x64', PIN, table, stage()], /not a Bun asset/);
  refused(
    'exit 126 of bun --version (names noexec, findmnt and fapolicyd)',
    () => {
      const bytes = fakeBunZip(ASSET, PIN, 126);
      writeFileSync(join(SCRATCH, 'noexec.zip'), bytes);
      writeFileSync(join(SCRATCH, 'table_noexec'), shaTable(PIN, { [ASSET]: sha256Hex(bytes) }));
      return [join(SCRATCH, 'noexec.zip'), '-', ASSET, PIN, join(SCRATCH, 'table_noexec'), stage()];
    },
    new RegExp(`${INIT_BASE} is on a noexec filesystem \\(or fapolicyd denies it\\): see \`findmnt -T ${INIT_BASE}\``),
  );
  refused(
    'a --version that is not the pin',
    () => {
      const bytes = fakeBunZip(ASSET, '1.0.0');
      writeFileSync(join(SCRATCH, 'other.zip'), bytes);
      writeFileSync(join(SCRATCH, 'table_other'), shaTable(PIN, { [ASSET]: sha256Hex(bytes) }));
      return [join(SCRATCH, 'other.zip'), '-', ASSET, PIN, join(SCRATCH, 'table_other'), stage()];
    },
    /says '1.0.0', the pin is 9.9.9/,
  );

  describe('check_tree and tree_digest', () => {
    const tree = (): string => join(SCRATCH, 'tree');
    const fresh = (): string => {
      rmSync(tree(), { recursive: true, force: true });
      mkdirSync(join(tree(), 'a', 'b c'), { recursive: true });
      writeFileSync(join(tree(), 'a', 'b c', 'f.txt'), 'one\n');
      writeFileSync(join(tree(), 'Z.txt'), 'two');
      writeFileSync(join(tree(), '.hidden'), '');
      symlinkSync('../Z.txt', join(tree(), 'a', 'up'));
      symlinkSync('b c/f.txt', join(tree(), 'a', 'in'));
      return tree();
    };

    test('a clean tree with internal relative links passes', () => {
      const run = lib('check_tree', fresh());
      expect(run.err).toBe('');
      expect(run.code).toBe(0);
    });

    test.each([
      ['a link escaping the tree', (root: string) => symlinkSync('../../outside', join(root, 'a', 'esc')), /leaves the source: .*\/a\/esc$/m],
      ['an absolute link, even into the tree', (root: string) => symlinkSync(join(root, 'Z.txt'), join(root, 'abs')), /absolute.*\/abs$/m],
      ['a dangling link', (root: string) => symlinkSync('nowhere', join(root, 'dangling')), /dangling.*\/dangling$/m],
      ['a link to the tree root itself', (root: string) => symlinkSync('..', join(root, 'a', 'root')), /leaves the source: .*\/a\/root$/m],
      ['a FIFO', (root: string) => expect(spawnSync('mkfifo', [join(root, 'pipe')]).status).toBe(0), /special file.*\/pipe$/m],
      ['a name with a newline', (root: string) => writeFileSync(join(root, 'x\ny'), ''), /newline/],
    ] as const)('check_tree refuses %s (exit 3)', (_what, plant, message) => {
      const root = fresh();
      writeFileSync(join(SCRATCH, 'outside'), '');
      plant(root);
      const run = lib('check_tree', root);
      expect(run.code).toBe(3);
      expect(run.err).toMatch(message);
    });

    /** spec §1.3, recomputed independently in TS. */
    function referenceDigest(root: string): string {
      const lines: { path: string; line: string }[] = [];
      const walk = (rel: string): void => {
        for (const name of readdirSync(join(root, rel))) {
          const r = rel === '' ? name : `${rel}/${name}`;
          const p = `./${r}`;
          const st = lstatSync(join(root, r));
          if (st.isSymbolicLink()) lines.push({ path: p, line: `L ${readlinkSync(join(root, r))} ${p}` });
          else if (st.isDirectory()) {
            lines.push({ path: p, line: `D ${p}` });
            walk(r);
          } else lines.push({ path: p, line: `F ${sha256Hex(readFileSync(join(root, r)))} ${p}` });
        }
      };
      walk('');
      lines.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
      return createHash('sha256')
        .update(lines.map(l => l.line).join('\n'))
        .digest('hex');
    }

    test('tree_digest equals the §1.3 algorithm', () => {
      const root = fresh();
      const run = lib('tree_digest', root);
      expect(run.code).toBe(0);
      expect(run.out.trim()).toBe(referenceDigest(root));
    });

    test('tree_digest moves with a byte, a link target and an empty directory', () => {
      const root = fresh();
      const base = lib('tree_digest', root).out;
      writeFileSync(join(root, 'Z.txt'), 'twO');
      const byte = lib('tree_digest', root).out;
      expect(byte).not.toBe(base);
      rmSync(join(root, 'a', 'in'));
      symlinkSync('b c', join(root, 'a', 'in'));
      const link = lib('tree_digest', root).out;
      expect(link).not.toBe(byte);
      mkdirSync(join(root, 'empty'));
      expect(lib('tree_digest', root).out).not.toBe(link);
      expect(lib('tree_digest', root).out.trim()).toBe(referenceDigest(root));
    });
  });

  test('family_of names debian or el, and the install command follows', () => {
    for (const [file, family] of [
      ['debian12', 'debian'],
      ['ubuntu2404', 'debian'],
      ['ubuntu2604', 'debian'],
      ['rhel9', 'el'],
      ['rhel_bare', 'el'], // no ID_LIKE: ID alone names the family
      ['rocky10', 'el'],
      ['alma9', 'el'],
    ] as const) {
      const run = lib('family_of', join(OS_RELEASE, file));
      expect(run.code).toBe(0);
      expect(run.out.trim()).toBe(family);
      expect(lib('pkg_hint', family).out.trim()).toBe(`${family === 'el' ? 'dnf' : 'apt'} install curl unzip coreutils util-linux`);
    }
  });

  test('family_of refuses EL 8 (and an EL without a numeric VERSION_ID) before any Bun is fetched', () => {
    for (const file of ['rocky8', 'alma8', 'rhel8']) {
      const run = lib('family_of', join(OS_RELEASE, file));
      expect(run.code, file).toBe(3);
      expect(run.out, file).toBe('');
      expect(run.err, file).toContain('EL 8.10');
      expect(run.err, file).toContain('upgrade to RHEL, Rocky or Alma 9 or 10');
    }
    const bare = lib('family_of', join(OS_RELEASE, 'el_no_version'));
    expect(bare.code).toBe(3);
    expect(bare.err).toContain('without a numeric VERSION_ID');
  });

  test("refuse_kernel: below Bun's floor exits 3, at or above it passes", () => {
    for (const release of ['4.18.0-553.el8_10.x86_64', '5.0.21', '3.10.0-1160.el7.x86_64']) {
      const run = lib('refuse_kernel', release);
      expect(run.code, release).toBe(3);
      expect(run.err, release).toContain(`below Bun's floor ${BUN_KERNEL_FLOOR}`);
    }
    for (const release of ['5.1.0', '5.14.0-427.el9.x86_64', '6.12.0-55.el10.x86_64', '10.0.1']) {
      expect(lib('refuse_kernel', release).code, release).toBe(0);
    }
    expect(lib('refuse_kernel', 'garbage').err).toContain('has no <major>.<minor>');
  });

  test('hold_install_lock: a held lock (flock -n fails) exits 3 naming the cause; a free one passes', () => {
    const state = join(SCRATCH, 'lock_state');
    mkdirSync(state, { recursive: true });
    const withFlock = (exit: number): { code: number; err: string } => {
      const bin = join(SCRATCH, `flock_${exit}`);
      mkdirSync(bin, { recursive: true });
      // a stand-in for util-linux flock (absent on Darwin): records its argv, answers `exit`.
      // printf, never echo: dash (Debian's /bin/sh) takes the recorded `-n` as echo's own flag.
      writeFileSync(join(bin, 'flock'), `#!/bin/sh\nprintf '%s\\n' "$*" >"${bin}/argv"\nexit ${exit}\n`);
      chmodSync(join(bin, 'flock'), 0o755);
      const run = spawnSync(
        'sh',
        ['-c', `script=$0; set -- --lib "$@"; . "$script"; shift\n${LOCK_IDENTITY_SHIMS}\n"$@"`, INSTALL_SH, 'hold_install_lock', state],
        { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, LC_ALL: 'C' } },
      );
      expect(readFileSync(join(bin, 'argv'), 'utf8').trim()).toBe('-n 9');
      return { code: run.status ?? -1, err: run.stderr };
    };
    expect(withFlock(0).code).toBe(0);
    expect(existsSync(join(state, INSTALL_LOCK_NAME))).toBe(true);
    const held = withFlock(1);
    expect(held.code).toBe(3);
    expect(held.err).toContain('another install.sh (or its init) is running for this instance');
    rmSync(join(state, INSTALL_LOCK_NAME));
    symlinkSync('/etc/passwd', join(state, INSTALL_LOCK_NAME));
    expect(withFlock(0)).toMatchObject({ code: 3 });
  });

  // review10 #4: a --questions run removes the lock file it made as it ends, still holding it. A run
  // that opened the file before that and locks it after holds an inode no path names — while a later
  // run locks a new file: two runs at once. Lock, then recheck: the orphan is let go, taken again.
  test('take_install_lock: the file unlinked between its open and its flock — let go (1, fd 9 closed), taken again on the file the path names', () => {
    const state = join(SCRATCH, 'lock_orphan');
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, INSTALL_LOCK_NAME), '');
    const script = [
      'script=$0; d=$1; set -- --lib; . "$script"',
      LOCK_IDENTITY_SHIMS,
      // flock(2) on the inherited fd 9 (util-linux flock's own call); the first time, the file is
      // unlinked first, as a --questions run that made it ends.
      `flock() { if [ ! -e "$d/raced" ]; then : > "$d/raced"; rm -f "$d/${INSTALL_LOCK_NAME}"; fi; perl -MFcntl=:flock -e 'open(my $h, "<&=", 9) or exit 1; flock($h, LOCK_EX|LOCK_NB) ? exit 0 : exit 1'; }`,
      'take_install_lock "$d"; echo "first=$?"',
      'echo "fd9=$(lock_fd_identity || echo closed)"',
      'take_install_lock "$d"; echo "second=$? made=$HOLD_LOCK_MADE"',
      `[ "$(lock_fd_identity)" = "$(stat -c '%d %i' "$d/${INSTALL_LOCK_NAME}")" ] && echo held=path`,
      `perl -MFcntl=:flock -e 'open(my $h, ">>", $ARGV[0]) or exit 2; exit(flock($h, LOCK_EX|LOCK_NB) ? 0 : 1)' "$d/${INSTALL_LOCK_NAME}"; echo "another=$?"`,
    ].join('\n');
    const run = spawnSync('sh', ['-c', script, INSTALL_SH, state], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, timeout: 20000 });
    expect([run.status, run.stderr]).toEqual([0, '']);
    expect(run.stdout).toBe('first=1\nfd9=closed\nsecond=0 made=1\nheld=path\nanother=1\n');
  });

  /** flock(2) on the inherited fd 9 — util-linux flock's own call, on every host. */
  const FD9_FLOCK = `perl -MFcntl=:flock -e 'open(my $h, "<&=", 9) or exit 1; flock($h, LOCK_EX|LOCK_NB) ? exit 0 : exit 1'`;
  /** <lines> in library mode, $d = <dir>, the lock-identity seams where the host lacks them. */
  const lockLib = (dir: string, lines: readonly string[]) => {
    const run = spawnSync('sh', ['-c', ['script=$0; d=$1; set -- --lib; . "$script"', LOCK_IDENTITY_SHIMS, ...lines].join('\n'), INSTALL_SH, dir], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, timeout: 20000 });
    return { code: run.status ?? -1, out: run.stdout, err: run.stderr };
  };
  let lockDirs = 0;
  const lockDir = (lock: boolean) => {
    const dir = join(SCRATCH, `lock_dir_${lockDirs++}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (lock) writeFileSync(join(dir, INSTALL_LOCK_NAME), '');
    return dir;
  };

  // review12 #1: a NEW file at the same path (another run's) — the recheck is by device+inode, not
  // by the path existing.
  test('take_install_lock: the file replaced by a new one between its open and its flock — let go, then the new file locked', () => {
    const run = lockLib(lockDir(true), [
      `flock() { if [ ! -e "$d/raced" ]; then : > "$d/raced"; rm -f "$d/${INSTALL_LOCK_NAME}"; : > "$d/${INSTALL_LOCK_NAME}"; fi; ${FD9_FLOCK}; }`,
      'take_install_lock "$d"; echo "first=$?"',
      'echo "fd9=$(lock_fd_identity || echo closed)"',
      `before=$(stat -c '%d %i' "$d/${INSTALL_LOCK_NAME}")`,
      'take_install_lock "$d"; echo "second=$? made=$HOLD_LOCK_MADE"',
      `[ "$(lock_fd_identity)" = "$before" ] && echo held=new`,
    ]);
    expect([run.code, run.err]).toEqual([0, '']);
    expect(run.out).toBe('first=1\nfd9=closed\nsecond=0 made=\nheld=new\n');
  });

  // review12 #5: HOLD_LOCK_MADE by the create itself (O_EXCL), not a look before it.
  test('take_install_lock: HOLD_LOCK_MADE only when this call created the file', () => {
    const made = lockLib(lockDir(false), [`flock() { ${FD9_FLOCK}; }`, 'take_install_lock "$d"; echo "rc=$? made=$HOLD_LOCK_MADE"']);
    expect([made.code, made.out, made.err]).toEqual([0, 'rc=0 made=1\n', '']);
    const there = lockLib(lockDir(true), [`flock() { ${FD9_FLOCK}; }`, 'take_install_lock "$d"; echo "rc=$? made=$HOLD_LOCK_MADE"']);
    expect([there.code, there.out, there.err]).toEqual([0, 'rc=0 made=\n', '']);
  });

  // review12 #2/#9: hold_install_lock (--abort's, no loop) on a lock whose file keeps being replaced.
  test("hold_install_lock: the file replaced as it is locked — exit 3, 'went away … run install.sh again'", () => {
    const dir = lockDir(true);
    const run = lockLib(dir, [`flock() { cp -p "$d/${INSTALL_LOCK_NAME}" "$d/x" && mv -f "$d/x" "$d/${INSTALL_LOCK_NAME}"; ${FD9_FLOCK}; }`, 'hold_install_lock "$d"; echo reached']);
    expect([run.code, run.out]).toEqual([3, '']);
    expect(run.err).toBe(`install.sh: the install lock ${dir}/${INSTALL_LOCK_NAME} went away as this run took it (a --questions run of this instance had just ended): run install.sh again\n`);
  });

  /**
   * <lines> in library mode under `bash --posix` with the `[` built-in disabled (`enable -n [`): every
   * `[` the code runs is a PATH stand-in that runs the real test — and, the first time its argv is
   * exactly <hook.args>, <hook.before> before it and <hook.after> after it. The instant between two
   * of the code's own steps, made reachable.
   */
  const bracketLib = (dir: string, lines: readonly string[], hook: { readonly args: string; readonly before?: string; readonly after?: string }) => {
    const bin = join(SCRATCH, `bracket_${lockDirs++}`);
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, '['), '#!/bin/sh\nhooked=\nif [ "$*" = "$HOOK_ARGS" ] && [ ! -e "$HOOK_DONE" ]; then : > "$HOOK_DONE"; hooked=1; eval "$HOOK_BEFORE"; fi\n[ "$@"\nrc=$?\n[ -z "$hooked" ] || eval "$HOOK_AFTER"\nexit $rc\n');
    chmodSync(join(bin, '['), 0o755);
    const done = join(bin, 'done');
    const run = spawnSync('bash', ['--posix', '-c', ['enable -n [', 'script=$0; d=$1; set -- --lib; . "$script"', LOCK_IDENTITY_SHIMS, ...lines].join('\n'), INSTALL_SH, dir], {
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin`, LC_ALL: 'C', HOOK_ARGS: hook.args, HOOK_DONE: done, HOOK_BEFORE: hook.before ?? ':', HOOK_AFTER: hook.after ?? ':' },
      timeout: 20000,
    });
    expect(existsSync(done), 'the hooked step ran').toBe(true);
    return { code: run.status ?? -1, out: run.stdout, err: run.stderr };
  };

  // review13 #1: another run creates the lock file in the instant before this call's create — this
  // call did NOT make it (a look before the open would say it did).
  test('take_install_lock: the file created by another run just before this call creates it — HOLD_LOCK_MADE empty', () => {
    const dir = lockDir(false);
    const run = bracketLib(dir, [`flock() { ${FD9_FLOCK}; }`, 'take_install_lock "$d"; echo "rc=$? made=$HOLD_LOCK_MADE"'], { args: `-d ${dir} ]`, before: `: > '${dir}/${INSTALL_LOCK_NAME}'` });
    expect([run.code, run.out, run.err]).toEqual([0, 'rc=0 made=\n', '']);
  });

  // review13 #3: the file there at the create, gone before the open — the open creates nothing (no
  // O_CREAT): the run ends, no file left that it would call another's.
  test('take_install_lock: the file gone between the failed create and the open — the run ends, no file created', () => {
    const dir = lockDir(true);
    const run = bracketLib(dir, [`flock() { ${FD9_FLOCK}; }`, 'take_install_lock "$d"; echo "rc=$? made=$HOLD_LOCK_MADE"'], { args: `! -e ${dir}/${INSTALL_LOCK_NAME} ]`, after: `rm -f '${dir}/${INSTALL_LOCK_NAME}'` });
    expect(run.code).not.toBe(0);
    expect(run.out).toBe('');
    expect(run.err).toContain(`${dir}/${INSTALL_LOCK_NAME}`);
    expect(existsSync(join(dir, INSTALL_LOCK_NAME))).toBe(false);
  });

  // review13 #3: the directory gone after its -d look — the exclusive create fails, nothing there:
  // 1 (taken again), never an open that ends the run.
  test('take_install_lock: the directory gone between its -d look and the create — 1, nothing said', () => {
    const dir = lockDir(false);
    const run = bracketLib(dir, [`flock() { ${FD9_FLOCK}; }`, 'take_install_lock "$d"; echo "rc=$? made=$HOLD_LOCK_MADE"'], { args: `-d ${dir} ]`, after: `rmdir '${dir}'` });
    expect([run.code, run.out, run.err]).toEqual([0, 'rc=1 made=\n', '']);
  });

  // review13 #4: root_dir's -d look meets a directory already gone — 1 (taken again), not 'must be a real directory'.
  test('root_dir: the directory gone at its -d look — 1, nothing said', () => {
    const dir = lockDir(false);
    const run = bracketLib(dir, ['root_dir "$d"; echo "rc=$? made=$ROOT_DIR_MADE"'], { args: `! -d ${dir} ]`, before: `rmdir '${dir}'` });
    expect([run.code, run.out, run.err]).toEqual([0, 'rc=1 made=\n', '']);
  });

  // review13 #4: stat fails while the directory is still there — a die naming it, never a silent retry.
  test('root_dir: stat failing on a directory still there — exit 3, named', () => {
    const dir = lockDir(false);
    const run = lockLib(dir, [`stat() { return 1; }`, 'root_dir "$d"; echo reached']);
    expect([run.code, run.out]).toEqual([3, '']);
    expect(run.err).toBe(`install.sh: cannot read the owner and mode of ${dir}\n`);
  });

  // review12 #6: the directory gone between root_dir's look and its stat — 1 (taken again), never
  // a die about its owner.
  test('root_dir: the directory gone before its stat answers — 1, nothing said', () => {
    const dir = lockDir(false);
    const shimStat = (LOCK_IDENTITY_SHIMS.split('\n')[0] as string).replace(/^stat\(\)/, 'shim_stat()');
    const run = lockLib(dir, [shimStat, `stat() { [ "$3" = "$d" ] && rmdir "$d"; shim_stat "$@"; }`, 'root_dir "$d"; echo "rc=$? made=$ROOT_DIR_MADE"']);
    expect([run.code, run.out, run.err]).toEqual([0, 'rc=1 made=\n', '']);
  });

  // review12 #7: mkdir's failure judged — made meanwhile by another process: 1 (taken again);
  // anything else: dies with mkdir's own words.
  test("root_dir: mkdir beaten by another process -> 1; mkdir refused -> exit 3 with mkdir's words", () => {
    const parent = lockDir(false);
    const raced = lockLib(join(parent, 'a'), [`mkdir() { command mkdir "$@"; printf 'mkdir: %s: File exists\\n' "$3" >&2; return 1; }`, 'root_dir "$d"; echo "rc=$? made=$ROOT_DIR_MADE"']);
    expect([raced.code, raced.out, raced.err]).toEqual([0, 'rc=1 made=\n', '']);
    const refused = lockLib(join(parent, 'b'), [`mkdir() { printf 'mkdir: %s: Permission denied\\n' "$3" >&2; return 1; }`, 'root_dir "$d"; echo reached']);
    expect([refused.code, refused.out]).toEqual([3, '']);
    expect(refused.err).toBe(`install.sh: cannot create ${join(parent, 'b')}: mkdir: ${join(parent, 'b')}: Permission denied\n`);
  });

  // review12 #4: the printed manual restore, run as printed, with paths a shell would split.
  test('questions_restore_line: every path quoted; run as printed it puts the copy back beside + rename, then removes the kept stage', () => {
    const dir = lockDir(false);
    const kept = join(dir, "kept it's here");
    const rules = join(dir, 'rules d', 'init x.rules');
    mkdirSync(kept, { recursive: true });
    mkdirSync(join(dir, 'rules d'));
    writeFileSync(join(kept, 'rules.before'), 'as it was\n', { mode: 0o640 });
    chmodSync(join(kept, 'rules.before'), 0o640);
    writeFileSync(rules, 'this run\n');
    const run = lockLib(dir, ['Q_KEPT=$(printf %s "$d/kept it\'s here"); Q_RULES="$d/rules d/init x.rules"', 'line=$(questions_restore_line)', 'systemctl() { echo restart; }', 'eval "$line"; echo "rc=$?"']);
    expect([run.code, run.out, run.err]).toEqual([0, 'restart\nrc=0\n', '']);
    expect(readFileSync(rules, 'utf8')).toBe('as it was\n');
    expect((lstatSync(rules).mode & 0o777).toString(8)).toBe('640');
    expect(readdirSync(join(dir, 'rules d'))).toEqual(['init x.rules']);
    expect(existsSync(kept)).toBe(false);
  });

  test('family_of refuses another OS and a missing file, and never sources the file', () => {
    expect(lib('family_of', join(OS_RELEASE, 'alpine')).code).toBe(3);
    expect(lib('family_of', join(OS_RELEASE, 'absent')).code).toBe(3);
    rmSync('/tmp/dd_os_release_was_sourced', { force: true });
    expect(lib('family_of', join(OS_RELEASE, 'hostile')).code).toBe(3);
    expect(existsSync('/tmp/dd_os_release_was_sourced')).toBe(false);
  });

  test('refuse_host: non-root and non-Linux each exit 3; root on Linux passes', () => {
    expect(lib('refuse_host', '1000', 'Linux')).toMatchObject({ code: 3 });
    expect(lib('refuse_host', '1000', 'Linux').err).toContain('run as root');
    expect(lib('refuse_host', '0', 'Darwin').err).toContain('runs Linux (this is Darwin)');
    expect(lib('refuse_host', '0', 'Darwin').code).toBe(3);
    expect(lib('refuse_host', '0', 'Linux').code).toBe(0);
  });

  test('pick_asset', () => {
    writeFileSync(join(SCRATCH, 'cpu_avx2'), 'flags\t\t: fpu sse2 avx avx2 bmi2\n');
    writeFileSync(join(SCRATCH, 'cpu_old'), 'flags\t\t: fpu sse2 avx\n');
    expect(lib('pick_asset', 'x86_64', join(SCRATCH, 'cpu_avx2')).out.trim()).toBe('bun-linux-x64');
    expect(lib('pick_asset', 'x86_64', join(SCRATCH, 'cpu_old')).out.trim()).toBe('bun-linux-x64-baseline');
    expect(lib('pick_asset', 'aarch64', '/nonexistent').out.trim()).toBe('bun-linux-aarch64');
    expect(lib('pick_asset', 'riscv64', '/nonexistent').code).toBe(3);
  });
});

/**
 * C8 campaign 2026-11-30, S2 F2: the stop's re-run line named the first command ("with the same
 * --source or --kit") instead of quoting it. install.sh writes the operator's own command into the
 * stage as one line; init quotes it back (run.ts rerunCommand / invocationLine).
 */
describe('install.sh invocation_text: the operator\'s command, one line a shell reads back word for word', () => {
  const words = ['install.sh', 'museum_org', '--kit', "it's a kit.tar.gz", '--kit-sha256', 'c'.repeat(64), '--', '--decide', 'host.web=apache', '$(id)', '`id`', ''];
  test('quoted: run back through sh, each word comes out as it went in; safe words stay bare', () => {
    const made = lib('invocation_text', '/root/my dir', ...words);
    expect(made.code).toBe(0);
    expect(made.out.split('\n')).toHaveLength(2); // one line + the final newline
    expect(made.out).toStartWith("cd '/root/my dir' && sh install.sh museum_org --kit 'it'\\''s a kit.tar.gz' --kit-sha256 ");
    expect(invocationLine(made.out)).toBe(made.out.slice(0, -1));
    // the words after `sh`, read back by a shell (printf, never run)
    const tail = made.out.slice(made.out.indexOf(' && sh ') + ' && sh '.length, -1);
    const back = spawnSync('sh', ['-c', `for w in ${tail}; do printf '%s\\0' "$w"; done`], { encoding: 'utf8' });
    expect(back.stdout.split('\0').slice(0, -1)).toEqual(words);
  });

  test('--dry-run, --questions and --abort after `--` are left out (the line is for the run that changes the host)', () => {
    const made = lib('invocation_text', '/root', 'install.sh', 'museum_org', '--', '--dry-run', '--decide', 'a=b', '--questions', '--abort');
    expect(made.out).toBe('cd /root && sh install.sh museum_org -- --decide a=b\n');
  });

  test('main: captured before any argument is shifted, written into the stage after it is recreated, before the hand-over', () => {
    const at = (needle: string): number => {
      const index = TEXT.indexOf(needle);
      expect(index, needle).toBeGreaterThan(-1);
      return index;
    };
    const captured = at('INVOCATION=$(invocation_text "$(pwd -P)" "$0" "$@") || exit 3');
    expect(captured).toBeLessThan(at('  INSTANCE=$1\n  shift'));
    const written = at('"$INVOCATION" >"$STAGE/$INVOCATION_NAME"');
    expect(written).toBeGreaterThan(at('mkdir -m 0700 "$STAGE"'));
    // The init hand-over (the `apply` verb's own exec comes earlier in the file, Q8).
    expect(written).toBeLessThan(at('"$BUNX" $BUN_HANDOVER_FLAGS --config="$STAGE/$EMPTY_BUNFIG_NAME" "$ENTRY" init'));
  });
});

/**
 * C11 S4b F5 (beta9 ruling, option A): after init refused the command (status 2), the re-run line
 * repeated the refused `--decide` and failed again as is. Init prints the line itself now, from
 * install.sh's own RERUN_TEXT (the stage's rerun_args, rerun_text's bytes): rerun_args.ts
 * withoutDecide drops every `--decide` after `--` — the flag, its value (the next word unless it is
 * a flag) and any `--decide=…` word; every other word byte-exact. The SAME table that gated the sh
 * twin (rerun_undecided_text, deleted with this move): input = rerun_text's line, expected = the line
 * rerun_text writes for the words kept.
 */
describe("init's re-run line after a refused command (rerun_args.ts withoutDecide), on install.sh's rerun_text", () => {
  const text = (...words: string[]) => lib('rerun_text', '/root/my dir', 'install.sh', ...words).out;
  const run = (...words: string[]) => {
    const parsed = parseRerunLine(text(...words).replace(/\n$/, ''));
    if (parsed === null) throw new Error(`rerun_text's line did not parse: ${text(...words)}`);
    return `${withoutDecide(parsed).line}\n`;
  };
  test('every --decide after `--` dropped with its value; every other word as rerun_text writes it', () => {
    const words = ['museum_org', '--source', "/src it's", '--', '--dry-run', '--decide', 'a.b=c', '--yes', '--decide', 'bogus', '--decide=x=y', '$(id)', ''];
    const kept = words.filter((_, at) => ![5, 6, 8, 9, 10].includes(at));
    expect(run(...words)).toBe(text(...kept));
    expect(run(...words)).toBe("cd '/root/my dir' && sh install.sh museum_org --source '/src it'\\''s' -- --dry-run --yes '$(id)' ''\n");
  });
  test('a --decide with no value (the next word a flag, or none): the flag dropped, the next word kept', () => {
    expect(run('m', '--', '--decide', '--yes')).toBe("cd '/root/my dir' && sh install.sh m -- --yes\n");
    expect(run('m', '--', '--decide')).toBe("cd '/root/my dir' && sh install.sh m --\n");
  });
  test('no --decide: exactly rerun_text; before `--` nothing is dropped', () => {
    const words = ['m', '--draft', '--decide', '--', '--dry-run'];
    expect(run(...words)).toBe(text(...words));
    expect(run('m', '--kit', 'k.tar.gz')).toBe(text('m', '--kit', 'k.tar.gz'));
  });
  test("the gates' shQuote is install.sh's sh_quote, word for word (the expected re-run lines are built with it)", () => {
    for (const word of ['plain', '/a/b-c_d.e', 'a=b:c@d+e,f', '', 'with space', "it's", '$(id)', '`id`', 'tab\there', 'ñ', '*', '~x']) {
      expect(shQuote(word), JSON.stringify(word)).toBe(lib('sh_quote', word).out);
    }
  });
  test("every word sh_quote writes is read back as that word (init's parser is sh_quote's grammar)", () => {
    const words = ['plain', '', 'with space', "it's", "''", '$(id)', '`id`', 'ñ', '*', '~x', "a'b'c", '--decide=x'];
    const parsed = parseRerunLine(text(...words).replace(/\n$/, ''));
    expect(parsed?.words.map(word => word.value)).toEqual(['install.sh', ...words]);
  });
});

/**
 * C9 S3 F4: after a failed FIRST run (no rerun.env: init.keep_ref never ran) the documented
 * `install.sh <instance> -- --abort` was refused ("no --source and no rerun.env"). Forgetting the
 * kept answers never needs the source: install.sh does it itself, with no Bun, whatever the state.
 */
describe('install.sh --abort: forgets the kept answers with no source and no Bun', () => {
  const base = scratchDir('dd_install_sh_abort', { realpath: true });
  afterAll(() => rmSync(base, { recursive: true, force: true }));
  let n = 0;
  const T1 = '2026-11-29T09:00:00.000Z';
  const T2 = '2026-11-30T12:00:00.000Z';
  /** A state dir holding <body> as the kept answers (null: no file). */
  const state = (body: string | null) => {
    const dir = join(base, `s${n++}`);
    mkdirSync(dir, { recursive: true });
    if (body !== null) writeFileSync(join(dir, PENDING_ANSWERS_NAME), body, { mode: 0o600 });
    return dir;
  };
  const tail = (dir: string) => `(removed ${join(dir, PENDING_ANSWERS_NAME)}): the next run asks every question again. --abort removed nothing else\n`;
  const pending = (...ats: string[]) => JSON.stringify({ v: 1, identity: 'a'.repeat(64), decisions: [], values: [], confirmed: ats.map((at, i) => ({ id: `x.y${i}`, sha: 'b'.repeat(64), at, asked: 7 })) });

  // C10 (after 6919355ff6: one stamp per run): one run → 'the run of X'; three → 'X, Y and Z'.
  test('one run said as one; three runs as a list ending in "and"', () => {
    const T3 = '2026-12-01T08:00:00.000Z';
    const one = state(pending(T1, T1, T1));
    expect(lib('forget_kept_answers', one).out).toBe(`install.sh: --abort forgot the answers kept from the run of ${T1} ${tail(one)}`);
    const three = state(pending(T3, T1, T2, T1));
    expect(lib('forget_kept_answers', three).out).toBe(`install.sh: --abort forgot the answers kept from the runs of ${T1}, ${T2} and ${T3} ${tail(three)}`);
  });

  test('the runs whose answers they were — each once, oldest first — then the file is gone', () => {
    const dir = state(pending(T2, T1, T2));
    const run = lib('forget_kept_answers', dir);
    expect([run.code, run.err]).toEqual([0, '']);
    expect(run.out).toBe(`install.sh: --abort forgot the answers kept from the runs of ${T1} and ${T2} ${tail(dir)}`);
    expect(existsSync(join(dir, PENDING_ANSWERS_NAME))).toBe(false);
    expect(readdirSync(dir)).toEqual([]); // nothing else touched, nothing created
  });

  test('one run; a file that holds none; a file init could not read — each removed, each said for what it is', () => {
    const one = state(pending(T1, T1));
    expect(lib('forget_kept_answers', one).out).toBe(`install.sh: --abort forgot the answers kept from the run of ${T1} ${tail(one)}`);
    expect(existsSync(join(one, PENDING_ANSWERS_NAME))).toBe(false);
    const none = state(pending());
    expect(lib('forget_kept_answers', none).out).toBe(`install.sh: --abort forgot the kept answers (the file held none) ${tail(none)}`);
    expect(existsSync(join(none, PENDING_ANSWERS_NAME))).toBe(false);
    // review7 #9: a time in a file init would refuse is not quoted as a run's
    const corrupt = state(`${pending(T1)}garbage`);
    expect(lib('forget_kept_answers', corrupt).out).toBe(`install.sh: --abort forgot a file of kept answers install.sh could not read ${tail(corrupt)}`);
    expect(existsSync(join(corrupt, PENDING_ANSWERS_NAME))).toBe(false);
    const unreadable = state('not as init writes it\n');
    expect(lib('forget_kept_answers', unreadable).out).toBe(`install.sh: --abort forgot a file of kept answers install.sh could not read ${tail(unreadable)}`);
  });

  test('nothing kept — no file, or init never ran here (no state dir): said, nothing created', () => {
    const said = 'install.sh: --abort: no answers were kept from an earlier run — nothing to forget, nothing removed\n';
    const empty = state(null);
    expect(lib('forget_kept_answers', empty)).toEqual({ code: 0, out: said, err: '' });
    expect(readdirSync(empty)).toEqual([]);
    const never = join(base, `never_${n++}`);
    expect(lib('forget_kept_answers', never)).toEqual({ code: 0, out: said, err: '' });
    expect(existsSync(never)).toBe(false);
  });

  test('not a regular file (a symlink, a directory): refused, nothing removed', () => {
    const linked = state(null);
    const target = join(base, `target_${n++}`);
    writeFileSync(target, pending(T1));
    symlinkSync(target, join(linked, PENDING_ANSWERS_NAME));
    const refused = lib('forget_kept_answers', linked);
    expect([refused.code, refused.out]).toEqual([3, '']);
    expect(refused.err).toContain('is not a regular file');
    expect(lstatSync(join(linked, PENDING_ANSWERS_NAME)).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(true);
    const dirred = state(null);
    mkdirSync(join(dirred, PENDING_ANSWERS_NAME));
    expect(lib('forget_kept_answers', dirred).code).toBe(3);
    expect(existsSync(join(dirred, PENDING_ANSWERS_NAME))).toBe(true);
  });

  test('--abort alone: no source/kit/draft flag, no other init flag', () => {
    expect(lib('abort_alone', '', '--abort')).toEqual({ code: 0, out: '', err: '' });
    for (const other of [['--abort', '--yes'], ['--resume', '--abort'], ['--abort', '--decide', 'a=b'], ['--abort', '--questions'], ['--abort', '--dry-run']]) {
      const run = lib('abort_alone', '', ...other);
      expect(run.code, other.join(' ')).toBe(3);
      expect(run.err).toContain('it takes no other init flag');
    }
    const given = lib('abort_alone', '/home/op/dedalo', '--abort');
    expect(given.code).toBe(3);
    expect(given.err).toContain('it needs no --source, --kit, --draft');
    expect(given.err).toContain('sh install.sh <instance> -- --abort');
  });

  // Where the branch stands in main (before any source/kit/rerun.env/draft/tools/Bun) is held here;
  // what it DOES, by main itself in library mode below.
  test("main takes --abort before anything about a source, rerun.env, a draft, the tools or Bun", () => {
    const main = TEXT.slice(TEXT.indexOf('\nmain() {'));
    const branch = main.indexOf('abort_kept_answers "$INIT_BASE/$INSTANCE"');
    expect(branch).toBeGreaterThan(-1);
    // C9 #7: nor the kit's or the source's confirmation question (confirm_terminal)
    for (const later of ['read_declared_paths', 'first run: give the draft', 'FAMILY=$(family_of', '_tools=', 'resolve_sha256', 'confirm_terminal "', 'rm -rf "$STAGE"', 'exec env -i'])
      expect(main.indexOf(later), later).toBeGreaterThan(branch);
    expect(main.slice(branch, branch + 60)).toContain('\n    exit 0');
  });

  // Review7 #1/#3/#7: main ITSELF, in library mode (support/install_sh_main.ts: its seams).
  const mainBase = scratchDir('dd_install_sh_abort_main', { realpath: true });
  afterAll(() => rmSync(mainBase, { recursive: true, force: true }));
  const main = (...args: string[]) => runMain(mainBase, args);
  let instances = 0;
  /** An instance whose state dir holds the install lock (every run made it) and <body> as the kept answers. */
  const instance = (body: string | null = pending(T1)) => {
    const name = `abort${instances++}`;
    const dir = join(mainBase, name);
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, INSTALL_LOCK_NAME), '', { mode: 0o600 });
    if (body !== null) writeFileSync(join(dir, PENDING_ANSWERS_NAME), body, { mode: 0o600 });
    return { name, dir, file: join(dir, PENDING_ANSWERS_NAME) };
  };

  // beta9 on 6cb2f1f0d6: rerun_args and invocation are ONE line, but sh_quote keeps a newline — so
  // main refuses a newline in any word, or in the working directory, before it makes anything.
  for (const [what, args] of [
    ['an init word after --', ['--', '--decide', 'a\nb']],
    ['an install flag before --', ['--draft', '/tmp/x\ny', '--', '--abort']],
    ['a word that ENDS in a newline', ['--', '--decide', 'x=y\n']],
  ] as const) {
    test(`main refuses a newline in ${what}: exit 3, said, nothing made`, () => {
      const at = instance();
      const before = readdirSync(at.dir);
      const run = main(at.name, ...args);
      expect([run.code, run.out]).toEqual([3, '']);
      expect(run.err).toBe('install.sh: a word of this command has a newline in it: give every word without one (the command is written as one line to run again)\n');
      expect(readdirSync(at.dir)).toEqual(before);
    });
  }
  for (const [what, name] of [['inside', 'new\nline'], ['at its end', 'trailing\n']] as const) {
    test(`main refuses a working directory with a newline ${what} of its path: exit 3, said, nothing made`, () => {
      const at = instance();
      const before = readdirSync(at.dir);
      const here = join(mainBase, `cwd${instances}${name}`);
      mkdirSync(here);
      const run = runMain(mainBase, [at.name, '--', '--abort'], '', {}, 60000, here);
      expect([run.code, run.out]).toEqual([3, '']);
      expect(run.err).toBe('install.sh: the working directory has a newline in its path: run install.sh from a directory whose path has none (the command is written as one line to run again)\n');
      expect(readdirSync(at.dir)).toEqual(before);
    });
  }
  // beta9 review of 93bebcd72d #3: the script path ($0) is a word of the written command too
  test('main refuses a newline in the script path it was run by ($0): exit 3, said, nothing made', () => {
    const at = instance();
    const before = readdirSync(at.dir);
    const argv = mainArgv([at.name, '--', '--abort']);
    argv[3] = 'sh\nx'; // the `sh -c` name: main's $0
    const run = spawnSync(argv[0] as string, argv.slice(1), { encoding: 'utf8', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C', T_BASE: mainBase } });
    expect([run.status, run.stdout]).toEqual([3, '']);
    expect(run.stderr).toBe('install.sh: a word of this command has a newline in it: give every word without one (the command is written as one line to run again)\n');
    expect(readdirSync(at.dir)).toEqual(before);
  });
  test('positive control: the same --abort from a plain directory with plain words runs', () => {
    const at = instance();
    const here = join(mainBase, `plain${instances}`);
    mkdirSync(here);
    expect(runMain(mainBase, [at.name, '--', '--abort'], '', {}, 60000, here).code).toBe(0);
  });

  test('main --abort: the kept answers forgotten, said, nothing else touched or created', () => {
    const at = instance();
    const run = main(at.name, '--', '--abort');
    expect([run.code, run.err]).toEqual([0, '']);
    expect(run.out).toBe(`install.sh: --abort forgot the answers kept from the run of ${T1} ${tail(at.dir)}`);
    expect(readdirSync(at.dir)).toEqual([INSTALL_LOCK_NAME]);
  });

  test('main --abort while another process holds the install lock (a running init): exit 3, the file kept', async () => {
    const at = instance();
    const holder = Bun.spawn(
      ['perl', '-MFcntl=:flock', '-e', 'open(my $h, ">>", $ARGV[0]) or die; flock($h, LOCK_EX) or die; $| = 1; print "locked\n"; sleep 30', join(at.dir, INSTALL_LOCK_NAME)],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    try {
      const said = new TextDecoder().decode((await holder.stdout.getReader().read()).value);
      expect(said).toBe('locked\n');
      const run = main(at.name, '--', '--abort');
      expect([run.code, run.out]).toEqual([3, '']);
      expect(run.err).toContain('another install.sh (or its init) is running for this instance');
      expect(existsSync(at.file)).toBe(true);
    } finally {
      holder.kill('SIGKILL');
      await holder.exited;
    }
    expect(main(at.name, '--', '--abort').code).toBe(0); // let go: forgotten
    expect(existsSync(at.file)).toBe(false);
  });

  // review12 #2/#9: --abort takes the lock once (no loop): a lock file replaced as it is locked ends
  // the run, the kept answers untouched.
  test("main --abort while the lock file is replaced as it is locked: exit 3 'went away', the file kept", () => {
    const at = instance();
    const body = readFileSync(at.file, 'utf8');
    const lock = join(at.dir, INSTALL_LOCK_NAME);
    const hook = `flock() { cp -p '${lock}' '${lock}.x' && mv -f '${lock}.x' '${lock}'; perl -MFcntl=:flock -e 'open(my $h, "<&=", 9) or exit 1; flock($h, LOCK_EX|LOCK_NB) ? exit 0 : exit 1'; }`;
    const run = runMain(mainBase, [at.name, '--', '--abort'], hook, {}, 20000);
    expect([run.code, run.out]).toEqual([3, '']);
    expect(run.err).toContain(`the install lock ${at.dir}/${INSTALL_LOCK_NAME} went away as this run took it`);
    expect(readFileSync(at.file, 'utf8')).toBe(body);
    expect(readdirSync(at.dir).sort()).toEqual([INSTALL_LOCK_NAME, PENDING_ANSWERS_NAME].sort());
  });

  test('main --abort with a source, kit, digest, draft, offline or mirror flag: exit 3, the file kept', () => {
    const at = instance();
    const hex = 'a'.repeat(64);
    for (const given of [['--source', '/srv/src'], ['--kit', '/tmp/k.tar.gz'], ['--kit-sha256', hex], ['--source-digest', hex], ['--draft', '/tmp/d.json'], ['--offline', '/tmp/bun.zip'], ['--mirror', 'https://m.example']]) {
      const run = main(at.name, ...given, '--', '--abort');
      expect(run.code, given[0]).toBe(3);
      expect(run.err, given[0]).toContain('it needs no --source, --kit, --draft');
      expect(existsSync(at.file), given[0]).toBe(true);
    }
    expect(main(at.name, '--', '--abort', '--yes').code).toBe(3);
    expect(existsSync(at.file)).toBe(true);
  });

  // review13 #5: the state dir gone as --abort judges it (a --questions run that made it just
  // ended) — exit 3, said, nothing made.
  test("main --abort while the state dir goes away under root_dir: exit 3 'went away … run install.sh again', nothing made", () => {
    const at = instance(null);
    const shimStat = (LOCK_IDENTITY_SHIMS.split('\n')[0] as string).replace(/^stat\(\)/, 'shim_stat()');
    const hook = `${shimStat}\nstat() { if [ "$3" = '${at.dir}' ]; then rm -f '${at.dir}/${INSTALL_LOCK_NAME}'; rmdir '${at.dir}'; fi; shim_stat "$@"; }`;
    const run = runMain(mainBase, [at.name, '--', '--abort'], hook, {}, 20000);
    expect([run.code, run.out]).toEqual([3, '']);
    expect(run.err).toBe(`install.sh: ${at.dir} went away as this run took it (a --questions run of this instance had just ended): run install.sh again\n`);
    expect(existsSync(at.dir)).toBe(false);
  });

  test('main --abort for an instance init never ran here: nothing to forget, nothing created', () => {
    const before = readdirSync(mainBase).sort();
    const run = main('never_here', '--', '--abort');
    expect(run).toEqual({ code: 0, out: 'install.sh: --abort: no answers were kept from an earlier run — nothing to forget, nothing removed\n', err: '' });
    expect(readdirSync(mainBase).sort()).toEqual(before);
  });

  test('main --abort judges the state dir as every run does: a symbolic link or a group-writable one is refused, nothing removed', () => {
    const real = instance();
    const linked = `abortlink${instances++}`;
    symlinkSync(real.dir, join(mainBase, linked));
    const viaLink = main(linked, '--', '--abort');
    expect(viaLink.code).toBe(3);
    expect(viaLink.err).toContain('must be a real directory (not a symlink)');
    expect(existsSync(real.file)).toBe(true);
    const open = instance();
    chmodSync(open.dir, 0o770);
    const writable = main(open.name, '--', '--abort');
    expect(writable.code).toBe(3);
    expect(writable.err).toContain('is group- or other-writable');
    expect(existsSync(open.file)).toBe(true);
  });

  /* ── review7 #4/#5/#9: install.sh reads the file as init does ─────────────────────────────── */

  const [L1, L2] = [...VALUE_LABELS] as [string, string];
  const T0 = '2026-11-28T23:59:59.999Z';
  /** The bytes writePending (init's ONE writer) makes of <answers>. */
  const written = (answers: PendingAnswers): string => {
    let out = '';
    writePending({ writeBytesAtomic: (_path, bytes) => { out = new TextDecoder().decode(bytes); } }, '/init/x', answers, { uid: 0, gid: 0, mode: 0o600 });
    return out;
  };
  const SHA = 'c'.repeat(64);
  const WRITTEN: Readonly<Record<string, PendingAnswers>> = {
    empty: { v: 1, identity: SHA, decisions: [], values: [], confirmed: [] },
    one: { v: 1, identity: SHA, decisions: [{ id: 'web.vhost.ab12', option: 'act', sha: SHA, at: T1 }], values: [], confirmed: [] },
    every_list: {
      v: 1,
      identity: SHA,
      decisions: [{ id: 'web.vhost.ab12', option: 'act', sha: SHA, at: T2 }, { id: 'api_config.database_account', option: 'reset', sha: SHA, at: T0 }],
      // a value that SPELLS a time key, quotes, a backslash and text beyond ASCII: never a row's time
      values: [
        { label: L1, enter: null, value: `he typed "at":"2020-01-01T00:00:00.000Z" \\ ünïcödé ✓`, at: T1 },
        { label: L2, enter: 'none', value: 'db.example.org', at: T2 },
      ],
      confirmed: [{ id: 'host.fapolicyd', sha: SHA, at: T1, asked: 20 }, { id: 'web.vhost.ab12', sha: SHA, at: T0, asked: 7 }],
    },
  };
  /** Files init cannot read (parsePending null) — each a single line, as a corrupted write would leave it. */
  const CORRUPT: Readonly<Record<string, string>> = {
    not_json: 'not as init writes it\n',
    empty_bytes: '',
    trailing_garbage: `${written(WRITTEN.one as PendingAnswers).trimEnd()}x\n`,
    time_without_ms: written(WRITTEN.one as PendingAnswers).replace(T1, '2026-11-29T09:00:00Z'),
    time_two_digit_ms: written(WRITTEN.one as PendingAnswers).replace(T1, '2026-11-29T09:00:00.00Z'),
    extra_key: written(WRITTEN.one as PendingAnswers).replace('"option":"act"', '"option":"act","x":1'),
    missing_key: written(WRITTEN.one as PendingAnswers).replace(',"option":"act"', ''),
    short_identity: written(WRITTEN.one as PendingAnswers).replace(`"identity":"${SHA}"`, `"identity":"${SHA.slice(1)}"`),
    version_two: written(WRITTEN.one as PendingAnswers).replace('"v":1', '"v":2'),
    word_upper: written(WRITTEN.one as PendingAnswers).replace('"option":"act"', '"option":"Act"'),
    not_a_list: written(WRITTEN.empty as PendingAnswers).replace('"values":[]', '"values":{}'),
    truncated: written(WRITTEN.every_list as PendingAnswers).slice(0, 200),
    // C11 S4 F3: a confirmation names how many changes its question asked about — a whole count, one at least
    confirmed_without_asked: written(WRITTEN.every_list as PendingAnswers).replace(',"asked":20', ''),
    confirmed_asked_zero: written(WRITTEN.every_list as PendingAnswers).replace('"asked":20', '"asked":0'),
    confirmed_asked_text: written(WRITTEN.every_list as PendingAnswers).replace('"asked":20', '"asked":"20"'),
    confirmed_asked_fraction: written(WRITTEN.every_list as PendingAnswers).replace('"asked":20', '"asked":2.5'),
  };
  /** What install.sh's --abort says of <text>, held equal to the one wording (support/kept_answers_words.ts) for <times>. */
  const shellSays = (text: string, times: readonly string[] | null, name: string): void => {
    const dir = state(text);
    const run = lib('forget_kept_answers', dir);
    expect(run.code, run.err).toBe(0);
    expect(run.out, name).toBe(`${abortForgotLine(INSTALL_SH_SPEAKER, times, join(dir, PENDING_ANSWERS_NAME))}\n`);
    expect(existsSync(join(dir, PENDING_ANSWERS_NAME))).toBe(false);
  };

  test("every file init's writer makes is read: the times are pendingRunTimes', each once, oldest first by instant", () => {
    for (const [name, answers] of Object.entries(WRITTEN)) {
      const text = written(answers);
      const times = pendingRunTimes(text);
      expect(times, name).not.toBeNull();
      shellSays(text, times, name);
    }
    expect(pendingRunTimes(written(WRITTEN.every_list as PendingAnswers))).toEqual([T0, T1, T2]); // the fixture holds what it says
    // no trailing newline: init reads it all the same, and so does install.sh
    const bare = written(WRITTEN.one as PendingAnswers).trimEnd();
    shellSays(bare, pendingRunTimes(bare), 'no trailing newline');
    // nothing kept: the same words too
    expect(lib('forget_kept_answers', state(null)).out).toBe(`${abortNothingLine(INSTALL_SH_SPEAKER)}\n`);
  });

  test('every file init cannot read is not read: said as such, no time quoted', () => {
    for (const [name, text] of Object.entries(CORRUPT)) {
      expect(parsePending(text), name).toBeNull();
      shellSays(text, null, name);
    }
  });

  // Review of 57e43bb95e #2/#3: how a string is SPELLED. A text (label, enter, value) may use any
  // JSON escape — both readers admit it (the same text, whoever wrote it); a word, a hash or a time
  // has one spelling, the literal one — both readers refuse an escaped one. One probe set, both
  // readers, each spelling its own case; the one split left (an escape that decodes to a control
  // character: install.sh's regex cannot decode) is pinned below as init-only.
  test('a string spelled with JSON escapes: both readers agree, spelling by spelling', () => {
    const value = (spelling: string) => written({ ...(WRITTEN.empty as PendingAnswers), values: [{ label: L1, enter: null, value: 'x', at: T1 }] }).replace('"value":"x"', `"value":"${spelling}"`);
    const word = (spelling: string) => written(WRITTEN.one as PendingAnswers).replace('"id":"web.vhost.ab12"', `"id":"${spelling}"`);
    const both: readonly (readonly [string, string, boolean])[] = [
      ['value: solidus escaped', value('a\\/b'), true],
      ['value: a letter as \\u0041', value('\\u0041'), true],
      ['value: é as \\u00e9', value('caf\\u00e9'), true],
      ['value: é as \\u00E9 (upper hex)', value('caf\\u00E9'), true],
      ['value: é raw', value('café'), true],
      ['value: quote and backslash', value('\\"\\\\'), true],
      ['value: a surrogate pair', value('\\ud83d\\ude00'), true],
      ['value: a bad escape', value('\\x41'), false],
      ['value: a short \\u', value('\\u41'), false],
      ['id: a letter as \\u0061', word('\\u0061.b'), false],
      ['id: solidus escaped', word('a\\/b'), false],
      ['id: literal', word('a.b'), true],
    ];
    for (const [name, text, read] of both) {
      expect(parsePending(text) !== null, name).toBe(read);
      shellSays(text, read ? [T1] : null, name);
    }
  });

  // What install.sh's shape check does not hold (it has no JSON decoder and no question list): a
  // file init's writer never makes. Pinned, so a change on either side is seen.
  test('the files only init refuses — none of them its writer makes — are pinned', () => {
    const one = written(WRITTEN.one as PendingAnswers);
    const withValue = (value: string, label = L1) => written({ ...(WRITTEN.empty as PendingAnswers), values: [{ label, enter: null, value, at: T1 }] });
    const only = {
      unknown_label: withValue('x', 'Not a question init asks'),
      escaped_control: withValue('x').replace('"value":"x"', '"value":"\\u0001"'),
      over_1024: withValue('x'.repeat(1025)),
      // a TEXT escape that decodes to a control character: JSON's own spelling, so install.sh's
      // regex admits it; what it decodes to is not a text init keeps (review of 57e43bb95e #2/#3)
      escaped_tab: withValue('x').replace('"value":"x"', '"value":"a\\tb"'),
      escaped_newline: withValue('x').replace('"value":"x"', '"value":"a\\nb"'),
    };
    for (const [name, text] of Object.entries(only)) {
      expect(parsePending(text), name).toBeNull();
      shellSays(text, [T1], name);
    }
    // and one init reads that install.sh does not: keys in another order
    const reordered = one.replace(`{"id":"web.vhost.ab12","option":"act","sha":"${SHA}","at":"${T1}"}`, `{"at":"${T1}","id":"web.vhost.ab12","option":"act","sha":"${SHA}"}`);
    expect(pendingRunTimes(reordered)).toEqual([T1]);
    shellSays(reordered, null, 'reordered');
    // another layout (not the writer's bytes): refused by BOTH since beta9 review of 8baab869cf #5
    const pretty = `${JSON.stringify(WRITTEN.one, null, 2)}\n`;
    expect(parsePending(pretty)).toBeNull();
    shellSays(pretty, null, 'pretty');
  });

  test("PENDING_AT_RE admits exactly the times init's grammar admits", () => {
    const re = shConst('PENDING_AT_RE');
    const probes = [T1, T0, '2026-11-29T09:00:00Z', '2026-11-29T09:00:00.0Z', '2026-11-29T09:00:00.00Z', '2026-11-29T09:00:00.0000Z', '2026-11-29T09:00:00.000z', '2026-11-29T09:00:00.000+00:00', '2026-11-29 09:00:00.000Z', '12026-11-29T09:00:00.000Z', '2026-1-29T09:00:00.000Z', '2026-11-29T09:00:00.000ZZ', '٢٠٢٦-11-29T09:00:00.000Z', '9999-99-99T99:99:99.999Z'];
    for (const at of probes) {
      const init = parsePending(written({ ...(WRITTEN.empty as PendingAnswers), confirmed: [{ id: 'a.b', sha: SHA, at, asked: 1 }] })) !== null;
      const sh = spawnSync('grep', ['-Eqx', re], { input: `${at}\n`, env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' } }).status === 0;
      expect(sh, at).toBe(init);
    }
  });

  // beta9 review of 8baab869cf #5: `asked` (C11 S4 F3) held the same way — one probe set, init's
  // grammar (parsePending, the row as JSON text) against the sh regex kept_answers_read uses.
  test("PENDING_ASKED_RE admits exactly the counts init's grammar admits (and kept_answers_read uses it)", () => {
    const re = shConst('PENDING_ASKED_RE');
    expect(readFileSync(INSTALL_SH, 'utf8')).toContain('\\"asked\\":$PENDING_ASKED_RE\\\\}');
    const row = written({ ...(WRITTEN.empty as PendingAnswers), confirmed: [{ id: 'a.b', sha: SHA, at: T1, asked: 1 }] });
    expect(row).toContain('"asked":1}');
    const probes = ['1', '7', '20', '999999999', '1000000000', '9007199254740991', '0', '-1', '01', '00', '2.5', '1.0', '1e3', '1E3', '"20"', '+1', ' 1', 'null', 'true', '٢'];
    let admitted = 0;
    for (const asked of probes) {
      const init = parsePending(row.replace('"asked":1}', `"asked":${asked}}`)) !== null;
      const sh = spawnSync('grep', ['-Eqx', re], { input: `${asked}\n`, env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' } }).status === 0;
      expect(sh, asked).toBe(init);
      if (init) admitted += 1;
    }
    expect(admitted).toBe(4); // the probe set has both sides: 1, 7, 20, 999999999
  });
});

describe('install.sh main', () => {
  const root = process.getuid?.() === 0;
  test.skipIf(root)('as a non-root user, main refuses with exit 3 before touching anything', () => {
    const run = spawnSync('sh', [INSTALL_SH, 'test_instance', '--source', '/nonexistent'], { encoding: 'utf8' });
    expect(run.status).toBe(3);
    expect(run.stderr).toContain('run as root');
  });
});

/**
 * fapolicyd (measured, RHEL 9.8, fapolicyd 1.4.5 default rules): root may execute the untrusted Bun,
 * but that Bun may not read the TypeScript it runs ("EPERM reading …/cli.ts"). install.sh probes the
 * read before the hand-over; denied, it writes ONE rule file for the STAGED Bun's directory (by
 * directory, no trust entry, nothing run by hand: C7 campaign 2026-11-30, S4 F6), has fapolicyd read
 * it and probes again.
 */
describe('install.sh fapolicyd_gate', () => {
  const dir = scratchDir('dd_install_sh_fapolicyd', { realpath: true });
  const shims = join(dir, 'bin');
  const stage = join(dir, 'stage');
  const bun = join(stage, 'bun', 'bun');
  const rules = join(dir, 'rules.d');
  const file = join(rules, `${FAPOLICYD_RULES_PREFIX}${initFapolicydRulesName('museum_org')}.rules`);
  const marker = join(dir, 'ran');
  const calls = join(dir, 'systemctl.log');
  beforeAll(() => {
    mkdirSync(shims, { recursive: true });
    mkdirSync(join(stage, 'bun'), { recursive: true, mode: 0o700 });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** The scratch directories are this account's, never root's: the two judgements are stubbed HERE only (their own tests are below). */
  const JUDGED = 'closed_dir() { :; }; root_only_dir() { :; }; ';
  /**
   * C11 S4 F1: fapolicyd reads rules.d by fapolicyd_load — the reload, the restart ONLY as its
   * fallback. Here fagenrules is absent (a path that is not there, whatever the host has): the legs
   * below drive the fallback restart; the reload legs (fapolicyd's MainPID never changes) set
   * FAPOLICYD_FAGENRULES to a stand-in after this.
   */
  const NO_FAGENRULES = `FAPOLICYD_FAGENRULES='${join(dir, 'no_fagenrules')}'; `;

  /**
   * fapolicyd active or not (a `systemctl` shim that logs), and a fake Bun whose read is `reads`:
   * 'yes', 'no', or 'after_rules' (denied until the rule file is there AND fapolicyd was restarted).
   */
  /**
   * Every systemctl call the shim logged but is-active — try-restart, restart, stop, start, kill,
   * reload-or-restart… (beta9 review of 8baab869cf #4): a "no restart" leg holds by ANY verb, not
   * only the one the door's fallback uses.
   */
  const systemctlChanges = (log: string) => log.split('\n').filter(line => line !== '' && line !== 'load' && line !== 'probe' && !line.startsWith('is-active ')).length; // 'load' / 'probe': the fagenrules and staged-Bun stand-ins' own lines

  function gate(active: boolean, reads: 'yes' | 'no' | 'after_rules', options: { bun?: string; prelude?: string } = {}): { code: number; out: string; err: string; ran: boolean; restarts: number } {
    rmSync(calls, { force: true });
    writeFileSync(join(shims, 'systemctl'), `#!/bin/sh\necho "$*" >> ${calls}\n[ "$*" = 'is-active --quiet fapolicyd' ] && exit ${active ? 0 : 3}\n[ "$*" = 'try-restart fapolicyd' ] && exit 0\nexit 1\n`);
    chmodSync(join(shims, 'systemctl'), 0o755);
    const allowed = reads === 'yes' ? 'true' : reads === 'no' ? 'false' : `[ -f ${file} ] && grep -qx 'try-restart fapolicyd' ${calls}`;
    const target = options.bun ?? bun;
    writeFileSync(target, `#!/bin/sh\necho "$@" > ${marker}\n${allowed}\n`);
    chmodSync(target, 0o755);
    rmSync(marker, { force: true });
    const run = spawnSync(
      'sh',
      ['-c', `script=$0; set -- --lib "$@"; . "$script"; shift; ${TIMEOUT_SHIM}\n${NO_FAGENRULES}${options.prelude ?? JUDGED}FAPOLICYD_RULES_DIR='${rules}'; fapolicyd_gate "$@"`, INSTALL_SH, target, '/opt/x/src/provision/cli.ts', '/opt/x/empty.bunfig.toml', 'museum_org', stage],
      { encoding: 'utf8', env: { PATH: `${shims}:/usr/bin:/bin:/usr/sbin:/sbin`, LC_ALL: 'C' } },
    );
    const log = existsSync(calls) ? readFileSync(calls, 'utf8') : '';
    return { code: run.status ?? -1, out: run.stdout, err: run.stderr, ran: existsSync(marker), restarts: systemctlChanges(log) };
  }
  const fresh = () => {
    rmSync(rules, { recursive: true, force: true });
    mkdirSync(rules);
  };

  test('the constants are the renderer\'s', () => {
    expect(shConst('FAPOLICYD_RULES_DIR')).toBe(FAPOLICYD_RULES_DIR);
    expect(shConst('FAPOLICYD_RULES_PREFIX')).toBe(FAPOLICYD_RULES_PREFIX);
  });

  test('init_rules_text is the one renderer\'s file, byte for byte', () => {
    const judged = judgeClosedRuntimeDir('/var/lib/dedalo_publication_host_init/museum_org/stage/bun', path => ({ type: 'dir', uid: 0, mode: path.endsWith('/bun') ? 0o700 : 0o755 }));
    if (!judged.ok) throw new Error(judged.reason);
    const got = lib('init_rules_text', 'museum_org', '/var/lib/dedalo_publication_host_init/museum_org/stage/bun');
    expect(got.code).toBe(0);
    expect(got.out).toBe(renderFapolicydRules(installerFapolicydRules('museum_org', judged.runtime)));
    expect(got.out).toContain('allow perm=execute all : dir=/var/lib/dedalo_publication_host_init/museum_org/stage/bun/\nallow perm=open dir=/var/lib/dedalo_publication_host_init/museum_org/stage/bun/ : all\n');
  });

  test('fapolicyd inactive: nothing is probed, nothing written', () => {
    fresh();
    expect(gate(false, 'no')).toMatchObject({ code: 0, err: '', ran: false, restarts: 0 });
    expect(readdirSync(rules)).toEqual([]);
  });

  test('active and the read allowed: through, nothing written; the probe ran with the hand-over flags and the empty bunfig', () => {
    fresh();
    const got = gate(true, 'yes');
    expect(got).toMatchObject({ code: 0, restarts: 0 });
    expect(readdirSync(rules)).toEqual([]);
    expect(readFileSync(marker, 'utf8')).toContain(`${BUN_HANDOVER_FLAGS.join(' ')} --config=/opt/x/empty.bunfig.toml -e require('node:fs').readFileSync('/opt/x/src/provision/cli.ts')`);
  });

  test('active and the read denied: the rule file is written for the staged Bun\'s directory, fapolicyd restarted once, and the run goes on — no trust entry, nothing to run by hand', () => {
    fresh();
    // an earlier file of this name (other text): its copy is dropped once the gate is through
    writeFileSync(file, `# dedalo-fapolicyd-rules: ${initFapolicydRulesName('museum_org')}\nallow perm=execute all : dir=/opt/earlier/\n`);
    const got = gate(true, 'after_rules');
    expect(got.err).toBe('');
    expect(got).toMatchObject({ code: 0, restarts: 1 });
    expect(existsSync(join(stage, 'rules.before'))).toBe(false);
    expect(got.out).toContain(`fapolicyd is running: wrote ${file}`);
    expect(readFileSync(file, 'utf8').split('\n').filter(line => !line.startsWith('# GENERATED'))).toEqual(
      lib('init_rules_text', 'museum_org', join(stage, 'bun'))
        .out.split('\n')
        .filter(line => !line.startsWith('# GENERATED')),
    );
    expect(readFileSync(file, 'utf8')).toContain(`allow perm=execute all : dir=${join(stage, 'bun')}/\nallow perm=open dir=${join(stage, 'bun')}/ : all\n`);
    expect(lstatSync(file).mode & 0o777).toBe(0o644);
    expect(`${got.out}${got.err}`).not.toMatch(/fapolicyd-cli|trust-file|trust\.d/);
    expect(readdirSync(rules)).toEqual([`${FAPOLICYD_RULES_PREFIX}pubhost-init-museum_org.rules`]);
  });

  test('still denied with the file loaded: exit 3, the file named, and how to see which rule decided — the file undone', () => {
    fresh();
    const got = gate(true, 'no');
    expect(got.code).toBe(3);
    // the load, then the undo's restart without this run's rule (ruling on 9670b68a47)
    expect(got.restarts).toBe(2);
    expect(readdirSync(rules)).toEqual([]);
    expect(got.err).toContain(`fapolicyd still denies ${bun} the code it runs (/opt/x/src/provision/cli.ts) with ${file} loaded`);
    expect(got.err).toContain('ausearch -m fanotify -ts recent');
    expect(got.err).not.toMatch(/fapolicyd-cli --file|trust-file/);
  });

  test("an operator's file of that name is refused and kept", () => {
    fresh();
    writeFileSync(file, '# mine\nallow perm=any all : all\n');
    const got = gate(true, 'after_rules');
    expect(got.code).toBe(3);
    expect(got.err).toContain(`${file} is not Dédalo's`);
    expect(readFileSync(file, 'utf8')).toBe('# mine\nallow perm=any all : all\n');
    expect(got.restarts).toBe(0);
  });

  // Review febefad040 F2: this case asserted the REFUSAL TEXT of a denied installed Bun and nothing
  // of how a re-run gets through. A model of fapolicyd instead: `try-restart fapolicyd` loads every
  // rules.d file (as its ExecStartPre does), and the fake Bun reads only when a LOADED line lets a
  // program of its own directory run — so each case below is decided by what is written and loaded.
  describe('the INSTALLED Bun (a re-run): admitted by the instance\'s own rule file, loaded — never by the every-file rule', () => {
    const installedDir = join(dir, 'installed');
    const installed = join(installedDir, 'bun');
    const loaded = join(dir, 'fapolicyd.loaded');
    const instanceFile = join(rules, `${FAPOLICYD_RULES_PREFIX}${fapolicydRulesName('museum_org')}.rules`);
    const instanceRules = `# dedalo-fapolicyd-rules: ${fapolicydRulesName('museum_org')}\nallow perm=execute all : dir=${installedDir}/\nallow perm=open dir=${installedDir}/ : dir=/opt/x/\n`;

    function rerun(restartFails = false): { code: number; out: string; err: string; restarts: number } {
      mkdirSync(installedDir, { recursive: true });
      rmSync(calls, { force: true });
      writeFileSync(
        join(shims, 'systemctl'),
        `#!/bin/sh\necho "$*" >> ${calls}\n[ "$*" = 'is-active --quiet fapolicyd' ] && exit 0\nif [ "$*" = 'try-restart fapolicyd' ]; then ${restartFails ? 'exit 1' : `cat ${rules}/*.rules > ${loaded} 2>/dev/null; exit 0`}; fi\nexit 1\n`,
      );
      chmodSync(join(shims, 'systemctl'), 0o755);
      writeFileSync(installed, `#!/bin/sh\ngrep -qxF "allow perm=execute all : dir=$(dirname "$0")/" ${loaded} 2>/dev/null\n`);
      chmodSync(installed, 0o755);
      const run = spawnSync(
        'sh',
        ['-c', `script=$0; set -- --lib "$@"; . "$script"; shift; ${TIMEOUT_SHIM}\n${NO_FAGENRULES}${JUDGED}FAPOLICYD_RULES_DIR='${rules}'; fapolicyd_gate "$@"`, INSTALL_SH, installed, '/opt/x/src/provision/cli.ts', '/opt/x/empty.bunfig.toml', 'museum_org', stage],
        { encoding: 'utf8', env: { PATH: `${shims}:/usr/bin:/bin:/usr/sbin:/sbin`, LC_ALL: 'C' } },
      );
      const log = existsSync(calls) ? readFileSync(calls, 'utf8') : '';
      return { code: run.status ?? -1, out: run.stdout, err: run.stderr, restarts: systemctlChanges(log) };
    }
    const noInitRule = () => expect(readdirSync(rules).filter(name => name.includes('pubhost-init-'))).toEqual([]);

    test('its rule file written AND loaded: through, fapolicyd untouched, nothing written', () => {
      fresh();
      writeFileSync(instanceFile, instanceRules);
      writeFileSync(loaded, instanceRules);
      expect(rerun()).toMatchObject({ code: 0, out: '', err: '', restarts: 0 });
      expect(readdirSync(rules)).toEqual([basename(instanceFile)]);
    });

    test('written but NEVER LOADED (the run that wrote it stopped before its load): install.sh loads it before the hand-over, and the re-run goes on — init could not have started to ask for that load', () => {
      fresh();
      writeFileSync(instanceFile, instanceRules);
      rmSync(loaded, { force: true });
      const got = rerun();
      expect(got.err).toBe('');
      expect(got).toMatchObject({ code: 0, restarts: 1 });
      expect(got.out).toContain(`had not loaded ${instanceFile}`);
      expect(readFileSync(instanceFile, 'utf8')).toBe(instanceRules);
      noInitRule();
    });

    test('no rule file of the instance: stopped before anything runs, fapolicyd untouched, and the way through is named — the kit, whose staged Bun brings its own rule', () => {
      fresh();
      rmSync(loaded, { force: true });
      const got = rerun();
      expect(got).toMatchObject({ code: 3, restarts: 0 });
      expect(got.err).toContain(instanceFile);
      expect(got.err).toContain('with the kit (--kit, or --source)');
      expect(readdirSync(rules)).toEqual([]);
    });

    test("a file of that name that is not Dédalo's is not loaded on our word; loaded and still denied, or a restart that fails: stopped, never the every-file rule", () => {
      fresh();
      rmSync(loaded, { force: true });
      writeFileSync(instanceFile, `# mine\nallow perm=execute all : dir=${installedDir}/\n`);
      expect(rerun()).toMatchObject({ code: 3, restarts: 0 });
      // Ours, loaded, and it does not name this Bun's directory (a file of an older layout).
      writeFileSync(instanceFile, instanceRules.replaceAll(`${installedDir}/`, '/opt/elsewhere/'));
      const stale = rerun();
      expect(stale).toMatchObject({ code: 3, restarts: 1 });
      expect(stale.err).toContain(`with ${instanceFile} loaded`);
      writeFileSync(instanceFile, instanceRules);
      rmSync(loaded, { force: true });
      const failed = rerun(true);
      expect(failed).toMatchObject({ code: 3, restarts: 1 });
      expect(failed.err).toContain(`fapolicyd did not read ${instanceFile}: fagenrules --load did not make it, and it did not restart`);
      noInitRule();
    });
  });

  // Checkpoint review #3/#5: every probe (PROBE_S, 1 s here
  // where one hangs; the shipped 5 s elsewhere, or a slow machine reads as a hang) and every restart (FAPOLICYD_RESTART_LIMIT,
  // 2 s here) on the INSTALLING paths is bounded, and a bound that is hit is "NOT confirmed" — never
  // read as denied (no restart, no rule written for a probe nobody answered, no "still denies").
  // Ruling on 9670b68a47: a refused run never leaves the staged Bun's trust rule in rules.d — the
  // gate undoes the file it wrote (removed, or this run's copy put back) and restarts, bounded; an
  // undo it cannot confirm names the file and the root command that finishes it.
  describe('bounded: a probe or a restart that never answers', () => {
    const installedDir = join(dir, 'installed_bounded');
    const installed = join(installedDir, 'bun');
    const restartedFlag = join(dir, 'restarted');
    // the kept-out copy (review cc24d90150 #6): no leg leaves it for the next, pass or fail
    const keptOut = join(dirname(stage), `${basename(file)}.before`);
    afterEach(() => rmSync(keptOut, { force: true }));
    const instanceFile = join(rules, `${FAPOLICYD_RULES_PREFIX}${fapolicydRulesName('museum_org')}.rules`);
    type Restart = 'loads' | 'hangs' | 'fails' | 'locks';
    const RESTART: Record<Restart, string> = {
      loads: `: > ${restartedFlag}; exit 0`,
      hangs: 'exec sleep 600',
      fails: 'exit 1',
      // the rules directory can no longer be written (the undo's removal fails), and the restart fails
      locks: `chmod 555 ${rules}; exit 1`,
    };
    /**
     * probe: hangs | denied | deniedThenHangs / deniedThenAllowed (denied until a restart);
     * restarts: what the 1st, 2nd… `try-restart` does (the last one repeats).
     */
    function bounded(target: string, probe: 'allowed' | 'hangs' | 'denied' | 'deniedThenHangs' | 'deniedThenAllowed', restarts: Restart[], prelude = '', active = true) {
      rmSync(calls, { force: true });
      rmSync(restartedFlag, { force: true });
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      const cases = restarts.map((what, at) => `${at === restarts.length - 1 ? '*' : at + 1}) ${RESTART[what]} ;;`).join(' ');
      writeFileSync(
        join(shims, 'systemctl'),
        `#!/bin/sh\necho "$*" >> ${calls}\n[ "$*" = 'is-active --quiet fapolicyd' ] && exit ${active ? 0 : 3}\nif [ "$*" = 'try-restart fapolicyd' ]; then\n  case $(grep -cx 'try-restart fapolicyd' ${calls}) in ${cases} esac\nfi\nexit 1\n`,
      );
      chmodSync(join(shims, 'systemctl'), 0o755);
      const script = {
        allowed: 'exit 0',
        hangs: 'exec sleep 600',
        denied: 'exit 1',
        deniedThenHangs: `[ -e ${restartedFlag} ] && exec sleep 600\nexit 1`,
        deniedThenAllowed: `[ -e ${restartedFlag} ] && exit 0\nexit 1`,
      }[probe];
      // every run of the staged Bun (each fapolicyd probe) logged in order with the loads and systemctl
      writeFileSync(target, `#!/bin/sh\necho probe >> ${calls}\n${script}\n`);
      chmodSync(target, 0o755);
      const started = Date.now();
      const run = spawnSync(
        'sh',
        ['-c', `script=$0; set -- --lib "$@"; . "$script"; shift; ${TIMEOUT_SHIM}\n${NO_FAGENRULES}${JUDGED}${prelude}FAPOLICYD_RULES_DIR='${rules}'; PROBE_S=\${HUNG_S:-${/hangs/i.test(probe) ? 1 : 5}}; FAPOLICYD_RESTART_LIMIT=2; fapolicyd_gate "$@"`, INSTALL_SH, target, '/opt/x/src/provision/cli.ts', '/opt/x/empty.bunfig.toml', 'museum_org', stage],
        { encoding: 'utf8', env: { PATH: `${shims}:/usr/bin:/bin:/usr/sbin:/sbin`, LC_ALL: 'C' }, timeout: 15000 },
      );
      chmodSync(rules, 0o755);
      const log = existsSync(calls) ? readFileSync(calls, 'utf8') : '';
      return { code: run.status ?? -1, out: run.stdout, err: run.stderr, took: Date.now() - started, restarts: systemctlChanges(log) };
    }
    /** rules.d as fapolicyd would read it: every name and its text. */
    const seen = () => readdirSync(rules).sort().map(name => [name, readFileSync(join(rules, name), 'utf8')]);
    const ourInstanceRules = () => `# dedalo-fapolicyd-rules: ${fapolicydRulesName('museum_org')}\nallow perm=execute all : dir=${installedDir}/\n`;
    const READ_WHY = 'read why: systemctl status fapolicyd; fagenrules --check';
    const BY_HAND = `As root: rm -f ${file} && systemctl restart fapolicyd`; // sh_quote: a plain path stays bare
    const UNDONE = `${file} was removed again, and fapolicyd read rules.d without this run's rule (RESTARTED: fagenrules --load did not make it)`;
    /** fapolicyd_load_failed: the fallback restart hung (4), or failed (1). */
    const HUNG = (path: string) => `fapolicyd did not read ${path}: fagenrules --load did not make it, and its restart did not finish within 2 s (whether it read the file is NOT confirmed) — read why: systemctl status fapolicyd; journalctl -u fapolicyd; fagenrules --check`;
    const FAILED = (path: string) => `fapolicyd did not read ${path}: fagenrules --load did not make it, and it did not restart — ${READ_WHY}`;
    const UNDO_HUNG = (head: string, what: string, unconfirmed: string) => `${head}, but fagenrules --load did not make fapolicyd read rules.d, and its restart ${what} did not finish (within 2 s): ${unconfirmed}. As root: systemctl restart fapolicyd — and read why: systemctl status fapolicyd; journalctl -u fapolicyd`;

    test('the staged Bun\'s FIRST probe never answers: stopped at its bound, NOT confirmed — no rule written, no restart', () => {
      fresh();
      const before = seen();
      const got = bounded(bun, 'hangs', ['loads']);
      expect(got).toMatchObject({ code: 3, restarts: 0 });
      expect(got.took).toBeLessThan(10000);
      expect(got.err).toBe(`install.sh: whether fapolicyd lets ${bun} read the code it runs (/opt/x/src/provision/cli.ts) is NOT confirmed: the check did not answer within 1 s. fapolicyd and its rules were not touched — read why: systemctl status fapolicyd; ausearch -m fanotify -ts recent; then run install.sh again\n`);
      expect(seen()).toEqual(before);
    }, 20000);

    test('the staged Bun\'s probe AFTER the load never answers: NOT confirmed, never "still denies" — and its rule undone', () => {
      fresh();
      const before = seen();
      const got = bounded(bun, 'deniedThenHangs', ['loads']);
      expect(got).toMatchObject({ code: 3, restarts: 2 });
      expect(got.took).toBeLessThan(10000);
      expect(got.err).toBe(`install.sh: whether fapolicyd lets ${bun} read the code it runs (/opt/x/src/provision/cli.ts) with ${file} loaded is NOT confirmed: the check did not answer within 1 s — read why: systemctl status fapolicyd; ausearch -m fanotify -ts recent; then run install.sh again. ${UNDONE}\n`);
      expect(seen()).toEqual(before);
    }, 20000);

    test('the staged Bun still denied with its rule loaded: the rule is undone, rules.d as before', () => {
      fresh();
      const before = seen();
      const got = bounded(bun, 'denied', ['loads']);
      expect(got).toMatchObject({ code: 3, restarts: 2 });
      expect(got.err).toContain(`fapolicyd still denies ${bun} the code it runs (/opt/x/src/provision/cli.ts) with ${file} loaded`);
      expect(got.err).toEndWith(`. ${UNDONE}\n`);
      expect(seen()).toEqual(before);
    }, 20000);

    test('the INSTALLED Bun\'s first probe never answers: NOT confirmed — fapolicyd not restarted, its rule file as it was', () => {
      fresh();
      writeFileSync(instanceFile, ourInstanceRules());
      const before = seen();
      const got = bounded(installed, 'hangs', ['loads']);
      expect(got).toMatchObject({ code: 3, restarts: 0 });
      expect(got.took).toBeLessThan(10000);
      expect(got.err).toContain(`whether fapolicyd lets ${installed} read the code it runs (/opt/x/src/provision/cli.ts) is NOT confirmed: the check did not answer within 1 s`);
      expect(seen()).toEqual(before);
    }, 20000);

    test('the INSTALLED Bun\'s probe after loading its rule file never answers: NOT confirmed, never "still denies"', () => {
      fresh();
      writeFileSync(instanceFile, ourInstanceRules());
      const before = seen();
      const got = bounded(installed, 'deniedThenHangs', ['loads']);
      expect(got).toMatchObject({ code: 3, restarts: 1 });
      expect(got.err).toContain(`with ${instanceFile} loaded is NOT confirmed: the check did not answer within 1 s`);
      expect(got.err).not.toContain('still denies');
      expect(seen()).toEqual(before);
    }, 20000);

    test('a restart that never finishes, then the undo\'s restart does: "did not restart (within 2 s)", the rule undone, rules.d as before', () => {
      fresh();
      const before = seen();
      const got = bounded(bun, 'deniedThenAllowed', ['hangs', 'loads']);
      expect(got).toMatchObject({ code: 3, restarts: 2 });
      expect(got.took).toBeLessThan(10000);
      expect(got.err).toBe(`install.sh: ${HUNG(file)}. ${UNDONE}\n`);
      expect(seen()).toEqual(before);
    }, 20000);

    test('a restart that fails, then the undo\'s restart does: the rule undone, rules.d as before', () => {
      fresh();
      const before = seen();
      const got = bounded(bun, 'deniedThenAllowed', ['fails', 'loads']);
      expect(got).toMatchObject({ code: 3, restarts: 2 });
      expect(got.err).toBe(`install.sh: ${FAILED(file)}. ${UNDONE}\n`);
      expect(seen()).toEqual(before);
    }, 20000);

    test('a file of this name from an earlier run, other text: put back as it was, not removed', () => {
      fresh();
      const earlier = `# dedalo-fapolicyd-rules: ${initFapolicydRulesName('museum_org')}\nallow perm=execute all : dir=/opt/earlier/\n`;
      writeFileSync(file, earlier);
      const before = seen();
      const got = bounded(bun, 'deniedThenAllowed', ['fails', 'loads']);
      expect(got).toMatchObject({ code: 3, restarts: 2 });
      expect(got.err).toEndWith(`. ${file} was put back as it was, and fapolicyd read rules.d without this run's rule (RESTARTED: fagenrules --load did not make it)\n`);
      expect(seen()).toEqual(before);
      expect(existsSync(join(stage, 'rules.before'))).toBe(false);
    }, 20000);

    test('the undo\'s restart never finishes either: the file is gone, the restart NOT confirmed — the line names the file and the root command', () => {
      fresh();
      const before = seen();
      const got = bounded(bun, 'deniedThenAllowed', ['hangs']);
      expect(got).toMatchObject({ code: 3, restarts: 2 });
      expect(got.took).toBeLessThan(10000);
      expect(got.err).toBe(`install.sh: ${HUNG(file)}. ${UNDO_HUNG(`${file} was removed again`, "to read rules.d without this run's rule", 'that it no longer lets the staged Bun run is NOT confirmed')}\n`);
      expect(seen()).toEqual(before);
    }, 20000);

    test.skipIf(process.getuid?.() === 0)('(needs a non-root runner: chmod does not bind root) the undo cannot remove the file: NOT confirmed — the line names the file and the root command, no second restart', () => {
      fresh();
      const got = bounded(bun, 'deniedThenAllowed', ['locks']);
      expect(got).toMatchObject({ code: 3, restarts: 1 });
      expect(got.err).toBe(`install.sh: ${FAILED(file)}. ${file} (this run's rule for the staged Bun) could not be removed: that fapolicyd no longer lets the staged Bun run is NOT confirmed. ${BY_HAND}\n`);
      expect(readdirSync(rules)).toEqual([basename(file)]);
    }, 20000);

    const asRoot = process.getuid?.() === 0;
    /** The text this run writes for the staged Bun (write_init_rules: printf '%s\n' "$(init_rules_text …)"). */
    const thisRunsText = () =>
      `${spawnSync('sh', ['-c', `script=$0; set -- --lib; . "$script"; FAPOLICYD_RULES_DIR='${rules}'; init_rules_text museum_org '${join(stage, 'bun')}'`, INSTALL_SH], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } }).stdout.replace(/\n+$/, '')}\n`;
    const earlierText = `# dedalo-fapolicyd-rules: ${initFapolicydRulesName('museum_org')}\nallow perm=execute all : dir=/opt/earlier/\n`;

    test('a file of this name with THIS run\'s text was there: left as it was, and fapolicyd restarted again — this run\'s restart may have loaded it', () => {
      fresh();
      writeFileSync(file, thisRunsText());
      const before = seen();
      const got = bounded(bun, 'deniedThenAllowed', ['fails', 'loads']);
      expect(got).toMatchObject({ code: 3, restarts: 2 });
      expect(got.err).toEndWith(`. ${file} is as it was before this run (this run did not change it); fapolicyd read rules.d again as it is (this run's load may have read it) (RESTARTED: fagenrules --load did not make it)\n`);
      expect(seen()).toEqual(before);
      expect(existsSync(join(stage, 'rules.before'))).toBe(false);
    }, 20000);

    test.skipIf(asRoot)('the earlier file cannot be put back: NOT confirmed, its text kept beside the stage and named, the root command restores it (never rm) — and the next run refuses until it is (needs a non-root runner: chmod does not bind root)', () => {
      fresh();
      rmSync(keptOut, { force: true });
      writeFileSync(file, earlierText);
      const got = bounded(bun, 'deniedThenAllowed', ['locks']);
      expect(got).toMatchObject({ code: 3, restarts: 1 });
      expect(got.err).toBe(`install.sh: ${FAILED(file)}. ${file} (this run's rule for the staged Bun) could not be put back as it was: that fapolicyd no longer lets the staged Bun run is NOT confirmed. Its earlier text is kept in ${keptOut}. As root: cp -p ${keptOut} ${file} && rm -f ${keptOut} && systemctl restart fapolicyd\n`);
      expect(got.err).not.toContain(`rm -f ${file}`);
      expect(readFileSync(keptOut, 'utf8')).toBe(earlierText);
      // the next run: the stage is cleared, the kept text is not — and nothing is written over it
      const refusal = `install.sh: refused: an earlier run could not put ${file} back as it was; its earlier text is kept in ${keptOut}. Nothing was changed (this run does not choose between the two texts). As root: cp -p ${keptOut} ${file} && rm -f ${keptOut} && systemctl restart fapolicyd — then run install.sh again\n`;
      const rulesThen = seen();
      const next = bounded(bun, 'deniedThenAllowed', ['loads']);
      expect(next).toMatchObject({ code: 3, restarts: 0, err: refusal });
      // review cc24d90150 #3: a run whose probe PASSES (this run's leftover rule is loaded) is refused the same
      const passing = bounded(bun, 'allowed', ['loads']);
      expect(passing).toMatchObject({ code: 3, restarts: 0, err: refusal });
      // review 51124c2a30 #2: and before fapolicyd's state — a host where fapolicyd is stopped is refused the same
      const stopped = bounded(bun, 'allowed', ['loads'], '', false);
      expect(stopped).toMatchObject({ code: 3, restarts: 0, err: refusal });
      expect(readFileSync(keptOut, 'utf8')).toBe(earlierText);
      expect(seen()).toEqual(rulesThen);
    }, 20000);

    test('put back, but the undo\'s restart never finishes: NOT confirmed — the root command only restarts (the file is already right)', () => {
      fresh();
      writeFileSync(file, earlierText);
      const before = seen();
      const got = bounded(bun, 'deniedThenAllowed', ['hangs']);
      expect(got).toMatchObject({ code: 3, restarts: 2 });
      expect(got.err).toEndWith(`. ${UNDO_HUNG(`${file} was put back as it was`, "to read rules.d without this run's rule", 'what fapolicyd has read is NOT confirmed')}\n`);
      expect(seen()).toEqual(before);
    }, 20000);

    test('a stale copy in the stage (an earlier run) is never put back: this run copies what IS there', () => {
      fresh();
      writeFileSync(join(stage, 'rules.before'), earlierText);
      const before = seen();
      const got = bounded(bun, 'deniedThenAllowed', ['fails', 'loads']);
      expect(got.err).toEndWith(`. ${UNDONE}\n`);
      expect(seen()).toEqual(before);
      expect(existsSync(join(stage, 'rules.before'))).toBe(false);
    }, 20000);

    /** install.sh run async; `signal` sent once the n-th `try-restart` has started (it hangs). */
    async function signalled(restarts: Restart[], atRestart: number, signal: NodeJS.Signals, options: { prepare?: () => void; path?: string; ready?: () => boolean; prelude?: string } = {}) {
      fresh();
      bounded(bun, 'deniedThenAllowed', ['loads']); // writes the shims
      fresh();
      options.prepare?.();
      rmSync(calls, { force: true });
      rmSync(restartedFlag, { force: true });
      const cases = restarts.map((what, at) => `${at === restarts.length - 1 ? '*' : at + 1}) ${RESTART[what]} ;;`).join(' ');
      writeFileSync(join(shims, 'systemctl'), `#!/bin/sh\necho "$*" >> ${calls}\n[ "$*" = 'is-active --quiet fapolicyd' ] && exit 0\nif [ "$*" = 'try-restart fapolicyd' ]; then\n  case $(grep -cx 'try-restart fapolicyd' ${calls}) in ${cases} esac\nfi\nexit 1\n`);
      const child = spawn(
        'sh',
        ['-c', `script=$0; set -- --lib "$@"; . "$script"; shift; ${TIMEOUT_SHIM}\n${NO_FAGENRULES}${JUDGED}${options.prelude ?? ''}FAPOLICYD_RULES_DIR='${rules}'; PROBE_S=5; FAPOLICYD_RESTART_LIMIT=2; fapolicyd_gate "$@"`, INSTALL_SH, bun, '/opt/x/src/provision/cli.ts', '/opt/x/empty.bunfig.toml', 'museum_org', stage],
        { env: { PATH: `${options.path ? `${options.path}:` : ''}${shims}:/usr/bin:/bin:/usr/sbin:/sbin`, LC_ALL: 'C' } },
      );
      let err = '';
      child.stderr.on('data', chunk => (err += chunk));
      const done = new Promise<NodeJS.Signals | number | null>(resolve => child.on('close', (code, sig) => resolve(sig ?? code)));
      const started = Date.now();
      const ready = options.ready ?? (() => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(line => line === 'try-restart fapolicyd').length : 0) >= atRestart);
      while (!ready()) {
        if (Date.now() - started > 8000) break;
        await Bun.sleep(50);
      }
      child.kill(signal);
      const ended = await done;
      const log = existsSync(calls) ? readFileSync(calls, 'utf8') : '';
      return { ended, err, took: Date.now() - started, restarts: systemctlChanges(log) };
    }

    test('TERM during the hung restart: the rule undone (removed, fapolicyd restarted), said, and the run dies of TERM — rules.d as before', async () => {
      fresh();
      const before = seen();
      const got = await signalled(['hangs', 'loads'], 1, 'SIGTERM');
      expect(got.ended).toBe('SIGTERM');
      expect(got.restarts).toBe(2);
      expect(got.took).toBeLessThan(10000);
      expect(got.err).toBe(`install.sh: stopped by SIGTERM with ${file} written. ${UNDONE}\n`);
      expect(seen()).toEqual(before);
    }, 20000);

    test('HUP during the undo\'s own hung restart: the file is gone, the restart NOT confirmed, the root command said', async () => {
      fresh();
      const before = seen();
      const got = await signalled(['fails', 'hangs'], 2, 'SIGHUP');
      expect(got.ended).toBe('SIGHUP');
      expect(got.took).toBeLessThan(10000);
      expect(got.err).toBe(`install.sh: stopped by SIGHUP while undoing ${file}: that it is undone is NOT confirmed. As root: systemctl restart fapolicyd\n`);
      expect(seen()).toEqual(before);
    }, 20000);

    test('same text, and the undo\'s restart never finishes: NOT confirmed — the root command only restarts (review cc24d90150 #5)', () => {
      fresh();
      writeFileSync(file, thisRunsText());
      const before = seen();
      const got = bounded(bun, 'deniedThenAllowed', ['fails', 'hangs']);
      expect(got).toMatchObject({ code: 3, restarts: 2 });
      expect(got.took).toBeLessThan(10000);
      expect(got.err).toEndWith(`. ${UNDO_HUNG(`${file} is as it was before this run (this run did not change it)`, 'to read rules.d as it is', 'what fapolicyd has read is NOT confirmed')}\n`);
      expect(seen()).toEqual(before);
      expect(existsSync(join(stage, 'rules.before'))).toBe(false);
    }, 20000);

    test('HUP during the same-text undo\'s restart: the remedy follows what IS left — only the restart, never a cp from the copy it removed (review cc24d90150 #4)', async () => {
      const got = await signalled(['fails', 'hangs'], 2, 'SIGHUP', { prepare: () => writeFileSync(file, thisRunsText()) });
      expect(got.ended).toBe('SIGHUP');
      expect(got.err).toEndWith(`install.sh: stopped by SIGHUP while undoing ${file}: that it is undone is NOT confirmed. As root: systemctl restart fapolicyd\n`);
      expect(got.err).not.toContain('cp -p');
      expect(readFileSync(file, 'utf8')).toBe(thisRunsText());
    }, 20000);

    test('INT during the undo BEFORE the earlier file is put back: the remedy restores it from the copy that is still there (review cc24d90150 #7)', async () => {
      const slow = join(dir, 'slow_cp');
      const cpLog = join(dir, 'cp.log');
      rmSync(slow, { recursive: true, force: true });
      rmSync(cpLog, { force: true });
      mkdirSync(slow);
      // the first cp (the copy kept before the write) is plain; the second (the put-back) takes 2 s
      writeFileSync(join(slow, 'cp'), `#!/bin/sh\necho x >> ${cpLog}\n[ "$(grep -c x ${cpLog})" -ge 2 ] && sleep 2\nexec /bin/cp "$@"\n`);
      chmodSync(join(slow, 'cp'), 0o755);
      try {
        const got = await signalled(['fails', 'loads'], 1, 'SIGINT', {
          prepare: () => writeFileSync(file, earlierText),
          path: slow,
          ready: () => existsSync(cpLog) && readFileSync(cpLog, 'utf8').split('\n').filter(Boolean).length >= 2,
        });
        expect(got.ended).toBe('SIGINT');
        expect(got.restarts).toBe(1);
        expect(got.err).toEndWith(`install.sh: stopped by SIGINT while undoing ${file}: that it is undone is NOT confirmed. As root: cp -p ${join(stage, 'rules.before')} ${file} && systemctl restart fapolicyd\n`);
        // the copy the command names is there, holds the earlier text; no half-written file in rules.d
        expect(readFileSync(join(stage, 'rules.before'), 'utf8')).toBe(earlierText);
        expect(readdirSync(rules)).toEqual([basename(file)]);
      } finally {
        rmSync(slow, { recursive: true, force: true });
        rmSync(cpLog, { force: true });
      }
    }, 20000);

    // Review 51124c2a30 #1/#5/#6: the write itself fails, no earlier file — nothing of this run is
    // in rules.d and fapolicyd was not restarted: nothing undone, no restart, and the line says so.
    test('the write fails, no earlier file: "stopped before writing" — nothing to undo, no restart, no stray .new', () => {
      fresh();
      const before = seen();
      // printf done, mv failed: the half-written .new is what a failed write can leave
      const got = bounded(bun, 'denied', ['loads'], `write_init_rules() { _file=$1/${FAPOLICYD_RULES_PREFIX}pubhost-init-$2.rules; printf '%s\\n' "$3" > "$_file.new"; die "cannot write $_file"; }; `);
      expect(got).toMatchObject({ code: 3, restarts: 0 });
      expect(got.err).toBe(`install.sh: cannot write ${file}\ninstall.sh: stopped before writing ${file}. this run had not written it, nor had fapolicyd read rules.d: nothing to undo\n`);
      expect(seen()).toEqual(before);
    }, 20000);

    test.skipIf(asRoot)('the write fails for real (rules.d not writable): the same — nothing to undo, no restart (needs a non-root runner: chmod does not bind root)', () => {
      fresh();
      chmodSync(rules, 0o555);
      const got = bounded(bun, 'denied', ['loads']);
      expect(got).toMatchObject({ code: 3, restarts: 0 });
      expect(got.err).toEndWith(`install.sh: cannot write ${file}\ninstall.sh: stopped before writing ${file}. this run had not written it, nor had fapolicyd read rules.d: nothing to undo\n`);
      expect(readdirSync(rules)).toEqual([]);
    }, 20000);

    // Review 51124c2a30 #4: a signal in the undo's first lines (here: while it quotes the remedy)
    // is never silent — the undo's own trap is armed before anything forks.
    test('TERM while the undo is still building its remedy: said, with what is left to do', async () => {
      const quoting = join(dir, 'quoting');
      rmSync(quoting, { force: true });
      fresh();
      bounded(bun, 'deniedThenAllowed', ['loads']); // the shims
      const got = await signalled(['fails', 'loads'], 1, 'SIGTERM', {
        prelude: `sh_quote() { : > ${quoting}; sleep 1; printf '%s' "$1"; }; `,
        ready: () => existsSync(quoting),
      });
      rmSync(quoting, { force: true });
      expect(got.ended).toBe('SIGTERM');
      expect(got.err).toBe(`install.sh: stopped by SIGTERM while undoing ${file}: that it is undone is NOT confirmed. As root: rm -f ${file} && systemctl restart fapolicyd\n`);
    }, 20000);

    // Review 51124c2a30 #3: the real way out is the EXIT trap — measured armed while STAGED_RULES is
    // set (at the restart, a callee of the window) and lifted once the gate is through.
    test('the window\'s traps are armed in step with the rule: armed at the restart, lifted when through', () => {
      fresh();
      const during = join(dir, 'traps_during');
      const after = join(dir, 'traps_after');
      rmSync(during, { force: true });
      rmSync(after, { force: true });
      bounded(bun, 'deniedThenAllowed', ['loads']); // the shims
      fresh();
      rmSync(restartedFlag, { force: true });
      const run = spawnSync(
        'sh',
        ['-c', `script=$0; set -- --lib "$@"; . "$script"; shift; ${TIMEOUT_SHIM}\n${JUDGED}FAPOLICYD_RULES_DIR='${rules}'; fapolicyd_restart() { trap > ${during}; : > ${restartedFlag}; }; fapolicyd_gate "$@"; trap > ${after}`, INSTALL_SH, bun, '/opt/x/src/provision/cli.ts', '/opt/x/empty.bunfig.toml', 'museum_org', stage],
        { encoding: 'utf8', env: { PATH: `${shims}:/usr/bin:/bin:/usr/sbin:/sbin`, LC_ALL: 'C' }, timeout: 15000 },
      );
      expect(run.status).toBe(0);
      const armed = readFileSync(during, 'utf8');
      for (const [handler, signal] of [['gate_exit', 'EXIT'], ['gate_signal INT', 'INT'], ['gate_signal TERM', 'TERM'], ['gate_signal HUP', 'HUP']]) {
        expect(armed).toMatch(new RegExp(`${handler}.* ${signal}\\b`));
      }
      expect(readFileSync(after, 'utf8')).not.toMatch(/gate_exit|gate_signal|staged_undo_stopped/);
      expect(readdirSync(rules)).toEqual([basename(file)]);
    }, 20000);

    // The window holds past the gate (STAGED_HOLD) — library path: a shell that ends after the gate
    // with no hand-over still undoes the rule. main's own hand-over (init as a child, its mark) is
    // driven end to end in init_install_sh_questions.test.ts (review4 802b6157df).
    test('held past the gate: the shell ends after the gate without a hand-over — the rule undone', () => {
      fresh();
      const before = seen();
      const got = bounded(bun, 'deniedThenAllowed', ['loads'], 'STAGED_HOLD=1; ');
      expect(got).toMatchObject({ code: 0, restarts: 2 });
      expect(got.err).toBe(`install.sh: stopped with ${file} written. ${UNDONE}\n`);
      expect(seen()).toEqual(before);
    }, 20000);

    // C11 S4 F1 (beta9 ruling): every real `--source` run stopped and started fapolicyd 1-2 times
    // (MainPID=0 for up to 0.8 s each: the host unenforced). fapolicyd_load is the ONE door: the
    // reload (`fagenrules --load`, the same daemon rereads), probed until the outcome shows; the
    // restart only as the fallback, said in a line. Modelled: fapolicyd has read the rule file
    // (restartedFlag) exactly when it was in rules.d at the last load — reload or restart.
    describe('the one door: fagenrules --load, the restart only as the fallback', () => {
      const fagen = join(dir, 'fagenrules');
      const loads = () => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(line => line === 'load').length : 0);
      /** The stand-in fagenrules: reads (the daemon rereads rules.d), fails, or ignored (exits 0, never rereads). */
      const reload = (how: 'reads' | 'fails' | 'ignored' | 'hangs') => {
        // reads: fapolicyd now lets the staged Bun run exactly when rules.d holds this run's rule for its directory
        const what = { reads: `if grep -qF 'dir=${join(stage, 'bun')}/' ${file} 2>/dev/null; then : > ${restartedFlag}; else rm -f ${restartedFlag}; fi; exit 0`, fails: 'exit 1', ignored: 'exit 0', hangs: 'exec sleep 600' }[how];
        writeFileSync(fagen, `#!/bin/sh\n[ "$1" = --load ] || exit 2\necho load >> ${calls}\n${what}\n`);
        chmodSync(fagen, 0o755);
        return `FAPOLICYD_FAGENRULES='${fagen}'; ${how === 'hangs' ? 'HUNG_S=1; ' : ''}`;
      };
      const NO_RESTART_LINE = /RESTARTING fapolicyd/;

      test('the rule read by the reload, the run through: no restart (MainPID unchanged), said as such', () => {
        fresh();
        const got = bounded(bun, 'deniedThenAllowed', ['loads'], reload('reads'));
        expect(got).toMatchObject({ code: 0, err: '', restarts: 0 });
        expect(loads()).toBe(1);
        expect(got.out).toContain(`fapolicyd is running: wrote ${file} (the staged Bun may run and read, by directory: no trust entry) and had fapolicyd read it without a restart (fagenrules --load); init removes the file when its run ends, however it ends`);
        expect(got.out).not.toMatch(NO_RESTART_LINE);
      }, 20000);

      test('held past the gate, the shell ends: the rule undone by the reload too — probed denied again, no restart, rules.d as before', () => {
        fresh();
        const before = seen();
        const got = bounded(bun, 'deniedThenAllowed', ['loads'], `${reload('reads')}STAGED_HOLD=1; `);
        expect(got).toMatchObject({ code: 0, restarts: 0 });
        expect(loads()).toBe(2);
        expect(got.err).toBe(`install.sh: stopped with ${file} written. ${file} was removed again, and fapolicyd read rules.d without this run's rule (fagenrules --load, no restart)\n`);
        expect(existsSync(restartedFlag)).toBe(false); // fapolicyd no longer holds the rule
        // removed again: the denial the gate measured is probed for after the undo's reload (the put-back leg's control)
        const order = readFileSync(calls, 'utf8').split('\n').filter(line => line === 'load' || line === 'probe');
        expect(order.slice(order.lastIndexOf('load') + 1)).toContain('probe');
        expect(seen()).toEqual(before);
      }, 20000);

      test('an earlier file put back, read by the reload: not probed (what it lets run is its own), no restart', () => {
        fresh();
        writeFileSync(file, earlierText);
        const before = seen();
        const got = bounded(bun, 'deniedThenAllowed', ['loads'], `${reload('reads')}STAGED_HOLD=1; `);
        expect(got).toMatchObject({ code: 0, restarts: 0 });
        expect(loads()).toBe(2);
        // review of 57e43bb95e #1: measured — the staged Bun is probed by the gate (before and after its
        // load), never after the undo's reload
        const order = readFileSync(calls, 'utf8').split('\n').filter(line => line === 'load' || line === 'probe');
        expect(order.lastIndexOf('load')).toBe(order.length - 1);
        expect(order.filter(line => line === 'probe').length).toBeGreaterThan(0);
        expect(got.err).toBe(`install.sh: stopped with ${file} written. ${file} was put back as it was, and fapolicyd read rules.d without this run's rule (fagenrules --load, no restart)\n`);
        expect(seen()).toEqual(before);
      }, 20000);

      // beta9 review of 8baab869cf #7: an earlier file of the same name, other bytes, that itself
      // names the stage (another run's, an older renderer's): put back, it ADMITS the staged Bun —
      // the undo once expected 'deny', never saw it, and restarted fapolicyd for nothing, saying it
      // "did not show it read rules.d". Put back, what it lets run is its own: read, not probed.
      test('an earlier file that itself admits the stage, put back: read by the reload, no restart, no "did not show" line', () => {
        fresh();
        const admitting = `# dedalo-fapolicyd-rules: ${initFapolicydRulesName('museum_org')}\n# an older text\nallow perm=execute all : dir=${join(stage, 'bun')}/\nallow perm=open dir=${join(stage, 'bun')}/ : all\n`;
        writeFileSync(file, admitting);
        const before = seen();
        const got = bounded(bun, 'deniedThenAllowed', ['loads'], `${reload('reads')}STAGED_HOLD=1; `);
        expect(got).toMatchObject({ code: 0, restarts: 0 });
        expect(loads()).toBe(2);
        expect(got.err).toBe(`install.sh: stopped with ${file} written. ${file} was put back as it was, and fapolicyd read rules.d without this run's rule (fagenrules --load, no restart)\n`);
        expect(got.out + got.err).not.toMatch(/did not show|RESTARTING/);
        expect(existsSync(restartedFlag)).toBe(true); // the earlier file admits the stage: as before this run
        expect(seen()).toEqual(before);
      }, 20000);

      for (const [how, why] of [['fails', 'fagenrules --load failed (status 1)'], ['ignored', 'fapolicyd did not show it read rules.d within 5 s of fagenrules --load']] as const)
        test(`the reload ${how === 'fails' ? 'fails' : 'is never seen'}: ONE restart, the fallback said in a line with why`, () => {
          fresh();
          const got = bounded(bun, 'deniedThenAllowed', ['loads'], reload(how));
          expect(got).toMatchObject({ code: 0, err: '', restarts: 1 });
          expect(loads()).toBe(1);
          expect(got.out.split('\n').filter(line => NO_RESTART_LINE.test(line))).toEqual([`install.sh: ${why}: RESTARTING fapolicyd instead to read rules.d (it stops and starts: while it is down, nothing on this host is checked)`]);
          expect(got.out).toContain('RESTARTED fapolicyd to read it (fagenrules --load did not make it read the file)');
        }, 20000);

      test('fagenrules that never finishes: stopped at its bound (PROBE_S), then ONE restart, said', () => {
        fresh();
        const got = bounded(bun, 'deniedThenAllowed', ['loads'], reload('hangs'));
        expect(got).toMatchObject({ code: 0, err: '', restarts: 1 });
        expect(got.took).toBeLessThan(10000);
        expect(got.out).toContain('install.sh: fagenrules --load did not finish within 1 s: RESTARTING fapolicyd instead');
      }, 20000);

      test('fagenrules missing: ONE restart, said', () => {
        fresh();
        const got = bounded(bun, 'deniedThenAllowed', ['loads']);
        expect(got).toMatchObject({ code: 0, err: '', restarts: 1 });
        expect(got.out).toContain('install.sh: fagenrules is not installed: RESTARTING fapolicyd instead');
      }, 20000);

      test('the reload never answers its probe: NOT confirmed — never read as denied, never a restart behind it; the rule undone', () => {
        fresh();
        const before = seen();
        const got = bounded(bun, 'deniedThenHangs', ['loads'], reload('reads'));
        expect(got).toMatchObject({ code: 3, restarts: 0 });
        expect(got.err).toStartWith(`install.sh: fapolicyd was told to read ${file} (fagenrules --load), but whether it lets the staged Bun read its code is NOT confirmed: the check did not answer within 1 s`);
        expect(seen()).toEqual(before);
      }, 30000);

      test('the INSTALLED Bun\'s rule file, written and never loaded: read by the reload — no restart', () => {
        fresh();
        writeFileSync(instanceFile, ourInstanceRules());
        writeFileSync(fagen, `#!/bin/sh\n[ "$1" = --load ] || exit 2\necho load >> ${calls}\n[ -f ${instanceFile} ] && : > ${restartedFlag}\nexit 0\n`);
        chmodSync(fagen, 0o755);
        const read = bounded(installed, 'deniedThenAllowed', ['loads'], `FAPOLICYD_FAGENRULES='${fagen}'; `);
        expect(read).toMatchObject({ code: 0, err: '', restarts: 0 });
        expect(loads()).toBe(1);
        expect(read.out).toContain(`had not loaded ${instanceFile} (the rule file of this instance): had fapolicyd read it without a restart (fagenrules --load)`);
      }, 30000);

      // the door is the only way to a restart: no other executed line in install.sh stops fapolicyd
      test('census: fapolicyd_restart is called only by fapolicyd_load; try-restart is run only by fapolicyd_restart', () => {
        const text = readFileSync(INSTALL_SH, 'utf8');
        const bodyOf = (name: string) => {
          const at = text.indexOf(`\n${name}() {\n`);
          expect(at).toBeGreaterThan(-1);
          return text.slice(at, text.indexOf('\n}\n', at));
        };
        const live = (part: string) => part.split('\n').filter(line => !line.trim().startsWith('#'));
        const outside = (needle: RegExp, ...owners: string[]) => {
          let rest = text;
          for (const owner of owners) rest = rest.replace(bodyOf(owner), '');
          return live(rest).filter(line => needle.test(line));
        };
        expect(outside(/(?<![\w-])fapolicyd_restart(?![\w-])/, 'fapolicyd_load', 'fapolicyd_restart')).toEqual([]);
        // questions_restore_line PRINTS a remedy for root to paste (where the automatic undo already failed); it runs nothing
        expect(outside(/try-restart|FAPOLICYD_SYSTEMCTL"? (try-)?restart|systemctl (try-)?restart fapolicyd\s*($|;|&&|\|\|)/, 'fapolicyd_restart', 'questions_restore_line')).toEqual([]);
        expect(live(bodyOf('fapolicyd_load')).filter(line => /fapolicyd_restart/.test(line))).toHaveLength(1);
        // beta9 review of 8baab869cf #2: the RELOAD half too — `fagenrules --load` is RUN only inside
        // the door, once, bounded. Quoted text is blanked first (a line that only prints the words —
        // the rule file's header, a remedy, a said line — runs nothing); a quoted variable alone
        // ("$FAPOLICYD_FAGENRULES") is a command word and stays.
        const unquoted = (line: string) =>
          line.replace(/'[^']*'/g, "''").replace(/"(\$\{?[A-Za-z_][A-Za-z0-9_]*\}?)"|"(?:[^"\\]|\\.)*"/g, (all, variable) => (variable === undefined ? '""' : all));
        const RUNS_FAGENRULES = /(^|[\s;&|(`])("?\$\{?FAPOLICYD_FAGENRULES\}?"?|fagenrules)\s+--load\b/;
        const runsFagenrules = (lines: readonly string[]) => lines.filter(line => RUNS_FAGENRULES.test(unquoted(line)));
        expect(runsFagenrules(outside(/fagenrules|FAPOLICYD_FAGENRULES/, 'fapolicyd_load'))).toEqual([]);
        const inDoor = runsFagenrules(live(bodyOf('fapolicyd_load')));
        expect(inDoor).toHaveLength(1);
        expect(inDoor[0]?.trim()).toStartWith('timeout --foreground -k 1 "$PROBE_S" "$FAPOLICYD_FAGENRULES" --load');
        // the census sees what it is for (a planted bare call, either spelling, is caught)
        for (const planted of ['  fagenrules --load >/dev/null 2>&1', '  "$FAPOLICYD_FAGENRULES" --load', '  x=1; fagenrules --load']) expect(runsFagenrules([planted])).toEqual([planted]);
        for (const printed of ["  printf 'fapolicyd read it (fagenrules --load)'", '    UNDO_SAID="$2 (fagenrules --load, no restart)"']) expect(runsFagenrules([printed])).toEqual([]);
        // the bound IS init's (exec_contract.ts FAPOLICYD_PROBE_TIMEOUT_MS: bun_admit's load and probes)
        expect(/^PROBE_S=(\d+)$/m.exec(text)?.[1]).toBe(String(FAPOLICYD_PROBE_TIMEOUT_MS / 1000));
      });
    });

    test('an operator\'s file of that name: refused and kept, and the window\'s line says it is unchanged — nothing undone, no restart', () => {
      fresh();
      writeFileSync(file, '# mine\nallow perm=any all : all\n');
      const got = bounded(bun, 'denied', ['loads']);
      expect(got).toMatchObject({ code: 3, restarts: 0 });
      expect(got.err).toBe(`install.sh: ${file} is not Dédalo's (its first line is not '# dedalo-fapolicyd-rules: pubhost-init-museum_org'): left as it is — rename yours, then run install.sh again\ninstall.sh: stopped with ${file} unchanged. ${file} is as it was before this run (this run did not change it), and this run did not have fapolicyd read it: nothing to undo\n`);
      expect(readFileSync(file, 'utf8')).toBe('# mine\nallow perm=any all : all\n');
      expect(existsSync(join(stage, 'rules.before'))).toBe(false);
    }, 20000);

    // Review 8b19d99a87 #1 / cc24d90150 #1/#2: "every way out of the window undoes the rule". The
    // guarantee is structural (gate_exit on EXIT, gate_signal on INT/TERM/HUP) and measured by the
    // outcome legs (a callee that exits / dies after its write, the signal legs). This census walks
    // the window AND every function it calls (transitively): every `die` / `exit` there is gate_die
    // or a named exemption with its reason — a new one is red until it is named.
    test('census: every way out of the staged window and its callees is gate_die or a named exemption', () => {
      const text = readFileSync(INSTALL_SH, 'utf8');
      const defined = [...text.matchAll(/^([a-z_][a-z0-9_]*)\(\) \{$/gm)].map(match => match[1] as string);
      const body = (name: string) => {
        const at = text.indexOf(`\n${name}() {\n`);
        expect(at).toBeGreaterThan(-1);
        return text.slice(at, text.indexOf('\n}\n', at));
      };
      const gateBody = body('fapolicyd_gate');
      const from = gateBody.indexOf('    STAGED_RULES=$_file\n');
      const to = gateBody.indexOf('  # through:');
      expect(from).toBeGreaterThan(-1);
      expect(to).toBeGreaterThan(from);
      const window = gateBody.slice(from, to);
      // the ways out themselves (they ARE the undo), and the --questions branch's own loader (its
      // EXIT trap, questions_undo, puts the file back however that run ends)
      const NOT_WALKED: Record<string, string> = {
        die: 'the plain way out — what is counted',
        gate_die: 'undoes, then dies',
        gate_exit: 'the window EXIT trap: the undo',
        gate_signal: 'the window signal trap: the undo',
        staged_rules_undo: 'the undo',
        staged_undo_stopped: 'a signal during the undo',
        staged_window: 'arms / lifts the traps',
        undo_loaded: "the undo's last step",
      };
      const calls = (part: string) => defined.filter(name => new RegExp(`(?<![\\w$-])${name}(?![\\w-])`).test(part));
      const walked = new Set<string>();
      const queue = calls(window);
      while (queue.length > 0) {
        const name = queue.shift() as string;
        if (walked.has(name) || name in NOT_WALKED || name === 'fapolicyd_gate') continue;
        walked.add(name);
        queue.push(...calls(body(name)));
      }
      // floor: the walk reaches the callees that run inside the window today
      for (const name of ['write_init_rules', 'fapolicyd_load', 'fapolicyd_load_failed', 'fapolicyd_restart', 'fapolicyd_read_known', 'fapolicyd_reads']) expect(walked.has(name)).toBe(true);
      // review 51124c2a30 #3: no walked callee touches the traps that ARE the way out
      for (const name of walked) expect([name, /(?<![\w-])(trap|staged_window|arm_exit|discard_typed_ahead|on_exit)(?![\w-])/.test(body(name))]).toEqual([name, false]);
      const EXEMPT: Record<string, string> = {
        '[ "$_loaded" -eq 0 ] || die "$(fapolicyd_load_failed "$_loaded" "$_file" \'the staged Bun\')"': '--questions: questions_undo on EXIT',
        'die "$_file is not Dédalo\'s': 'write_init_rules: an operator\'s file refused before this run wrote anything (and gate_exit undoes on EXIT)',
        'die "cannot write $_file"': 'write_init_rules: the write failed, nothing of this run in place (and gate_exit undoes on EXIT)',
        'die "whether fapolicyd lets $1 read the code it runs ($2) is NOT confirmed: the check did not answer within $PROBE_S s. fapolicyd and its rules were not touched': 'fapolicyd_read_known without a loaded file: the FIRST probe, before the window',
      };
      const parts = [window, ...[...walked].map(body)];
      const outs = parts.flatMap(part => part.split('\n').filter(line => /(?<![\w$-])(die|exit)(?![\w-])/.test(line) && !line.trim().startsWith('#')));
      const unnamed = outs.filter(line => !/(?<![\w-])gate_die(?![\w-])/.test(line) && !Object.keys(EXEMPT).some(key => line.includes(key)));
      expect(unnamed).toEqual([]);
      // every exemption still names a live line (a stale one would excuse nothing)
      for (const key of Object.keys(EXEMPT)) expect(outs.filter(line => line.includes(key)).length).toBe(1);
      // floor: the walk reads the window's gate_die sites (restart, still denies, probe after load)
      expect(parts.flatMap(part => part.split('\n')).filter(line => /(?<![\w-])gate_die(?![\w-])/.test(line) && !line.trim().startsWith('#')).length).toBeGreaterThanOrEqual(3);
    });

    test('any other way out of the window — a callee that exits, or dies, after its write — undoes the rule (gate_exit)', () => {
      for (const end of ['exit 3', 'die "planted after the write"']) {
        fresh();
        const before = seen();
        const got = bounded(bun, 'deniedThenAllowed', ['loads'], `write_init_rules() { (umask 022 && printf '%s\\n' "$3" > "$1/${FAPOLICYD_RULES_PREFIX}pubhost-init-$2.rules"); ${end}; }; `);
        expect(got).toMatchObject({ code: 3, restarts: 1 });
        expect(got.err).toEndWith(`install.sh: stopped with ${file} written. ${UNDONE}\n`);
        expect(seen()).toEqual(before);
      }
    }, 20000);

    test('the INSTALLED Bun\'s restart never finishes: "did not restart (within 2 s)", its rule file as it was', () => {
      fresh();
      writeFileSync(instanceFile, ourInstanceRules());
      const before = seen();
      const got = bounded(installed, 'deniedThenAllowed', ['hangs']);
      expect(got).toMatchObject({ code: 3, restarts: 1 });
      expect(got.took).toBeLessThan(10000);
      expect(got.err).toBe(`install.sh: ${HUNG(instanceFile)}\n`);
      expect(seen()).toEqual(before);
    }, 20000);
  });

  test('the gate judges the directory before it writes: this account\'s scratch stage is not root\'s, so nothing is written (the judgements unstubbed)', () => {
    fresh();
    const got = gate(true, 'after_rules', { prelude: '' });
    expect(got.code).toBe(3);
    expect(got.err).toContain('fapolicyd rules:');
    expect(readdirSync(rules)).toEqual([]);
    // each judgement alone stops it
    const closedOnly = gate(true, 'after_rules', { prelude: 'root_only_dir() { :; }; ' });
    expect([closedOnly.code, closedOnly.err]).toEqual([3, expect.stringContaining('is not closed to every account but its owner (uid 0, mode 0700)')]);
    const chainOnly = gate(true, 'after_rules', { prelude: 'closed_dir() { :; }; ' });
    expect([chainOnly.code, chainOnly.err]).toEqual([3, expect.stringContaining("is not root's alone")]);
    expect(readdirSync(rules)).toEqual([]);
  });

  test('closed_dir: 0700 of the named owner passes; a group/other bit, another owner, a link and a file are refused', () => {
    const uid = String(process.getuid?.() ?? 0);
    const closed = join(dir, 'closed');
    mkdirSync(closed, { mode: 0o700 });
    chmodSync(closed, 0o700);
    expect(lib('closed_dir', closed, uid).code).toBe(0);
    for (const mode of [0o710, 0o701, 0o750, 0o755, 0o704]) {
      chmodSync(closed, mode);
      expect([mode.toString(8), lib('closed_dir', closed, uid).code]).toEqual([mode.toString(8), 3]);
    }
    chmodSync(closed, 0o700);
    expect(lib('closed_dir', closed, String(Number(uid) + 1)).err).toContain('is not closed to every account but its owner');
    symlinkSync(closed, join(dir, 'closed_link'));
    expect(lib('closed_dir', join(dir, 'closed_link'), uid).err).toContain('is not a real directory');
    expect(lib('closed_dir', marker, uid).code).toBe(3);
  });

  test("root_only_dir: root's own tree passes; this account's scratch and a symbolic link are refused", () => {
    expect(lib('root_only_dir', '/usr/bin').code).toBe(0);
    expect(lib('root_only_dir', join(stage, 'bun')).err).toContain("is not root's alone");
    expect(lib('root_only_dir', join(dir, 'closed_link')).err).toContain('is a symbolic link');
  });

  test('main calls it right before the hand-over, with the stage', () => {
    // STAGED_HOLD set before the gate (the order is what holds the window; its outcome is gated in
    // init_install_sh_questions.test.ts, review4 802b6157df)
    expect(TEXT).toMatch(/cd "\$STAGE" \|\| die "cannot enter \$STAGE"\n(?: {2}#[^\n]*\n)* {2}STAGED_HOLD=1\n {2}fapolicyd_gate "\$BUNX" "\$ENTRY" "\$STAGE\/\$EMPTY_BUNFIG_NAME" "\$INSTANCE" "\$STAGE"\n/);
    expect(TEXT).not.toMatch(/fapolicyd-cli --file|fapolicyd-cli --update|trust-file|trust\.d/);
  });
});

/**
 * THE PASTED BLOCK (C7 campaign 2026-11-30, S1 F1 / S2): the panel's block reaches the terminal
 * whole, so whatever follows the install.sh line (an empty line is enough) is already waiting when
 * "Continue? [y/N]" is printed. It was read as the answer, and the `y` typed next was lost:
 * "declined: nothing was run". A real terminal (Bun's pty), the paste, then the typed answer.
 */
describe('install.sh confirm_terminal: a pasted block does not answer the question', () => {
  /** Runs a pasted `block` in a shell on a terminal, waits for the question, then types `answer`. */
  async function paste(block: string, answer: string): Promise<string> {
    let screen = '';
    const proc = Bun.spawn(['sh'], {
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C', PS1: '' },
      terminal: {
        cols: 200,
        rows: 50,
        data(_terminal, bytes) {
          screen += new TextDecoder().decode(bytes);
        },
      },
    });
    const terminal = proc.terminal;
    if (terminal === undefined) throw new Error('no terminal');
    terminal.write(block);
    const deadline = Date.now() + 20_000;
    while (!screen.includes('will run as root. Continue? [y/N] ')) {
      if (Date.now() > deadline) throw new Error(`the question never came: ${JSON.stringify(screen)}`);
      await Bun.sleep(20);
    }
    await Bun.sleep(300);
    terminal.write(answer === '\x04' ? answer : `${answer}\n`); // Ctrl-D alone: end-of-file, no line
    while (!/RESULT-(ACCEPTED|DECLINED)/.test(screen)) {
      if (Date.now() > deadline) throw new Error(`no result: ${JSON.stringify(screen)}`);
      await Bun.sleep(20);
    }
    proc.kill('SIGKILL');
    await proc.exited;
    terminal.close();
    return screen;
  }
  /**
   * The shell echoes what is pasted, so the question and the two results are spelled split (`Con""tinue`)
   * in the block: on the screen the whole word appears only when the command itself prints it.
   */
  /** The block's shape: a heredoc, a step that takes a moment, the confirming command LAST, then `tail`. */
  const block = (tail: string) =>
    `cat > /dev/null <<'DEDALO_PUBLICATION_HOST_DRAFT'\n{ "x": 1 }\nDEDALO_PUBLICATION_HOST_DRAFT\n# 2. a step\nsleep 0.3\n# 3. the guided install\n` +
    `sh -c 'script=$0; set -- --lib; . "$script"; sleep 0.3; if confirm_terminal "Code from /src (digest abc) will run as root. Con""tinue? [y/N] "; then echo RESULT-""ACCEPTED; else echo RESULT-""DECLINED; fi' ${INSTALL_SH}\n${tail}`;

  test.each([
    ['the block as the panel gives it', ''],
    ['one empty line after it (the C7 paste)', '\n'],
    ['several lines after it, one of them "n"', '\n\nn\n'],
  ])('%s, then y: accepted', async (_name, tail) => {
    const screen = await paste(block(tail), 'y');
    expect(screen).toContain('RESULT-ACCEPTED');
    expect(screen).not.toContain('RESULT-DECLINED');
  });

  test('a pasted "y" before the question is NOT a yes: the answer is typed after it', async () => {
    const screen = await paste(block('y\n'), 'n');
    expect(screen).toContain('RESULT-DECLINED');
    expect(screen).not.toContain('RESULT-ACCEPTED');
  });

  test('Enter alone, and anything but y/yes, declines', async () => {
    expect(await paste(block(''), '')).toContain('RESULT-DECLINED');
    expect(await paste(block(''), 'yep')).toContain('RESULT-DECLINED');
    expect(await paste(block(''), 'yes')).toContain('RESULT-ACCEPTED');
  });

  // beta9 review of bc955ae795 S3 #1: the reader's status IS the answer — every spelling of yes it
  // takes, and end-of-file (Ctrl-D: no line at all) a NO, never a yes (a root run without consent)
  test.each([
    ['Y', 'RESULT-ACCEPTED'],
    ['YES', 'RESULT-ACCEPTED'],
    ['y', 'RESULT-ACCEPTED'],
    ['\x04', 'RESULT-DECLINED'],
    ['Yes', 'RESULT-DECLINED'],
    [' y', 'RESULT-DECLINED'],
  ])('answered %j: %s', async (answer, result) => {
    const screen = await paste(block(''), answer);
    expect(screen).toContain(result);
    expect(screen).not.toContain(result === 'RESULT-ACCEPTED' ? 'RESULT-DECLINED' : 'RESULT-ACCEPTED');
  });

  test('both questions of main go through it; no bare `read` answers a prompt', () => {
    expect(TEXT.match(/confirm_terminal "/g)?.length).toBe(2);
    expect(TEXT).toContain(`confirm_terminal "Code from $SOURCE (digest $DIGEST) $AS_ROOT. Continue? [y/N] " 'nothing was run' || declined 'nothing was run'`);
    // the kit's says the same of its code (what each says: init_install_sh_questions.test.ts, by outcome)
    expect(TEXT).toContain('Its code $AS_ROOT. Continue? [y/N] ');
    // HOW the answer is read is gated by outcome under bash (init_install_sh_questions.test.ts, the
    // stop legs: a shell `read` there waits on after a trapped signal) — no spelling pinned here
  });

  // Review febefad040 F7. (a) `cmd </dev/tty 2>/dev/null`: the shell opens the input FIRST, so a
  // /dev/tty that cannot be opened was reported on the standard error before it was silenced.
  // (b) between its two stty calls the terminal has no line discipline: a Ctrl-C there left it so.
  describe('discard_typed_ahead leaves no trace: nothing on stderr without a terminal, and the terminal put back when it is interrupted', () => {
    /** `sh` with NO controlling terminal (a new session): /dev/tty cannot be opened there. */
    function detached(body: string): { code: number; out: string; err: string } {
      const script = `script=$0; set -- --lib; . "$script"; ${body}`;
      const argv = Bun.which('setsid') !== null ? ['setsid', 'sh', '-c', script, INSTALL_SH] : ['perl', '-e', 'use POSIX; POSIX::setsid(); exec @ARGV or die', 'sh', '-c', script, INSTALL_SH];
      const run = spawnSync(argv[0] as string, argv.slice(1), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' } });
      return { code: run.status ?? -1, out: run.stdout, err: run.stderr };
    }

    test('the premise: in a new session /dev/tty cannot be opened, and a redirection written input-first says so on stderr', () => {
      const got = detached('stty -g </dev/tty 2>/dev/null; echo "rc=$?"');
      expect(got.out).toMatch(/^rc=[1-9]\d*\n$/); // dash answers 2, bash 1
      expect(got.err).toContain('/dev/tty');
    });

    test('without a terminal: discard_typed_ahead and confirm_terminal print NOTHING on stderr; the question is declined', () => {
      expect(detached('discard_typed_ahead; echo "rc=$?"')).toEqual({ code: 0, out: 'rc=0\n', err: '' });
      expect(detached('if confirm_terminal "Q? "; then echo yes; else echo no; fi')).toEqual({ code: 0, out: 'Q? no\n', err: '' });
    });

    test('no command of the file reads /dev/tty before it silences stderr', () => {
      expect(TEXT.split('\n').filter(line => !line.trimStart().startsWith('#') && /<\/dev\/tty\s+2>/.test(line))).toEqual([]);
      expect(TEXT.match(/2>\/dev\/null <\/dev\/tty/g)?.length).toBe(5);
    });

    test('Ctrl-C while the terminal is in the mode it reads typed-ahead bytes in: exit 130, and the terminal is canonical again', async () => {
      let screen = '';
      // No interactive shell around it: bash puts a terminal back itself when a job dies of a
      // signal, which would hide the fault. The outer `sh -c` only survives the interrupt
      // (`trap : INT`: a handler, so the inner shell still gets the default), then prints the
      // inner exit and the terminal's mode. `dd` is held open (a function of that name) so the
      // interrupt lands between the two stty calls.
      const inner = `script=$0; set -- --lib; . "$script"; dd() { echo IN-RAW >/dev/tty; sleep 20; }; discard_typed_ahead; echo NOT-STOPPED`;
      const outer = `trap : INT; sh -c '${inner}' ${INSTALL_SH}; echo "EXIT=$?"; stty -a </dev/tty | tr ";" "\\n" | grep -w icanon | tr -d " " | sed "s/^/MODE=/"; echo END`;
      const proc = Bun.spawn(['sh', '-c', outer], {
        env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' },
        terminal: {
          cols: 200,
          rows: 50,
          data(_terminal, bytes) {
            screen += new TextDecoder().decode(bytes);
          },
        },
      });
      const terminal = proc.terminal;
      if (terminal === undefined) throw new Error('no terminal');
      const until = async (seen: RegExp, what: string): Promise<void> => {
        const deadline = Date.now() + 15_000;
        while (!seen.test(screen)) {
          if (Date.now() > deadline) throw new Error(`${what}: ${JSON.stringify(screen)}`);
          await Bun.sleep(20);
        }
      };
      try {
        await until(/IN-RAW/, 'the raw mode was never entered');
        terminal.write('\x03');
        await until(/END/, 'the run did not end after the interrupt');
        expect(screen).toContain('EXIT=130');
        expect(screen).not.toContain('NOT-STOPPED');
        const mode = /MODE=(\S+)/.exec(screen)?.[1] ?? '';
        expect(mode).toContain('icanon');
        expect(mode).not.toContain('-icanon');
      } finally {
        proc.kill('SIGKILL');
        await proc.exited;
        terminal.close();
      }
    });
  });
});

/*
 * Final review #5: keep_ref (TS) refuses a bun_bin/agent_dir outside RERUN_PATH_PATTERN because the
 * kept install.sh reads both back from the declaration on every run — decl_path_value's sed class,
 * then installed_trusted's SAFE_PATH_RE. Two spellings of one grammar drift silently; this holds them
 * equal by VERDICT: every sample is written into a real declaration line and read back by the real
 * shell functions, and TS must admit exactly what the shell reads back.
 */
describe('RERUN_PATH_PATTERN is the grammar the kept install.sh reads back (final review #5)', () => {
  const SAMPLES = [
    '/', '//', '/opt/bun/bin/bun', '/srv/dedalo/agent', '/a.b_c-d/E9', '/a/../b', '/.', '/-x',
    '', 'relative/bun', './bun', '/a b', '/a\tb', '/a+b', '/a@b', '/a:b', '/a~b', '/a,b', '/a=b',
    '/a"b', "/a'b", '/a\\b', '/a|b', '/a$b', '/a*b', '/a[b]', '/a(b)', '/a&b', '/a;b', '/a#b', '/a%b',
    '/ä', '/a\nb', '/a b',
  ];

  // Its own directory: an earlier describe's afterAll removes SCRATCH.
  const dir = scratchDir('dd_rerun_grammar', { realpath: true });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** The shell's verdict: the declaration line read back by decl_path_value, then judged by SAFE_PATH_RE. */
  function shellReadsBack(sample: string): boolean {
    const decl = join(dir, 'rerun_grammar.json');
    writeFileSync(decl, `{\n  "bun_bin": ${JSON.stringify(sample)},\n  "instance": "museo"\n}\n`);
    const run = lib('eval', `v=$(decl_path_value ${shQuote(decl)} bun_bin) && [ "$v" = ${shQuote(sample)} ] && printf '%s\\n' "$v" | grep -Eq "$SAFE_PATH_RE"`);
    return run.code === 0;
  }

  /** SAFE_PATH_RE alone, spelled as installed_trusted judges (any line outside it refuses). */
  function safePathAdmits(sample: string): boolean {
    return lib('eval', `! printf '%s\n' ${shQuote(sample)} | grep -Evq "$SAFE_PATH_RE"`).code === 0;
  }

  test('TS admits exactly the samples the real shell functions read back', () => {
    const verdicts = SAMPLES.map(sample => ({ sample, shell: shellReadsBack(sample), safe: safePathAdmits(sample), ts: RERUN_PATH_PATTERN.test(sample) }));
    // The read back as a whole, and SAFE_PATH_RE on its own (a widening masked by the sed class
    // would still let --kit and installed_trusted drift from TS).
    expect(verdicts.filter(v => v.shell !== v.ts || v.safe !== v.ts)).toEqual([]);
    // Not vacuous: the set holds paths both admit and paths both refuse.
    expect(verdicts.some(v => v.shell) && verdicts.some(v => !v.shell)).toBe(true);
  });

  test('the pattern spelled in TS is the constant install.sh judges by', () => {
    expect(RERUN_PATH_PATTERN.source.replaceAll('\\/', '/')).toBe(shConst('SAFE_PATH_RE'));
  });
});
