/**
 * THE MEDIA RULES NGINX ACTUALLY SERVES (RCX-087).
 *
 * On a native nginx instance the site never includes the engine's generated rule
 * files (MEDIA_PATH is the service user's: root-parsed configuration it could
 * write). It includes ROOT-OWNED COPIES under /etc/nginx/dedalo/<instance>/, made
 * by deploy/dedalo-media-rules.sh (the installer's host_web_site, and the
 * `--refresh-units` verb). An update that regenerates the engine's files — a new
 * TEMPLATE_VERSION, which has been a security fix — therefore changes NOTHING
 * nginx serves until root copies them again, and every check that read the
 * engine's own files called the gate current.
 *
 * So the copies are a MEASURED artefact: this module reads them (root:root 0644,
 * world-readable, so the service user can) and judges each by the config-hash the
 * current config requires (protection.ts expectedNginxRuleHashes) — the same
 * `# config-hash:` line the copy script carries over byte for byte. Its readers:
 * the media_control widget (the gate row says "outdated" and names the root
 * command) and the update run's host_units verdict (the offer of that command).
 *
 * Which instance: the writable-roots manifest the server drop-in names
 * (DEDALO_WRITABLE_ROOTS_MANIFEST) — no manifest, no installer instance, nothing
 * to judge. No copy on disk (an open media mode, Docker): nothing to judge. The
 * Apache twin (RCX-245) is servedApacheRulesState below.
 *
 * The directory is spelled here, not imported from install/host/ (the root
 * installer's tree stays off the server's import closure); the gate holds the two
 * spellings equal.
 */

import { closeSync, constants, openSync } from 'node:fs';
import { readEnv } from '../../config/env.ts';
import { parseWritableRootsManifest } from '../../config/writable_roots.ts';
import { readBoundedSync } from '../files/bounded_read.ts';
import { INSTANCE_PATTERN } from '../install/instance_name.ts';
import { expectedApacheRuleHash, expectedNginxRuleHashes } from './protection.ts';

/** Where the copy script puts each instance's copies (install/host/web/nginx.ts nginxRulesDir). */
export const SERVED_RULE_COPIES_DIR = '/etc/nginx/dedalo';

/** The two copies nginx includes for `instance`. */
export function servedRuleCopyPaths(instance: string): { server: string; map: string } {
	const dir = `${SERVED_RULE_COPIES_DIR}/${instance}`;
	return { server: `${dir}/media_protection.conf`, map: `${dir}/media_protection_map.conf` };
}

export interface ServedCopyStatus {
	readonly path: string;
	readonly exists: boolean;
	/** The copy carries the hash the current config requires; null = nothing expected (gate off). */
	readonly up_to_date: boolean | null;
}

export type ServedRulesState =
	/** No installer instance, or no copy on disk: nginx serves no copy to judge. */
	| { readonly kind: 'none' }
	| {
			readonly kind: 'checked';
			readonly instance: string;
			readonly server: ServedCopyStatus;
			readonly map: ServedCopyStatus;
			/** A copy nginx includes is older than what the engine generated. */
			readonly stale: boolean;
	  };

/** A rule copy or a manifest is a few KiB; anything past this is not one (read on a panel request). */
const MAX_RULE_FILE_BYTES = 1024 * 1024;

function readTextOrNull(path: string): string | null {
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
	} catch {
		return null;
	}
	try {
		return readBoundedSync(fd, MAX_RULE_FILE_BYTES)?.toString('utf8') ?? null;
	} catch {
		return null;
	} finally {
		closeSync(fd);
	}
}

/** The instance the server drop-in's manifest names, or null (not an installer instance). */
export function manifestInstance(
	readText: (path: string) => string | null = readTextOrNull,
	manifestPath: string | undefined = readEnv('DEDALO_WRITABLE_ROOTS_MANIFEST'),
): string | null {
	if (manifestPath === undefined || manifestPath.trim() === '') return null;
	const text = readText(manifestPath);
	if (text === null) return null;
	const manifest = parseWritableRootsManifest(text);
	if (typeof manifest === 'string') return null;
	return INSTANCE_PATTERN.test(manifest.instance) ? manifest.instance : null;
}

