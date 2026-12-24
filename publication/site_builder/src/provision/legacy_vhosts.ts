/**
 * THE VHOST AN OPERATOR WROTE BY HAND, still enabled for a name this instance is about to serve
 * (RDA-806). A pre-instance install has one per public site, and adoption moves the directory it
 * serves. Both servers accept two vhosts of one name and answer with the one they read first — by
 * file name — so a museum whose old file sorts first went dark behind a run that exited 0.
 *
 * Found by what the file SAYS (`server_name`, `ServerName`, `ServerAlias`), never by its name; a
 * stamped file is a provisioner's, and the orphan census answers for those. A configuration that is
 * included from somewhere else than the enabled directory is not seen, and the manual says so.
 */

import { basename, join } from 'node:path';
import { parseStamp } from './hash';
import { hostnameClaims, type InstanceLayout, type InstanceManifest } from './layout';

/** The reads this needs (a subset of `AdoptIo`; an enabled link is read through to its file). */
export interface VhostReader {
	readDir(path: string): string[] | null;
	readFile(path: string): string | null;
}

export interface LegacyVhost {
	readonly path: string;
	/** The declared names it answers for, sorted. */
	readonly hosts: readonly string[];
	/** The other names it answers for: those are not this instance's to move. */
	readonly others: readonly string[];
	/** Of `others`, the Apache wildcards that take a declared name: those must change too. */
	readonly wildcards: readonly string[];
}

/**
 * Does an Apache name with `*` or `?` in it take this host? Apache looks for the first virtual host whose
 * ServerName or ServerAlias matches, wildcards included. (An exact name beats a wildcard in nginx.)
 * Walked, not turned into a pattern: the text is a file's.
 */
export function apacheWildcardTakes(pattern: string, host: string): boolean {
	const [first = '', ...rest] = pattern.toLowerCase().split('*');
	const fits = (piece: string, at: number): boolean =>
		at + piece.length <= host.length &&
		[...piece].every((char, index) => char === '?' || char === host[at + index]);
	const last = rest.pop();
	if (last === undefined) return first.length === host.length && fits(first, 0);
	if (!fits(first, 0)) return false;
	let at = first.length;
	for (const piece of rest) {
		while (at <= host.length && !fits(piece, at)) at++;
		if (at > host.length) return false;
		at += piece.length;
	}
	return host.length - last.length >= at && fits(last, host.length - last.length);
}

/** Every name a vhost file answers for, lower case, without port. Comments are not configuration. */
export function vhostNamesIn(text: string): string[] {
	const live = text.replace(/^\s*#.*$/gm, '').replace(/\s#.*$/gm, '');
	const nginx = [...live.matchAll(/\bserver_name\s+([^;]+);/g)];
	const apache = [...live.matchAll(/^\s*Server(?:Name|Alias)\s+(.+)$/gim)];
	const words = [...nginx, ...apache].flatMap((match) => (match[1] as string).trim().split(/\s+/));
	return [
		...new Set(
			words.map((word) =>
				word
					.replace(/^https?:\/\//i, '')
					.replace(/:\d+$/, '')
					.toLowerCase(),
			),
		),
	].sort();
}

/** Does the web server include this name? Debian's nginx takes every one; the rest take `*.conf`. */
function isIncluded(layout: InstanceLayout, name: string): boolean {
	if (name.endsWith('.conf')) return true;
	return layout.webServer === 'nginx' && basename(layout.vhostEnabledDir) !== 'conf.d';
}

/** The hand-written vhosts enabled on this host for a name the declaration claims. */
export function legacyVhosts(
	layout: InstanceLayout,
	manifest: InstanceManifest,
	io: VhostReader,
): LegacyVhost[] {
	const declared = new Set(
		hostnameClaims(layout.sites, manifest.serving?.aliases).map((claim) =>
			claim.host.toLowerCase(),
		),
	);
	const dir = layout.vhostEnabledDir;
	return (io.readDir(dir) ?? [])
		.filter((name) => isIncluded(layout, name))
		.flatMap((name) => {
			const path = join(dir, name);
			const text = io.readFile(path);
			if (text === null || parseStamp(text) !== null) return [];
			const names = vhostNamesIn(text);
			const taken = (pattern: string): string[] =>
				layout.webServer === 'apache' && /[*?]/.test(pattern)
					? [...declared].filter((host) => apacheWildcardTakes(pattern, host))
					: [];
			const hosts = [
				...new Set([...names.filter((host) => declared.has(host)), ...names.flatMap(taken)]),
			].sort();
			const others = names.filter((host) => !declared.has(host));
			const wildcards = others.filter((name) => taken(name).length > 0);
			return hosts.length === 0 ? [] : [{ path, hosts, others, wildcards }];
		});
}

function sharedLine(vhost: LegacyVhost): string {
	if (vhost.wildcards.length === 0) {
		return `  ${vhost.path} also serves ${vhost.others.join(', ')}: edit it and remove only ${vhost.hosts.join(', ')}.`;
	}
	return (
		`  ${vhost.path} takes ${vhost.hosts.join(', ')} through ${vhost.wildcards.join(', ')}: edit it, put the exact names ` +
		`it still serves in place of ${vhost.wildcards.join(', ')}, and keep ${vhost.hosts.join(', ')} out of it.`
	);
}

/**
 * What the operator does about them, before anything is written. The link goes and the server is
 * NOT reloaded: it serves what it has read until the adoption, whose own reload brings the new vhosts.
 */
export function legacyVhostLines(found: readonly LegacyVhost[]): string[] {
	const shared = found.filter((vhost) => vhost.others.length > 0);
	return [
		...found.map((vhost) => `  ${vhost.path}  (${vhost.hosts.join(', ')})`),
		'Nothing was written. Two virtual hosts of one name are no error to the web server: it answers with the one it',
		'reads first, and these serve directories the adoption moves away. Take each one out of that directory, keep a',
		'copy, and do NOT reload the web server: it goes on serving the sites until the adoption reloads it.',
		...found
			.filter((vhost) => vhost.others.length === 0)
			.map((vhost) => `  mv ${vhost.path} /root/`),
		...shared.map(sharedLine),
		'Then run adopt again.',
	];
}
