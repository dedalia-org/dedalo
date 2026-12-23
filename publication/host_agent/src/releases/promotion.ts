/**
 * THE SWAP NOBODY HAS CONFIRMED YET (RDA-494). `current` moves before the release is proved live: the
 * v2 unit is restarted on it and polled, and an unhealthy one is taken back. An agent stopped in between
 * (its unit restarted, a package upgrade, a reboot) left `current` on the bad release for good, with no
 * audit line. So `links/.promoting.json` is written, durably, before the swap and removed once the verdict
 * is audited: only the death of the process can leave one, and the next boot finishes the job
 * (install.ts recoverPromotions).
 */
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { syncDir, writeDurable } from './durable';
import { apiLayout, RELEASE_ID } from './store';
import type { ApiName } from './ustar';

export interface Promotion {
  readonly verb: 'install' | 'rollback';
  readonly from: string | null;
  readonly to: string;
  /** `to` was extracted by this very operation: removed if it turns out bad. */
  readonly fresh: boolean;
  readonly actor: string;
}

const RECORD = '.promoting.json';

function recordPath(api: ApiName): string {
  return join(apiLayout(api).links, RECORD);
}

/** `fn` with the promotion on record until it settles, whichever way: a refusal has been audited too. */
export async function underPromotion<T>(api: ApiName, promotion: Promotion, fn: () => Promise<T>): Promise<T> {
  await writeDurable(recordPath(api), `${JSON.stringify(promotion)}\n`, 0o600);
  try {
    return await fn();
  } finally {
    await clearPromotion(api);
  }
}

export async function clearPromotion(api: ApiName): Promise<void> {
  await rm(recordPath(api), { force: true });
  await syncDir(apiLayout(api).links);
}

/** The promotion a dead agent left, or null (none; or a text that is not one: nothing is acted on). */
export async function leftPromotion(api: ApiName): Promise<Promotion | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(recordPath(api), 'utf8'));
    return isPromotion(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isPromotion(value: unknown): value is Promotion {
  if (typeof value !== 'object' || value === null) return false;
  const { verb, from, to, fresh, actor } = value as Record<string, unknown>;
  const isId = (id: unknown) => typeof id === 'string' && RELEASE_ID.test(id);
  return (verb === 'install' || verb === 'rollback') && (from === null || isId(from)) && isId(to) && typeof fresh === 'boolean' && typeof actor === 'string';
}