function copyStatus(path: string, text: string | null, hash: string | null): ServedCopyStatus {
	if (text === null) return { path, exists: false, up_to_date: null };
	if (hash === null) return { path, exists: true, up_to_date: null };
	return { path, exists: true, up_to_date: text.includes(`# config-hash: ${hash}`) };
}

/** Older than the config, or expected and absent (as stale as an old one). */
function isStale(
	server: ServedCopyStatus,
	map: ServedCopyStatus,
	expected: { server: string | null },
): boolean {
	const missing = (!server.exists && expected.server !== null) || !map.exists;
	return missing || server.up_to_date === false || map.up_to_date === false;
}

/** Judge the copies nginx serves for `instance` (see the header). */
export function servedRulesState(
	instance: string | null,
	readText: (path: string) => string | null = readTextOrNull,
	expected: { server: string | null; map: string } = expectedNginxRuleHashes(),
): ServedRulesState {
	if (instance === null) return { kind: 'none' };
	const paths = servedRuleCopyPaths(instance);
	const serverText = readText(paths.server);
	const mapText = readText(paths.map);
	if (serverText === null && mapText === null) return { kind: 'none' };
	const server = copyStatus(paths.server, serverText, expected.server);
	const map = copyStatus(paths.map, mapText, expected.map);
	return { kind: 'checked', instance, server, map, stale: isStale(server, map, expected) };
}

/**
 * THE APACHE COPY (RCX-245, owner ruling 2026-12-10). Apache used to read the engine's
 * `<MEDIA_PATH>/.htaccess` directly, under an `AllowOverride` grant — and FileInfo let
 * the instance user's own .htaccess `SetHandler server-status` (every vhost's live
 * requests on a public media URL). The media `<Directory>` is now `AllowOverride None`
 * and Includes a ROOT-OWNED copy of the generated rules made by the copy script (the
 * installer's side, deploy/), exactly like nginx; a mode change therefore needs the
 * root refresh, and this is what says so. The .htaccess text is valid unchanged in
 * `<Directory>` context. The copy carries the `# config-hash:` line byte for byte.
 */
export const SERVED_APACHE_RULE_COPIES_DIRS: readonly string[] = Object.freeze([
	'/etc/apache2/dedalo', // Debian/Ubuntu (os_support APT_WEB.apache.rulesDir)
	'/etc/httpd/dedalo', // EL (os_support RPM web.apache.rulesDir)
]);

/** The copies Apache may Include for `instance`, one per OS flavor (the installer writes one). */
export function servedApacheRuleCopyPaths(instance: string): string[] {
	return SERVED_APACHE_RULE_COPIES_DIRS.map((dir) => `${dir}/${instance}/media_protection.conf`);
}

export type ServedApacheRulesState =
	/** No installer instance, or no copy on disk (nginx, Docker, a hand-written site). */
	| { readonly kind: 'none' }
	| {
			readonly kind: 'checked';
			readonly instance: string;
			readonly conf: ServedCopyStatus;
			/** The copy Apache includes is older than what the current config requires. */
			readonly stale: boolean;
	  };

/** Judge the copy Apache serves for `instance` (see SERVED_APACHE_RULE_COPIES_DIRS). */
export function servedApacheRulesState(
	instance: string | null,
	readText: (path: string) => string | null = readTextOrNull,
	expected: string = expectedApacheRuleHash(),
): ServedApacheRulesState {
	if (instance === null) return { kind: 'none' };
	const found = servedApacheRuleCopyPaths(instance)
		.map((path) => ({ path, text: readText(path) }))
		.find((copy) => copy.text !== null);
	if (found === undefined || found.text === null) return { kind: 'none' };
	const conf = copyStatus(found.path, found.text, expected);
	return { kind: 'checked', instance, conf, stale: conf.up_to_date === false };
}
