import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readAudit } from '../src/audit';
import { currentRelease, promoteRelease, releasePath } from '../src/build/promote';
import { type PublishResult, productionReleases, publishSite, rollbackSite, sweepUnfinishedPromotes } from '../src/build/publish';
import { config } from '../src/config';
import { ConflictError, LimitExceededError, ValidationError } from '../src/errors';
import { handlePreview } from '../src/routes/builds';
import { handleGetPublish, handlePublish } from '../src/routes/publish';
import { readManifest } from '../src/sites/manifest';
import { allSiteStatuses } from '../src/sites/store';
import { assertWithinQuota, createSite, deleteSite, siteDiskUsageMb } from '../src/sites/workspace';
import { busyReason } from '../src/workspace_activity';
import {
  makeSourceDir,
  provisionSite,
  readServed,
  resetInstance,
  siteDomain,
  surfaceOf,
  workspacePath,
} from './fixtures/instance';

const ACTOR = { user_id: 5, username: 'publisher' };

/**
 * A site that exists on both sides: its webspace provisioned (the operator's half) and its
 * workspace created (the daemon's). That pairing is what publishing now needs.
 */
async function makeSite(slug: string, name: string): Promise<void> {
  const { domain } = await provisionSite(slug);
  await createSite({ slug, name, domain, actor: ACTOR });
}

/** Simulate a build having produced a preprod release with known bytes. */
async function seedPreprod(slug: string, html: string): Promise<string> {
  const src = await makeSourceDir({ 'index.html': html }, workspacePath(slug, 'dist'));
  return promoteRelease(surfaceOf(slug, 'preprod'), src);
}

/** Publish what preprod serves now — the publisher who has just previewed it. */
async function publishPreviewed(slug: string): Promise<PublishResult> {
  return publishSite(slug, { approved: (await currentRelease(surfaceOf(slug, 'preprod'))) ?? 'none', actor: ACTOR });
}

/** The same without an await before the call, so the hold is taken before the caller goes on. */
function publishPreviewedNow(slug: string, approved: string): Promise<PublishResult> {
  return publishSite(slug, { approved, actor: ACTOR });
}

/** Poll a publish the way the engine does. */
async function settledPublish(slug: string, id: string): Promise<Record<string, unknown>> {
  for (;;) {
    const answer = await handleGetPublish(new Request('http://daemon.invalid/'), { slug, id });
    const record = (await answer.json()) as Record<string, unknown>;
    if (record.outcome !== 'running') return record;
    await new Promise(r => setTimeout(r, 5));
  }
}

beforeEach(resetInstance);
afterEach(resetInstance);

