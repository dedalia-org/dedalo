/**
 * compose.override.yaml of a Let's Encrypt stack AS EARLIER INSTALLERS WROTE IT — the
 * texts after the stamp line, verbatim (src/core/install/host/stack/files.ts renderOverride
 * at each release). The image update rewrites such a file when nobody edited it
 * (deploy/dedalo-image-lib.sh DEDALO_INSTALL_OVERRIDE_FORMER holds their sha256).
 *
 * WHEN THE INSTALLER'S TEXT CHANGES: add the text it had here and its sha256 there, then pin
 * the new text below — the gate (operator_image_pin_tripwire 7) is red until all three agree.
 */

/**
 * sha256 of the text THIS release's installer writes. It moves only together with the lists: the
 * hash it had must be one of a FORMER text (RDA-1510 — with nothing recorded, a file of that
 * release reads as edited and is never brought up to date).
 */
export const RECORDED_LE_OVERRIDE_SHA256 =
	'8ee9396bc1ce53368d1d6739091f37de478e03ea5092e52a5c0ba2fcfc303f5e';

const HEADER = [
	'# WRITTEN BY THE INSTALLER (scripts/install.ts, docker route). deploy/dedalo-image-lib.sh',
	'# adds this file to every compose call when it exists, so the image updater and your own',
	'# commands drive the stack this install built. Re-run the installer rather than editing it.',
	'services:',
	'  nginx:',
	'    command: >',
];

const NGINX_VOLUMES = [
	'    volumes:',
	'      - letsencrypt:/etc/letsencrypt:ro',
	'      - certbot_www:/var/www/certbot:ro',
	'  certbot:',
];

const RELOAD_ONLY = `      sh -c "addgroup -g 1000 dedalo 2>/dev/null; addgroup nginx dedalo 2>/dev/null; while :; do sleep 6h & wait $\${!}; nginx -s reload; done & exec /docker-entrypoint.sh nginx -g 'daemon off;'"`;
const COPY_RULES = `      sh -c "addgroup -g 1000 dedalo 2>/dev/null; adduser -D -H -u 1000 -G dedalo dedalo 2>/dev/null; addgroup nginx dedalo 2>/dev/null; /usr/local/bin/dedalo-media-rules.sh --source /srv/dedalo/media --dest /etc/nginx/dedalo/docker --media-dir media && while :; do sleep 6h & wait $\${!}; /usr/local/bin/dedalo-media-rules.sh --source /srv/dedalo/media --dest /etc/nginx/dedalo/docker --media-dir media --require-source && nginx -s reload; done & exec /docker-entrypoint.sh nginx -g 'daemon off;'"`;

const PROFILE_SWITCH = [
	"    # Enabled here; image, volumes and renewal loop are docker-compose.yml's.",
	'    profiles: !reset []',
	'',
];

const OWN_CERTBOT = [
	'    image: certbot/certbot',
	'    restart: unless-stopped',
	'    volumes:',
	'      - letsencrypt:/etc/letsencrypt',
	'      - certbot_www:/var/www/certbot',
	'    entrypoint: >',
	'      sh -c "trap exit TERM; while :; do certbot renew --webroot -w /var/www/certbot --quiet; sleep 12h & wait $${!}; done"',
	'volumes:',
	'  letsencrypt:',
	'  certbot_www:',
	'',
];

/** Which installer → the text it wrote after the stamp. */
export const FORMER_LE_OVERRIDES: Readonly<Record<string, string>> = {
	'7.0.0-beta.6 to beta.8': [...HEADER, RELOAD_ONLY, ...NGINX_VOLUMES, ...OWN_CERTBOT].join('\n'),
	'7.0.0-beta.9 and beta.10': [...HEADER, RELOAD_ONLY, ...NGINX_VOLUMES, ...PROFILE_SWITCH].join(
		'\n',
	),
	'development builds of 2026-12-22': [
		...HEADER,
		COPY_RULES,
		...NGINX_VOLUMES,
		...PROFILE_SWITCH,
	].join('\n'),
};
