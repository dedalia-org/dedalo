/**
 * WHO ELSE SERVES THIS ADDRESS (terminal installer phase 4, 2026-10-12) — the
 * web half of the clash scan: a server name already answered on the same port
 * by ANOTHER site file is a refusal (owner decision round 2 #2: one site file
 * per instance, never another site edited, a clash refused).
 *
 * WHAT IS KEPT (critique A11): `nginx -T` dumps every site's whole
 * configuration — other tenants' paths, upstreams, sometimes credentials in a
 * proxy header. Only (file, server names, ports) TUPLES are extracted here;
 * the dump itself is never stored, logged or put in the state file.
 *
 * Parsers, PURE: `nginx -T` (its `# configuration file <path>:` headers, then
 * each `server { … }` block's server_name and listen directives — brace depth
 * tracked, comments dropped) and `apache2ctl -S` / EL `httpd -S` (its `port N namevhost NAME
 * (file:line)` / `alias NAME` / `wild alias PATTERN` lines and its `*:N NAME
 * (file:line)` lines, each completed from the vhost's own file: withApacheFile).
 */

import { trimEndChars } from '../../../../config/linear_text.ts';
import { lineTerminatorFrom, semicolonDirectiveValues } from '../../text_scan.ts';
import { NGINX_RATE_ZONES, RETIRED_NGINX_ZONES } from './nginx.ts';

export interface SiteTuple {
	file: string;
	names: string[];
	ports: string[];
	/** Apache: the line its `<VirtualHost>` opens on, as `-S` reports it (absent: nginx). */
	line?: number;
	/**
	 * Apache: the `ServerAlias` patterns (`*`, `?`). Apache takes the FIRST vhost whose name or
	 * alias matches, in file order, so a pattern holds a name as firmly as an exact alias does.
	 * nginx tries every exact name first: its wildcard names stay in `names` and hold only
	 * themselves — an instance's own name beside a `*.museum.org` site is an ordinary setup
	 * (`.museum.org` is that wildcard AND the exact name: nginxServerNames).
	 */
	patterns?: string[];
	/**
	 * The directories the site SERVES (nginx `root`/`alias`, Apache
	 * `DocumentRoot`/`Alias` — read from the vhost file): no install folder or
	 * backup folder may lie inside one (identity_rules.ts). Absent = not read.
	 */
	roots?: string[];
	/**
	 * nginx: the ports this server block is the `default_server` of (absent:
	 * none). The installer's own catch-all (web/catch_all.ts) is told apart by
	 * its file, never counted as an operator's default.
	 */
	defaults?: string[];
	/**
	 * The ADDRESS-SPECIFIC listens of the site — nginx `listen 10.0.0.5:443`,
	 * Apache `<VirtualHost 10.0.0.5:443>` (the `-S` address column) — wildcards
	 * (`443`, `*:443`, `0.0.0.0`, `[::]`) left out. Such a bind takes every
	 * connection to that address:port away from the wildcard sites (the
	 * documents cited in web/catch_all.ts, CLAIMED), so a claimed address must
	 * have none (production/address_claims.ts). Absent: none.
	 */
	binds?: SiteBind[];
}

/** One address-specific listen (`address` as written: an IP literal, or a name the server resolves). */
export interface SiteBind {
	address: string;
	port: string;
}

/** Wildcard addresses: every address of the host, never a specific one. */
const WILDCARD_ADDRESSES: readonly string[] = Object.freeze(['*', '0.0.0.0', '[::]', '_default_']);

/** A bind of `address` (as listed) on `port`, or null for a wildcard / no address. */
function bindOf(address: string | undefined, port: string): SiteBind | null {
	if (address === undefined || address === '' || WILDCARD_ADDRESSES.includes(address)) return null;
	return { address, port };
}

/** One nginx `listen` value → its address-specific bind, or null (wildcard, port only, unix socket). */
function listenBind(value: string): SiteBind | null {
	const first = value.trim().split(/\s+/)[0] ?? '';
	if (first.startsWith('unix:') || /^\d+$/.test(first)) return null;
	const withPort = /^(.*):(\d+)$/.exec(first);
	// An address alone listens on 80 (nginx's listen default).
	return withPort === null
		? bindOf(first, '80')
		: bindOf(withPort[1] as string, withPort[2] as string);
}

