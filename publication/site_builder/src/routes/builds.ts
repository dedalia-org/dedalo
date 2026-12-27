/**
 * Build + preview routes — trigger a build, poll its status/log, and get the preview URL.
 *
 * Build is a mutation (audited); it returns 202 with the build id and runs detached, at once or
 * when its turn comes. Cancel (audited) ends one that still waits.
 * Status is a read the client polls, with the END of the log once the build ended. Preview returns the stable preprod
 * URL for the site plus the currently-served release — which the publish must name back — and the
 * address a publish would make public.
 */

import { audit } from '../audit';
import { cancelBuild, getBuild, getBuildLog, startBuild } from '../build/builder';
import { currentRelease } from '../build/promote';
import { NotFoundError, ValidationError } from '../errors';
import { requireActor } from '../security/auth';
import { readManifest } from '../sites/manifest';
import { declaredSurface, siteUrl } from '../sites/webspace';
import { siteExists } from '../sites/workspace';
import { json } from '../util/response';

export async function handleBuild(req: Request, params: Record<string, string>): Promise<Response> {
  const slug = params.slug;
  const body = (await readJson(req)) as Record<string, unknown>;
  const actor = requireActor(body);

  const result = await startBuild(slug);
  await audit({ actor, action: 'build', site: slug, detail: { build_id: result.build_id } });
  return json(result, 202);
}

export async function handleCancelBuild(req: Request, params: Record<string, string>): Promise<Response> {
  const { slug, id } = params;
  const actor = requireActor((await readJson(req)) as Record<string, unknown>);
  const record = await cancelBuild(slug, id);
  await audit({ actor, action: 'cancel_build', site: slug, detail: { build_id: id } });
  return json(record);
}

export async function handleGetBuild(_req: Request, params: Record<string, string>): Promise<Response> {
  const { slug, id } = params;
  const record = await getBuild(slug, id);
  if (!record) throw new NotFoundError(`No build '${id}' for '${slug}'`);
  // A waiting or running build is polled every 1.5 s and nobody reads its log: up to 64 KB, sent once at the end.
  const log = record.outcome === 'running' || record.outcome === 'queued' ? null : await getBuildLog(slug, id);
  return json({ ...record, log: log ?? '' });
}

export async function handlePreview(_req: Request, params: Record<string, string>): Promise<Response> {
  const slug = params.slug;
  if (!siteExists(slug)) throw new NotFoundError(`No site named '${slug}'`);
  // The preview URL is the site's OWN draft host (`pre.<domain>`), not a shared base URL
  // with the slug as a path: each site has its own vhost on both surfaces.
  const manifest = await readManifest(slug);
  // The DECLARED surface (the provisioner's row), never a derived one, and no proving: a
  // preview is a read. A site with no row has no preview release, which is what null says.
  const preprod = declaredSurface(manifest, 'preprod');
  const release = preprod ? await currentRelease(preprod) : null;
  return json({
    url: siteUrl(manifest, 'preprod'),
    release,
    production_url: siteUrl(manifest, 'prod'),
    built_at: null,
  });
}

async function readJson(req: Request): Promise<unknown> {
  const text = await req.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError('Request body must be valid JSON');
  }
}
