/**
 * Workspace lifecycle — create and delete the on-disk site.
 *
 * A workspace is a directory under SITES_ROOT/<slug>/ containing the git repo, the
 * manifest, the agent context file, the daemon's private .builder/ state, and (once the
 * agent runs) the site source. Creation scaffolds a template, writes the manifest, writes
 * AGENTS.md and inits git. Deletion removes the draft surface, then the workspace; the
 * production copy is left alone unless an explicit purge is requested (prod is a separate
 * tree precisely so a workspace delete cannot take down a live site).
 *
 * EVERY SERVED PATH THIS MODULE TOUCHES IS A PROVED PATH. Creation refuses a site the
 * provisioner never declared and a domain another site already owns; deletion — which is an
 * `rm -rf` at a directory a web server is reading — operates only on rows of the
 * provisioner's site table whose webspace carries THIS instance's marker. There is no
 * unchecked variant left to reach for: the one that existed (`siteSurfaceUnchecked`) derived
 * its own path, and a delete aimed at a derived path is a delete aimed at whatever that
 * derivation happens to produce on the day the two sides disagree.
 */

import { constants, existsSync, lstatSync } from 'node:fs';
import { access, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../config';
import { writeAgentsFile } from '../context/agents_md';
import { assertConfinementAvailable, type ConfinementPolicy, policyFromConfig, runConfined } from '../drivers/confinement';
import { ConflictError, LimitExceededError, NotFoundError, ValidationError } from '../errors';
import { DOMAIN_PATTERN, type Surface } from '../provision/layout';
import type { Actor } from '../security/auth';
import { confinedPath } from '../util/paths';
import { applySharedModes, mkdirPrivate, mkdirSharedFresh } from '../util/shared_tree';
import { isValidSlug } from '../util/slug';
import { busyDetail, busyReason, end, tryBegin } from '../workspace_activity';
import { removeSiteDriver, writeSiteDriver } from './driver_record';
import { initRepo } from './git';
import { manifestSchema, readManifest, type SiteManifest, writeManifest } from './manifest';
import { sitesPublicApiUrl } from './public_api';
import { scaffold, templateExists } from './template';
import { assertWebspace, declaredSite, declaredSurface, SURFACES, siteSurface, siteTable, WebspaceError } from './webspace';

export interface CreateSiteInput {
  slug: string;
  name: string;
  /**
   * The domain this site will answer on — the pairing with the webspace the provisioner
   * created for it. Supplied by the operator (through the engine), never invented here: a
   * domain needs DNS, a vhost and a certificate, and none of the three is this daemon's.
   */
  domain: string;
  template?: string;
  driver?: 'claude_code' | 'opencode' | 'pi';
  actor: Actor;
}

function workspaceDir(slug: string): string {
  return confinedPath(config.SITES_ROOT, slug);
}

export function siteExists(slug: string): boolean {
  return isValidSlug(slug) && existsSync(confinedPath(config.SITES_ROOT, slug, 'site.json'));
}

/** Lists slugs of existing sites (directories under SITES_ROOT that hold a site.json). */
export async function listSlugs(): Promise<string[]> {
  if (!existsSync(config.SITES_ROOT)) return [];
  const entries = await readdir(config.SITES_ROOT, { withFileTypes: true });
  const slugs: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) continue; // .audit and friends
    if (existsSync(confinedPath(config.SITES_ROOT, entry.name, 'site.json'))) {
      slugs.push(entry.name);
    }
  }
  return slugs.sort();
}

/**
 * WHICH EXISTING SITE ALREADY ANSWERS ON `domain`, or null.
 *
 * Read off the manifests rather than off the site table, deliberately: the table says which
 * domains the provisioner PREPARED, and this question is which of them a site has already
 * been created on. A manifest too broken to read is skipped rather than fatal — it cannot
 * be evidence that a domain is taken, and a corrupt site.json must not make every create
 * impossible.
 */
async function siteOwningDomain(domain: string): Promise<string | null> {
  for (const slug of await listSlugs()) {
    const manifest = await readManifest(slug).catch(() => null);
    if (manifest && manifest.domain === domain) return slug;
  }
  return null;
}

