/**
 * Publishing — promote the exact bytes a user previewed on preprod to production.
 *
 * Publish is deliberately NOT a rebuild: it copies the current preprod release (the same
 * artifact the user reviewed) into the production release store and flips the prod
 * symlink. WHICH release that is, the caller says: a site is shared, and anybody's build
 * moves preprod while a preview stays open. A publish naming a release preprod no longer
 * serves is refused, so what goes live is exactly what was approved.
 *
 * A PUBLISH IS A JOB, like a build (RDA-442): what can be refused at once is, and the copy runs
 * detached behind a record the caller polls. Done inside the request, a large copy outlived the
 * engine's timeout, and a site went live while its publisher read "not reachable".
 *
 * PUBLISH AND ROLLBACK HOLD THE SITE (RDA-441), for all of it. A delete that ran during the copy
 * left production live with no site to take it down from; a turn's edit of `site.json` was
 * overwritten by the manifest read at the start. The served link is the FACT: it is audited as soon
 * as it moves, and `published` in the manifest — a file the agent writes — is the note about it,
 * read again just before it is written.
 *
 * Production releases are copies, independent of the workspace and of preprod — deleting
 * either never affects a published site. So the production doors (releases, rollback, purge) find
 * the site in the PROVISIONER's table, by its slug, and work when its workspace is gone or its
 * `site.json` unreadable (RDA-543).
 */

import { existsSync } from 'node:fs';
import { audit } from '../audit';
import { type ConfinementPolicy, policyFromConfig } from '../drivers/confinement';
import { ConflictError, LimitExceededError, NotFoundError, ValidationError } from '../errors';
import type { Surface, SurfacePaths } from '../provision/layout';
import type { Actor } from '../security/auth';
import { readManifest, type SiteManifest, writeManifest } from '../sites/manifest';
import type { SiteTableEntry } from '../sites/site_table';
import { SURFACES, siteSurface, siteSurfaces, siteTable, siteUrl } from '../sites/webspace';
import { assertWithinQuota, quotaRefusal, siteExists } from '../sites/workspace';
import { confinedRealPath } from '../util/paths';
import { busyDetail, busyReason, end, tryBegin } from '../workspace_activity';
import { JobRecords, type JobStatus } from './job_records';
import {
  activateRelease,
  clearUnfinishedPromotes,
  closeReleaseModes,
  currentRelease,
  listReleases,
  newReleaseId,
  promoteRelease,
  releasePath,
  unfinishedPromotes,
} from './promote';

export interface PublishResult {
  release: string;
  url: string;
}

const publishes = new JobRecords('publishes', 'the publish was interrupted; the site shows what is live');

/** Hold the site for a publish or a rollback, or refuse with what holds it. */
function reservePublish(slug: string): void {
  if (tryBegin(slug, 'publish')) return;
  const reason = busyReason(slug) ?? 'site_publishing';
  throw new ConflictError(busyDetail(reason, slug), reason);
}

/** What a publish is about to copy, judged under the hold. */
interface ApprovedRelease {
  readonly manifest: SiteManifest;
  readonly source: string;
}

/** The approved release, proved to be the one preprod serves. */
async function approvedRelease(slug: string, approved: string): Promise<ApprovedRelease> {
  if (!siteExists(slug)) throw new NotFoundError(`No site named '${slug}'`);
  // BOTH SURFACES OF ONE SITE, out of one webspace — the pair the vhosts serve. Proved
  // before anything is read or copied: the same directory refusal a build gets.
  const manifest = await readManifest(slug);
  const surfaces = siteSurfaces(manifest);

  const preprodRelease = await currentRelease(surfaces.preprod);
  if (!preprodRelease) {
    throw new ConflictError('Nothing to publish — build the site first', 'no_build');
  }
  if (preprodRelease !== approved) {
    throw new ConflictError(
      `Preprod now serves the release '${preprodRelease}', not the one approved. Review it and publish again. Nothing was published.`,
      'preview_changed',
    );
  }
  if (!existsSync(releasePath(surfaces.preprod, preprodRelease))) {
    throw new ConflictError('The current preprod release is missing — rebuild', 'no_build');
  }
  // REALPATH, not the lexical join. This release directory was made by this daemon (a
  // staging copy renamed into place), so a link here would mean something had replaced it —
  // and "it was ours when we wrote it" is not a property the copy that follows should rest
  // on.
  return { manifest, source: confinedRealPath(surfaces.preprod.storeDir, preprodRelease) };
}

/** Who asked, and what they said: the audit's half of a production change. */
export interface PublishRequest {
  readonly approved: string;
  readonly actor: Actor;
  readonly note?: string;
}

/** Copy the approved release into production, flip the link, and record it. The site is held. */
async function promoteToProduction(
  slug: string,
  { manifest, source }: ApprovedRelease,
  request: PublishRequest,
  policy: ConfinementPolicy,
): Promise<PublishResult> {
  // The quota counts the INCOMING copy: a publish adds a whole second copy of the release,
  // in the prod store, and a gate that weighed only what was already on disk would let the
  // one operation that doubles a site's footprint through unweighed.
  await assertWithinQuota(manifest, `publishing '${slug}'`, source, policy);

  // A COPY, not a re-point. Two stores is what keeps preprod's pruning away from the bytes
  // production serves; sharing them would make a publish free and a prune fatal.
  const release = await promoteRelease(siteSurface(manifest, 'prod'), source);
  await audit({
    actor: request.actor,
    action: 'publish',
    site: slug,
    detail: { release, approved_release: request.approved, note: request.note },
  });
  await notePublished(slug, release, request.actor);
  return { release, url: siteUrl(manifest, 'prod') };
}

/**
 * Write what is live into the manifest. The manifest is read AGAIN, so only `published` changes.
 * Production has moved by now: a note that cannot be written is said, and undoes nothing.
 */