describe('publish / rollback', () => {
  test('publish promotes the current preprod bytes to production and records it', async () => {
    await makeSite('pubme', 'Publish Me');
    await seedPreprod('pubme', '<h1>live</h1>');

    const result = await publishPreviewed('pubme');
    // The site's OWN domain, at the root of it — not a shared base URL with the slug as a
    // path segment. (PROD_URL_SCHEME is http in the suite's env; a museum's is https.)
    expect(result.url).toBe(`http://${siteDomain('pubme')}/`);

    // Production serves exactly the previewed bytes.
    expect(await readServed('prod', 'pubme', 'index.html')).toBe('<h1>live</h1>');
    expect(await currentRelease(surfaceOf('pubme', 'prod'))).toBe(result.release);

    // The manifest records who published what.
    const manifest = await readManifest('pubme');
    expect(manifest.published?.release).toBe(result.release);
    expect(manifest.published?.by).toBe('publisher');
  });

  test('a build that lands between the preview and the publish is NOT published', async () => {
    // Sites are shared: anybody's build moves preprod while somebody else's preview stays open.
    await makeSite('moved', 'Moved');
    await seedPreprod('moved', '<h1>reviewed</h1>');
    const preview = (await (await handlePreview(new Request('http://daemon.invalid/'), { slug: 'moved' })).json()) as {
      release: string;
      production_url: string;
    };
    expect(preview.production_url).toBe(`http://${siteDomain('moved')}/`);
    await seedPreprod('moved', '<h1>nobody reviewed this</h1>');

    const publish = (body: Record<string, unknown>) =>
      handlePublish(
        new Request('http://daemon.invalid/', { method: 'POST', body: JSON.stringify({ actor: ACTOR, confirm: true, ...body }) }),
        { slug: 'moved' },
      );
    await expect(publish({ release: preview.release })).rejects.toMatchObject({ status: 409, reason: 'preview_changed' });
    // …and a publish that does not say what was approved approves nothing.
    await expect(publish({})).rejects.toBeInstanceOf(ValidationError);
    expect(await currentRelease(surfaceOf('moved', 'prod'))).toBeNull();
    expect((await readManifest('moved')).published).toBeNull();

    // Previewed again, it goes live.
    const now = (await currentRelease(surfaceOf('moved', 'preprod'))) as string;
    const accepted = await publish({ release: now });
    expect(accepted.status).toBe(202);
    // A JOB (RDA-442): the answer is its id, and its record says how it ended and where it is.
    const { publish_id } = (await accepted.json()) as { publish_id: string };
    expect(busyReason('moved')).toBe('site_publishing');
    expect(await settledPublish('moved', publish_id)).toMatchObject({
      outcome: 'success',
      release: (await currentRelease(surfaceOf('moved', 'prod'))) as string,
      url: preview.production_url,
    });
    expect(busyReason('moved')).toBeNull();
    expect((await readAudit({ site: 'moved' }))[0]).toMatchObject({ action: 'publish', detail: { approved_release: now } });
    expect(await readServed('prod', 'moved', 'index.html')).toBe('<h1>nobody reviewed this</h1>');
  });

  test('publishing with no preprod build is a conflict', async () => {
    await makeSite('empty', 'Empty');
    await expect(publishPreviewed('empty')).rejects.toThrow(ConflictError);
  });

  test('production copy survives deleting the workspace', async () => {
    await makeSite('durable', 'Durable');
    await seedPreprod('durable', '<h1>durable</h1>');
    await publishPreviewed('durable');

    // Remove the workspace entirely; production must still serve.
    await rm(workspacePath('durable'), { recursive: true, force: true });
    expect(await readServed('prod', 'durable', 'index.html')).toBe('<h1>durable</h1>');
  });

  test('a site over quota is refused BEFORE the copy, not after it', async () => {
    // The quota counts the workspace plus BOTH release stores, and it is asked immediately
    // before the promote — the step that adds the copy. A publish that measured first and
    // copied anyway would have already spent the disk it was meant to refuse.
    await makeSite('fat', 'Fat');
    const payload = 'x'.repeat(2 * 1024 * 1024);
    for (let i = 0; i < config.RELEASES_RETAINED; i++) {
      await seedPreprod('fat', payload);
      await new Promise(r => setTimeout(r, 2));
    }

    await expect(publishPreviewed('fat')).rejects.toThrow(LimitExceededError);
    // Nothing was promoted: production has no release at all.
    expect(await currentRelease(surfaceOf('fat', 'prod'))).toBeNull();
    expect((await readManifest('fat')).published).toBeNull();
  });

  /**
   * THE QUOTA COUNTS THE INCOMING COPY — the argument, not just the call.
   *
   * The test above exceeds the quota with what is ALREADY on disk, so it passes whether or
   * not `source` is passed to `assertWithinQuota`: measured, replacing that
   * third argument with nothing left the whole suite green. Publish is the one operation that
   * DOUBLES a site's footprint (a whole second copy of the release, in the prod store), so
   * the case that matters is a site comfortably within quota whose publish would not be.
   *
   * Built here: the site measures under the cap, and under it again after the publish is
   * refused — so the refusal cannot be explained by the existing bytes.
   */
  test('a publish that would DOUBLE a site past its quota is refused, though the site fits', async () => {
    await makeSite('doubler', 'Doubler');
    // One preprod release of a bit over a third of the quota. Workspace + preprod store
    // then sit under the cap; adding a second copy of the release does not.
    const mb = Math.max(2, Math.ceil(config.SITE_DISK_QUOTA_MB / 3));
    await seedPreprod('doubler', 'x'.repeat(mb * 1024 * 1024));

    const manifest = await readManifest('doubler');
    const before = await siteDiskUsageMb(manifest);
    expect(before.totalMb).toBeLessThan(config.SITE_DISK_QUOTA_MB);
    // The incoming copy is what tips it: the site fits, the site-plus-copy does not.
    expect(before.totalMb + mb).toBeGreaterThan(config.SITE_DISK_QUOTA_MB);
    // And the standing measurement really does pass — so the refusal below is the
    // INCOMING copy being weighed, and nothing else.
    await assertWithinQuota(manifest, 'a turn');

    await expect(publishPreviewed('doubler')).rejects.toThrow(LimitExceededError);
    expect(await currentRelease(surfaceOf('doubler', 'prod'))).toBeNull();
    expect((await readManifest('doubler')).published).toBeNull();
  });

  /**
   * A PREPROD RELEASE THAT HAS BEEN REPLACED BY A SYMLINK IS NEVER PUBLISHED — and it is
   * refused BEFORE the foreign tree is even measured.
   *
   * The release directory was made by this daemon (a staging copy renamed into place), so a
   * link standing there means something replaced it, and "it was ours when we wrote it" is
   * not a property the copy onto a PUBLIC domain should rest on. Two guards now stand in
   * front of that: `confinedRealPath` at the publish caller, and `assertSourceRoot` inside
   * `promoteRelease` (gated in tests/promote.test.ts). They are redundant on the OUTCOME —
   * measured, downgrading this caller to the lexical join still refuses, because the second
   * guard catches it — so the outcome alone cannot hold the caller's choice of helper.
   *
   * WHAT DISTINGUISHES THEM IS WHEN. `confinedRealPath` runs before the source is measured.
   * With the lexical join the daemon measures the LINK'S TARGET and charges a foreign tree
   * against this museum's quota — so a large enough planted tree turns a symlink refusal
   * into a quota refusal, and a museum is told its site is too big when nothing of its own
   * grew. The tree here is deliberately larger than the quota, and the assertion is that
   * the answer is still the symlink refusal.
   */
  test('a preprod release REPLACED by a symlink is refused as a symlink, before the target is measured', async () => {
    await makeSite('swapped', 'Swapped');
    const release = await seedPreprod('swapped', '<h1>ours</h1>');

    // Somebody else's tree — bigger than this site's whole quota.
    const elsewhere = join(surfaceOf('swapped', 'preprod').webspace, '..', 'not-our-tree');
    await mkdir(elsewhere, { recursive: true });
    await writeFile(
      join(elsewhere, 'index.html'),
      'x'.repeat((config.SITE_DISK_QUOTA_MB + 2) * 1024 * 1024),
      'utf8',
    );
    const releaseDir = releasePath(surfaceOf('swapped', 'preprod'), release);
    await rm(releaseDir, { recursive: true, force: true });
    await symlink(elsewhere, releaseDir);

    const failure = await publishPreviewed('swapped').then(
      () => null,
      (error: unknown) => error as Error,
    );
    expect(failure).not.toBeNull();
    // NOT a quota refusal: the foreign tree was never measured.
    expect(failure).not.toBeInstanceOf(LimitExceededError);
    expect((failure as Error).message).toMatch(/symlink escapes root/);

    // And production serves nothing — in particular not the link's target.
    expect(await currentRelease(surfaceOf('swapped', 'prod'))).toBeNull();
    expect((await readManifest('swapped')).published).toBeNull();
  });

  test('rollback re-activates a prior production release', async () => {
    await makeSite('roll', 'Roll');
    await seedPreprod('roll', '<h1>v1</h1>');
    const first = await publishPreviewed('roll');
    await new Promise(r => setTimeout(r, 2));
    await seedPreprod('roll', '<h1>v2</h1>');
    const second = await publishPreviewed('roll');

    expect(await readServed('prod', 'roll', 'index.html')).toBe('<h1>v2</h1>');

    await rollbackSite('roll', first.release, ACTOR);
    expect(await readServed('prod', 'roll', 'index.html')).toBe('<h1>v1</h1>');

    const history = await productionReleases('roll');
    expect(history.current).toBe(first.release);
    expect(history.releases).toContain(second.release);
  });

  /** RDA-441: a delete that ran during the copy left production live with no site behind it. */
  test('a publish and a rollback HOLD the site: a delete meanwhile is refused, and what is live is on the trail', async () => {
    await makeSite('held', 'Held');
    await seedPreprod('held', '<h1>held</h1>');
    const publishing = publishPreviewedNow('held', (await currentRelease(surfaceOf('held', 'preprod'))) as string);
    await expect(deleteSite('held', true)).rejects.toMatchObject({ status: 409, reason: 'site_publishing' });
    const { release } = await publishing;

    const rolling = rollbackSite('held', release, ACTOR);
    await expect(deleteSite('held', true)).rejects.toMatchObject({ reason: 'site_publishing' });
    await rolling;
    expect((await readAudit({ site: 'held' })).map(entry => entry.action)).toEqual(['rollback', 'publish']);
    await deleteSite('held', true);
    expect(existsSync(surfaceOf('held', 'prod').linkPath)).toBe(false);
  });

  test("a publish changes nothing in site.json but `published`: an edit made during the copy stays", async () => {
    await makeSite('edited', 'Edited');
    const files = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`p${i}.html`, 'x']));
    await promoteRelease(surfaceOf('edited', 'preprod'), await makeSourceDir(files, workspacePath('edited', 'dist')));
    const publishing = publishPreviewedNow('edited', (await currentRelease(surfaceOf('edited', 'preprod'))) as string);
    const store = surfaceOf('edited', 'prod').storeDir;
    while (!existsSync(store) || !readdirSync(store).some(name => name.startsWith('.staging-'))) await new Promise(r => setTimeout(r, 1));
    const path = workspacePath('edited', 'site.json');
    const manifest = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ ...manifest, build: { ...manifest.build, output: 'public' } }), 'utf8');

    const { release } = await publishing;
    expect(await readManifest('edited')).toMatchObject({ build: { output: 'public' }, published: { release } });
  });

  /** RDA-543/544: the recovery a public incident needs must not depend on the workspace. */
  test('production outlives its workspace and stays reachable: listed, rolled back, purged', async () => {
    await makeSite('gone', 'Gone');
    await seedPreprod('gone', '<h1>good</h1>');
    const good = await publishPreviewed('gone');
    await new Promise(r => setTimeout(r, 2));
    await seedPreprod('gone', '<h1>bad</h1>');
    const bad = await publishPreviewed('gone');
    await deleteSite('gone', false);

    expect(await allSiteStatuses()).toEqual([
      { slug: 'gone', manifest: null, problem: 'workspace_missing', production: { url: good.url, release: bad.release } },
    ]);
    expect(await productionReleases('gone')).toMatchObject({ releases: [bad.release, good.release], current: bad.release });
    await rollbackSite('gone', good.release, ACTOR);
    expect(await readServed('prod', 'gone', 'index.html')).toBe('<h1>good</h1>');
    expect(existsSync(workspacePath('gone'))).toBe(false);

    await expect(deleteSite('gone', false)).rejects.toMatchObject({ status: 404 });
    expect(await deleteSite('gone', true)).toMatchObject({ removed: ['preprod', 'prod'], skipped: [] });
    expect(existsSync(surfaceOf('gone', 'prod').linkPath)).toBe(false);
    expect(await allSiteStatuses()).toEqual([]);
    await expect(deleteSite('gone', true)).rejects.toMatchObject({ status: 404 });
  });

  test('the boot removes what a publish stopped half way left, and nothing that is served', async () => {
    await makeSite('halfway', 'Halfway');
    await seedPreprod('halfway', '<h1>good</h1>');
    const good = await publishPreviewed('halfway');
    const prod = surfaceOf('halfway', 'prod');
    const before = readdirSync(prod.storeDir);
    // A daemon killed during the copy, and one killed between the link's making and its rename.
    await mkdir(join(prod.storeDir, '.staging-r9'), { recursive: true });
    await writeFile(join(prod.storeDir, '.staging-r9', 'big.bin'), 'x'.repeat(2048));
    await symlink('nowhere', `${prod.linkPath}.tmp-r9`);
    const sizeBefore = (await siteDiskUsageMb(await readManifest('halfway'))).prodMb;

    await sweepUnfinishedPromotes();

    expect(readdirSync(prod.storeDir)).toEqual(before);
    expect(readdirSync(prod.webspace).filter(name => name.includes('.tmp-'))).toEqual([]);
    expect((await siteDiskUsageMb(await readManifest('halfway'))).prodMb).toBeLessThan(sizeBefore);
    expect(await currentRelease(prod)).toBe(good.release);
    expect(await readServed('prod', 'halfway', 'index.html')).toBe('<h1>good</h1>');
  });

  test('RDA-827: the boot closes a release an older version left writable to the web server', async () => {
    await makeSite('opened', 'Opened');
    await seedPreprod('opened', '<h1>open</h1>');
    const { release } = await publishPreviewed('opened');
    const page = join(releasePath(surfaceOf('opened', 'prod'), release), 'index.html');
    await chmod(page, 0o660);
    await sweepUnfinishedPromotes();
    expect(statSync(page).mode & 0o777).toBe(0o640);
  });

  test('a site whose site.json a run broke can still be rolled back', async () => {
    await makeSite('broken', 'Broken');
    await seedPreprod('broken', '<h1>good</h1>');
    const good = await publishPreviewed('broken');
    await writeFile(workspacePath('broken', 'site.json'), '{', 'utf8');
    expect(await rollbackSite('broken', good.release, ACTOR)).toEqual(good);
    await expect(rollbackSite('broken', 'never', ACTOR)).rejects.toMatchObject({ reason: 'release_gone' });
    expect(await allSiteStatuses()).toMatchObject([{ slug: 'broken', problem: 'manifest_unreadable', production: good }]);
  });
});
