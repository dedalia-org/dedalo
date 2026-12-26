/**
 * A DECLARED SITE WHOSE WEBSPACE CHANGED UNDER IT (RDA-120).
 *
 * A webspace follows the site's domain (or an explicit `sites[].webspace`). Editing either in
 * the declaration points the vhosts, the site table and the daemon at a NEW, empty webspace,
 * while every release stays in the old one: the published site goes dark and every file on the
 * host agrees with the declaration. Moving a published tree is the operator's act, so the plan
 * refuses until it is done — and it knows the old place from the only record of it: the SITE
 * TABLE this provisioner last wrote. That file is root's. `site.json` in the workspace says a
 * domain too, and is never read for this: an agent writes it.
 *
 * Pure: `apply.ts` observes what each webspace holds, `plan()` decides.
 */

import { type InstanceLayout, type SiteLayout, SURFACES, surfacePaths } from './layout';

/** Webspace → does its release store hold anything. A webspace missing from it holds none. */
export type PublishedWebspaces = readonly string[];

export interface SiteMove {
  readonly slug: string;
  readonly from: string;
  readonly to: string;
}

/** The site table's rows, tolerantly: a table that does not read back records nothing. */
function recordedWebspaces(table: string | undefined): ReadonlyMap<string, string> {
  const json = (table ?? '').split('\n').filter(line => !line.startsWith('//')).join('\n');
  let rows: unknown;
  try {
    rows = (JSON.parse(json) as { sites?: unknown } | null)?.sites;
  } catch {
    return new Map();
  }
  if (!Array.isArray(rows)) return new Map();
  const readable = rows.filter(row => typeof row?.slug === 'string' && typeof row?.webspace === 'string');
  return new Map(readable.map(row => [row.slug, row.webspace]));
}

/** Every declared site whose webspace is not the one the host's site table records. */
export function movedSites(layout: Pick<InstanceLayout, 'sites'>, table: string | undefined): SiteMove[] {
  const recorded = recordedWebspaces(table);
  return layout.sites.flatMap((site: SiteLayout) => {
    const from = recorded.get(site.slug);
    return from === undefined || from === site.webspace ? [] : [{ slug: site.slug, from, to: site.webspace }];
  });
}

/** The release stores of one webspace — where "it holds releases" is looked up. */
export function releaseStores(webspace: string): string[] {
  return SURFACES.map(surface => surfacePaths(webspace, surface).storeDir);
}

/**
 * REFUSE A MOVE THAT LEAVES PUBLISHED RELEASES BEHIND. Not refused when the old webspace holds
 * no release (nothing is stranded), nor when the new one already holds some (the operator
 * moved or copied them).
 */
export function assertNoStrandedWebspace(layout: InstanceLayout, table: string | undefined, published: PublishedWebspaces | undefined): void {
  const stranded = movedSites(layout, table).filter(move => published?.includes(move.from) && !published.includes(move.to));
  if (stranded.length === 0) return;
  const lines = stranded.map(move => `site '${move.slug}' is published in '${move.from}' and is now declared in '${move.to}'`);
  throw new Error(
    `plan(${layout.instance}): ${lines.join('; ')}. The new webspace holds no release, so applying this would ` +
      `take the published site off the internet and leave its releases behind. Either put the previous domain (or ` +
      `webspace) back in the declaration, or move the whole old webspace directory to the new path first and apply ` +
      `again ("Changing a site's domain" in the administration manual). Nothing was planned.`,
  );
}