/**
 * Creates a site: validate the slug/name, refuse a duplicate or an over-cap instance,
 * confirm the template exists, then scaffold → write manifest → write AGENTS.md → init git
 * in that order (git init last so the first commit captures the fully-scaffolded tree). Any
 * failure past the mkdir rolls the whole directory back (see the catch), so a failed create
 * leaves nothing behind and is retryable with the same slug.
 */
export async function createSite(input: CreateSiteInput, policy: ConfinementPolicy = policyFromConfig()): Promise<SiteManifest> {
  if (!isValidSlug(input.slug)) {
    throw new ValidationError(
      'slug must be 2–40 chars, lowercase letters/digits/hyphens, starting with a letter',
    );
  }
  if (typeof input.name !== 'string' || input.name.trim().length === 0 || input.name.length > 200) {
    throw new ValidationError('name must be a non-empty string up to 200 chars');
  }
  if (siteExists(input.slug)) {
    throw new ConflictError(`A site named '${input.slug}' already exists`, 'slug_exists');
  }

  // WHERE IT WILL PUBLISH, PROVED BEFORE ANYTHING IS SCAFFOLDED. A site whose webspace the
  // provisioner never created has nowhere to go; discovering that after an agent has spent
  // an afternoon building it is discovering it at the worst possible moment. The manifest
  // schema has already been given the same grammar, so a malformed domain fails as a
  // validation error below rather than as a missing directory.
  const domain = typeof input.domain === 'string' ? input.domain.trim().toLowerCase() : '';
  if (!DOMAIN_PATTERN.test(domain)) {
    throw new ValidationError(
      `domain must be a lowercase dotted hostname (got '${input.domain}'). It is the domain ` +
        `this site answers on, and the webspace the provisioner created for it is named after ` +
        `it.`,
    );
  }
  // ONE HOSTNAME IS ONE SITE — the same rule the provisioner enforces over the declaration
  // (`schema.ts`: "two vhosts racing for the same name, where the winner is whichever file
  // the web server read last"), enforced here over what actually exists on the daemon.
  //
  // Without it a second site could be created on a domain another site already answers on,
  // and the daemon would hand both the SAME webspace, the same release stores and the same
  // served links: publishing the second silently replaces the first's live production bytes.
  // Measured over the socket before this check existed — the create returned 201 and the new
  // site reported the existing site's release.
  const owner = await siteOwningDomain(domain);
  if (owner !== null) {
    throw new ConflictError(
      `The domain '${domain}' already belongs to the site '${owner}'. One hostname is one ` +
        `site: the two would share a webspace, a release store and a served link, and ` +
        `publishing this one would replace '${owner}'s live pages. Nothing was created.`,
      'domain_taken',
    );
  }

  // WHERE IT WILL PUBLISH — the provisioner's own row for this site, then the directory it
  // names, proved to exist, to declare itself ours and to be writable.
  assertWebspace(input.slug, domain);

  // THE SITE IS HELD FROM THE `tryBegin` BELOW UNTIL ITS REPOSITORY EXISTS (LEAD-1b), taken
  // before the first write (not before the first await — the admission awaits come first):
  // from `writeManifest` on the site EXISTS for every other door, and
  // `initRepo` runs git — agent-authored text's interpreter — in its workspace. Unreserved,
  // a turn or a build could start on the half-made site, and under per-site identities a
  // confined run of this site is refused without a reservation at all.
  //
  // The reservation alone does NOT stop a second create of the same slug: the existence check
  // above runs before two awaits, and a create whose awaits outlast another's WHOLE create
  // finds the reservation free again. What stops it is inside the hold — the workspace
  // directory is claimed exclusively (`createReservedSite`), so the one create that made it is
  // the only one that writes into it or rolls it back.
  //
  // AND ITS FIRST GIT RUN MUST BE POSSIBLE — asked BEFORE the reservation and before anything
  // is written, exactly as a turn and a build ask it: the host (floor, units, identities) and
  // then THIS site (an identity? quarantined?). Unasked, a create in the window between
  // `provision apply` (the site's webspace row is live) and the daemon's restart (its
  // AGENT_IDENTITIES lacks the slug) scaffolded a whole workspace, failed at `git init`
  // (identity_missing) and rolled it back: the refusal came, but after the write.
  await assertConfinementAvailable('git', policy, undefined, input.slug);
  // The address its pages will carry: refused here, before anything is written.
  sitesPublicApiUrl();
  if (!tryBegin(input.slug, 'init')) {
    const reason = busyReason(input.slug) ?? 'site_initializing';
    throw new ConflictError(busyDetail(reason, input.slug), reason);
  }
  try {
    return await createReservedSite(input, domain, policy);
  } finally {
    end(input.slug, 'init');
  }
}

