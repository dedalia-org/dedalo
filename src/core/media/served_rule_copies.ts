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
 * to judge. No copy on disk (Apache, an open media mode, Docker): nothing to judge.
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
import { expectedNginxRuleHashes } from './protection.ts';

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
