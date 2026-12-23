/**
 * The read side of sites — assembling the status view the engine's UI renders.
 *
 * A site's "status" is the manifest plus the live facts that live outside it: whether a
 * session is currently running (sessions/manager.ts), the last build's outcome, and the
 * currently-served preprod release. This module joins those without owning any of them,
 * so there is one place the /v1/sites shape is defined.
 */

import { readManifest, type SiteManifest } from './manifest';
import { listSlugs } from './workspace';
import { declaredSurface, siteTable, siteUrl, WebspaceError, type SiteTableEntry } from './webspace';
import { currentRelease } from '../build/promote';
import { getSessionState } from '../sessions/manager';
import { latestBuild, type BuildStatus } from '../build/builder';

export interface SiteStatus {
  slug: string;
  manifest: SiteManifest;
  session: { state: 'idle' | 'running' | 'interrupted' | 'error'; session_id: string | null };
  last_build: BuildStatus | null;
  preprod: { url: string; release: string | null };
  published: SiteManifest['published'];
}

export async function siteStatus(slug: string): Promise<SiteStatus> {
  const manifest = await readManifest(slug);
  const session = getSessionState(slug);
  const last_build = await latestBuild(slug);
  // DECLARED, NOT PROVED, and deliberately: this is the dashboard's read. A site whose
  // webspace an operator has removed must show as unbuilt, not blow up the listing — the
  // refusal belongs on the paths that WRITE (build, publish), where it can be acted on. What
  // it is NOT any more is DERIVED: a site the provisioner never declared has no preprod
  // surface to report on, and says so with `null` instead of reporting whatever happens to
  // sit at a path this daemon made up.
  const preprod = declaredSurface(manifest, 'preprod');
  const release = preprod ? await currentRelease(preprod) : null;

  return {
    slug,
    manifest,
    session,
    last_build,
    preprod: { url: siteUrl(manifest, 'preprod'), release },
    published: manifest.published,
  };
}

/**
 * A site the list must show and whose status cannot be assembled. `manifest_unreadable`: its
 * site.json cannot be read (a run rewrote it). `workspace_missing`: it was deleted without a purge,
 * and production still serves it. Each names what is public, so it can be rolled back or purged.
 */
export interface BrokenSite {
  slug: string;
  manifest: null;
  problem: 'manifest_unreadable' | 'workspace_missing';
  production: { url: string; release: string } | null;
}

/**
 * Every site, for the list view. One whose status cannot be assembled does not fail the listing,
 * and is not left out of it either: it was dropped, so a run that broke its site.json made a live
 * site vanish from the only screen that could show or delete it (RDA-427).
 */
export async function allSiteStatuses(): Promise<(SiteStatus | BrokenSite)[]> {
  const slugs = await listSlugs();
  const rows = declaredRows();
  const listed = slugs.map(slug =>
    siteStatus(slug).catch((error: unknown) => {
      console.error(`[sites] the status of '${slug}' could not be read:`, error);
      return brokenSite(slug, 'manifest_unreadable', rows.get(slug));
    }),
  );
  const gone = [...rows.values()].filter(row => !slugs.includes(row.slug));
  const orphans = await Promise.all(gone.map(row => brokenSite(row.slug, 'workspace_missing', row)));
  return [...(await Promise.all(listed)), ...orphans.filter(site => site.production !== null)];
}

/** The provisioner's rows by slug; none when the table cannot be read, which the listing survives. */
function declaredRows(): Map<string, SiteTableEntry> {
  try {
    return new Map(siteTable().entries.map(row => [row.slug, row]));
  } catch (error) {
    if (!(error instanceof WebspaceError)) throw error;
    console.error('[sites] the site table could not be read for the listing:', error);
    return new Map();
  }
}

async function brokenSite(slug: string, problem: BrokenSite['problem'], row?: SiteTableEntry): Promise<BrokenSite> {
  const release = row ? await currentRelease(row.surfaces.prod) : null;
  return { slug, manifest: null, problem, production: row && release ? { url: siteUrl(row, 'prod'), release } : null };
}