/** The template a create may use — refused when this museum is full, or has no such template. */
async function admitTemplate(template: string | undefined): Promise<string> {
  const existing = await listSlugs();
  if (existing.length >= config.MAX_SITES) {
    throw new LimitExceededError(`Site limit reached (${config.MAX_SITES})`, 'max_sites');
  }
  const templateId = template ?? 'basic';
  if (!(await templateExists(templateId))) {
    throw new ValidationError(`Unknown template '${templateId}'`);
  }
  return templateId;
}

/** The create itself, run while `createSite` holds the site's `init` reservation. */
async function createReservedSite(input: CreateSiteInput, domain: string, policy: ConfinementPolicy): Promise<SiteManifest> {
  const templateId = await admitTemplate(input.template);
  const dir = workspaceDir(input.slug);
  // 2770 setgid, stated rather than requested: an agent turn is a SECOND unix identity in
  // this museum's group (drivers/confinement.ts), and a workspace created with the daemon's
  // own umask is a site the agent can read and never write — a turn that starts, is
  // authorized, and fails on its first Write.
  //
  // CLAIMED, NOT ENSURED: this `mkdir(2)` is the create's ownership of the path. A directory
  // already there is a site another create finished while this one waited in its admission
  // (the reservation it held was released before this one took it), or what a site whose
  // site.json is gone — or a create killed mid-scaffold — left behind. Neither is this
  // request's: scaffolding over it rewrote a finished site's manifest, driver record and
  // history, and this create's rollback below then `rm -rf`'d it. Refused, typed, before a
  // byte is written — and so the rollback only ever removes a directory this call made.
  if (!(await mkdirSharedFresh(config.SITES_ROOT, input.slug))) {
    if (siteExists(input.slug)) {
      throw new ConflictError(`A site named '${input.slug}' already exists`, 'slug_exists');
    }
    throw new ConflictError(
      `Something already stands at the workspace path of '${input.slug}' and it is not a site ` +
        `(it has no site.json): an interrupted create, or a site whose manifest was removed. ` +
        `It was not touched. An operator must inspect and remove it before this slug can be ` +
        `created.`,
      'workspace_exists',
    );
  }

  try {
    await scaffold(input.slug, templateId);

    const manifest: SiteManifest = manifestSchema.parse({
      slug: input.slug,
      name: input.name.trim(),
      domain,
      owner_user_id: input.actor.user_id,
      created_at: new Date().toISOString(),
      driver: input.driver ?? config.AGENT_DRIVER,
      template: templateId,
      build: {},
      published: null,
    });
    // THE DRIVER, the daemon's own record, outside the workspace: site.json is the agent's to
    // rewrite (driver_record.ts). BEFORE site.json — from `writeManifest` on the site exists,
    // and a site that exists without a record is one whose sessions are refused.
    await writeSiteDriver(input.slug, manifest.driver);
    await writeManifest(manifest);
    await writeAgentsFile(manifest);
    // The one exception in the tree: the daemon's own per-site state, 0700.
    await mkdirPrivate(config.SITES_ROOT, join(input.slug, '.builder'));
    await initRepo(input.slug, policy);
    // LAST, over everything: `git init` and `cp` both create entries with modes of their
    // own, and the shared pair has to hold over the whole workspace, not only over what
    // this module wrote itself. (`.builder` is skipped — see shared_tree.ts.)
    await applySharedModes(dir);

    return manifest;
  } catch (error) {
    // Roll back a half-created workspace so a failed create is retryable with the same
    // slug rather than wedged behind a directory that has no valid manifest.
    await openForRemoval(input.slug, policy).catch(() => {});
    await removeWorkspace(input.slug).catch(() => {});
    throw error;
  }
}

