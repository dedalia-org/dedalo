/**
 * media.probe — every branch of probeMediaTarget, through an injected ProbeFs (the read-only
 * branch cannot be produced honestly by a suite that may run as root), plus the real
 * nodeProbeFs over a scratch root under the marker-guarded state root, plus the route.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { chmod, mkdir, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config';
import { type Exec, setExecForTests } from '../src/exec';
import {
  createNodeProbeFs,
  type MediaProbe,
  nodeProbeFs,
  PROBE_FILE_PREFIX,
  PROBLEM_LINE_MAX,
  type ProbeFs,
  PUB_DIR,
  probeMedia,
  probeMediaTarget,
  READ_ONLY_CODES,
  systemWebIdentity,
} from '../src/media/probe';
import { type AccessList, identityOf, mediaChain, parseAccessLists, permits, SEARCH, webAccountFor } from '../src/media/web_access';
import type { MountRow } from '../src/provision/init/types';
import { routeRequest } from '../src/router';
import { resetInstance, roots } from './fixtures/instance';

const BASE = '/publication/host_agent';
const AUTH = { authorization: `Bearer ${config.SERVICE_TOKEN}` };
const ROOT = '/srv/dedalo_media_fake';
/** One local filesystem under everything (ext4 at /). */
const mount = (mountPoint: string, fsType: string): MountRow =>
  ({ mountPoint, fsType, readOnly: false, noexec: false, seclabel: false, context: null });
const LOCAL_MOUNTS: readonly MountRow[] = [mount('/', 'ext4')];
/** The web server's account as Debian's group database lists it. */
const WWW = { account: 'www-data', uid: 33, gids: [33] } as const;

beforeEach(resetInstance);
afterEach(resetInstance);

function errno(code: string): Error {
  return Object.assign(new Error(`fake ${code}`), { code });
}

function fakeFs(over: Partial<ProbeFs> = {}): { fs: ProbeFs; created: string[]; removed: string[] } {
  const created: string[] = [];
  const removed: string[] = [];
  const fs: ProbeFs = {
    isDirectory: async () => true,
    createExclusive: async (path) => {
      created.push(path);
    },
    remove: async (path) => {
      removed.push(path);
    },
    countFiles: async () => 3,
    // root:root 0755 everywhere, the web server's account www-data (uid 33), no access lists read
    statOf: async () => ({ uid: 0, gid: 0, mode: 0o40755 }),
    realpath: async path => path,
    webIdentity: async () => WWW,
    accessLists: async () => null,
    // The root on its own device (a mounted export), its parent on another.
    deviceOf: async (path) => (path === ROOT ? 64 : 2),
    mounts: async () => LOCAL_MOUNTS,
    ...over,
  };
  return { fs, created, removed };
}

const refuse = async (): Promise<never> => {
  throw new Error('the probe touched the filesystem');
};
const untouchable: ProbeFs = {
  isDirectory: refuse,
  createExclusive: refuse,
  remove: refuse,
  countFiles: refuse,
  statOf: refuse,
  realpath: refuse,
  webIdentity: refuse,
  accessLists: refuse,
  deviceOf: refuse,
  mounts: refuse,
};

describe('probeMediaTarget — modes without a root', () => {
  test('none probes nothing and reports nothing', async () => {
    expect(await probeMediaTarget({ mode: 'none', root: null }, untouchable)).toEqual({
      mode: 'none',
      root: null,
      present: false,
      read_only: null,
      pub_readable: null,
      pub_markers: null,
      web_traversable: null,
      web_account: null,
      publication_dir: null,
      own_filesystem: null,
      problems: [],
    });
  });

  test('shared without a root is a problem, not a throw', async () => {
    const probe = await probeMediaTarget({ mode: 'shared', root: null }, untouchable);
    expect(probe.present).toBe(false);
    expect(probe.read_only).toBeNull();
    expect(probe.problems).toEqual([
      'MEDIA_MODE=shared declares a media root but MEDIA_ROOT is not set: nothing can be probed',
    ]);
  });
});

describe('probeMediaTarget — present', () => {
  test('absent shared root: the mount is missing, nothing else probed', async () => {
    const { fs, created } = fakeFs({ isDirectory: async () => false, countFiles: refuse });
    const probe = await probeMediaTarget({ mode: 'shared', root: ROOT }, fs);
    expect(probe).toEqual({
      mode: 'shared',
      root: ROOT,
      present: false,
      read_only: null,
      pub_readable: null,
      pub_markers: null,
      web_traversable: null,
      web_account: null,
      publication_dir: null,
      own_filesystem: null,
      problems: [`media root ${ROOT} is not a directory: the read-only mount is missing`],
    });
    expect(created).toEqual([]);
  });

  test('absent copy root names the copy target', async () => {
    const { fs } = fakeFs({ isDirectory: async () => false });
    const probe = await probeMediaTarget({ mode: 'copy', root: ROOT }, fs);
    expect(probe.problems).toEqual([`media root ${ROOT} is not a directory: the copy target was never created`]);
  });

  test('an uninspectable root names its errno', async () => {
    const { fs } = fakeFs({
      isDirectory: async () => {
        throw errno('EACCES');
      },
    });
    const probe = await probeMediaTarget({ mode: 'shared', root: ROOT }, fs);
    expect(probe.present).toBe(false);
    expect(probe.problems).toEqual([`media root ${ROOT} cannot be inspected (EACCES)`]);
  });
});

