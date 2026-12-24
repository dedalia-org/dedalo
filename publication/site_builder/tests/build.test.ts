import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, statSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BuildLog, type BuildLogRefusedError, MAX_BUILD_LOG_MB } from '../src/build/build_log';
import { getBuild, getBuildLog, LOG_ANSWER_BYTES, latestBuild, startBuild } from '../src/build/builder';
import { currentRelease } from '../src/build/promote';
import { policyFromConfig } from '../src/drivers/confinement';
import { ConfinementUnavailableError, NotFoundError } from '../src/errors';
import { handleGetBuild } from '../src/routes/builds';
import { readManifest, writeManifest } from '../src/sites/manifest';
import { allSiteStatuses } from '../src/sites/store';
import { createSite } from '../src/sites/workspace';
import { mkdirPrivate } from '../src/util/shared_tree';
import { holdsReservation } from '../src/workspace_activity';
import {
  provisionSite,
  resetInstance,
  roots,
  servedPath,
  surfaceOf,
  workspacePath,
} from './fixtures/instance';

const ACTOR = { user_id: 3, username: 'builder-tester' };

/** A site with both halves in place: a provisioned webspace and a created workspace. */
async function makeSite(slug: string, name: string): Promise<void> {
  const { domain } = await provisionSite(slug);
  await createSite({ slug, name, domain, actor: ACTOR });
}

async function waitForBuild(slug: string, id: string): Promise<void> {
  const start = Date.now();
  for (;;) {
    const record = await getBuild(slug, id);
    // The record settles before startBuild's `.finally` releases the reservation: a caller
    // that starts the next build right away must wait for the release too.
    if (record && record.outcome !== 'running' && !holdsReservation(slug)) return;
    if (Date.now() - start > 8000) throw new Error('build never finished');
    await new Promise(r => setTimeout(r, 20));
  }
}

/** Rewrites a site's build spec to trivial, network-free, shell-free commands. */
async function useTrivialBuild(slug: string, output: string, buildOk: boolean): Promise<void> {
  const manifest = await readManifest(slug);
  manifest.build = { install: 'true', build: buildOk ? 'true' : 'false', output };
  await writeManifest(manifest);
}

/** Rewrites a site's build into one shell script of the site's own (agent-authored, as it is). */
async function useBuildScript(slug: string, script: string): Promise<void> {
  await writeFile(workspacePath(slug, 'build.sh'), script, 'utf8');
  const manifest = await readManifest(slug);
  manifest.build = { install: 'true', build: 'sh build.sh', output: 'src' };
  await writeManifest(manifest);
}

/** What a build does to the PROCESS while `fn` runs: a rejection nobody handled ends the daemon. */
async function unhandledDuring(fn: () => Promise<void>): Promise<string[]> {
  const seen: string[] = [];
  const onRejection = (error: unknown) => void seen.push(String(error));
  process.on('unhandledRejection', onRejection);
  try {
    await fn();
    await Bun.sleep(50);
  } finally {
    process.off('unhandledRejection', onRejection);
  }
  return seen;
}

beforeEach(resetInstance);
afterEach(resetInstance);

