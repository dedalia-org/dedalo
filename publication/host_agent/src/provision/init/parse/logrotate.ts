/**
 * DISCOVERY: WHAT THE DISTRIBUTION'S OWN ROTATION OF THE WEB SERVER LOGS COVERS — the stanza
 * headers of `/etc/logrotate.d/<apache2 | httpd | nginx>`, the file the web server's package
 * installs (Debian and Ubuntu: `/var/log/apache2/*.log`, `/var/log/nginx/*.log`; EL:
 * `/var/log/httpd/*log`, `/var/log/nginx/*log`).
 *
 * WHY (C6 campaign, every OS): a vhost that logs into the distribution's log directory —
 * `/var/log/apache2/<domain>_error.log`, where a stock vhost puts it — IS rotated, by that
 * file. init asked "move the vhost logs" on every run of such a host, on the premise that
 * nothing rotated them. The premise is now READ, never assumed: a host whose package file is
 * missing or edited is judged by what that file says today.
 *
 * logrotate.conf(5): a stanza is `<pattern> [<pattern>…] {` — patterns on one line or on several,
 * the brace on the last or alone on the next; `#` starts a comment; a pattern may be quoted.
 * Patterns are glob(3): `*` and `?` never match `/`, nor a leading dot.
 *
 * PURE, ZERO-DEPENDENCY.
 */
import { posix } from 'node:path';

/** The absolute patterns of every stanza of one logrotate file, in order, unquoted. */
export function parseLogrotatePatterns(text: string): string[] {
	const patterns: string[] = [];
	let depth = 0;
	for (const raw of text.split('\n')) {
		const line = raw.replace(/(^|\s)#.*$/, '$1').trim();
		if (line === '') continue;
		if (depth > 0) {
			// Inside a stanza: only its end matters (a script's braces are shell, on their own lines).
			if (line === '}') depth -= 1;
			continue;
		}
		const opens = line.endsWith('{');
		const head = opens ? line.slice(0, -1) : line;
		for (const word of head.match(/"[^"]*"|'[^']*'|\S+/g) ?? []) {
			const pattern = word.replace(/^(["'])(.*)\1$/, '$2');
			if (pattern.startsWith('/')) patterns.push(pattern);
		}
		if (opens) depth += 1;
	}
	return patterns;
}

/** One path segment against one glob segment: `*`, `?`, literals; no leading dot through a wildcard. */
function segmentMatches(pattern: string, name: string): boolean {
	if (name.startsWith('.') && !pattern.startsWith('.')) return false;
	const source = [...pattern]
		.map((char) =>
			char === '*' ? '[^/]*' : char === '?' ? '[^/]' : char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
		)
		.join('');
	return new RegExp(`^${source}$`).test(name);
}

/** The first pattern that matches `file` (both normalized), or null: the file is not rotated by them. */
export function rotatingPattern(patterns: readonly string[], file: string): string | null {
	const parts = posix.normalize(file).split('/');
	for (const pattern of patterns) {
		const wanted = posix.normalize(pattern).split('/');
		if (wanted.length !== parts.length) continue;
		if (wanted.every((segment, index) => segmentMatches(segment, parts[index] as string)))
			return pattern;
	}
	return null;
}