describe('probeMediaTarget — read_only is measured by a write that must fail', () => {
  for (const code of READ_ONLY_CODES) {
    test(`${code} on the write probe ⇒ read_only true, no file, no problem (shared)`, async () => {
      const { fs, removed } = fakeFs({
        createExclusive: async () => {
          throw errno(code);
        },
      });
      const probe = await probeMediaTarget({ mode: 'shared', root: ROOT }, fs);
      expect(probe).toEqual({
        mode: 'shared',
        root: ROOT,
        present: true,
        read_only: true,
        pub_readable: true,
        pub_markers: 3,
        web_traversable: true,
        web_account: 'www-data',
        publication_dir: true,
        own_filesystem: true,
        problems: [],
      });
      expect(removed).toEqual([]);
    });
  }

  test('a writable shared root is a problem, and the probe file is removed at once', async () => {
    const { fs, created, removed } = fakeFs();
    const probe = await probeMediaTarget({ mode: 'shared', root: ROOT }, fs);
    expect(probe.read_only).toBe(false);
    expect(created).toHaveLength(1);
    expect(created[0].startsWith(`${ROOT}/${PROBE_FILE_PREFIX}`)).toBe(true);
    expect(removed).toEqual(created);
    expect(probe.problems).toEqual([
      `media root ${ROOT} is WRITABLE by the agent: shared mode requires a read-only mount (spec §5.1)`,
    ]);
  });

  test('each probe uses a fresh file name', async () => {
    const { fs, created } = fakeFs();
    await probeMediaTarget({ mode: 'copy', root: ROOT }, fs);
    await probeMediaTarget({ mode: 'copy', root: ROOT }, fs);
    expect(new Set(created).size).toBe(2);
  });

  test('a probe file that cannot be removed is named, never left silently', async () => {
    const { fs, created } = fakeFs({
      remove: async () => {
        throw errno('EBUSY');
      },
    });
    const probe = await probeMediaTarget({ mode: 'copy', root: ROOT }, fs);
    expect(probe.read_only).toBe(false);
    expect(probe.problems).toEqual([
      `write probe ${created[0]} was created but could not be removed (EBUSY): delete it by hand`,
    ]);
  });

  test('any other errno ⇒ read_only unknown, explained', async () => {
    const { fs } = fakeFs({
      createExclusive: async () => {
        throw errno('ENOSPC');
      },
    });
    const probe = await probeMediaTarget({ mode: 'shared', root: ROOT }, fs);
    expect(probe.read_only).toBeNull();
    expect(probe.problems).toEqual([`write probe in ${ROOT} failed with ENOSPC: read-only state unknown`]);
  });

  test('an errno-less failure is reported as unknown error', async () => {
    const { fs } = fakeFs({
      createExclusive: async () => {
        throw new Error('no code');
      },
    });
    const probe = await probeMediaTarget({ mode: 'shared', root: ROOT }, fs);
    expect(probe.problems).toEqual([`write probe in ${ROOT} failed with unknown error: read-only state unknown`]);
  });

  test('a read-only copy root is a problem (the agent is its only writer)', async () => {
    const { fs } = fakeFs({
      createExclusive: async () => {
        throw errno('EROFS');
      },
    });
    const probe = await probeMediaTarget({ mode: 'copy', root: ROOT }, fs);
    expect(probe.read_only).toBe(true);
    expect(probe.problems).toEqual([
      `media root ${ROOT} is read-only: copy mode needs the agent to write it (spec §5.2)`,
    ]);
  });

  test('a writable copy root is the expected state', async () => {
    const { fs } = fakeFs();
    const probe = await probeMediaTarget({ mode: 'copy', root: ROOT }, fs);
    expect(probe.read_only).toBe(false);
    expect(probe.problems).toEqual([]);
  });
});

// Review febefad040 F3: "zero markers" is what a host nothing was published to answers AND what an
// unmounted shared export answers (the mountpoint directory stays, empty). The agent cannot tell
// which: it reports the two facts the work system needs, and judges neither.
describe('probeMediaTarget — the two facts the panel tells "nothing published" from "not mounted" by', () => {
  const emptyMountpoint = (over: Partial<ProbeFs> = {}) =>
    fakeFs({
      // The mountpoint directory, nothing mounted: below it there is nothing, and it is on its parent's device.
      isDirectory: async (path) => path === ROOT,
      createExclusive: async () => {
        throw errno('EROFS');
      },
      countFiles: async () => {
        throw errno('ENOENT');
      },
      statOf: async (path) => (path === ROOT || !path.startsWith(ROOT) ? { uid: 0, gid: 0, mode: 0o40755 } : null),
      deviceOf: async () => 2,
      ...over,
    });

  test('an unmounted export: the root is there, `.publication` is not, and the root is on its parent\'s device — reported, with no problem line (the agent cannot know anything was published)', async () => {
    const probe = await probeMediaTarget({ mode: 'shared', root: ROOT }, emptyMountpoint().fs);
    expect(probe).toMatchObject({ present: true, pub_readable: true, pub_markers: 0, publication_dir: false, own_filesystem: false, problems: [] });
  });

  test('a mounted export with its store: both true; mounted with no store yet: own_filesystem alone', async () => {
    expect(await probeMediaTarget({ mode: 'shared', root: ROOT }, fakeFs().fs)).toMatchObject({ publication_dir: true, own_filesystem: true });
    const fresh = emptyMountpoint({ deviceOf: async (path) => (path === ROOT ? 64 : 2) });
    expect(await probeMediaTarget({ mode: 'shared', root: ROOT }, fresh.fs)).toMatchObject({ publication_dir: false, own_filesystem: true, pub_markers: 0 });
  });

  test('the device is asked of the root and of its PARENT directory, nothing else', async () => {
    const asked: string[] = [];
    const { fs } = fakeFs({
      deviceOf: async (path) => {
        asked.push(path);
        return 2;
      },
    });
    await probeMediaTarget({ mode: 'copy', root: '/srv/site/media' }, fs);
    expect(asked).toEqual(['/srv/site/media', '/srv/site']);
  });

  test('what cannot be read is null, never a guess: a device that cannot be stat\'ed (no line), a `.publication` that cannot be inspected (said)', async () => {
    const noDevice = fakeFs({
      deviceOf: async () => {
        throw errno('EACCES');
      },
    });
    expect(await probeMediaTarget({ mode: 'shared', root: ROOT }, noDevice.fs)).toMatchObject({ own_filesystem: null, problems: [`media root ${ROOT} is WRITABLE by the agent: shared mode requires a read-only mount (spec §5.1)`] });
    const gone = fakeFs({ deviceOf: async (path) => (path === ROOT ? 64 : null) });
    expect((await probeMediaTarget({ mode: 'copy', root: ROOT }, gone.fs)).own_filesystem).toBeNull();
    const dark = fakeFs({
      isDirectory: async (path) => {
        if (path === ROOT) return true;
        throw errno('EACCES');
      },
    });
    const probe = await probeMediaTarget({ mode: 'copy', root: ROOT }, dark.fs);
    expect(probe.publication_dir).toBeNull();
    expect(probe.problems).toEqual([`${ROOT}/.publication cannot be inspected (EACCES)`]);
  });
});