/** What a delete actually did — reported, because half of it can legitimately not happen. */
export interface DeleteSiteResult {
  readonly slug: string;
  /** The surfaces whose served link and release store were removed. */
  readonly removed: readonly Surface[];
  /** The surfaces left alone, and the refusal that says why. */
  readonly skipped: readonly { readonly surface: Surface; readonly reason: string }[];
}

/**
 * Removes the workspace and the site's DRAFT surface. Production is removed only when
 * purgeProd — prod is a separate copy precisely so a workspace delete cannot take down a
 * live site, and "delete the site I was working on" must not mean "take the museum's
 * published pages off the internet" unless somebody said so.
 *
 * The site's webspace itself is NOT removed: the provisioner created it, owns its mode and
 * ownership, and both vhosts still name it. What goes is what this daemon put there — the
 * served link and the release store of the surface being deleted.
 *
 * EVERY PATH IT DELETES IS PROVED FIRST, and this is the half that was wrong. The old code
 * derived the paths (`<WEBSPACE_BASE>/<domain>`, from the manifest, unchecked) and `rm -rf`'d
 * them: for a site using the declaration's `webspace` override that is a delete aimed at a
 * directory belonging to whatever else happens to be at the derived path — another site's
 * webspace, or another INSTANCE's live production. The paths now come from the provisioner's
 * site table, and the directory has to declare itself this instance's before anything is
 * removed (`siteSurface` → the marker + the write probe). The row is found by the SLUG the
 * operator named and never by `site.json`: a run may rewrite that file, and a delete that
 * believed it could be pointed at a sibling's pages, or away from this site's own.
 *
 * SERVED BYTES FIRST, `site.json` LAST. A delete that fails halfway has already taken the draft
 * down and leaves a site that still exists, so it is asked again — where the other order left
 * pages served by a site no call could name any more.
 *
 * A surface that cannot be proved is SKIPPED AND REPORTED, never forced. The workspace still
 * goes — "I cannot delete this site" would be a site nobody can ever get rid of — but the
 * served bytes of a tree that has not said it is ours are not this daemon's to remove, and
 * an operator is told exactly which surface was left behind and why (the route puts the list
 * in the response and in the audit line).
 */
export async function deleteSite(
  slug: string,
  purgeProd: boolean,
  policy: ConfinementPolicy = policyFromConfig(),
): Promise<DeleteSiteResult> {
  if (!siteExists(slug) && !(purgeProd && servesSomething(slug))) {
    throw new NotFoundError(`No site named '${slug}'`);
  }
  // THE DELETE HOLDS THE SITE, like every other mutator of its working tree
  // (workspace_activity.ts) — taken synchronously, before the first await, and held until the
  // workspace, the driver record and the served surfaces are gone. Unheld, a DELETE that landed
  // during a turn removed the workspace under it, and the turn's own session writes re-created
  // `<slug>/.builder/sessions/`: a directory with no site.json and no repository, its commit
  // owed forever (every boot retried it), and a slug no create could claim again
  // (`workspace_exists`). Refused while anything runs; the caller stops the turn or waits.
  if (!tryBegin(slug, 'delete')) {
    const reason = busyReason(slug) ?? 'site_deleting';
    throw new ConflictError(busyDetail(reason, slug), reason);
  }
  try {
    return await deleteReservedSite(slug, purgeProd, policy);
  } finally {
    end(slug, 'delete');
  }
}

/** The delete itself, run while `deleteSite` holds the site's `delete` reservation. */
async function deleteReservedSite(slug: string, purgeProd: boolean, policy: ConfinementPolicy): Promise<DeleteSiteResult> {
  // What only the site's identity can open is opened BEFORE anything goes: that run can be refused
  // (no `provision apply` since an update, no identity, a quarantined one), and a delete that found
  // out after its pages were down left a site half deleted.
  if (siteExists(slug)) await openForRemoval(slug, policy);

  const surfaces: Surface[] = purgeProd ? ['preprod', 'prod'] : ['preprod'];
  const removed: Surface[] = [];
  const skipped: { surface: Surface; reason: string }[] = [];
  for (const surface of surfaces) {
    const reason = await removeSurface(slug, surface);
    if (reason === null) removed.push(surface);
    else skipped.push({ surface, reason });
  }
  for (const entry of skipped) {
    console.warn(`[delete_site] ${slug}: the ${entry.surface} surface was left alone — ${entry.reason}`);
  }

  // A site whose workspace is already gone is purged of its pages alone: whatever stands at the
  // path without a site.json is not a site, and not this call's to remove.
  if (siteExists(slug)) await removeWorkspace(slug);
  return { slug, removed, skipped };
}

