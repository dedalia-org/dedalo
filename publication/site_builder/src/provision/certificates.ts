/**
 * WHERE EACH PRODUCTION CERTIFICATE IS, AND WHICH ONES THE HOST STILL LACKS (RDA-111).
 *
 * nginx refuses its WHOLE configuration over one `ssl_certificate` that does not exist, so a
 * vhost naming a certificate is only lawful once that certificate is there. Under
 * `letsencrypt` it cannot be on the first apply: the http-01 challenge that obtains it is
 * answered by the very vhost being installed. So the plan asks the host (`certificates` on the
 * HostState), the renderer is told which sites still wait (`RenderFacts.awaitedCertificates`)
 * and answers no HTTPS for those, only the challenge (Apache also goes on serving port 80), and the apply after the certificate exists renders
 * the full vhost. The path pair is stated once, here, for the renderer and the observer.
 *
 * Pure and dependency-free, like every module the renderers import.
 */

import type { InstanceLayout, SiteLayout } from './layout';

/**
 * Where an ACME client keeps the certificate it obtained for a name: certbot's own convention
 * (`<live>/<name>/{fullchain,privkey}.pem`), not ours to derive. What IS derived is the name it
 * is keyed by — the site's domain — so a renamed site moves its certificate paths with it.
 */
const ACME_LIVE_DIR = '/etc/letsencrypt/live';

export interface CertificatePair {
  readonly certificate: string;
  readonly key: string;
}

/** Path → does it resolve to something there. A path missing from it was not observed. */
export type ObservedCertificates = Readonly<Record<string, boolean>>;

/**
 * The pair a site's production vhost names, or null when this provisioner renders none:
 * `none` terminates TLS elsewhere. Both web servers read the same pair: the HTTPS vhost is ours
 * under either, so a change of the site reaches it (RDA-626).
 */
export function productionCertificate(
  layout: Pick<InstanceLayout, 'serving'>,
  site: Pick<SiteLayout, 'domain'>,
): CertificatePair | null {
  const tls = layout.serving.prod.tls;
  if (tls.mode === 'files') return { certificate: tls.certificate as string, key: tls.key as string };
  if (tls.mode !== 'letsencrypt') return null;
  return {
    certificate: `${ACME_LIVE_DIR}/${site.domain}/fullchain.pem`,
    key: `${ACME_LIVE_DIR}/${site.domain}/privkey.pem`,
  };
}

/** Every certificate and key path the rendered vhosts would name — the observer's list. */
export function certificatePaths(layout: InstanceLayout): string[] {
  const pairs = layout.sites.flatMap(site => productionCertificate(layout, site) ?? []);
  return [...new Set(pairs.flatMap(pair => [pair.certificate, pair.key]))].sort();
}

/** The paths of a site's pair the host was SEEN to lack. Not observed is not absent. */
export function missingCertificatePaths(layout: InstanceLayout, site: SiteLayout, seen: ObservedCertificates | undefined): string[] {
  const pair = productionCertificate(layout, site);
  if (!pair || !seen) return [];
  return [pair.certificate, pair.key].filter(path => seen[path] === false);
}

/** The sites whose ACME certificate is still to be obtained: they serve the challenge only. */
export function sitesAwaitingCertificate(layout: InstanceLayout, seen: ObservedCertificates | undefined): ReadonlySet<string> {
  if (layout.serving.prod.tls.mode !== 'letsencrypt') return new Set();
  return new Set(layout.sites.filter(site => missingCertificatePaths(layout, site, seen).length > 0).map(site => site.slug));
}
