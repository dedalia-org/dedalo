/**
 * PUBLICATION-HOST RULES ALLOWLIST TRIPWIRE (DEC-12: every documented invariant has a gate).
 *
 * THE FAILURE IT GUARDS. `rules.apply` (publication/host_agent/src/rules/apply.ts) hands
 * free text to root: the agent's sudo'd configtest parses it and the polkit reload makes the
 * root master load it. The agent therefore refuses every directive outside a closed
 * allowlist (publication/host_agent/src/rules/directives.ts) — no LoadModule, no Include,
 * no log directive, no piped value, no path outside MEDIA_ROOT — before a byte is written.
 * That list is a COPY of what phase 1's renderers emit (src/core/media/publication_host_rules.ts),
 * held in a separate deployable. If the two drift, a renderer change becomes a production
 * refusal on every publication host, and the temptation is to widen the list by hand.
 *
 * WHAT IS PINNED HERE:
 *   1. EVERY INCLUDE THE ENGINE RENDERS PASSES. Both servers, over a quality table (one
 *      folder, every default public quality, and the shapes the filter keeps), against the
 *      root the include names. A renderer that grows a directive is red HERE.
 *   2. CONFINEMENT BITES ON A REAL RENDER: the same include against another MEDIA_ROOT, or
 *      none, is refused — the path check is not vacuous.
 *   3. THE ROOT DOORS STAY CLOSED: a real render plus one hostile line per known root door
 *      (Apache LoadModule / Include / piped ErrorLog / +ExecCGI / proxy RewriteRule, a form-feed
 *      split proxy rule, a Header expr=; nginx load_module / include / error_log / access_log, an
 *      off-by-slash alias) is refused, naming that line.
 *
 *   3b. NO DIRECTIVE RIDES INSIDE A TOKEN (RCX-114): a real nginx render plus a root door
 *      wrapped in each token shape nginx cuts differently from a plain reader (`${`, a `\\`
 *      before a separator, a quote inside or glued to a word, a form feed) is refused.
 *
 *   3c. APACHE READS NOTHING ELSE (RCY-103): a port of Apache's own readers (ap_cfg_getline,
 *      ap_getword_conf, mod_rewrite's parseargline — apr_isspace separators, words past the
 *      third dropped) reads every include the allowlist accepts, over generated texts mixing
 *      VT/FF/CR/no-break-space separators, quotes and backslashes with real doors (a [P] proxy
 *      rule, `Header … expr=%{file:…}`, an `<If>`/RewriteCond `file()`): only listed directives,
 *      a `-` substitution, no interpreted value, every path under MEDIA_ROOT.
 *
 *   4. THE HOST-WIDE NGINX MAP (provision init §13.3): the engine's buildNginxMap() passes the
 *      agent's closed map grammar (parseNginxMap) — for this install's media dir, and for a
 *      matrix of other media dirs / image folders (the envelope of each written with the
 *      engine's own imageEnvelopePcre escaping); the NEWEST pin set (NGINX_MAP_PINS, last entry)
 *      equals the engine's svg_safety constants, so an engine change to any of them is red HERE
 *      until a new pin set is appended; and a real map plus one root door (include, load_module,
 *      a piped or variable value, a fourth variable) is refused.
 *
 * HERMETIC: no database, no network. The agent module imports nothing; the engine renderer
 * reads only config.mediaDir.
 */

import { describe, expect, test } from 'bun:test';
import {
	envelopePcre,
	isMapRefusal,
	MAP_GRAMMAR,
	NGINX_MAP_PINS,
	parseNginxMap,
	type RulesServer,
	refuseDirectives,
} from '../../publication/host_agent/src/rules/directives.ts';
import { config } from '../../src/config/config.ts';
import {
	buildNginxMap,
	getPublicQualities,
	nginxMapConfigHash,
} from '../../src/core/media/protection.ts';
import {
	buildPublicationHostApacheConf,
	buildPublicationHostNginxConf,
} from '../../src/core/media/publication_host_rules.ts';
import {
	imageEnvelopePcre,
	SVG_ENVELOPE_CSP,
	SVG_QUARANTINE_CSP,
	SVG_QUARANTINE_DISPOSITION,
	svgQuarantinePcre,
} from '../../src/core/media/svg_safety.ts';