/**
 * Does a DECLARED site still have a served link or a release store? What a delete without a purge
 * leaves is a public site no workspace stands behind; the provisioner's table still names it, so
 * the purge finds it there (RDA-544).
 */
function servesSomething(slug: string): boolean {
  const row = siteTable().bySlug(slug);
  if (!row) return false;
  return SURFACES.some(surface => {
    const { linkPath, storeDir } = row.surfaces[surface];
    return lstatSync(linkPath, { throwIfNoEntry: false }) !== undefined || existsSync(storeDir);
  });
}

/** Remove one served surface: null when it is gone, else why it was left. */
async function removeSurface(slug: string, surface: Surface): Promise<string | null> {
  let paths;
  try {
    paths = siteSurface({ slug, domain: declaredSite(slug).domain }, surface);
  } catch (error) {
    if (!(error instanceof WebspaceError)) throw error;
    return error.message;
  }
  try {
    // The link first: while the store is being removed, a link still pointing into it
    // would serve a directory that is disappearing under the web server's feet.
    await rm(paths.linkPath, { recursive: true, force: true });
    await rm(paths.storeDir, { recursive: true, force: true });
    return null;
  } catch (error) {
    return `it could not be removed (${(error as Error).message})`;
  }
}

/**
 * REMOVE A SITE'S WORKSPACE, whoever made what is in it. The caller holds the site.
 *
 * Everything but `site.json`, then the driver record, then `site.json` with the directory: until
 * the last step the site still exists, and a removal that failed can be asked again.
 */
async function removeWorkspace(slug: string): Promise<void> {
  await emptyWorkspace(slug);
  await removeSiteDriver(slug);
  await rm(workspaceDir(slug), { recursive: true, force: true });
}

/**
 * Make the workspace one the daemon can remove, or throw with nothing removed.
 *
 * TWO UIDS WROTE THIS TREE, and one cannot always remove what the other made. A site's runs have
 * UMask=0007, which keeps the group's write bit only on what a program asks 0777 for; `bun install`
 * asks 0755, so `node_modules` is the SITE identity's at 0750, and the daemon — in its group — may
 * list it and unlink nothing. Only its owner can open it, so the owner is asked to
 * (`openToDaemon`), and only when there is such a directory: a site with nothing of the kind needs
 * no confined run to be deleted.
 */
async function openForRemoval(slug: string, policy: ConfinementPolicy): Promise<void> {
  const closed = await closedDirectory(workspaceDir(slug));
  if (closed === null) return;
  console.warn(`[workspace] '${slug}': '${closed}' is not the daemon's to empty; asking the site's identity to open the tree`);
  await openToDaemon(slug, policy);
  const still = await closedDirectory(workspaceDir(slug));
  if (still !== null) throw new Error(`'${still}' could not be opened, so site '${slug}' cannot be removed. Nothing was.`);
}

/** The first directory of the tree this process may not empty, or null. */
async function closedDirectory(dir: string): Promise<string | null> {
  if (!(await mayEmpty(dir))) return dir;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const closed = entry.isDirectory() ? await closedDirectory(join(dir, entry.name)) : null;
    if (closed !== null) return closed;
  }
  return null;
}

const STICKY = 0o1000;

/** May this process list the directory and unlink what is in it? In a sticky one, only its owner may. */
async function mayEmpty(dir: string): Promise<boolean> {
  const info = await stat(dir);
  if ((info.mode & STICKY) !== 0 && info.uid !== process.getuid?.()) return false;
  return access(dir, constants.R_OK | constants.W_OK | constants.X_OK).then(
    () => true,
    () => false,
  );
}

/** Remove everything in the workspace except the file that makes it a site. */
async function emptyWorkspace(slug: string): Promise<void> {
  const dir = workspaceDir(slug);
  for (const name of await readdir(dir)) {
    if (name !== 'site.json') await rm(join(dir, name), { recursive: true, force: true });
  }
}