async function notePublished(slug: string, release: string, actor: Actor): Promise<void> {
  if (!siteExists(slug)) return;
  try {
    const manifest = await readManifest(slug);
    await writeManifest({ ...manifest, published: { release, at: new Date().toISOString(), by: actor.username } });
  } catch (error) {
    console.error(`[publish] '${slug}' now serves '${release}', and its site.json could not say so:`, error);
  }
}

/** Publish, start to end, holding the site. `startPublish` is the same, detached. */
export async function publishSite(
  slug: string,
  request: PublishRequest,
  policy: ConfinementPolicy = policyFromConfig(),
): Promise<PublishResult> {
  reservePublish(slug);
  try {
    return await promoteToProduction(slug, await approvedRelease(slug, request.approved), request, policy);
  } finally {
    end(slug, 'publish');
  }
}

/** Refuse at once what can be refused, then copy detached. Poll `getPublish`. */
export async function startPublish(
  slug: string,
  request: PublishRequest,
  policy: ConfinementPolicy = policyFromConfig(),
): Promise<{ publish_id: string }> {
  reservePublish(slug);
  try {
    const approved = await approvedRelease(slug, request.approved);
    const id = newReleaseId();
    const record = await publishes.begin(slug, id);
    void executePublish(slug, record, approved, request, policy)
      .catch(error => console.error(`[publish] the end of publish '${id}' of '${slug}' could not be recorded:`, error))
      .finally(() => {
        end(slug, 'publish');
        publishes.settled(id);
      });
    return { publish_id: id };
  } catch (error) {
    end(slug, 'publish');
    throw error;
  }
}

async function executePublish(
  slug: string,
  record: JobStatus,
  approved: ApprovedRelease,
  request: PublishRequest,
  policy: ConfinementPolicy,
): Promise<void> {
  try {
    const { release } = await promoteToProduction(slug, approved, request, policy);
    await publishes.finish(slug, record, { outcome: 'success', release, error: null });
  } catch (error) {
    console.error(`[publish] publishing '${slug}' failed:`, error);
    const reason = error instanceof LimitExceededError ? quotaRefusal(error) : 'the release could not be copied to production';
    await publishes.finish(slug, record, { outcome: 'failed', release: null, error: reason });
  }
}

/** One publish's record, with the address it made public; null when there is none. */
export async function getPublish(slug: string, id: string): Promise<(JobStatus & { url: string | null }) | null> {
  const record = await publishes.read(slug, id);
  if (record === null) return null;
  const row = siteTable().bySlug(slug);
  return { ...record, url: row ? siteUrl(row, 'prod') : null };
}

/** The provisioner's row of a site whose production is asked about, workspace or no workspace. */
function productionRow(slug: string): SiteTableEntry | null {
  const row = siteTable().bySlug(slug);
  if (row) return row;
  if (siteExists(slug)) return null;
  throw new NotFoundError(`No site named '${slug}'`);
}

/** Rolls production back to a retained release. */
export async function rollbackSite(slug: string, release: string, actor: Actor): Promise<PublishResult> {
  if (typeof release !== 'string' || release.length === 0) {
    throw new ValidationError('release is required');
  }
  reservePublish(slug);
  try {
    const { domain } = productionRow(slug) ?? (await readManifest(slug));
    const prod = siteSurface({ slug, domain }, 'prod');
    if (!(await listReleases(prod)).includes(release)) {
      throw new ConflictError(`Production of '${slug}' keeps no release '${release}'. Nothing was changed.`, 'release_gone');
    }
    await activateRelease(prod, release);
    await audit({ actor, action: 'rollback', site: slug, detail: { release } });
    await notePublished(slug, release, actor);
    return { release, url: siteUrl({ domain }, 'prod') };
  } finally {
    end(slug, 'publish');
  }
}

/**
 * AT BOOT, before the first request: remove what a promote this process did not finish left in any
 * site's surfaces (`unfinishedPromotes`), and close the releases an older version left writable to
 * the web server's group (`closeReleaseModes`). Each surface is proved ours before anything is touched,
 * and one that is not, or cannot be cleaned, is said and skipped.
 */
export async function sweepUnfinishedPromotes(): Promise<void> {
  for (const { slug, domain } of siteTable().entries) {
    for (const surface of SURFACES) {
      await sweepSurface(slug, domain, surface).catch((error: unknown) => {
        console.error(`[promote] what a stopped publish left in ${slug}/${surface} was not removed:`, error);
      });
    }
  }
}

async function sweepSurface(slug: string, domain: string, surface: Surface): Promise<void> {
  const declared = siteTable().bySlug(slug)?.surfaces[surface];
  if (!declared || !existsSync(declared.storeDir)) return;
  const proved = (): SurfacePaths => siteSurface({ slug, domain }, surface);
  if ((await unfinishedPromotes(declared)).length > 0) await clearUnfinishedPromotes(proved());
  if ((await listReleases(declared)).length > 0) await closeReleaseModes(proved());
}

/** The production release history (newest first), the live one, and the address it answers at. */
export async function productionReleases(slug: string): Promise<{ releases: string[]; current: string | null; url: string | null }> {
  // A READ: the surface as the PROVISIONER DECLARED it, with no filesystem proving, because
  // proving a webspace includes a WRITE probe and a listing must neither write nor fail. A
  // site with no row in the table has no production tree at all, which lists as nothing —
  // and is true, where the old derived-and-hope answer could have listed another site's.
  const row = productionRow(slug);
  if (!row) return { releases: [], current: null, url: null };
  return {
    releases: await listReleases(row.surfaces.prod),
    current: await currentRelease(row.surfaces.prod),
    url: siteUrl(row, 'prod'),
  };
}