describe('probeMediaTarget — pub/', () => {
  test('shared mode, nothing published yet: no pub/ is zero markers, not a problem (the work system makes it with the first marker)', async () => {
    // Measured on all four OS of the C7 campaign (2026-11-30): a fresh shared host's panel said
    // "Media mount BLOCKED pub_unreadable … run init again", and init said everything was right.
    const { fs } = fakeFs({
      createExclusive: async () => {
        throw errno('EROFS');
      },
      countFiles: async () => {
        throw errno('ENOENT');
      },
    });
    const probe = await probeMediaTarget({ mode: 'shared', root: ROOT }, fs);
    expect(probe.pub_readable).toBe(true);
    expect(probe.pub_markers).toBe(0);
    expect(probe.problems).toEqual([]);
  });

  test.each(['shared', 'copy'] as const)('%s mode: a pub/ that is there and cannot be listed (EACCES, ENOTDIR, EIO) is a problem, never zero markers', async mode => {
    for (const code of ['EACCES', 'ENOTDIR', 'EIO']) {
      const { fs } = fakeFs({
        createExclusive: async () => {
          if (mode === 'shared') throw errno('EROFS');
        },
        countFiles: async () => {
          throw errno(code);
        },
      });
      const probe = await probeMediaTarget({ mode, root: ROOT }, fs);
      expect([code, probe.pub_readable, probe.pub_markers]).toEqual([code, false, null]);
      expect(probe.problems).toContain(`${join(ROOT, PUB_DIR)} cannot be listed (${code}): the generated rules answer 404 for every media file`);
    }
  });

  test('copy mode, nothing copied yet: no pub/ is zero markers, not a problem (the agent creates it with the first marker)', async () => {
    // Measured on RHEL 10.2 (two-machine drill, 2026-10-09): a freshly paired copy host's first
    // "Probe media" answered "found 1 problem(s)" for the absent pub/, which only the first copy creates.
    const { fs } = fakeFs({
      countFiles: async () => {
        throw errno('ENOENT');
      },
    });
    const probe = await probeMediaTarget({ mode: 'copy', root: ROOT }, fs);
    expect(probe.pub_readable).toBe(true);
    expect(probe.pub_markers).toBe(0);
    expect(probe.problems).toEqual([]);
  });

  test('copy mode: any other errno on pub/ is still a problem', async () => {
    const { fs } = fakeFs({
      countFiles: async () => {
        throw errno('EACCES');
      },
    });
    const probe = await probeMediaTarget({ mode: 'copy', root: ROOT }, fs);
    expect(probe.pub_readable).toBe(false);
    expect(probe.problems).toEqual([
      `${join(ROOT, PUB_DIR)} cannot be listed (EACCES): the generated rules answer 404 for every media file`,
    ]);
  });
});