/**
 * Have the site's identity give its group — the daemon's — the whole of what it owns, so that the
 * daemon can remove it or measure it. The caller holds the site. Through the git door: the one that
 * reaches no network.
 *
 * `g-s` is not tidiness: a directory made in the workspace inherits the setgid bit, and a chmod
 * that carries it is EPERM under the unit's `RestrictSUIDSGID=yes`. Nor is `-t`: in a sticky
 * directory the group may not unlink the owner's files. What the daemon owns refuses the chmod
 * and needs none, so the exit status says nothing; the removal that follows does.
 */
async function openToDaemon(slug: string, policy: ConfinementPolicy): Promise<void> {
  await runConfined(
    {
      door: 'git',
      slug,
      argv: ['chmod', '-R', '-f', 'ug+rwX,g-s,-t', '.'],
      cwd: workspaceDir(slug),
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      timeoutMs: config.GIT_TIMEOUT_MS,
      label: 'opening the workspace',
    },
    policy,
  );
}

/**
 * Disk usage of a directory tree in megabytes (recursive). Symlinks are skipped rather than
 * followed, so a walk can neither escape the tree nor count the same bytes twice through a
 * link — and a missing directory is 0 rather than a throw, because "this site has never been
 * published" is a legitimate state to measure.
 *
 * A DIRECTORY THAT CANNOT BE READ IS NOT EMPTY. It throws `UnmeasuredTreeError`, naming it: a run
 * that left one directory at 0700 made everything in it invisible to every quota check, and its site
 * could fill the disk all the sites share (RDA-545). Only what VANISHED under the walk counts 0.
 *
 * Exported for its gate; the quota measures through `assertWithinQuota`, which opens what a run
 * left closed.
 */
export async function treeSizeMb(dir: string): Promise<number> {
  if (!existsSync(dir)) return 0;
  let bytes = 0;
  async function walk(path: string): Promise<void> {
    const entries = await readdir(path, { withFileTypes: true }).catch(error => goneOr(error, path, []));
    for (const entry of entries) {
      const full = join(path, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(full);
      } else {
        const info = await stat(full).catch(error => goneOr(error, full, null));
        if (info) bytes += info.size;
      }
    }
  }
  await walk(dir);
  return bytes / (1024 * 1024);
}

/** Part of a tree could not be read, so how big it is is not known. */
export class UnmeasuredTreeError extends Error {
  constructor(readonly path: string, cause: unknown) {
    super(`'${path}' could not be read (${(cause as NodeJS.ErrnoException).code ?? cause}), so its size is unknown`, { cause });
    this.name = 'UnmeasuredTreeError';
  }
}

/** Why a promote or a publish refused by the quota gate failed, as its record says it. */
export function quotaRefusal(error: unknown): string {
  if (!(error instanceof LimitExceededError)) return 'the size of the site could not be checked';
  return error.cause instanceof UnmeasuredTreeError ? 'the size of the site could not be measured' : 'over disk quota';
}

/** `value` for an entry that went away while the tree was walked; every other failure is thrown. */
function goneOr<T>(error: unknown, path: string, value: T): T {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return value;
  throw new UnmeasuredTreeError(path, error);
}

/** The workspace's own footprint: the git repo, node_modules, the build output, .builder/. */
export async function workspaceSizeMb(slug: string): Promise<number> {
  return treeSizeMb(workspaceDir(slug));
}

/** What one site occupies, broken down — the numbers the quota is measured against. */
export interface SiteDiskUsage {
  readonly workspaceMb: number;
  readonly preprodMb: number;
  readonly prodMb: number;
  readonly totalMb: number;
}

/**
 * EVERYTHING A SITE CONSUMES: the workspace PLUS both release stores.
 *
 * The quota used to measure the workspace alone, which measured the wrong thing at the wrong
 * moment. A site's retained releases are RELEASES_RETAINED immutable copies of its build
 * output, on each of two surfaces — for a heavy site that is the larger half of its
 * footprint, and it is the half a museum cannot see or clean up. Measuring only the
 * workspace meant a site could be refused a chat turn for a fat `node_modules` while another
 * quietly filled the disk with released copies of itself, and it is the disk filling up that
 * takes the published sites of every OTHER museum on the host down with it.
 */
