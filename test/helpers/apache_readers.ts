/**
 * A port of the readers Apache uses on a configuration file, for differential
 * gates that judge a grammar against what Apache READS, not against a second
 * grammar of ours:
 *
 *   - ap_cfg_getline: LF lines, apr_isspace-trimmed; a final `\` joins the line
 *     with the next physical one (a comment too);
 *   - core's ap_getword_conf: apr_isspace separators (blank, tab, LF, VT, FF, CR);
 *     a word that starts with `"` or `'` runs to the same quote (`\` + that quote
 *     or `\` is an escape); a bare word runs to the next separator (`\\` → `\`);
 *   - mod_rewrite's parseargline: the same separators, `\` + blank escapes the
 *     blank, a quoted word ends at the first matching quote, every word after the
 *     third DROPPED.
 *
 *   - `ap_resolve_env`: `${NAME}` in a word of ap_getword_conf becomes the value of a
 *     `Define` or of an environment variable of the server (APACHE_ENV here); an
 *     unknown name stays as written. (mod_rewrite's words are RAW_ARGS: core resolves
 *     those too, as one string, before parseargline cuts it.)
 *
 * Origin: the RCY-103 port, shared since RCZ-064. The one copy: a second port
 * would be a second opinion of what Apache reads.
 */

const APR_SPACE = /[ \t\n\v\f\r]/;
const isSpace = (ch: string | undefined): boolean => ch !== undefined && APR_SPACE.test(ch);

/** What this server's own configuration and environment hold: a value a directive must never carry. */
export const APACHE_ENV: Readonly<Record<string, string>> = { DB_PASSWORD: 'server-secret%Q' };

/** core's ap_resolve_env. */
export function resolveEnv(text: string): string {
	return text.replace(/\$\{([^}:]+)\}/g, (whole, name: string) => APACHE_ENV[name] ?? whole);
}

/** core's ap_getword_conf: [word, rest]. */
export function getwordConf(text: string): [string, string] {
	let i = 0;
	while (isSpace(text[i])) i++;
	const quote = text[i];
	let word = '';
	if (quote === '"' || quote === "'") {
		i++;
		while (i < text.length && text[i] !== quote) {
			const next = text[i + 1];
			if (text[i] === '\\' && (next === quote || next === '\\')) i++;
			word += text[i++];
		}
		if (text[i] === quote) i++;
	} else {
		while (i < text.length && !isSpace(text[i])) {
			if (text[i] === '\\' && text[i + 1] === '\\') i++;
			word += text[i++];
		}
	}
	while (isSpace(text[i])) i++;
	return [resolveEnv(word), text.slice(i)];
}

/** Every ap_getword_conf word of `text`. */
export function getwordsConf(text: string): string[] {
	const words: string[] = [];
	let rest = text.replace(/^[ \t\n\v\f\r]+/, '');
	while (rest !== '') {
		const [word, next] = getwordConf(rest);
		words.push(word);
		rest = next;
	}
	return words;
}

/** mod_rewrite's parseargline: up to three words, the rest dropped. */
export function parseargline(text: string): string[] {
	const words: string[] = [];
	let i = 0;
	while (words.length < 3) {
		while (isSpace(text[i])) i++;
		if (i >= text.length) break;
		const quote = text[i] === '"' || text[i] === "'" ? text[i++] : null;
		const start = i;
		while (i < text.length && !((isSpace(text[i]) && quote === null) || text[i] === quote)) {
			i += text[i] === '\\' && isSpace(text[i + 1]) ? 2 : 1;
		}
		words.push(text.slice(start, i));
		i++;
	}
	return words;
}

/** ap_cfg_getline: the logical lines (continuations joined), apr_isspace-trimmed, comments dropped. */
export function logicalLines(text: string): string[] {
	const out: string[] = [];
	let pending = '';
	for (const physical of text.split('\n')) {
		const line = (pending + physical).replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, '');
		if (line.endsWith('\\')) {
			pending = line.slice(0, -1);
			continue;
		}
		pending = '';
		if (line !== '' && !line.startsWith('#')) out.push(line);
	}
	return out;
}

export type ApacheRead = { name: string; args: readonly string[] };

/** What Apache reads: directive names (lowercased) and the arguments its handler sees. */
export function apacheReads(text: string): ApacheRead[] {
	return logicalLines(text).map((line) => {
		const [rawName, rest] = getwordConf(line);
		const name = rawName.toLowerCase();
		if (name.startsWith('</')) return { name, args: [] };
		if (name.startsWith('<')) {
			const inside = rest.slice(0, Math.max(0, rest.lastIndexOf('>')));
			return { name: name.replace(/>$/, ''), args: getwordsConf(inside) };
		}
		return {
			name,
			args:
				name === 'rewriterule' || name === 'rewritecond'
					? parseargline(resolveEnv(rest))
					: getwordsConf(rest),
		};
	});
}