const ROOT = '/srv/dedalo_publication_media';
const SERVERS: readonly RulesServer[] = ['apache', 'nginx'];

const QUALITY_TABLE: readonly (readonly string[])[] = [
	['image/thumb'],
	getPublicQualities(),
	['image/1.5MB', 'av/404', 'pdf/web', 'svg/standard', 'image/thumb'],
];

function render(server: RulesServer, qualities: readonly string[], root = ROOT): string {
	const input = { root, qualities };
	return server === 'apache'
		? buildPublicationHostApacheConf(input)
		: buildPublicationHostNginxConf(input);
}

describe('every include the engine renders passes the agent allowlist', () => {
	test('anti-vacuity: the quality table renders, and getPublicQualities is not empty', () => {
		expect(getPublicQualities().length).toBeGreaterThan(0);
		for (const server of SERVERS)
			expect(render(server, ['image/thumb'])).toContain('# config-hash: ');
	});

	for (const server of SERVERS) {
		for (const qualities of QUALITY_TABLE) {
			test(`${server}: ${qualities.join(', ')}`, () => {
				expect(refuseDirectives(server, render(server, qualities), ROOT)).toBeNull();
			});
		}
	}
});

describe('confinement bites on a real render', () => {
	for (const server of SERVERS) {
		test(`${server}: another MEDIA_ROOT, or none, is refused`, () => {
			const include = render(server, ['image/thumb']);
			expect(refuseDirectives(server, include, '/srv/other')?.why).toContain('outside MEDIA_ROOT');
			expect(refuseDirectives(server, include, null)?.why).toContain('no MEDIA_ROOT');
		});
	}
});

describe('the root doors stay closed', () => {
	const HOSTILE: Readonly<Record<RulesServer, readonly string[]>> = {
		apache: [
			`LoadModule evil_module ${ROOT}/evil.so`,
			`Include ${ROOT}/evil.conf`,
			'ErrorLog "|/bin/sh -c id"',
			'Options +ExecCGI',
			'RewriteRule ^ http://127.0.0.1/ [P]',
			// RCY-103: a form feed Apache splits on and this reader once did not; a value Apache interprets
			'RewriteRule ^(.*)$\fhttp://169.254.169.254/$1\f[P] -',
			'Header always set X-Leak "expr=%{file:/etc/passwd}"',
		],
		nginx: [
			`load_module ${ROOT}/evil.so;`,
			`include ${ROOT}/evil.conf;`,
			'error_log /etc/cron.d/evil;',
			'access_log /etc/cron.d/evil;',
			// RCY-374: GET /m../x would serve ROOT/../x (nginx replaces the prefix with the alias)
			`location /m { alias ${ROOT}/; }`,
		],
	};
	for (const server of SERVERS) {
		for (const line of HOSTILE[server]) {
			test(`${server}: ${line}`, () => {
				const include = render(server, ['image/thumb']);
				const refused = refuseDirectives(server, `${include}${line}\n`, ROOT);
				expect(refused?.line).toBe(include.split('\n').length);
			});
		}
	}
});

/**
 * RCX-114. Root reads the include with nginx's tokenizer; the agent's first lexer cut `${`
 * differently (to the next `}`, across `;` and newlines) and a whole directive rode inside
 * what it took for one word. The nginx check is now an allowlist PARSER, fail closed
 * (directives.ts, the three laws). Pinned on a REAL render: a root door wrapped in each
 * token shape the two readers could cut differently is refused — the full shape corpus is
 * publication/host_agent/tests/rules_directives.test.ts.
 */