describe('build runner', () => {
  test('a successful build promotes the output to preprod and records success', async () => {
    await makeSite('buildable', 'Buildable');
    // Promote the template's existing src/ dir as the "output" so no real bundler runs.
    await useTrivialBuild('buildable', 'src', true);

    const { build_id } = await startBuild('buildable');
    await waitForBuild('buildable', build_id);

    const record = await getBuild('buildable', build_id);
    expect(record?.outcome).toBe('success');
    expect(record?.release).toBeTruthy();
    expect(record?.finished_at).toBeTruthy();

    // The preprod symlink now serves the promoted content.
    const release = await currentRelease(surfaceOf('buildable', 'preprod'));
    expect(release).toBe(record!.release);
    expect(existsSync(servedPath('preprod', 'buildable', 'lib', 'dedalo.ts'))).toBe(true);

    // latestBuild reflects it.
    const latest = await latestBuild('buildable');
    expect(latest?.id).toBe(build_id);

    // AND THE BUILD DID NOT OPEN THE DAEMON'S OWN STATE TO THE AGENT. `startBuild` creates
    // `<slug>/.builder/builds`, and a directory-creating helper that moded every component
    // it walked re-opened `.builder` — 0700, the daemon's — to 2770 on the first build of
    // every site, handing the uid the agent runs as rwx over the build records the API
    // serves back. Measured: the leaf and the records are the daemon's, and so is the
    // directory above them — traverse-only to the group (0710: the site's identity opens the
    // one file it is handed there, the turn's MCP config, and lists or writes nothing).
    const builder = workspacePath('buildable', '.builder');
    // eslint-disable-next-line no-bitwise -- the permission word is the assertion
    expect(statSync(builder).mode & 0o7777).toBe(0o710);
    expect(statSync(join(builder, 'builds')).mode & 0o7777).toBe(0o700);
    expect(statSync(join(builder, 'builds', `${build_id}.json`)).mode & 0o7777).toBe(0o600);
  });

  test("a site's `bun` is the daemon's own, on a host whose PATH holds none", async () => {
    await makeSite('hostbun', 'Host bun');
    const manifest = await readManifest('hostbun');
    manifest.build = { install: 'bun --version', build: 'true', output: 'src' };
    await writeManifest(manifest);
    const path = process.env.PATH;
    process.env.PATH = '/usr/bin:/bin';
    try {
      const { build_id } = await startBuild('hostbun');
      await waitForBuild('hostbun', build_id);
      const record = await getBuild('hostbun', build_id);
      expect({ outcome: record?.outcome, version: (await getBuildLog('hostbun', build_id))?.includes(Bun.version) }).toEqual({ outcome: 'success', version: true });
    } finally {
      process.env.PATH = path;
    }
  });

  /** RDA-805: one uid cannot be two; 0000 gives the daemon the EACCES a site identity's 0700 does. */
  test('an output with a directory only its owner can read is opened, measured and promoted', async () => {
    await makeSite('closedout', 'Closed output');
    await useBuildScript('closedout', 'mkdir -p src/cache && echo x > src/cache/a.txt && chmod 0 src/cache\n');
    try {
      const { build_id } = await startBuild('closedout');
      await waitForBuild('closedout', build_id);
      expect(await getBuild('closedout', build_id)).toMatchObject({ outcome: 'success', error: null });
    } finally {
      await chmod(workspacePath('closedout', 'src', 'cache'), 0o700); // else no reset could remove it
    }
  });

  test('a size that could not be checked is not called a full disk', async () => {
    await makeSite('unmeasured', 'Unmeasured');
    // no opening helps: a file where the store should be, from the middle of the build on
    const { storeDir } = surfaceOf('unmeasured', 'preprod');
    await useBuildScript('unmeasured', `mkdir -p '${dirname(storeDir)}' && touch '${storeDir}'\n`);
    const { build_id } = await startBuild('unmeasured');
    await waitForBuild('unmeasured', build_id);
    const record = await getBuild('unmeasured', build_id);
    expect(record?.outcome).toBe('failed');
    expect(record?.error).toBe('the size of the site could not be measured');
  });

  test('a failing build is recorded as failed and nothing is promoted', async () => {
    await makeSite('broken', 'Broken');
    await useTrivialBuild('broken', 'src', false); // build command exits non-zero

    const { build_id } = await startBuild('broken');
    await waitForBuild('broken', build_id);

    const record = await getBuild('broken', build_id);
    expect(record?.outcome).toBe('failed');
    expect(record?.release).toBeNull();
    expect(await currentRelease(surfaceOf('broken', 'preprod'))).toBeNull();
  });

  test('a host that cannot confine has its BUILD REQUEST refused, before anything is reserved', async () => {
    // The build door's ordering half. `runConfined` refuses a step on such a host, so the
    // build is never run as the daemon either way — but a refusal that arrives at step 1
    // means the museum's workspace was already reserved and a build record already written,
    // i.e. a failed build instead of a rejected request. Asserted here because a policy is
    // a PARAMETER of startBuild: this machine has no systemd, so the failing host has to be
    // stated rather than found.
    await makeSite('unconfinable', 'Unconfinable');
    await useTrivialBuild('unconfinable', 'src', true);
    const impossible = { ...policyFromConfig(), mode: 'systemd_scope' as const, identities: {} };

    await expect(startBuild('unconfinable', impossible)).rejects.toBeInstanceOf(
      ConfinementUnavailableError,
    );
    // Nothing was reserved and nothing was written: no build record directory…
    expect(existsSync(join(workspacePath('unconfinable'), '.builder', 'builds'))).toBe(false);
    // …and the next request is a first build, not "a build is already running".
    const { build_id } = await startBuild('unconfinable');
    await waitForBuild('unconfinable', build_id);
    expect((await getBuild('unconfinable', build_id))?.outcome).toBe('success');
  });

  test('a build for a site whose webspace is gone is refused before it runs', async () => {
    // The build would produce bytes with nowhere to go. Refusing at startBuild is what
    // keeps a museum from waiting five minutes to be told that.
    await makeSite('orphan', 'Orphan');
    await rm(surfaceOf('orphan', 'preprod').webspace, { recursive: true, force: true });
    await expect(startBuild('orphan')).rejects.toThrow(/webspace/);
  });

  test('a build whose output ROOT is a SYMLINK is refused, and nothing outside is served', async () => {
    // L7, through the real pipeline rather than by calling a helper. `promoteRelease` refused
    // a symlinked ENTRY it walked over and never lstat'd the directory it was HANDED, and the
    // builder resolved that directory with the LEXICAL confinedPath — which asks a question
    // about a string. So an agent turn that replaced its output directory with a link got
    // that link's target copied into the release store and SERVED: verified end to end, a
    // file outside the workspace read back through the served link.
    await makeSite('linked', 'Linked');
    await useTrivialBuild('linked', 'out', true);

    // A secret standing in for "anything outside the workspace this daemon can read".
    const outside = join(roots.agentStateRoot, 'outside');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'stolen.txt'), 'NOT PART OF THIS SITE', 'utf8');
    await symlink(outside, workspacePath('linked', 'out'));

    const { build_id } = await startBuild('linked');
    await waitForBuild('linked', build_id);

    const record = await getBuild('linked', build_id);
    expect(record?.outcome).toBe('failed');
    expect(record?.error).toContain('symbolic link');
    expect(record?.release).toBeNull();
    // Nothing was promoted, so nothing is served — and in particular the file outside the
    // workspace never entered the release store.
    expect(await currentRelease(surfaceOf('linked', 'preprod'))).toBeNull();
    expect(existsSync(servedPath('preprod', 'linked', 'stolen.txt'))).toBe(false);
    expect(existsSync(join(surfaceOf('linked', 'preprod').storeDir))).toBe(false);
  });

  test('a build whose output resolves outside the workspace through a link is refused', async () => {
    // The same trick one level up: the output directory itself is real, but it is reached
    // through a symlinked ancestor. The lexical check approves; the walk does not.
    await makeSite('via-link', 'Via Link');
    await useTrivialBuild('via-link', 'through/dist', true);

    const outside = join(roots.agentStateRoot, 'elsewhere');
    await mkdir(join(outside, 'dist'), { recursive: true });
    await writeFile(join(outside, 'dist', 'index.html'), 'OUTSIDE', 'utf8');
    await symlink(outside, workspacePath('via-link', 'through'));

    const { build_id } = await startBuild('via-link');
    await waitForBuild('via-link', build_id);

    const record = await getBuild('via-link', build_id);
    expect(record?.outcome).toBe('failed');
    expect(record?.error).toContain('symbolic link');
    expect(await currentRelease(surfaceOf('via-link', 'preprod'))).toBeNull();
  });

  // RDA-424: the link stays INSIDE the workspace, so no "is it outside" question catches it, and
  // the declared name spells no dot. What it reaches is the repository (deleted files included) and
  // the daemon's transcripts.
  for (const [target, output] of [['.git', 'a/objects'], ['.builder', 'a/sessions']] as const) {
    test(`an output reached through a link to ${target} publishes nothing of it`, async () => {
      await makeSite('inside', 'Inside');
      await mkdir(workspacePath('inside', target, output.slice(2)), { recursive: true });
      await writeFile(workspacePath('inside', target, output.slice(2), 'secret.txt'), 'NOT SERVED', 'utf8');
      await symlink(target, workspacePath('inside', 'a'));
      await useTrivialBuild('inside', output, true);
      const { build_id } = await startBuild('inside');
      await waitForBuild('inside', build_id);
      expect((await getBuild('inside', build_id))?.outcome).toBe('failed');
      expect(await currentRelease(surfaceOf('inside', 'preprod'))).toBeNull();
      expect(existsSync(servedPath('preprod', 'inside', 'secret.txt'))).toBe(false);
    });
  }

  // RDA-427: what a turn writes as the output is judged by the build that uses it. Refused at the
  // READ, it took the whole site with it: unlisted, unpublishable, undeletable, unrepairable.
  for (const output of ['.output', '../outside', '/etc', 'dist/../.git', '']) {
    test(`a site whose site.json names the output '${output}' stays listed; its build says why`, async () => {
      await makeSite('odd', 'Odd');
      await useTrivialBuild('odd', output, true);
      expect((await allSiteStatuses()).map(site => site.manifest?.slug)).toEqual(['odd']);
      const { build_id } = await startBuild('odd');
      await waitForBuild('odd', build_id);
      const record = await getBuild('odd', build_id);
      expect({ outcome: record?.outcome, named: record?.error?.includes('is not permitted') }).toEqual({
        outcome: 'failed',
        named: true,
      });
    });
  }

  for (const output of ['./src', 'src/', './src/']) {
    test(`the output spelled '${output}' is the directory src`, async () => {
      await makeSite('spelled', 'Spelled');
      await useTrivialBuild('spelled', output, true);
      const { build_id } = await startBuild('spelled');
      await waitForBuild('spelled', build_id);
      expect((await getBuild('spelled', build_id))?.outcome).toBe('success');
    });
  }

  /**
   * PUB-10. The build id arrives from a URL segment the router `decodeURIComponent`s, so it
   * is caller data all the way down to the filename. These two assert the CONFINEMENT, not
   * the absence: each plants a real, readable file at the escape target first, so a null
   * answer can only mean the daemon refused to leave the builds directory.
   */
  test('a build id spelling a traversal reads nothing and answers as an unknown build', async () => {
    await makeSite('confined', 'Confined');

    // Two real files, both OUTSIDE `<workspace>/.builder/builds/` — one of each shape the
    // build doors read back (a parsed .json, a verbatim .log).
    const secretJson = workspacePath('confined', 'secret.json');
    await writeFile(secretJson, JSON.stringify({ outcome: 'success', id: 'stolen' }), 'utf8');
    const secretLog = workspacePath('confined', 'secret.log');
    await writeFile(secretLog, 'SECRET LOG BYTES', 'utf8');
    expect(existsSync(secretJson)).toBe(true);
    expect(existsSync(secretLog)).toBe(true);

    // `.builder/builds/` is two levels under the workspace, so this id names those files.
    expect(await getBuild('confined', '../../secret')).toBeNull();
    expect(await getBuildLog('confined', '../../secret')).toBeNull();

    // Nothing was consumed and nothing was written over.
    expect(await Bun.file(secretLog).text()).toBe('SECRET LOG BYTES');
  });

  test('the build route answers a traversal id exactly as it answers an unknown one', async () => {
    await makeSite('confined-route', 'Confined Route');
    const params = { slug: 'confined-route', id: '../../../../../../../../etc/hosts' };
    const request = new Request('http://daemon.invalid/builds');

    // Same class, same status, same shape: a token holder learns nothing about the host.
    await expect(handleGetBuild(request, params)).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      handleGetBuild(request, { slug: 'confined-route', id: 'no-such-build' }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  test('a build whose output dir is missing fails cleanly', async () => {
    await makeSite('nodir', 'No Dir');
    await useTrivialBuild('nodir', 'nonexistent-out', true);

    const { build_id } = await startBuild('nodir');
    await waitForBuild('nodir', build_id);

    const record = await getBuild('nodir', build_id);
    expect(record?.outcome).toBe('failed');
    expect(record?.error).toContain('nonexistent-out');
  });
});

/**
 * A BUILD'S OUTPUT IS THE AGENT'S, AND SO IS WHAT IT DOES TO ITS LOG. The append was handed to the
 * run as a sink nobody awaited: one refused append was an unhandled rejection, which ends the
 * daemon — every live turn and build of every site.
 */
describe('a build whose log cannot take what it prints', () => {
  test('a build that moves .builder away while it prints ends FAILED; the daemon lives on', async () => {
    await makeSite('mover', 'Mover');
    await useBuildScript('mover', 'mv .builder .x; for i in 1 2 3 4 5; do echo "line $i"; sleep 0.05; done\n');
    let id = '';
    const unhandled = await unhandledDuring(async () => {
      ({ build_id: id } = await startBuild('mover'));
      await waitForBuild('mover', id);
    });
    const record = await getBuild('mover', id);
    expect({ unhandled, outcome: record?.outcome, error: record?.error }).toEqual({
      unhandled: [],
      outcome: 'failed',
      error: 'the build log could not be written',
    });
    expect(await currentRelease(surfaceOf('mover', 'preprod'))).toBeNull();
    // The site is not held: its next build runs.
    await useTrivialBuild('mover', 'src', true);
    const next = await startBuild('mover');
    await waitForBuild('mover', next.build_id);
    expect((await getBuild('mover', next.build_id))?.outcome).toBe('success');
  }, 30_000);

  test('a build that prints without end is stopped at the site quota, and leaves no log of that size', async () => {
    await makeSite('chatty', 'Chatty');
    await useBuildScript('chatty', 'exec yes "a line of a looping logger"\n');
    const { build_id } = await startBuild('chatty');
    const start = Date.now();
    while ((await getBuild('chatty', build_id))?.outcome === 'running' && Date.now() - start < 25_000) await Bun.sleep(50);
    const record = await getBuild('chatty', build_id);
    expect({ outcome: record?.outcome, error: record?.error }).toEqual({ outcome: 'failed', error: 'over disk quota' });
    const log = await readFile(workspacePath('chatty', '.builder', 'builds', `${build_id}.log`), 'utf8');
    expect(log.length).toBeLessThan(1024 * 1024);
    expect(log).toContain('# refused:');
    expect(log).toContain('a line of a looping logger');
  }, 30_000);

  test('a log past 16 MB ends the build with its own reason and keeps its last output; a smaller quota still bounds it', async () => {
    await makeSite('verbose', 'Verbose');
    await mkdirPrivate(roots.sitesRoot, 'verbose/.builder/builds');
    const line = 'x'.repeat(1023);
    for (const [quotaMb, reason, mostMb] of [
      [2048, 'the build printed more than 16 MB', 16],
      [MAX_BUILD_LOG_MB, 'the build printed more than 16 MB', 16],
      [3, 'over disk quota', 3],
    ] as const) {
      const relative = `verbose/.builder/builds/q${quotaMb}.log`;
      const log = new BuildLog(relative, quotaMb);
      let written = 0;
      let refused: unknown = null;
      while (refused === null && written < 20) {
        await log.append(`${`${line}\n`.repeat(1023)}chunk ${written}\n`).then(() => void written++, error => void (refused = error));
      }
      expect({ quotaMb, reason: (refused as BuildLogRefusedError | null)?.reason, written }).toEqual({ quotaMb, reason, written: mostMb });
      const kept = await readFile(workspacePath(relative), 'utf8');
      expect(kept.length).toBeLessThan(300 * 1024);
      expect(kept).toStartWith('# refused: ');
      expect(kept.trimEnd()).toEndWith(`chunk ${written}`);
    }
  }, 30_000);

  test('two streams are logged in whole chunks, in the order they were taken', async () => {
    await makeSite('ordered', 'Ordered');
    await useBuildScript('ordered', 'i=0; while [ $i -lt 400 ]; do echo "out $i"; echo "err $i" >&2; i=$((i+1)); done\n');
    const { build_id } = await startBuild('ordered');
    await waitForBuild('ordered', build_id);
    const log = (await getBuildLog('ordered', build_id)) ?? '';
    const numbers = (stream: string) => [...log.matchAll(new RegExp(`^${stream} (\\d+)$`, 'gm'))].map(match => Number(match[1]));
    const expected = Array.from({ length: 400 }, (_, i) => i);
    expect(numbers('out')).toEqual(expected);
    expect(numbers('err')).toEqual(expected);
  }, 30_000);

  test('the answer for a build still running carries no log; the ended one does', async () => {
    await makeSite('polled', 'Polled');
    await useBuildScript('polled', 'echo "A LINE"; sleep 1\n');
    const { build_id } = await startBuild('polled');
    const ask = async () =>
      (await (
        await handleGetBuild(new Request('http://daemon.invalid/'), { slug: 'polled', id: build_id })
      ).json()) as { outcome: string; log: string };
    const logFile = workspacePath('polled', '.builder', 'builds', `${build_id}.log`);
    while (!(await readFile(logFile, 'utf8')).includes('A LINE')) await Bun.sleep(20);
    expect(await ask()).toMatchObject({ outcome: 'running', log: '' });
    await waitForBuild('polled', build_id);
    expect((await ask()).log).toContain('A LINE');
  }, 30_000);

  test('the polled answer carries the END of a long log, never the whole of it', async () => {
    await makeSite('long-log', 'Long Log');
    await useBuildScript('long-log', 'yes "filler line" | head -n 40000; echo "THE LAST LINE"\n');
    const { build_id } = await startBuild('long-log');
    await waitForBuild('long-log', build_id);
    const answer = (await (
      await handleGetBuild(new Request('http://daemon.invalid/'), { slug: 'long-log', id: build_id })
    ).json()) as { outcome: string; log: string };
    expect(answer.outcome).toBe('success');
    expect(answer.log.length).toBeLessThan(LOG_ANSWER_BYTES + 200);
    expect(answer.log).toContain('earlier bytes are not shown');
    expect(answer.log).toContain('THE LAST LINE');
  }, 30_000);

  test("a record left 'running' by a daemon that died is answered failed, so nobody polls it for ever", async () => {
    await makeSite('died', 'Died');
    await useTrivialBuild('died', 'src', true);
    const { build_id } = await startBuild('died');
    await waitForBuild('died', build_id);
    const path = workspacePath('died', '.builder', 'builds', `${build_id}.json`);
    const record = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ ...record, outcome: 'running', finished_at: null, release: null }), 'utf8');
    expect((await getBuild('died', build_id))?.outcome).toBe('failed');
    expect((await latestBuild('died'))?.outcome).toBe('failed');
  });
});