// C10 (all VMs; C9 F4, C8 S1 F1): the web server's account must SEARCH every level from / down to
// .publication/pub. The kernel's answer is computed from owner/group/mode, the access list and the
// account's groups — the same question init asks as that account. The real cases: an access list
// entry for www-data, and www-data in the directory's group (the C10 nginx host).
describe('probeMediaTarget — web_traversable: the web server account through every level, as the kernel judges it', () => {
  const HOME = '/home/ded_museo';
  const MEDIA = `${HOME}/dedalo/media`;
  const PUB = `${MEDIA}/${PUB_DIR}`;
  /** A home 0750 ded_museo:ded_museo (uid/gid 1001) above a 0755 media tree, as the guided install leaves it. */
  const homeTree = (over: Partial<ProbeFs> = {}) =>
    fakeFs({
      createExclusive: async () => {
        throw errno('EROFS');
      },
      statOf: async path => (path === HOME ? { uid: 1001, gid: 1001, mode: 0o40750 } : { uid: path.startsWith(HOME) ? 1001 : 0, gid: path.startsWith(HOME) ? 1001 : 0, mode: 0o40755 }),
      ...over,
    }).fs;
  const lists = (entries: Record<string, Partial<AccessList>>) => async (paths: readonly string[]) => {
    const map = new Map<string, AccessList>();
    for (const path of paths) {
      const base = path === HOME ? { userObj: 7, groupObj: 5, other: 0 } : { userObj: 7, groupObj: 5, other: 5 };
      map.set(path, { mask: null, users: new Map(), groups: new Map(), ...base, ...entries[path] });
    }
    return map;
  };
  const refused = (path: string, why: string) =>
    `as root: setfacl -m u:www-data:x ${path} — the web server's account www-data cannot pass it (${why}), so every media file answers 404`;

  test('the home 0750 with nothing for www-data: false, the home named with the grant', async () => {
    const probe = await probeMediaTarget({ mode: 'shared', root: MEDIA }, homeTree({ accessLists: lists({}) }));
    expect(probe).toMatchObject({ web_traversable: false, web_account: 'www-data' });
    expect(probe.problems).toEqual([refused(HOME, 'owner uid 1001, group gid 1001, mode 750')]);
  });

  test('an access list entry user:www-data:--x on the home (the setfacl line init prints): true, no problem', async () => {
    const probe = await probeMediaTarget(
      { mode: 'shared', root: MEDIA },
      homeTree({ accessLists: lists({ [HOME]: { users: new Map([[33, 1]]), mask: 5 } }) }),
    );
    expect(probe).toMatchObject({ web_traversable: true, web_account: 'www-data', problems: [] });
  });

  test('www-data in the home directory\'s group (ded_museo): true, no problem', async () => {
    const probe = await probeMediaTarget(
      { mode: 'shared', root: MEDIA },
      homeTree({ webIdentity: async () => ({ ...WWW, gids: [33, 1001] }), accessLists: lists({}) }),
    );
    expect(probe).toMatchObject({ web_traversable: true, problems: [] });
  });

  test('a named-group entry for a group www-data holds: true; the mask can take it away again', async () => {
    const inGroup = { webIdentity: async () => ({ ...WWW, gids: [33, 2000] }) };
    const granted = homeTree({ ...inGroup, accessLists: lists({ [HOME]: { groups: new Map([[2000, 5]]), mask: 5 } }) });
    expect((await probeMediaTarget({ mode: 'shared', root: MEDIA }, granted)).web_traversable).toBe(true);
    const masked = homeTree({ ...inGroup, accessLists: lists({ [HOME]: { groups: new Map([[2000, 5]]), mask: 4 } }) });
    const probe = await probeMediaTarget({ mode: 'shared', root: MEDIA }, masked);
    expect(probe.web_traversable).toBe(false);
    expect(probe.problems).toEqual([refused(HOME, 'owner uid 1001, group gid 1001, mode 750, with an access list')]);
  });

  test('a named user entry that CLOSES what "others" opens refuses (the kernel never falls through to others)', async () => {
    const probe = await probeMediaTarget(
      { mode: 'copy', root: MEDIA },
      fakeFs({
        accessLists: async paths =>
          new Map(paths.map(path => [path, { userObj: 7, groupObj: 5, other: 5, mask: path === PUB ? 7 : null, users: new Map(path === PUB ? [[33, 4]] : []), groups: new Map() }])),
      }).fs,
    );
    expect(probe.web_traversable).toBe(false);
    expect(probe.problems[0]).toStartWith(`as root: setfacl -m u:www-data:x ${PUB} — the web server's account www-data cannot pass it`);
  });

  test('every level from / down is judged, and nothing below the deepest that exists', async () => {
    const asked: string[] = [];
    const fs = fakeFs({
      statOf: async path => {
        asked.push(path);
        return path === PUB ? null : { uid: 0, gid: 0, mode: 0o40755 };
      },
    }).fs;
    expect((await probeMediaTarget({ mode: 'copy', root: MEDIA }, fs)).web_traversable).toBe(true);
    expect(asked).toEqual(['/', '/home', HOME, `${HOME}/dedalo`, MEDIA, `${MEDIA}/.publication`, PUB]);
  });

  test('the levels are those of the REAL path (the kernel walks the resolved one)', async () => {
    const asked: string[] = [];
    const fs = fakeFs({
      realpath: async () => '/data/media',
      statOf: async path => {
        asked.push(path);
        return { uid: 0, gid: 0, mode: 0o40755 };
      },
    }).fs;
    await probeMediaTarget({ mode: 'shared', root: MEDIA }, fs);
    expect(asked).toEqual(['/', '/data', '/data/media', '/data/media/.publication', `/data/media/${PUB_DIR}`]);
  });

  test('no getfacl on the host: the bits judged for the account (owner / group / others), and the line says so', async () => {
    const probe = await probeMediaTarget({ mode: 'shared', root: MEDIA }, homeTree());
    expect(probe.web_traversable).toBe(false);
    // review2 #7: setfacl ships with getfacl — the line names the package and its install first
    expect(probe.problems).toEqual([
      `as root: apt install acl (or dnf install acl), then setfacl -m u:www-data:x ${HOME} — the web server's account www-data cannot pass it (owner uid 1001, group gid 1001, mode 750; no getfacl: mode bits only), so every media file answers 404`,
    ]);
    const grouped = await probeMediaTarget({ mode: 'shared', root: MEDIA }, homeTree({ webIdentity: async () => ({ ...WWW, gids: [33, 1001] }) }));
    expect(grouped).toMatchObject({ web_traversable: true, problems: [] });
  });

  // review4 #3: the panel cuts a line at PROBLEM_LINE_MAX; the command came last and lost its path.
  // The longest line a real install writes (a 62-character home, 6-digit uid/gid, the longest web
  // account webAccountFor names — www-data —, no getfacl so the install is named) fits; a longer path loses only the
  // explanation — the command, first, stays whole.
  test('the refusal line fits the panel cap, and a longer path cuts only the explanation, never the command', async () => {
    const account = 'www-data';
    const tree = (home: string, acls: boolean) =>
      fakeFs({
        realpath: async () => `${home}/m`,
        statOf: async path => (path === home ? { uid: 100000, gid: 100000, mode: 0o40750 } : { uid: 0, gid: 0, mode: 0o40755 }),
        webIdentity: async () => ({ account, uid: 999999, gids: [999999] }),
        ...(acls ? { accessLists: async (paths: readonly string[]) => new Map(paths.map(path => [path, { userObj: 7, groupObj: 5, other: path === home ? 0 : 5, mask: 5, users: new Map([[1, 7]]), groups: new Map() }])) } : {}),
      }).fs;
    for (const acls of [false, true]) {
      const home = `/home/${'h'.repeat(56)}`;
      const refusal = async (root: string, at: string) => (await probeMediaTarget({ mode: 'copy', root }, tree(at, acls))).problems.find(line => line.includes(`:x ${at} `)) ?? '';
      const line = await refusal(`${home}/m`, home);
      expect(line).toContain('cannot pass it');
      expect(line.length).toBeLessThanOrEqual(PROBLEM_LINE_MAX);
      const long = `/srv/${'d'.repeat(180)}`;
      const cut = (await refusal(`${long}/m`, long)).slice(0, PROBLEM_LINE_MAX - 1);
      expect(cut).toStartWith(`as root: ${acls ? '' : 'apt install acl (or dnf install acl), then '}setfacl -m u:${account}:x ${long} — `);
    }
  });

  // review6 #4: the command is pasted as root — a path with a space, a quote or a shell sign is ONE
  // word of it (run through a real sh with setfacl standing in); a control character prints no command.
  test('the printed setfacl is one pasteable command: a path with a space, a quote and $( stays one argument', async () => {
    const tree = (home: string) =>
      fakeFs({
        realpath: async () => `${home}/m`,
        statOf: async path => (path === home ? { uid: 1001, gid: 1001, mode: 0o40750 } : { uid: 0, gid: 0, mode: 0o40755 }),
        accessLists: async (paths: readonly string[]) => new Map(paths.map(path => [path, { userObj: 7, groupObj: 5, other: path === home ? 0 : 5, mask: null, users: new Map(), groups: new Map() }])),
      }).fs;
    // review7 #1: a command substitution in the path runs BEFORE the stand-in setfacl — so the run
    // happens in a scratch dir of its own, the payload only touches a sentinel there, and the
    // sentinel's absence is the measured outcome (an unquoted or double-quoted path creates it).
    const scratch = mkdtempSync(join(tmpdir(), 'zz-setfacl-paste-'));
    try {
      for (const home of ['/srv/a dir $(touch "$SCRATCH/pwned"); x', "/srv/it's a $(touch \"$SCRATCH/pwned\") `touch \"$SCRATCH/pwned\"`; rm"]) {
        const line = (await probeMediaTarget({ mode: 'copy', root: `${home}/m` }, tree(home))).problems.find(l => l.includes('cannot pass it')) ?? '';
        const command = line.slice('as root: '.length, line.indexOf(' — '));
        const ran = Bun.spawnSync(['sh', '-c', `setfacl() { printf '<%s>\\n' "$@"; }\n${command}`], { cwd: scratch, env: { PATH: '/usr/bin:/bin', SCRATCH: scratch } });
        expect(readdirSync(scratch)).toEqual([]);
        expect([ran.exitCode, ran.stdout.toString(), ran.stderr.toString()]).toEqual([0, `<-m>\n<u:www-data:x>\n<${home}>\n`, '']);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    const control = '/srv/a\nb';
    const said = (await probeMediaTarget({ mode: 'copy', root: `${control}/m` }, tree(control))).problems.find(l => l.includes('cannot pass it')) ?? '';
    expect(said).toStartWith(`"/srv/a\\nb": the web server's account www-data cannot pass it`);
    expect(said).toContain('no command is printed');
    expect(said).not.toContain('setfacl -m');
  });

  // review2 #3: on a network or FUSE filesystem its SERVER decides (NFS ACCESS + NFSv4 lists getfacl
  // cannot show; sshfs: the remote side): never computed here — null, so the panel says unknown and
  // the public gate can prove it.
  test('a level on a network or FUSE mount (nfs4, fuse.sshfs, cifs): null, said, never computed from what it displays', async () => {
    for (const fsType of ['nfs4', 'nfs', 'fuse.sshfs', 'cifs']) {
      // the export shows uid 1000 mode 0750 and www-data holds nothing: locally that would refuse
      const probe = await probeMediaTarget(
        { mode: 'shared', root: MEDIA },
        homeTree({
          // the home grants www-data (the setfacl line init prints); the export below it does not, locally
          accessLists: lists({ [HOME]: { users: new Map([[33, 1]]) }, [MEDIA]: { other: 0 } }),
          statOf: async path => (path.startsWith(MEDIA) ? { uid: 1000, gid: 1000, mode: 0o40750 } : path === HOME ? { uid: 1001, gid: 1001, mode: 0o40750 } : { uid: 0, gid: 0, mode: 0o40755 }),
          mounts: async () => [...LOCAL_MOUNTS, mount(MEDIA, fsType)],
        }),
      );
      expect(probe).toMatchObject({ web_traversable: null, web_account: 'www-data' });
      expect(probe.problems).toEqual([
        `${MEDIA} is on a ${fsType} mount: its server decides whether the web server's account www-data passes, not this host's permissions — not judged here; Probe public gate proves it through the web server`,
      ]);
    }
  });

  test('a LOCAL level above the network mount that refuses still refuses (false: no server can grant it)', async () => {
    const probe = await probeMediaTarget(
      { mode: 'shared', root: MEDIA },
      homeTree({ accessLists: lists({}), mounts: async () => [...LOCAL_MOUNTS, mount(MEDIA, 'nfs4')] }),
    );
    expect(probe.web_traversable).toBe(false);
    expect(probe.problems).toEqual([refused(HOME, 'owner uid 1001, group gid 1001, mode 750')]);
  });

  test('the mount table unreadable: null, said (whether a level is a network mount is not known)', async () => {
    const probe = await probeMediaTarget({ mode: 'shared', root: MEDIA }, homeTree({ accessLists: lists({}), mounts: async () => null }));
    expect(probe).toMatchObject({ web_traversable: null, web_account: 'www-data' });
    expect(probe.problems).toEqual([`the mount table could not be read: whether the web server's account www-data reaches ${MEDIA} is not known`]);
  });

  test('UNKNOWN only when a fact cannot be read: an access list unread, the account not in /etc/passwd, a stat refused', async () => {
    const unread = await probeMediaTarget({ mode: 'shared', root: MEDIA }, homeTree({ accessLists: async () => new Map() }));
    expect(unread).toMatchObject({ web_traversable: null, web_account: 'www-data' });
    expect(unread.problems).toEqual([`the access list of / could not be read: whether the web server's account www-data passes it is not known`]);
    const noAccount = await probeMediaTarget(
      { mode: 'shared', root: MEDIA },
      homeTree({ webIdentity: async () => ({ unknown: 'the web server\'s account www-data is not in /etc/passwd (x)', account: 'www-data' }) }),
    );
    expect(noAccount).toMatchObject({ web_traversable: null, web_account: 'www-data', problems: ['the web server\'s account www-data is not in /etc/passwd (x)'] });
    const refusedStat = await probeMediaTarget({ mode: 'copy', root: ROOT }, fakeFs({ statOf: async () => { throw errno('EACCES'); } }).fs);
    expect(refusedStat).toMatchObject({ web_traversable: null, problems: [`whether the web server reaches ${ROOT} cannot be measured (EACCES)`] });
  });
});

describe('web_access — the pure parts', () => {
  test('getfacl --numeric output, named entries and their #effective comments, an escaped name', () => {
    const text = [
      '# file: /home/ded\\040museo',
      '# owner: 1001',
      '# group: 1001',
      '# flags: -s-',
      'user::rwx',
      'user:33:--x',
      'group::r-x\t#effective:r--',
      'group:2000:r-x\t\t#effective:r--',
      'mask::r--',
      'other::---',
      'default:user::rwx',
      '',
      '# file: /',
      'user::rwx',
      'group::r-x',
      'other::r-x',
      '',
    ].join('\n');
    const parsed = parseAccessLists(text);
    expect([...parsed.keys()]).toEqual(['/home/ded museo', '/']);
    const home = parsed.get('/home/ded museo') as AccessList;
    expect([home.userObj, home.groupObj, home.other, home.mask, [...home.users], [...home.groups]]).toEqual([7, 5, 0, 4, [[33, 1]], [[2000, 5]]]);
    expect(parseAccessLists('# file: /x\nuser::rwz\ngroup::r-x\nother::r-x\n').size).toBe(0); // never half-read
  });

  test('the group database: primary group and every group listing the account', () => {
    const passwd = 'root:x:0:0::/root:/bin/sh\nwww-data:x:33:33:www-data:/var/www:/usr/sbin/nologin\n';
    const group = 'www-data:x:33:\nded_museo:x:1001:ded_museo,www-data\nother:x:5:wwwdata\n';
    expect(identityOf('www-data', passwd, group)).toEqual({ account: 'www-data', uid: 33, gids: [33, 1001] });
    expect(identityOf('nginx', passwd, group)).toBeNull();
  });

  test('the account: www-data on the Debian family, the server\'s own on EL', () => {
    expect(webAccountFor('ID=ubuntu\nID_LIKE=debian\n', 'nginx')).toBe('www-data');
    expect(webAccountFor('ID=debian\n', 'apache')).toBe('www-data');
    expect(webAccountFor('ID="rhel"\nID_LIKE="fedora"\n', 'apache')).toBe('apache');
    expect(webAccountFor('ID="almalinux"\nID_LIKE="rhel centos fedora"\n', 'nginx')).toBe('nginx');
  });

  test('mediaChain: / then every directory to the root, then the two marker levels', () => {
    expect(mediaChain('/srv/m')).toEqual(['/', '/srv', '/srv/m', '/srv/m/.publication', '/srv/m/.publication/pub']);
  });

  test('permits: owner bits decide for the owner even when others would grant; root passes', () => {
    const facts = { uid: 33, gid: 0, mode: 0o40075 };
    expect(permits({ uid: 33, gids: [33] }, facts, null, SEARCH)).toBe(false);
    expect(permits({ uid: 0, gids: [0] }, { uid: 5, gid: 5, mode: 0o40700 }, null, SEARCH)).toBe(true);
  });

  // The real reader: an entry set by setfacl is read back and counted; without it the same
  // directory refuses. REQUIRED on Linux (owner ruling 2026-12-06 #3: ci/Dockerfile installs acl),
  // a missing binary is red, never a skip; skipped only off Linux (the macOS desk has none).
  const SETFACL = '/usr/bin/setfacl';
  test.if(process.platform === 'linux')('real setfacl/getfacl: a user entry with --x is counted (Linux: the acl package is required)', async () => {
    for (const bin of [SETFACL, '/usr/bin/getfacl'])
      expect(existsSync(bin), `${bin} missing: the acl package is required on Linux (ci/Dockerfile)`).toBe(true);
    const dir = join(roots.stateRoot, 'media_probe_acl');
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o750);
    const read = () => Bun.spawnSync(['/usr/bin/getfacl', '--absolute-names', '--numeric', '--', dir]).stdout.toString();
    const who = { uid: 54321, gids: [54321] };
    const facts = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0, mode: 0o40750 };
    expect(permits(who, facts, parseAccessLists(read()).get(dir) ?? null, SEARCH)).toBe(false);
    expect(Bun.spawnSync([SETFACL, '-m', `u:${who.uid}:x`, dir]).exitCode).toBe(0);
    expect(permits(who, facts, parseAccessLists(read()).get(dir) ?? null, SEARCH)).toBe(true);
  });
});