describe('nginx: a root door inside a token the two readers cut differently is refused (RCX-114)', () => {
	const DOOR = 'access_log /etc/cron.d/evil;';
	const WRAPPED: readonly (readonly [string, string])[] = [
		['${ run to a later }', `location /m/ { add_header N\${x V; ${DOOR} location /m/q { } mp4; }`],
		['${ across lines', `location /m/ { add_header N\${x V;\n${DOOR}\nlocation /m/q { } mp4; }`],
		['a backslash before ;', `location /m/ { add_header X a\\; ${DOOR} }`],
		['a quote inside a word', `location /m/ { add_header X a"b; ${DOOR} "c; }`],
		['a quote glued to a quote', `location /m/ { add_header X "a""b; ${DOOR} "; }`],
		['a form feed for a blank', `location /m/ { add_header X\fa b; ${DOOR} }`],
	];
	for (const [shape, text] of WRAPPED) {
		test(shape, () => {
			const include = render('nginx', ['image/thumb']);
			expect(refuseDirectives('nginx', include, ROOT)).toBeNull();
			expect(refuseDirectives('nginx', `${include}${text}\n`, ROOT)).not.toBeNull();
		});
	}
});

/**
 * RCY-103. Apache reads the include with readers of its own: ap_cfg_getline (LF lines, apr_isspace
 * trimmed, a final `\` continues the line — a comment too), core's ap_getword_conf (apr_isspace
 * separators: blank, tab, LF, VT, FF, CR; `\` kept unless before the quote or `\`), and
 * mod_rewrite's parseargline (the same separators, `\`+blank escapes a blank, every word after the
 * third DROPPED). The allowlist's first Apache reader split on blank and tab only, so
 * `RewriteRule ^(.*)$<FF>http://…/$1<FF>[P] -` passed as substitution `-` while Apache loaded a
 * proxy rule; and Header/If/RewriteCond values Apache INTERPRETS were unchecked (`expr=%{file:…}`).
 *
 * THE APACHE DIFFERENTIAL: a port of those readers (below) reads every include the allowlist
 * ACCEPTS — a real render plus generated statements mixing the separators the two readers could
 * cut differently with real doors — and must find only listed directives, a `-` substitution with
 * listed flags, no interpreted value, every path under MEDIA_ROOT. A reader that drifts from
 * Apache again is red here whatever spelling the drift takes.
 */
