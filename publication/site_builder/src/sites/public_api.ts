/**
 * The Publication API address this daemon may write into a site — its pages, its brief.
 *
 * On a provisioned host the rendered env states it (`PUBLICATION_API_PUBLIC_URL`). An env rendered
 * before that key existed does not: the same rule then answers for it, and where only an internal
 * address is known the create is refused instead of publishing that address (RDA-098). Everything
 * already created goes on working: an existing site carries its own copy.
 */

import { type Config, config } from '../config';
import { ConflictError } from '../errors';
import { publicApiUrl } from '../provision/public_api_url';

type ApiSettings = Pick<Config, 'PUBLICATION_API_URL' | 'PUBLICATION_API_PUBLIC_URL' | 'PROD_URL_SCHEME'>;

/** `settings` is this daemon's own config; a parameter so a gate can state another host's env. */
export function sitesPublicApiUrl(settings: ApiSettings = config): string {
  const answer = publicApiUrl(
    { url: settings.PUBLICATION_API_URL, public_url: settings.PUBLICATION_API_PUBLIC_URL || undefined },
    settings.PROD_URL_SCHEME,
  );
  if ('url' in answer) return answer.url.replace(/\/+$/, '');
  throw new ConflictError(
    `${answer.problem} It goes in the instance's declaration; then run 'provision apply'. ` +
      `A daemon run by hand, with no declaration, sets PUBLICATION_API_PUBLIC_URL in its .env.`,
    'public_api_url_missing',
  );
}