export async function siteDiskUsageMb(manifest: SiteManifest): Promise<SiteDiskUsage> {
  // A READ, so the surfaces are the provisioner's DECLARED ones and no directory is proved:
  // counting bytes must not write a probe file, and a site the table does not carry occupies
  // nothing on either surface — which is true, and is what `null` means here.
  const stores = (['preprod', 'prod'] as const).map(
    surface => declaredSurface(manifest, surface)?.storeDir ?? null,
  );
  const [workspaceMb, preprodMb, prodMb] = await Promise.all([
    workspaceSizeMb(manifest.slug),
    stores[0] ? treeSizeMb(stores[0]) : Promise.resolve(0),
    stores[1] ? treeSizeMb(stores[1]) : Promise.resolve(0),
  ]);
  return { workspaceMb, preprodMb, prodMb, totalMb: workspaceMb + preprodMb + prodMb };
}

/**
 * THE QUOTA GATE, asked before any work that GROWS the site: a new agent turn, and a
 * promotion (which adds a whole release copy).
 *
 * Enforced before the promote and not only before the turn, because the promote is the
 * operation that adds the copy — a build that finishes, publishes and only then discovers
 * the site is over quota has already spent the disk it was supposed to be refused.
 *
 * AND IT COUNTS THE INCOMING COPY. `incomingDir` is the tree that is about to be copied into a
 * release store, and without it this gate was half of one: it measured what a
 * site occupied and then let the caller add a whole build's worth on top, so a site sitting
 * just under its quota could be carried to nearly TWICE it by a single promote — measured,
 * and exactly the state a quota exists to prevent, because it is the disk filling up that
 * takes every OTHER museum's published site on the host down with it. The caller passes it
 * because the caller is the one that knows where the incoming bytes are — the DIRECTORY, not its
 * size: a tree measured by the caller is measured outside the step that opens it (RDA-805).
 *
 * The caller holds the site: what the daemon may not read, the site's identity is asked to open.
 */
export async function assertWithinQuota(
  manifest: SiteManifest,
  what: string,
  incomingDir: string | null = null,
  policy: ConfinementPolicy = policyFromConfig(),
): Promise<void> {
  const { usage, incomingMb } = await measuredUsage(manifest, what, incomingDir, policy);
  const needed = usage.totalMb + incomingMb;
  if (needed > config.SITE_DISK_QUOTA_MB) {
    throw new LimitExceededError(
      `Site over disk quota: ${what} needs ${Math.round(needed)} MB ` +
        `(workspace ${Math.round(usage.workspaceMb)} MB + preprod releases ` +
        `${Math.round(usage.preprodMb)} MB + prod releases ${Math.round(usage.prodMb)} MB` +
        (incomingMb > 0 ? ` + ${Math.round(incomingMb)} MB about to be copied in` : '') +
        `) against a limit of ${config.SITE_DISK_QUOTA_MB} MB`,
      'disk_quota',
    );
  }
}

/**
 * The site's footprint, whoever made what is in it. A tool may leave a directory only its owner can
 * read (`mkdtemp` makes 0700), and only the site's identity can open that. What stays closed is a
 * footprint nobody knows, and is refused, naming the path.
 */
async function measuredUsage(
  manifest: SiteManifest,
  what: string,
  incomingDir: string | null,
  policy: ConfinementPolicy,
): Promise<{ usage: SiteDiskUsage; incomingMb: number }> {
  const measure = async () => ({
    usage: await siteDiskUsageMb(manifest),
    incomingMb: incomingDir === null ? 0 : await treeSizeMb(incomingDir),
  });
  try {
    return await measure();
  } catch (error) {
    if (!(error instanceof UnmeasuredTreeError)) throw error;
    console.warn(`[quota] '${manifest.slug}': ${error.message}; asking the site's identity to open it.`);
  }
  await openToDaemon(manifest.slug, policy);
  try {
    return await measure();
  } catch (error) {
    if (!(error instanceof UnmeasuredTreeError)) throw error;
    const unknown = new LimitExceededError(
      `Site disk usage unknown: ${error.message}. ${what} was refused: a site is not grown while its size cannot ` +
        `be compared with its limit of ${config.SITE_DISK_QUOTA_MB} MB.`,
      'disk_quota',
    );
    unknown.cause = error;
    throw unknown;
  }
}
