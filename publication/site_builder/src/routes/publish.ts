/**
 * Publish, releases, rollback and the audit tail.
 *
 * Publish is the gated act: the engine only proxies it for a developer/global-admin, and
 * the daemon additionally requires an explicit `confirm: true` in the body so a stray call
 * without the confirmation dialog cannot push a site live. The body also names the RELEASE
 * the publisher previewed; those bytes and no others go to production. It answers 202 with an id
 * to poll: the copy runs detached (build/publish.ts, which also writes the audit line, with an
 * optional note, the moment production moves). Rollback re-activates a retained production
 * release. The audit route tails the append-only log for the admin UI.
 */

import { readAudit } from '../audit';
import { getPublish, productionReleases, rollbackSite, startPublish } from '../build/publish';
import { NotFoundError, ValidationError } from '../errors';
import { requireActor } from '../security/auth';
import { json } from '../util/response';

export async function handlePublish(req: Request, params: Record<string, string>): Promise<Response> {
  const slug = params.slug;
  const body = (await readJson(req)) as Record<string, unknown>;
  const actor = requireActor(body);
  // The daemon-side backstop for the gated action: an explicit confirmation is required
  // even though the engine already restricts who may call this.
  if (body.confirm !== true) {
    throw new ValidationError('publish requires an explicit confirm: true');
  }
  if (typeof body.release !== 'string' || body.release.length === 0) {
    throw new ValidationError('publish requires the release that was previewed (the preview answer names it)');
  }
  const note = typeof body.note === 'string' ? body.note.slice(0, 500) : undefined;

  return json(await startPublish(slug, { approved: body.release, actor, note }), 202);
}

export async function handleGetPublish(_req: Request, params: Record<string, string>): Promise<Response> {
  const { slug, id } = params;
  const record = await getPublish(slug, id);
  if (!record) throw new NotFoundError(`No publish '${id}' for '${slug}'`);
  return json(record);
}

export async function handleListReleases(_req: Request, params: Record<string, string>): Promise<Response> {
  return json(await productionReleases(params.slug));
}

export async function handleRollback(req: Request, params: Record<string, string>): Promise<Response> {
  const slug = params.slug;
  const body = (await readJson(req)) as Record<string, unknown>;
  const actor = requireActor(body);
  const release = String(body.release ?? '');

  return json(await rollbackSite(slug, release, actor));
}

export async function handleAudit(_req: Request, _params: Record<string, string>, url: URL): Promise<Response> {
  const site = url.searchParams.get('site') ?? undefined;
  const limitRaw = url.searchParams.get('limit');
  const limit = limitRaw !== null ? Number(limitRaw) : undefined;
  if (limit !== undefined && !Number.isFinite(limit)) throw new ValidationError('limit must be a number');
  return json({ data: await readAudit({ site, limit }) });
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