describe('nodeProbeFs — the real filesystem', () => {
  // The real stat and realpath; the web server's account is the suite's own (it owns the scratch
  // tree; Darwin has no www-data), no access lists (the real reader has its own leg below).
  const ME_UID = process.getuid?.() ?? 0;
  const asMe: ProbeFs = {
    ...nodeProbeFs,
    webIdentity: async () => ({ account: 'me', uid: ME_UID, gids: [process.getgid?.() ?? 0] }),
    accessLists: async () => null,
    mounts: async () => LOCAL_MOUNTS, // Darwin has no /proc; the real reader has its own leg below
  };
  // The real-fs cases create dirs by plain mkdir: pin the umask so a hardened runner (0027,
  // 0077) does not turn a "healthy" fixture dark. Restored whatever the test did.
  let savedUmask = 0o022;
  beforeEach(() => {
    savedUmask = process.umask(0o022);
  });
  afterEach(() => {
    process.umask(savedUmask);
  });

  test('writable root, two markers, a subdirectory is not a marker, no probe file left behind', async () => {
    const root = join(roots.stateRoot, 'media_probe_root');
    await mkdir(join(root, PUB_DIR), { recursive: true });
    await writeFile(join(root, PUB_DIR, 'test3_1'), '');
    await writeFile(join(root, PUB_DIR, 'test3_2'), '');
    await mkdir(join(root, PUB_DIR, 'not_a_marker'));

    const probe = await probeMediaTarget({ mode: 'copy', root }, asMe);

    expect(probe).toEqual({
      mode: 'copy',
      root,
      present: true,
      read_only: false,
      pub_readable: true,
      pub_markers: 2,
      web_traversable: true,
      web_account: 'me',
      publication_dir: true,
      // A scratch directory of the suite: on the device of its parent, nothing mounted on it.
      own_filesystem: false,
      problems: [],
    });
    expect((await readdir(root)).filter((name) => name.startsWith(PROBE_FILE_PREFIX))).toEqual([]);
  });

  test('a real pub/ its owner cannot search (0650) refuses the owner and is named; the levels above pass', async () => {
    const root = join(roots.stateRoot, 'media_probe_dark');
    await mkdir(join(root, PUB_DIR), { recursive: true });
    await chmod(join(root, PUB_DIR), 0o650);
    try {
      const probe = await probeMediaTarget({ mode: 'copy', root }, asMe);
      expect(probe.web_traversable).toBe(false);
      const pub = join(realpathSync(root), PUB_DIR);
      expect(probe.problems.filter(line => line.includes('cannot pass it'))).toEqual([
        `as root: apt install acl (or dnf install acl), then setfacl -m u:me:x ${pub} — the web server's account me cannot pass it (owner uid ${ME_UID}, group gid ${process.getgid?.() ?? 0}, mode 650; no getfacl: mode bits only), so every media file answers 404`,
      ]);
    } finally {
      await chmod(join(root, PUB_DIR), 0o755);
    }
  });

  test('a missing root and a path through a file are both "not a directory"', async () => {
    const file = join(roots.stateRoot, 'media_probe_file');
    await writeFile(file, '');
    expect(await nodeProbeFs.isDirectory(join(roots.stateRoot, 'media_probe_absent'))).toBe(false);
    expect(await nodeProbeFs.isDirectory(file)).toBe(false);
    expect(await nodeProbeFs.isDirectory(join(file, 'below'))).toBe(false);
  });

  test('createExclusive never clobbers an existing file', async () => {
    const file = join(roots.stateRoot, 'media_probe_existing');
    await writeFile(file, 'keep');
    await expect(nodeProbeFs.createExclusive(file)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await Bun.file(file).text()).toBe('keep');
  });
});