/**
 * One `apachectl -M` module line (`<name>_module (static|shared)`), group 1 the
 * name — read by the host facts and the production web step (one rule, linked).
 * `^[horizontal ws]*`, never a multiline `^\s*` (W3 ReDoS lint): `^\s*` re-read a
 * blank run from every line start, and lands where the last line start before
 * it does anyway, so the captures are the same.
 */
export const APACHE_MODULE_LINE = /^[^\S\n\r\u2028\u2029]*(\w+)_module/gm;

/** nginx `root` / `alias` values of a server block (nested locations included). */
export function nginxRoots(body: string): string[] {
	// `^[horizontal ws]*`, never `^\s*` (W3 ReDoS lint): a multiline `^\s*` re-read a
	// blank run from every line start, and lands on the same first character as the
	// last line start before it anyway. Trailing `/` trimmed linearly (`\/+$` was quadratic).
	return [...body.matchAll(/^[^\S\n\r\u2028\u2029]*(?:root|alias)\s+([^;\s]+)\s*;/gm)].map(
		(m) => trimEndChars((m[1] as string).replace(/^["']|["']$/g, ''), '/') || '/',
	);
}

/** Apache `DocumentRoot` / `Alias <url> <dir>` values of a vhost file's text. */
function apacheRoots(text: string): string[] {
	const clean = text.replace(/#[^\n]*/g, '');
	return [
		// Horizontal-only leading run + linear `/` trim — see nginxRoots (W3 ReDoS lint).
		...[...clean.matchAll(/^[^\S\n\r\u2028\u2029]*DocumentRoot\s+"?([^"\s]+)"?/gim)].map(
			(m) => m[1] as string,
		),
		...[...clean.matchAll(/^[^\S\n\r\u2028\u2029]*Alias\s+\S+\s+"?([^"\s]+)"?/gim)].map(
			(m) => m[1] as string,
		),
	].map((root) => trimEndChars(root, '/') || '/');
}

/** Is an Apache alias a pattern (`*` / `?`), not a plain name? */
function isPattern(name: string): boolean {
	return /[*?]/.test(name);
}

/** `site` with more names (Apache aliases), the patterns apart; none twice. */
function withAliases(site: SiteTuple, aliases: readonly string[]): SiteTuple {
	const patterns = [...new Set([...(site.patterns ?? []), ...aliases.filter(isPattern)])];
	return {
		...site,
		names: [...new Set([...site.names, ...aliases.filter((name) => !isPattern(name))])],
		...(patterns.length === 0 ? {} : { patterns }),
	};
}

/** A `ServerName` value without its scheme and port (`https://name:443` is allowed there). */
function bareServerName(value: string): string {
	return value.replace(/^[a-z]+:\/\//i, '').replace(/:\d+$/, '');
}

/** The `ServerName` / `ServerAlias` names of the vhost that opens on line `at` (1-based) of a file's text. */
function apacheVhostNames(text: string, at: number): string[] {
	const lines = text.split('\n').slice(at - 1);
	const end = lines.findIndex((line) => /^\s*<\/VirtualHost/i.test(line));
	const block = (end === -1 ? lines : lines.slice(0, end)).join('\n').replace(/\\\r?\n/g, ' ');
	return block.split('\n').flatMap((line) => {
		const [directive = '', ...values] = line.trim().split(/\s+/);
		const names = values.map((value) => value.replace(/["']/g, '')).filter((value) => value !== '');
		if (/^ServerAlias$/i.test(directive)) return names;
		return /^ServerName$/i.test(directive) ? names.slice(0, 1).map(bareServerName) : [];
	});
}

/**
 * An `-S` tuple completed from its vhost's own file (RDA-262): the directories it serves, and
 * the names its block declares — `-S` prints the aliases only of a port that has SEVERAL vhosts,
 * never those of a lone one (measured on httpd 2.4.66).
 */
export function withApacheFile(site: SiteTuple, text: string): SiteTuple {
	const names = site.line === undefined ? [] : apacheVhostNames(text, site.line);
	return { ...withAliases(site, names), roots: apacheRoots(text) };
}

/** Does `name` match an Apache alias pattern (`*` any run, `?` one character)? Linear backtracking. */
function aliasMatches(pattern: string, name: string): boolean {
	let at = 0;
	let star = -1;
	let resume = 0;
	let index = 0;
	while (index < name.length) {
		if (pattern[at] === '*') {
			star = at++;
			resume = index;
		} else if (pattern[at] === '?' || pattern[at] === name[index]) {
			at++;
			index++;
		} else if (star === -1) return false;
		else {
			at = star + 1;
			index = ++resume;
		}
	}
	return /^\**$/.test(pattern.slice(at));
}

/** One nginx `listen` value → its port ('80' when only an address is given). */
function listenPort(value: string): string {
	const first = value.trim().split(/\s+/)[0] ?? '';
	const match = /(?:^|:)(\d+)$/.exec(first.replace(/^\[.*\]/, ''));
	return match?.[1] ?? (/^\d+$/.test(first) ? first : '80');
}

/** The (file, chunk) sections of an `nginx -T` dump (split keeps the captured file names). */
function nginxSections(dump: string): { file: string; text: string }[] {
	const parts = dump.split(/^# configuration file (.+?):\s*$/m).slice(1);
	const sections: { file: string; text: string }[] = [];
	for (let index = 0; index + 1 < parts.length; index += 2) {
		sections.push({ file: parts[index] as string, text: parts[index + 1] as string });
	}
	return sections;
}

/**
 * `nginx -T` → its `include` patterns, in the order the dump lists them, made
 * absolute (a relative one is resolved against the directory of the main
 * file, the dump's first: nginx's configuration prefix). The dump lists the
 * files in the order nginx reads them, so the pattern order is the LOAD order
 * of the directories they name — what tells whether a site loads before the
 * installer's catch-all when that file does not exist yet
 * (production/address_claims.ts nginxLoadOrder). Patterns only, never text.
 */
export function nginxIncludes(dump: string): string[] {
	const sections = nginxSections(dump);
	const main = sections[0]?.file ?? '';
	const prefix = main.slice(0, main.lastIndexOf('/') + 1);
	return sections.flatMap(({ text }) =>
		[...text.replace(/#[^\n]*/g, '').matchAll(/(?:^|[;{}\s])include\s+([^;\s]+)\s*;/g)].map((m) => {
			const pattern = (m[1] as string).replace(/^["']|["']$/g, '');
			return pattern.startsWith('/') ? pattern : `${prefix}${pattern}`;
		}),
	);
}

/** The `listen` values of one server block's body. */
function listenValues(body: string): string[] {
	return semicolonDirectiveValues(body, 'listen');
}

/**
 * One `server_name` value → the names it holds (RDA-703): a name may be quoted, and
 * `.museum.org` is nginx's short form of the EXACT name `museum.org` plus `*.museum.org`.
 */
function nginxServerNames(value: string): string[] {
	return value
		.trim()
		.split(/\s+/)
		.map((token) => token.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1'))
		.filter((name) => name !== '')
		.flatMap((name) => (name.startsWith('.') ? [name.slice(1), `*${name}`] : [name]));
}

/** The directives of one server block's body: names, ports, and the ports it is the default of. */
function serverDirectives(body: string): string[][] {
	const names = semicolonDirectiveValues(body, 'server_name').flatMap(nginxServerNames);
	const listens = listenValues(body);
	const ports = listens.map(listenPort);
	const defaults = listens
		.filter((value) => /\s(default_server|default)(\s|$)/.test(value))
		.map(listenPort);
	return [names, ports.length === 0 ? ['80'] : ports, [...new Set(defaults)]];
}

/** The address-specific binds of one server block's body. */
function serverBinds(body: string): SiteBind[] {
	return listenValues(body)
		.map(listenBind)
		.filter((bind): bind is SiteBind => bind !== null);
}

/** The top-level `server { … }` bodies of a text (brace depth; comments removed). */
function serverBlocks(text: string): string[] {
	const clean = text.replace(/#[^\n]*/g, '');
	const blocks: string[] = [];
	const opener = /\bserver\s*\{/g;
	for (let match = opener.exec(clean); match !== null; match = opener.exec(clean)) {
		const end = blockEnd(clean, match.index + match[0].length);
		blocks.push(clean.slice(match.index + match[0].length, end));
		opener.lastIndex = end;
	}
	return blocks;
}

/** The index of the brace closing a block that opened just before `from`. */
function blockEnd(text: string, from: number): number {
	let depth = 1;
	let index = from;
	for (; index < text.length && depth > 0; index++) {
		if (text[index] === '{') depth++;
		else if (text[index] === '}') depth--;
	}
	return index;
}

/** `nginx -T` → the site tuples (one per server block). */
export function nginxSites(dump: string): SiteTuple[] {
	return nginxSections(dump).flatMap(({ file, text }) =>
		serverBlocks(text).map((body) => {
			const [names = [], ports = [], defaults = []] = serverDirectives(body);
			const binds = serverBinds(body);
			return {
				file,
				names,
				ports,
				roots: nginxRoots(body),
				...(defaults.length === 0 ? {} : { defaults }),
				...(binds.length === 0 ? {} : { binds }),
			};
		}),
	);
}

/** An http-scope name an nginx file defines: an `upstream` or a shared-memory `zone=`. */
export interface HttpName {
	file: string;
	name: string;
}

/**
 * `nginx -T` → every `upstream <name>` and `zone=<name>` (limit_req_zone,
 * limit_conn_zone…) with its file — NAMES only (critique A11). These are global
 * to nginx: a site defining `upstream dedalo_<i>` beside another file's
 * definition makes `nginx -t` fail for the whole host.
 */
export function nginxHttpNames(dump: string): HttpName[] {
	return nginxSections(dump).flatMap(({ file, text }) => {
		const clean = text.replace(/#[^\n]*/g, '');
		return [
			...[...clean.matchAll(/\bupstream\s+([A-Za-z0-9_.-]+)\s*\{/g)].map((m) => m[1] as string),
			...[...clean.matchAll(/\bzone=([A-Za-z0-9_.-]+):/g)].map((m) => m[1] as string),
		].map((name) => ({ file, name }));
	});
}

/**
 * The names this instance's nginx site defines at http scope (web/nginx.ts renderNginxSite),
 * and the zones an earlier release's site of it defined: another file that still holds one
 * is a site of this instance name too.
 */
export function instanceHttpNames(instance: string): string[] {
	return [
		`dedalo_${instance}`,
		...[...NGINX_RATE_ZONES, ...RETIRED_NGINX_ZONES].map((zone) => `dedalo_${instance}_${zone}`),
	];
}

/** The first of `names` another file already defines, or null. */
export function httpNameClash(
	defined: readonly HttpName[],
	names: readonly string[],
	ownFile: string,
): HttpName | null {
	return defined.find((item) => item.file !== ownFile && names.includes(item.name)) ?? null;
}

/**
 * `apache2ctl -S` / `httpd -S` → the site tuples (one per named vhost line,
 * aliases folded in). The address column: a single vhost's own line
 * (`10.0.0.5:443 name (file:line)`), or the `10.0.0.5:443 is a NameVirtualHost`
 * header its indented `port N namevhost` lines belong to (`binds`).
 */
export function apacheSites(output: string): SiteTuple[] {
	const sites: SiteTuple[] = [];
	const scan = { group: undefined as string | undefined };
	for (const line of output.split('\n')) apacheLine(line, sites, scan);
	return sites;
}

/** `port <n> namevhost <name> (` — the head of a namevhost line; its `(<file>:<line>)` follows. */
const NAMEVHOST_HEAD = /port (\d+) namevhost (\S+) \(/g;
/** The `:<line>)` that closes the `(<file>:<line>)` of a namevhost line. */
const LINE_NUMBER_CLOSE = /:\d+\)/g;

/**
 * `/port (\d+) namevhost (\S+) \((.+?):\d+\)/.exec(line)`'s groups — a head,
 * then the FIRST `:<digits>)` at least one character later and before the next
 * line break (`.+?` reads neither). W3 ReDoS lint: the lazy
 * file re-scanned the rest of the line from every head. A head whose line holds
 * no such close fails, and so does every later head on that line (a subset of
 * the same span): the scan resumes at the line break. The close search is
 * remembered while it is still ahead, so each character is read O(1) times.
 */
export function namevhostMatch(line: string): { port: string; name: string; file: string } | null {
	NAMEVHOST_HEAD.lastIndex = 0;
	const closes = firstCloseAfter(line);
	for (let head = NAMEVHOST_HEAD.exec(line); head !== null; head = NAMEVHOST_HEAD.exec(line)) {
		const fileStart = head.index + head[0].length;
		const lineEnd = lineTerminatorFrom(line, fileStart);
		const close = closes(fileStart + 1);
		if (closesOnLine(close, lineEnd)) {
			return {
				port: head[1] as string,
				name: head[2] as string,
				file: line.slice(fileStart, close),
			};
		}
		if (lineEnd === -1 || close === -1) return null;
		NAMEVHOST_HEAD.lastIndex = lineEnd;
	}
	return null;
}

/** A close found (`close` ≠ -1) before the line break (`lineEnd`, -1 = none). */
function closesOnLine(close: number, lineEnd: number): boolean {
	return close !== -1 && (lineEnd === -1 || close < lineEnd);
}

/** A memo of LINE_NUMBER_CLOSE searches over `line` for non-decreasing `from` positions. */
function firstCloseAfter(line: string): (from: number) => number {
	let searchedFrom = Number.POSITIVE_INFINITY;
	let found = -1;
	return (from) => {
		if (from >= searchedFrom && (found === -1 || from <= found)) return found;
		LINE_NUMBER_CLOSE.lastIndex = from;
		found = LINE_NUMBER_CLOSE.exec(line)?.index ?? -1;
		searchedFrom = from;
		return found;
	};
}

/** One `-S` line into `sites` (`scan.group`: the NameVirtualHost address the next namevhost lines belong to). */
function apacheLine(line: string, sites: SiteTuple[], scan: { group: string | undefined }): void {
	const header = /^(\S+):\d+\s+is a NameVirtualHost/.exec(line.trim());
	const vhost = namevhostMatch(line);
	const single = /^(\S*):(\d+)\s+(\S+) \((.+?):\d+\)/.exec(line.trim());
	const alias = /^\s+(?:wild )?alias (\S+)/.exec(line);
	if (header) scan.group = header[1];
	else if (vhost) sites.push(apacheSite(vhost, line, scan.group));
	else if (single) {
		scan.group = undefined;
		const [, address, port = '', name = '', file = ''] = single;
		sites.push(apacheSite({ port, name, file }, line, address));
	} else if (alias && sites.length > 0) {
		sites.push(withAliases(sites.pop() as SiteTuple, [alias[1] as string]));
	}
}

/** The line number of `(<file>:<line>)` in an `-S` line (absent: not there). */
function vhostLine(line: string, file: string): number | undefined {
	const at = line.indexOf(`(${file}:`);
	const digits = at === -1 ? null : /^\d+/.exec(line.slice(at + file.length + 2));
	return digits === null ? undefined : Number(digits[0]);
}

/** One Apache vhost tuple (`address`: its `-S` address column — a wildcard binds nothing). */
function apacheSite(
	vhost: { port: string; name: string; file: string },
	line: string,
	address: string | undefined,
): SiteTuple {
	const bind = bindOf(address, vhost.port);
	const at = vhostLine(line, vhost.file);
	return {
		file: vhost.file,
		names: [vhost.name],
		ports: [vhost.port],
		...(at === undefined ? {} : { line: at }),
		...(bind === null ? {} : { binds: [bind] }),
	};
}

/** Does a site answer to `serverName` (lower case): a name of its own, or an Apache alias pattern? */
function holdsName(site: SiteTuple, serverName: string): boolean {
	return (
		site.names.some((name) => name.toLowerCase() === serverName) ||
		(site.patterns ?? []).some((pattern) => aliasMatches(pattern.toLowerCase(), serverName))
	);
}

/**
 * The first OTHER site file that answers `serverName` on one of `ports`, or
 * null. `ownFile` (this instance's site file) never clashes with itself.
 */
export function serverNameClash(
	sites: readonly SiteTuple[],
	serverName: string,
	ports: readonly string[],
	ownFile: string,
): SiteTuple | null {
	return (
		sites.find(
			(site) =>
				site.file !== ownFile &&
				holdsName(site, serverName) &&
				site.ports.some((port) => ports.includes(port)),
		) ?? null
	);
}

/** `ss -ltnpH` → each listening port with the process that holds it. */
export function listeningPorts(output: string): { port: string; process: string }[] {
	return output
		.split('\n')
		.filter((line) => line.trim() !== '')
		.map((line) => {
			const columns = line.trim().split(/\s+/);
			const local = columns[3] ?? '';
			return {
				port: /:(\d+)$/.exec(local)?.[1] ?? '',
				process: /users:\(\("([^"]+)"/.exec(line)?.[1] ?? 'unknown',
			};
		});
}

/** For the gates (engineering/CONVENTIONS.md §3). */
export const __test = { apacheRoots };