describe('apache: what the allowlist accepts, Apache reads as listed directives only (RCY-103)', () => {
	const APR_SPACE = /[ \t\n\v\f\r]/;
	const isSpace = (ch: string | undefined): boolean => ch !== undefined && APR_SPACE.test(ch);

	/** core's ap_getword_conf: [word, rest]. */
	function getwordConf(text: string): [string, string] {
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
		return [word, text.slice(i)];
	}

	function getwordsConf(text: string): string[] {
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
	function parseargline(text: string): string[] {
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
	function logicalLines(text: string): string[] {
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

	type ApacheRead = { name: string; args: readonly string[] };

	/** What Apache reads: directive names (lowercased) and the arguments its handler sees. */
	function apacheReads(text: string): ApacheRead[] {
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
						? parseargline(rest)
						: getwordsConf(rest),
			};
		});
	}

	const under = (path: string | undefined): boolean =>
		path === ROOT || (path ?? '').startsWith(`${ROOT}/`);
	const LISTED = new Set([
		'alias',
		'allowoverride',
		'require',
		'sethandler',
		'addhandler',
		'options',
		'header',
		'rewriteengine',
		'rewritecond',
		'rewriterule',
		'<directory',
		'<filesmatch',
		'<ifmodule',
		'<if',
	]);
	const FLAGS = /^\[(?:L|NC|R=404)(?:,(?:L|NC|R=404))*\]$/i;

	/** The offence of one directive as Apache reads it, or null. */
	function apacheOffence(read: ApacheRead): string | null {
		const { name, args } = read;
		if (name.startsWith('</')) return null;
		if (!LISTED.has(name)) return `Apache reads the directive '${name}'`;
		if (args.some((arg) => arg.startsWith('|'))) return `a piped value in '${name}'`;
		if (
			name === 'rewriterule' &&
			(args[1] !== '-' || (args[2] !== undefined && !FLAGS.test(args[2])))
		) {
			return `RewriteRule substitution '${args[1]}' flags '${args[2]}'`;
		}
		if (
			name === 'rewritecond' &&
			(/[%{]|^expr$/i.test(args[0] ?? '') || !/^!?-f$/.test(args[1] ?? ''))
		) {
			return `RewriteCond '${args[0]}' '${args[1]}'`;
		}
		if (name === 'header' && args.some((arg) => arg.includes('%') || /^expr=/i.test(arg))) {
			return `an interpreted Header value: ${args.join(' ')}`;
		}
		if (name === '<if' && /file\s*\(|%\{(?!REQUEST_URI\})/i.test(args.join(' ')))
			return `<If ${args.join(' ')}>`;
		if ((name === 'alias' && !under(args[1])) || (name === '<directory' && !under(args[0]))) {
			return `a path outside MEDIA_ROOT in '${name}'`;
		}
		// mod_alias appends the URI rest to the path: a slash-ended URL with a path that is not serves a
		// SIBLING of MEDIA_ROOT (/m/_old/x → ROOT_old/x) — the RCY-374 law's Apache twin
		if (name === 'alias' && (args[0] ?? '').endsWith('/') && !(args[1] ?? '').endsWith('/')) {
			return `Alias '${args[0]}' appends the URI rest to '${args[1]}'`;
		}
		// The VALUES Apache interprets on the remaining listed directives (second review of C7b, S3 #3:
		// without these a relaxed value rule — SetHandler proxy:…, AddHandler cgi-script, +ExecCGI —
		// stayed green over all 10 000 texts).
		const value = VALUE_LAWS[name];
		if (value !== undefined && !value(args)) return `${name} ${args.join(' ')}`;
		return null;
	}

	/** What each listed directive may say, as Apache splits its words (case-insensitive like Apache). */
	const VALUE_LAWS: Readonly<Record<string, (args: readonly string[]) => boolean>> = {
		options: (args) => args.length > 0 && args.every((arg) => /^-[A-Za-z]+$/.test(arg)),
		sethandler: (args) => args.length === 1 && /^none$/i.test(args[0] ?? ''),
		addhandler: (args) => args.length > 1 && /^default-handler$/i.test(args[0] ?? ''),
		allowoverride: (args) => args.length === 1 && /^none$/i.test(args[0] ?? ''),
		require: (args) =>
			args.length === 2 &&
			/^all$/i.test(args[0] ?? '') &&
			/^(granted|denied)$/i.test(args[1] ?? ''),
		rewriteengine: (args) => args.length === 1 && /^(on|off)$/i.test(args[0] ?? ''),
	};

	function offence(text: string): string | null {
		for (const read of apacheReads(text)) {
			const found = apacheOffence(read);
			if (found !== null) return found;
		}
		return null;
	}

	// mulberry32: the same texts on every run.
	function generator(seed: number): () => number {
		let state = seed;
		return () => {
			state = (state + 0x6d2b79f5) | 0;
			let t = Math.imul(state ^ (state >>> 15), 1 | state);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}
	const SEPARATORS = [' ', ' ', '\t', '\f', '\v', '\r', ' ', '\\ '];
	const VALUES = [
		'"nosniff"',
		'nosniff',
		'"expr=%{file:/etc/passwd}"',
		'expr=%{file:/etc/passwd}',
		'"%{HTTP_COOKIE}e"',
		'"a\\"b"',
		'"a\\\\"',
		'"default-src \'none\'"',
		"'x y'",
	];
	const CONDITIONS = [
		'"%{REQUEST_URI} =~ m#^/dedalo/media/x\\.svg$#"',
		'"file(\'/etc/passwd\') =~ /root/"',
		'"%{REQUEST_URI} =~ m#a# || file(\'/etc/x\') =~ m#b#"',
		'"%{HTTP_COOKIE} =~ m#x#"',
	];
	const COND_PATHS = [
		`"${ROOT}/.publication/pub/$1_$2"`,
		'expr',
		'%{HTTP:X}',
		`${ROOT}/%{HTTP:X}`,
		`"${ROOT}/x"`,
	];

	function generated(count: number): string[] {
		const random = generator(0x103);
		const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
		const sep = (): string => pick(SEPARATORS);
		const statement = (): string => {
			switch (Math.floor(random() * 10)) {
				case 0:
					return `RewriteRule ^(.*)$${sep()}http://169.254.169.254/$1${sep()}[P]${sep()}-`;
				case 1:
					return `RewriteRule ${pick(['^x', '"^a\\"', 'a\\'])}${sep()}-${sep()}${pick(['[L]', '[P]', '[R=404,L]', 'http://x/'])}${pick(['', ` [L]`, ' -'])}`;
				case 2:
					return `Header ${pick(['always ', ''])}${pick(['set', 'unset', 'echo'])}${sep()}X-A${sep()}${pick(VALUES)}`;
				case 3:
					return `<If ${pick(CONDITIONS)}>\n\tRequire all denied\n</If>`;
				case 4:
					return `RewriteCond ${pick(COND_PATHS)}${sep()}${pick(['-f', '!-f', '"/root/"'])}`;
				case 5:
					return pick([
						`LoadModule x ${ROOT}/x.so`,
						`Include ${ROOT}/x.conf`,
						'ErrorLog "|/bin/sh -c id"',
						'# a comment \\',
						`# x${sep()}y`,
					]);
				case 6:
					return `Require all${sep()}${pick(['granted', 'denied', '"granted"'])}`;
				case 7:
					return `Alias ${pick(['/dedalo/media', '/dedalo/media/'])}${sep()}${pick([`"${ROOT}"`, `"${ROOT}/"`, '"/etc"', `${ROOT}/a`])}`;
				case 8:
					// the handler directives share one slot (the accepted-text floor stays reachable)
					if (random() < 0.5)
						return `SetHandler${sep()}${pick(['none', 'none', 'none', '"none"', 'cgi-script', '"proxy:unix:/run/x.sock|fcgi://localhost"', 'none x'])}`;
					return `AddHandler${sep()}${pick(['default-handler', 'default-handler', 'default-handler', 'cgi-script', '"default-handler"', 'php-script'])}${sep()}.php${pick(['', ' .phtml'])}`;
				default:
					return `Options${sep()}-Indexes${sep()}${pick(['-ExecCGI', '+ExecCGI'])}`;
			}
		};
		// The real render is read whole by the test above; here the generated statements alone (fast).
		// RCZ-048: scope is part of the shape — Alias stands at the top level, every other statement
		// inside the confined <Directory> the renderer writes (one text in ten stays bare: refused).
		return Array.from({ length: count }, () => {
			const statements = Array.from({ length: 1 + Math.floor(random() * 3) }, statement);
			if (random() < 0.1) return `${statements.join('\n')}\n`;
			const top = statements.filter((line) => line.startsWith('Alias '));
			const inner = statements.filter((line) => !line.startsWith('Alias '));
			const directory =
				inner.length === 0 ? [] : [`<Directory "${ROOT}">`, ...inner, '</Directory>'];
			return `${[...top, ...directory].join('\n')}\n`;
		});
	}

	test('a real render reads as listed directives only (the port reads it)', () => {
		const include = render('apache', getPublicQualities());
		expect(apacheReads(include).length).toBeGreaterThan(20);
		expect(offence(include)).toBeNull();
	});

	test('the property holds over 15 000 generated includes, and the generator reaches both sides', () => {
		// 15 000 since RCZ-048 (scope law): the floors below are unchanged, the run grew to keep them reachable
		const texts = generated(15_000);
		let accepted = 0;
		let doorsApacheReads = 0;
		const offences: string[] = [];
		for (const text of texts) {
			const found = offence(text);
			if (found !== null) doorsApacheReads++;
			if (refuseDirectives('apache', text, ROOT) !== null) continue;
			accepted++;
			if (found !== null)
				offences.push(`${found} in ${JSON.stringify(text.split('\n').slice(-4).join('\n'))}`);
		}
		expect(offences.slice(0, 5)).toEqual([]);
		// Anti-vacuity: accepted and refused texts both occur, and Apache WOULD read a door in many.
		expect(accepted).toBeGreaterThan(500);
		expect(texts.length - accepted).toBeGreaterThan(3_000);
		expect(doorsApacheReads).toBeGreaterThan(3_000);
	});

	test('the audit cases: Apache reads the proxy rule and the file read, the allowlist refuses both', () => {
		const base = render('apache', ['image/thumb']);
		const proxy = `${base}RewriteRule ^(.*)$\fhttp://169.254.169.254/$1\f[P] -\n`;
		const leak = `${base}<Directory ${ROOT}>\nHeader always set X-Leak "expr=%{file:/var/www/site/wp-config.php}"\n</Directory>\n`;
		expect(offence(proxy)).toContain('RewriteRule substitution');
		expect(offence(leak)).toContain('an interpreted Header value');
		expect(refuseDirectives('apache', proxy, ROOT)).not.toBeNull();
		expect(refuseDirectives('apache', leak, ROOT)).not.toBeNull();
	});
});

describe('the host-wide nginx map passes the agent map grammar', () => {
	test('buildNginxMap() for this install parses: its hash, its one envelope, the newest pin set', () => {
		const parsed = parseNginxMap(buildNginxMap());
		if (isMapRefusal(parsed))
			throw new Error(`line ${parsed.line} '${parsed.directive}': ${parsed.why}`);
		expect(parsed).toEqual({
			hash: nginxMapConfigHash(),
			envelopes: [imageEnvelopePcre()],
			pinsId: NGINX_MAP_PINS.at(-1)?.id as string,
		});
	});

	test('the agent writes the envelope exactly as the engine does (this install)', () => {
		const folder = config.media.image.folder.replace(/^\/+/, '').replace(/\/+$/, '');
		expect(envelopePcre(config.mediaDir, folder)).toBe(imageEnvelopePcre());
	});

	const MATRIX: readonly (readonly [string, string])[] = [
		['media', 'image'],
		['dedalo_media', 'img'],
		['media.v7', 'image-2'],
		['m', 'x_y.z'],
		['a'.repeat(64), 'b'.repeat(64)],
	];
	for (const [mediaDir, folder] of MATRIX) {
		test(`a media dir '${mediaDir.slice(0, 12)}', image folder '${folder.slice(0, 12)}' passes`, () => {
			const variant = buildNginxMap().replaceAll(
				imageEnvelopePcre(),
				envelopePcre(mediaDir, folder),
			);
			const parsed = parseNginxMap(variant);
			expect(isMapRefusal(parsed) ? parsed.why : parsed.envelopes).toEqual([
				envelopePcre(mediaDir, folder),
			]);
		});
	}

	test('the newest pin set IS the engine svg_safety constants (append a pin set when they change)', () => {
		const newest = NGINX_MAP_PINS.at(-1);
		expect(newest).toMatchObject({
			quarantine: svgQuarantinePcre(),
			disposition: SVG_QUARANTINE_DISPOSITION,
			envelopeCsp: SVG_ENVELOPE_CSP,
			quarantineCsp: SVG_QUARANTINE_CSP,
		});
		expect(newest?.grammar).toBe(MAP_GRAMMAR);
		expect(new Set(NGINX_MAP_PINS.map((pins) => pins.id)).size).toBe(NGINX_MAP_PINS.length);
	});

	const DOORS: readonly (readonly [string, (map: string) => string])[] = [
		['include', (map) => `${map}include /etc/nginx/evil.conf;\n`],
		['load_module', (map) => `${map}load_module /tmp/evil.so;\n`],
		['a piped value', (map) => map.replace(`"${SVG_QUARANTINE_DISPOSITION}"`, '"|/bin/sh -c id"')],
		['a variable value', (map) => map.replace(`"${SVG_QUARANTINE_CSP}"`, '"$http_cookie"')],
		['a fourth variable', (map) => `${map}map $uri $dedalo_extra {\n\tdefault "";\n}\n`],
		[
			'a second auth value',
			(map) =>
				map.replace(
					'\tdefault                   "_invalid_";',
					'\t"~.*"  $h;\n\tdefault "_invalid_";',
				),
		],
	];
	for (const [door, mutate] of DOORS) {
		test(`a real map + ${door} is refused`, () => {
			const hostile = mutate(buildNginxMap());
			expect(hostile).not.toBe(buildNginxMap());
			expect(isMapRefusal(parseNginxMap(hostile))).toBe(true);
		});
	}
});