/**
 * THE PRODUCTION ADAPTER (review2 #1/#8): createNodeProbeFs is nodeProbeFs with its system files
 * read through an injected reader — every other probe leg stubs webIdentity/accessLists/mounts, so
 * these legs run the real ones: the group database and os-release through webAccountFor/identityOf,
 * getfacl through the exec door (setExecForTests: argv recorded, getfacl's output format served),
 * the mount table through parseMountinfo. Hermetic: no getfacl, no /proc needed on the desk.
 */
describe('createNodeProbeFs — the production adapter, its system files recorded', () => {
  const DEBIAN_BASE = (uid: number): Record<string, string> => ({
    '/etc/os-release': 'PRETTY_NAME="Ubuntu 24.04.3 LTS"\nNAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian\n',
    '/etc/passwd': `root:x:0:0:root:/root:/bin/bash\nwww-data:x:${uid}:${uid}:www-data:/var/www:/usr/sbin/nologin\n`,
    '/etc/group': `root:x:0:\nwww-data:x:${uid}:\nded_museo:x:1001:www-data\n`,
    '/proc/self/mountinfo': '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw,errors=remount-ro\n',
  });
  const DEBIAN = DEBIAN_BASE(54321);
  const reader = (files: Record<string, string>) => async (path: string) => {
    const text = files[path];
    if (text === undefined) throw Object.assign(new Error(`ENOENT ${path}`), { code: 'ENOENT' });
    return text;
  };
  /**
   * getfacl's REAL output, verbatim (review4 #1/#2/#4 — it replaced a generated stand-in that wrote
   * `\040` for a space, which acl 2.3.2 does not). Captured 2026-12-01 on the Debian 13.7 test VM,
   * package acl 2.3.2-2+b1 (`getfacl 2.3.2`), as an unprivileged user in a scratch tree removed after:
   *   mkdir -p "$B/media root/.publication/pub"; chmod 750 "$B/media root"
   *   setfacl -m u:33:x,g:100:rx "$B/media root"
   *   setfacl -m u:33:x -m d:u:33:rx "$B/media root/.publication"; chmod 711 "$B/media root/.publication/pub"
   *   getfacl --absolute-names --numeric -- / /tmp "$B" "$B/media root" "$B/media root/.publication" "$B/media root/.publication/pub"
   * with B=/tmp/zz-getfacl-fixture — exactly the argv the exec door runs (exec.ts mediaAccessLists)
   * over the media chain of B/media root. Two captures were byte-identical. The sha pins the bytes.
   * STAT: `stat -c '%u %g %f'` of the same paths at the same instant (www-data is uid 33 there).
   */
  const GETFACL_FIXTURE = join(import.meta.dir, 'fixtures', 'getfacl', 'debian13_acl_2.3.2.txt');
  const GETFACL_SHA256 = 'bfc6df38c6737f1e31e913dca87fb728eb2a8fca484ebe68a9e70393c2f9ac3a';
  const getfaclVerbatim = readFileSync(GETFACL_FIXTURE, 'utf8');
  const VM_B = '/tmp/zz-getfacl-fixture';
  const VM_ROOT = `${VM_B}/media root`;
  const VM_STAT: Record<string, { uid: number; gid: number; mode: number }> = {
    '/': { uid: 0, gid: 0, mode: 0x41ed },
    '/tmp': { uid: 0, gid: 0, mode: 0x43ff },
    [VM_B]: { uid: 1000, gid: 1000, mode: 0x41ed },
    [VM_ROOT]: { uid: 1000, gid: 1000, mode: 0x41e8 },
    [`${VM_ROOT}/.publication`]: { uid: 1000, gid: 1000, mode: 0x41ed },
    [`${VM_ROOT}/${PUB_DIR}`]: { uid: 1000, gid: 1000, mode: 0x41c9 },
  };
  const VM_DEBIAN = { ...DEBIAN_BASE(33), '/etc/group': 'root:x:0:\nwww-data:x:33:\nusers:x:100:dedalo\n' };
  const standIn = (mediaAccessLists: Exec['mediaAccessLists']): Exec =>
    new Proxy({ mediaAccessLists } as Partial<Exec>, {
      get: (target, key) =>
        key in target
          ? target[key as keyof Exec]
          : async () => {
              throw new Error(`the probe adapter never calls exec().${String(key)}`);
            },
    }) as Exec;

  test('the account from os-release + the group database: Debian www-data with its groups, EL the server\'s own, unlisted → unknown', async () => {
    expect(await systemWebIdentity(reader(DEBIAN), 'apache')).toEqual({ account: 'www-data', uid: 54321, gids: [1001, 54321] });
    const el = {
      '/etc/os-release': 'NAME="Red Hat Enterprise Linux"\nID="rhel"\nID_LIKE="centos fedora"\n',
      '/etc/passwd': 'apache:x:48:48:Apache:/usr/share/httpd:/sbin/nologin\nnginx:x:990:990::/var/lib/nginx:/sbin/nologin\n',
      '/etc/group': 'apache:x:48:\nnginx:x:990:\n',
    };
    expect(await systemWebIdentity(reader(el), 'apache')).toEqual({ account: 'apache', uid: 48, gids: [48] });
    expect(await systemWebIdentity(reader(el), 'nginx')).toEqual({ account: 'nginx', uid: 990, gids: [990] });
    expect(await systemWebIdentity(reader({ ...el, '/etc/passwd': '' }), 'apache')).toMatchObject({ account: 'apache', unknown: expect.stringContaining('not in /etc/passwd') });
    // A media backend (MEDIA_WEB_ACCOUNT): ITS account is judged, never the server's — the host
    // web server is in no instance group, by design (PUBLICATION_HOST_SPEC §1.2).
    const backend = {
      ...el,
      '/etc/passwd': `${el['/etc/passwd']}dw_museo:x:4800:4800::/nonexistent:/usr/sbin/nologin\n`,
      '/etc/group': `${el['/etc/group']}ded_museo:x:4800:\n`,
    };
    expect(await systemWebIdentity(reader(backend), 'apache', 'dw_museo')).toEqual({ account: 'dw_museo', uid: 4800, gids: [4800] });
  });

  test('the captured getfacl bytes are what the fixture holds, and parse to exactly the lists set on the VM (a space in a path read as written, default: entries and flags ignored)', () => {
    expect(new Bun.CryptoHasher('sha256').update(getfaclVerbatim).digest('hex')).toBe(GETFACL_SHA256);
    const lists = parseAccessLists(getfaclVerbatim);
    const plain = (u: number, g: number, o: number) => ({ userObj: u, groupObj: g, other: o, mask: null, users: new Map(), groups: new Map() });
    expect(lists).toEqual(
      new Map<string, AccessList>([
        ['/', plain(7, 5, 5)],
        ['/tmp', plain(7, 7, 7)],
        [VM_B, plain(7, 5, 5)],
        [VM_ROOT, { userObj: 7, groupObj: 5, other: 0, mask: 5, users: new Map([[33, 1]]), groups: new Map([[100, 5]]) }],
        [`${VM_ROOT}/.publication`, { userObj: 7, groupObj: 5, other: 5, mask: 5, users: new Map([[33, 1]]), groups: new Map() }],
        [`${VM_ROOT}/${PUB_DIR}`, plain(7, 1, 1)],
      ]),
    );
  });

  test('the production adapter over the captured output: www-data passes by its named entry (bits alone refuse the 0750 root); the door asked for exactly the chain', async () => {
    const asked: (readonly string[])[] = [];
    const vmFs = (files: Record<string, string>) => ({
      ...createNodeProbeFs(reader(files)),
      realpath: async (path: string) => path,
      statOf: async (path: string) => VM_STAT[path] ?? null,
      // the VM's tree, not this desk's: every filesystem read answers from the capture
      isDirectory: async (path: string) => VM_STAT[path] !== undefined,
      deviceOf: async () => 2,
      countFiles: async () => 0,
      createExclusive: async () => {
        throw errno('EROFS');
      },
    });
    const restore = setExecForTests(
      standIn(async paths => {
        asked.push(paths);
        return { code: 0, stdout: getfaclVerbatim, stderr: '' };
      }),
    );
    try {
      const probe = await probeMediaTarget({ mode: 'shared', root: VM_ROOT }, vmFs(VM_DEBIAN));
      expect(probe).toMatchObject({ web_traversable: true, web_account: 'www-data' });
      expect(asked).toEqual([mediaChain(VM_ROOT)]);
      // another uid for www-data: no named entry for it, not in group 100 → refused at the root, named
      const other = await probeMediaTarget({ mode: 'shared', root: VM_ROOT }, vmFs(DEBIAN_BASE(34)));
      expect(other.web_traversable).toBe(false);
      expect(other.problems).toContain(
        `as root: setfacl -m u:www-data:x '${VM_ROOT}' — the web server's account www-data cannot pass it (owner uid 1000, group gid 1000, mode 750, with an access list), so every media file answers 404`,
      );
      // …but in group 100 (the named group entry g:100:r-x under mask r-x): passes
      const grouped = await probeMediaTarget({ mode: 'shared', root: VM_ROOT }, vmFs({ ...DEBIAN_BASE(34), '/etc/group': 'www-data:x:34:\nusers:x:100:www-data\n' }));
      expect(grouped.web_traversable).toBe(true);
    } finally {
      restore();
    }
    // the same tree with the door answering "no getfacl": judged by the bits, refused at the 0750 root
    const restoreNone = setExecForTests(standIn(async () => null));
    try {
      const bitsOnly = await probeMediaTarget({ mode: 'shared', root: VM_ROOT }, vmFs(VM_DEBIAN));
      expect(bitsOnly.web_traversable).toBe(false);
      expect(bitsOnly.problems.join('\n')).toContain(`setfacl -m u:www-data:x '${VM_ROOT}' — `);
      expect(bitsOnly.problems.join('\n')).toContain('no getfacl: mode bits only');
    } finally {
      restoreNone();
    }
  });

  test('the mount table through /proc/self/mountinfo: the root on an nfs4 export is not judged (null); unreadable → null', async () => {
    const root = join(roots.stateRoot, 'media_probe_adapter_nfs');
    await mkdir(root, { recursive: true });
    const real = realpathSync(root);
    // every level stat'ed as root:root 0755, the door "no getfacl": only the mount table decides here
    const restore = setExecForTests(standIn(async () => null));
    const open = async () => ({ uid: 0, gid: 0, mode: 0o40755 });
    try {
      const nfs = { ...DEBIAN, '/proc/self/mountinfo': `${DEBIAN['/proc/self/mountinfo']}98 22 0:52 /media ${real.replace(/ /g, '\\040')} ro,relatime shared:60 - nfs4 work:/srv/media ro,vers=4.2\n` };
      const fs = { ...createNodeProbeFs(reader(nfs)), statOf: open, createExclusive: async () => { throw errno('EROFS'); } };
      const probe = await probeMediaTarget({ mode: 'shared', root }, fs);
      expect(probe.web_traversable).toBeNull();
      expect(probe.problems.join('\n')).toContain(`${real} is on a nfs4 mount`);
      const { '/proc/self/mountinfo': _gone, ...noProc } = DEBIAN;
      const blind = await probeMediaTarget({ mode: 'shared', root }, { ...createNodeProbeFs(reader(noProc)), statOf: open, createExclusive: fs.createExclusive });
      expect(blind.web_traversable).toBeNull();
      expect(blind.problems.join('\n')).toContain('the mount table could not be read');
    } finally {
      restore();
    }
  });
});

describe('probeMedia() and GET /v1/media/probe', () => {
  test('probeMedia reads the configured mode and root', async () => {
    const probe = await probeMedia();
    expect(probe.mode).toBe(config.MEDIA_MODE);
    expect(probe.root).toBe(config.MEDIA_ROOT ?? null);
  });

  test('the route is behind the bearer and answers the configured probe, no-store', async () => {
    const unauth = await routeRequest(new Request(`http://localhost${BASE}/v1/media/probe`));
    expect(unauth.status).toBe(401);

    const res = await routeRequest(new Request(`http://localhost${BASE}/v1/media/probe`, { headers: AUTH }));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as MediaProbe;
    expect(body).toEqual(await probeMedia());
  });
});
